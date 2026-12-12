import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, rmdir } from 'node:fs/promises';
import { dirname, join, posix, resolve, sep } from 'node:path';
import type { Store } from '../storage/database.js';
import { configuredRedactor } from '../core/redaction.js';
import { fail, fields, object } from '../core/security.js';
import { scanPublicBoardBuffer, validateBoardRelativePath } from './security-scan.js';

export const BOARD_SCRIPTS_LIMITS = {
  max_files: 200,
  max_file_bytes: 1024 * 1024,
  max_total_bytes: 16 * 1024 * 1024,
  max_path_length: 240,
} as const;

export interface BoardScriptEntry {
  path: string;
  bytes: number;
  sha256: string;
  executable: boolean;
  updated_at: string;
}

export interface BoardScriptDetail extends BoardScriptEntry {
  content: string;
  encoding: 'utf8' | 'base64';
}

export interface BoardScriptRunFile {
  path: string;
  bytes: Buffer;
  executable: boolean;
}

const REPO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const TEMP_PREFIX = '.board-script-tmp-';

export function boardScriptsRoot(boardDirectory: string, repositoryId: string): string {
  const cleanId = String(repositoryId || '').trim();
  if (!REPO_ID_RE.test(cleanId) || cleanId.includes('..')) {
    return fail(400, 'invalid_repository_id');
  }
  return resolve(boardDirectory, 'scripts', cleanId);
}

export function boardScriptsRevision(store: Store, repositoryId: string): number {
  const parsed = Number(store.settings.get(`board_scripts_rev:${repositoryId}`) ?? 0);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

/** The next revision, counted in PostgreSQL so two saves never take the same one; the save's audit commits with it. */
async function bumpBoardScriptsRevision(store: Store, repositoryId: string, audit: () => void): Promise<number> {
  return store.pg.transaction(async () => {
    const next = await store.settings.add(`board_scripts_rev:${repositoryId}`, 1);
    audit();
    return next;
  });
}

function validateScriptPath(raw: unknown, field = 'path'): string {
  const checked = validateBoardRelativePath(raw, {
    forbidHidden: false,
    maxLength: BOARD_SCRIPTS_LIMITS.max_path_length,
  });
  if (!checked.ok) {
    return fail(400, checked.code, field, { reason: checked.reason });
  }
  const base = checked.path.split('/').pop() || '';
  if (base.startsWith(TEMP_PREFIX)) {
    return fail(400, 'forbidden_extension_path', field, { reason: 'reserved temporary filename prefix' });
  }
  return checked.path;
}

function collectRedactorValues(store: Store, repositoryId: string): string[] {
  const values = new Set<string>();
  for (const v of configuredRedactor(store).values) values.add(v);
  for (const v of configuredRedactor(store, repositoryId).values) values.add(v);
  return [...values];
}

async function assertNoSymlinkPrefix(rootDir: string, relPath: string, allowMissingLeaf: boolean): Promise<string> {
  const segments = relPath.split('/');
  let cursor = rootDir;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]!);
    let info;
    try {
      info = await lstat(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        if (allowMissingLeaf) {
          // Remaining segments do not exist yet; return resolved full path.
          return join(rootDir, ...segments);
        }
        return fail(404, 'board_script_not_found');
      }
      throw err;
    }
    if (info.isSymbolicLink()) {
      return fail(400, 'forbidden_extension_path', 'path', { reason: 'symlinks are forbidden in board scripts directory' });
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !info.isDirectory()) {
      return fail(400, 'invalid_extension_path', 'path', { reason: 'path parent collides with an existing file' });
    }
    if (isLast && info.isDirectory()) {
      return fail(400, 'invalid_extension_path', 'path', { reason: 'path collides with an existing directory' });
    }
  }
  return cursor;
}

async function verifyInsideRoot(rootDir: string, targetPath: string): Promise<void> {
  const realRoot = await realpath(rootDir);
  const realParent = await realpath(dirname(targetPath));
  if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) {
    fail(400, 'forbidden_extension_path', 'path', { reason: 'resolved script path escapes scripts root' });
  }
}

async function walkScripts(
  rootDir: string,
): Promise<{ entries: BoardScriptEntry[]; totalBytes: number }> {
  const entries: BoardScriptEntry[] = [];
  let totalBytes = 0;

  const walk = async (dir: string, prefix: string): Promise<void> => {
    let list;
    try {
      list = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw err;
    }
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of list) {
      if (item.name.startsWith(TEMP_PREFIX)) continue;
      const full = join(dir, item.name);
      const rel = prefix ? posix.join(prefix, item.name) : item.name;
      const info = await lstat(full).catch(() => null);
      if (!info || info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        await walk(full, rel);
      } else if (info.isFile()) {
        const bytes = await readFile(full);
        totalBytes += bytes.length;
        entries.push({
          path: rel,
          bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          executable: (info.mode & 0o111) !== 0,
          updated_at: info.mtime.toISOString(),
        });
      }
    }
  };

  await walk(rootDir, '');
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { entries, totalBytes };
}

export async function listBoardScripts(
  boardDirectory: string,
  repositoryId: string,
): Promise<{ files: BoardScriptEntry[]; total_files: number; total_bytes: number; limits: typeof BOARD_SCRIPTS_LIMITS }> {
  const rootDir = boardScriptsRoot(boardDirectory, repositoryId);
  const { entries, totalBytes } = await walkScripts(rootDir);
  return {
    files: entries,
    total_files: entries.length,
    total_bytes: totalBytes,
    limits: BOARD_SCRIPTS_LIMITS,
  };
}

function isCleanUtf8(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  const decoded = bytes.toString('utf8');
  return Buffer.from(decoded, 'utf8').equals(bytes);
}

export async function readBoardScript(
  boardDirectory: string,
  repositoryId: string,
  rawPath: unknown,
): Promise<BoardScriptDetail> {
  const relPath = validateScriptPath(rawPath, 'path');
  const rootDir = boardScriptsRoot(boardDirectory, repositoryId);
  const target = await assertNoSymlinkPrefix(rootDir, relPath, false);
  await verifyInsideRoot(rootDir, target);

  let handle;
  try {
    handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return fail(404, 'board_script_not_found');
    throw err;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return fail(404, 'board_script_not_found');
    if (info.size > BOARD_SCRIPTS_LIMITS.max_file_bytes) {
      return fail(400, 'board_script_file_too_large', 'path', { limit: BOARD_SCRIPTS_LIMITS.max_file_bytes });
    }
    const bytes = await handle.readFile();
    const utf8 = isCleanUtf8(bytes);
    return {
      path: relPath,
      content: utf8 ? bytes.toString('utf8') : bytes.toString('base64'),
      encoding: utf8 ? 'utf8' : 'base64',
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      executable: (info.mode & 0o111) !== 0,
      updated_at: info.mtime.toISOString(),
    };
  } finally {
    await handle.close();
  }
}

export async function saveBoardScript(
  store: Store,
  boardDirectory: string,
  repositoryId: string,
  rawInput: unknown,
  actorId: string,
): Promise<{ script: BoardScriptEntry; total_files: number; total_bytes: number; revision: number }> {
  const input = object(rawInput);
  fields(input, ['path', 'content', 'encoding', 'executable']);
  const relPath = validateScriptPath(input.path, 'path');
  const encoding = input.encoding === undefined ? 'utf8' : input.encoding;
  if (encoding !== 'utf8' && encoding !== 'base64') {
    return fail(400, 'invalid_board_script_encoding', 'encoding');
  }
  if (typeof input.content !== 'string') {
    return fail(400, 'invalid_board_script_content', 'content');
  }
  if (input.executable !== undefined && typeof input.executable !== 'boolean') {
    return fail(400, 'invalid_field', 'executable');
  }
  const executable = input.executable === true;

  let bytes: Buffer;
  if (encoding === 'utf8') {
    if (input.content.includes('\0')) {
      return fail(400, 'invalid_board_script_content', 'content');
    }
    bytes = Buffer.from(input.content, 'utf8');
  } else {
    const normalizedB64 = input.content.replace(/\s+/g, '');
    if (!BASE64_RE.test(normalizedB64)) {
      return fail(400, 'invalid_board_script_content', 'content');
    }
    bytes = Buffer.from(normalizedB64, 'base64');
  }

  if (bytes.length > BOARD_SCRIPTS_LIMITS.max_file_bytes) {
    return fail(400, 'board_script_file_too_large', 'content', {
      limit: BOARD_SCRIPTS_LIMITS.max_file_bytes,
      length: bytes.length,
    });
  }

  // Fail-closed secret, PEM private key, presigned URL, and high-confidence token scan before touching disk.
  const redactorValues = collectRedactorValues(store, repositoryId);
  const violation = scanPublicBoardBuffer(bytes, relPath, redactorValues);
  if (violation) {
    return fail(400, 'board_script_secret_blocked', 'content', {
      file: violation.file,
      reason: violation.reason,
    });
  }

  const rootDir = boardScriptsRoot(boardDirectory, repositoryId);
  const existing = await walkScripts(rootDir);
  const relLower = relPath.toLowerCase();
  const sameExact = existing.entries.find(e => e.path === relPath);
  const caseCollision = existing.entries.find(e => e.path !== relPath && e.path.toLowerCase() === relLower);
  if (caseCollision) {
    return fail(409, 'board_script_path_conflict', 'path', { existing: caseCollision.path });
  }

  const nextFileCount = sameExact ? existing.entries.length : existing.entries.length + 1;
  if (nextFileCount > BOARD_SCRIPTS_LIMITS.max_files) {
    return fail(400, 'board_script_limit_reached', 'path', {
      limit: BOARD_SCRIPTS_LIMITS.max_files,
    });
  }
  const nextTotalBytes = existing.totalBytes - (sameExact?.bytes ?? 0) + bytes.length;
  if (nextTotalBytes > BOARD_SCRIPTS_LIMITS.max_total_bytes) {
    return fail(400, 'board_script_total_size_exceeded', 'content', {
      limit: BOARD_SCRIPTS_LIMITS.max_total_bytes,
      length: nextTotalBytes,
    });
  }

  await mkdir(rootDir, { recursive: true, mode: 0o700 });
  const target = await assertNoSymlinkPrefix(rootDir, relPath, true);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await verifyInsideRoot(rootDir, target);

  const tmpPath = join(
    dirname(target),
    `${TEMP_PREFIX}${process.pid}-${Math.random().toString(16).slice(2, 10)}`,
  );
  const mode = executable ? 0o700 : 0o600;
  try {
    const handle = await open(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    try {
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
    await rename(tmpPath, target);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }

  const info = await lstat(target);
  const revision = await bumpBoardScriptsRevision(store, repositoryId,
    () => store.audit(actorId, 'repository.board.script_saved', `${repositoryId}/${relPath}`, repositoryId));

  return {
    script: {
      path: relPath,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      executable,
      updated_at: info.mtime.toISOString(),
    },
    total_files: nextFileCount,
    total_bytes: nextTotalBytes,
    revision,
  };
}

export async function deleteBoardScript(
  store: Store,
  boardDirectory: string,
  repositoryId: string,
  rawPath: unknown,
  actorId: string,
): Promise<{ deleted: true; path: string; total_files: number; total_bytes: number; revision: number }> {
  const relPath = validateScriptPath(rawPath, 'path');
  const rootDir = boardScriptsRoot(boardDirectory, repositoryId);
  const target = await assertNoSymlinkPrefix(rootDir, relPath, false);
  await verifyInsideRoot(rootDir, target);

  await rm(target, { force: false });

  // Clean up empty intermediate directories up to rootDir.
  let parent = dirname(target);
  while (parent !== rootDir && parent.startsWith(rootDir + sep)) {
    try {
      await rmdir(parent);
      parent = dirname(parent);
    } catch {
      break;
    }
  }

  const after = await walkScripts(rootDir);
  const revision = await bumpBoardScriptsRevision(store, repositoryId,
    () => store.audit(actorId, 'repository.board.script_deleted', `${repositoryId}/${relPath}`, repositoryId));

  return {
    deleted: true,
    path: relPath,
    total_files: after.entries.length,
    total_bytes: after.totalBytes,
    revision,
  };
}

export async function removeProjectBoardScripts(boardDirectory: string, repositoryId: string): Promise<void> {
  const rootDir = boardScriptsRoot(boardDirectory, repositoryId);
  await rm(rootDir, { recursive: true, force: true }).catch(() => {});
}

/**
 * Loads all scripts in `<boardDirectory>/scripts/<repository_id>/` safely for read-only injection
 * into `$BOARD_SCRIPTS_DIR` during a custom board tab build run.
 */
export async function loadBoardScriptsForRun(
  boardDirectory: string,
  repositoryId: string,
): Promise<BoardScriptRunFile[]> {
  const rootDir = boardScriptsRoot(boardDirectory, repositoryId);
  const out: BoardScriptRunFile[] = [];
  let totalBytes = 0;

  const walk = async (dir: string, prefix: string): Promise<void> => {
    let list;
    try {
      list = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw err;
    }
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of list) {
      if (item.name.startsWith(TEMP_PREFIX)) continue;
      const full = join(dir, item.name);
      const rel = prefix ? posix.join(prefix, item.name) : item.name;
      const info = await lstat(full).catch(() => null);
      if (!info || info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        await walk(full, rel);
      } else if (info.isFile()) {
        if (out.length >= BOARD_SCRIPTS_LIMITS.max_files) return;
        const checked = validateBoardRelativePath(rel, { forbidHidden: false, maxLength: BOARD_SCRIPTS_LIMITS.max_path_length });
        if (!checked.ok) continue;
        if (info.size > BOARD_SCRIPTS_LIMITS.max_file_bytes) continue;
        if (totalBytes + info.size > BOARD_SCRIPTS_LIMITS.max_total_bytes) continue;
        const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
        if (!handle) continue;
        try {
          const bytes = await handle.readFile();
          totalBytes += bytes.length;
          out.push({
            path: checked.path,
            bytes,
            executable: (info.mode & 0o111) !== 0,
          });
        } finally {
          await handle.close();
        }
      }
    }
  };

  await walk(rootDir, '');
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}
