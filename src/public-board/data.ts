import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, rmdir } from 'node:fs/promises';
import { dirname, extname, join, posix, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { Store } from '../storage/database.js';
import { configuredRedactor } from '../core/redaction.js';
import { fail, fields, object } from '../core/security.js';
import { scanPublicBoardBuffer, validateBoardRelativePath } from './security-scan.js';

export const BOARD_DATA_LIMITS = {
  max_files: 2000,
  max_file_bytes: 10 * 1024 * 1024,
  max_total_bytes: 100 * 1024 * 1024,
  max_path_length: 240,
  max_batch_files: 50,
  max_batch_bytes: 24 * 1024 * 1024,
  max_gzip_scan_bytes: 32 * 1024 * 1024,
} as const;

export const BOARD_OIDC_ALLOWED_EVENTS = [
  'push',
  'schedule',
  'workflow_dispatch',
  'repository_dispatch',
  'release',
  'workflow_run',
  'merge_group',
] as const;

export type BoardOidcAllowedEvent = (typeof BOARD_OIDC_ALLOWED_EVENTS)[number];

export const BOARD_OIDC_DEFAULT_EVENTS: readonly BoardOidcAllowedEvent[] = [
  'push',
  'schedule',
  'workflow_dispatch',
  'release',
];

export const BOARD_OIDC_LIMITS = {
  max_rules_per_repo: 20,
  max_name_length: 80,
  max_workflow_length: 180,
  max_refs_per_rule: 16,
  max_ref_length: 160,
  max_environment_length: 120,
  max_trigger_extensions: 12,
  min_file_bytes: 1024,
  max_file_bytes: BOARD_DATA_LIMITS.max_file_bytes,
  max_uploads_per_repo_hour: 120,
  max_uploads_per_rule_hour: 60,
  max_uploads_retained_per_repo: 200,
  max_token_lifetime_seconds: 600,
  clock_tolerance_seconds: 60,
} as const;

/**
 * Strictly non-executable data extensions permitted for AI task writes into `$BOARD_DATA_DIR`.
 * Never allow HTML/JS/CSS/SVG/WASM/shell/script/archive assets from automated task writes.
 */
export const BOARD_TASK_DATA_ALLOWED_EXTENSIONS = [
  '.json',
  '.md',
  '.txt',
  '.csv',
  '.tsv',
  '.yaml',
  '.yml',
  '.jsonl',
  '.ndjson',
] as const;

export type BoardTaskDataAllowedExtension = (typeof BOARD_TASK_DATA_ALLOWED_EXTENSIONS)[number];

export const BOARD_TASK_DATA_DEFAULT_EXTENSIONS: readonly BoardTaskDataAllowedExtension[] = [
  '.json',
  '.md',
];

export const BOARD_TASK_DATA_LIMITS = {
  max_rules_per_repo: 20,
  max_name_length: 80,
  max_trigger_extensions: 12,
  min_file_bytes: 1024,
  max_file_bytes: BOARD_DATA_LIMITS.max_file_bytes,
  default_max_file_bytes: 2 * 1024 * 1024,
  max_writes_per_task: 60,
  max_writes_per_repo_hour: 120,
  max_writes_retained_per_repo: 200,
} as const;

export interface BoardDataEntry {
  path: string;
  bytes: number;
  sha256: string;
  updated_at: string;
}

export interface BoardDataDetail extends BoardDataEntry {
  content: string;
  encoding: 'utf8' | 'base64';
}

export interface BoardDataRunFile {
  path: string;
  bytes: Buffer;
  executable: false;
}

export interface BoardDataWriteItem {
  path: string;
  bytes: Buffer;
}

const REPO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const TEMP_PREFIX = '.board-data-tmp-';

// Serialize mutations per repository so concurrent OIDC/admin uploads cannot race on quotas or path collisions.
const repoDataLocks = new Map<string, Promise<unknown>>();

function withRepoDataLock<T>(repositoryId: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoDataLocks.get(repositoryId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(() => {}, () => {});
  repoDataLocks.set(repositoryId, tail);
  void tail.then(() => {
    if (repoDataLocks.get(repositoryId) === tail) repoDataLocks.delete(repositoryId);
  });
  return next;
}

export function boardDataRoot(boardDirectory: string, repositoryId: string): string {
  const cleanId = String(repositoryId || '').trim();
  if (!REPO_ID_RE.test(cleanId) || cleanId.includes('..')) {
    return fail(400, 'invalid_repository_id');
  }
  return resolve(boardDirectory, 'data', cleanId);
}

export function boardDataRevision(store: Store, repositoryId: string): number {
  const parsed = Number(store.settings.get(`board_data_rev:${repositoryId}`) ?? 0);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

/** The next revision, counted in PostgreSQL so two saves never take the same one; the save's audit commits with it. */
async function bumpBoardDataRevision(store: Store, repositoryId: string, audit: () => void): Promise<number> {
  return store.pg.transaction(async () => {
    const next = await store.settings.add(`board_data_rev:${repositoryId}`, 1);
    audit();
    return next;
  });
}

export function validateBoardDataPath(raw: unknown, field = 'path'): string {
  const checked = validateBoardRelativePath(raw, {
    forbidHidden: true,
    maxLength: BOARD_DATA_LIMITS.max_path_length,
  });
  if (!checked.ok) {
    return fail(400, checked.code === 'forbidden_extension_path' ? 'forbidden_extension_path' : 'invalid_board_data_path', field, {
      reason: checked.reason,
    });
  }
  const base = checked.path.split('/').pop() || '';
  if (base.startsWith(TEMP_PREFIX)) {
    return fail(400, 'forbidden_extension_path', field, { reason: 'reserved temporary filename prefix' });
  }
  return checked.path;
}

export function validateBoardDataPrefix(raw: unknown, field = 'prefix'): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') return fail(400, 'invalid_board_data_path', field);
  let trimmed = raw.trim();
  while (trimmed.startsWith('/')) trimmed = trimmed.slice(1);
  while (trimmed.endsWith('/')) trimmed = trimmed.slice(0, -1);
  if (!trimmed) return '';
  return validateBoardDataPath(trimmed, field);
}

function collectRedactorValues(store: Store, repositoryId: string): string[] {
  const values = new Set<string>();
  for (const v of configuredRedactor(store).values) values.add(v);
  for (const v of configuredRedactor(store, repositoryId).values) values.add(v);
  return [...values];
}

function isGzipBuffer(bytes: Buffer): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/**
 * Fail-closed content scan on raw bytes and (when gzip-compressed) bounded decompressed bytes,
 * blocking registered credentials, PEM private keys, cloud presigned URLs, and high-confidence tokens.
 */
function scanBoardDataPayload(bytes: Buffer, relPath: string, redactorValues: readonly string[], field = 'content'): void {
  const violation = scanPublicBoardBuffer(bytes, relPath, redactorValues);
  if (violation) {
    fail(400, 'board_data_secret_blocked', field, {
      file: violation.file,
      reason: violation.reason,
    });
  }
  const looksGzip = isGzipBuffer(bytes);
  const gzipExt = extname(relPath).toLowerCase() === '.gz';
  if (looksGzip || gzipExt) {
    if (!looksGzip) {
      fail(400, 'invalid_board_data_gzip', field, { file: relPath });
    }
    let decoded: Buffer;
    try {
      decoded = gunzipSync(bytes, { maxOutputLength: BOARD_DATA_LIMITS.max_gzip_scan_bytes });
    } catch {
      return fail(400, 'invalid_board_data_gzip', field, {
        file: relPath,
        max_decompressed_bytes: BOARD_DATA_LIMITS.max_gzip_scan_bytes,
      });
    }
    const innerViolation = scanPublicBoardBuffer(decoded, relPath, redactorValues);
    if (innerViolation) {
      fail(400, 'board_data_secret_blocked', field, {
        file: innerViolation.file,
        reason: innerViolation.reason,
      });
    }
  }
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
          return join(rootDir, ...segments);
        }
        return fail(404, 'board_data_not_found');
      }
      throw err;
    }
    if (info.isSymbolicLink()) {
      return fail(400, 'forbidden_extension_path', 'path', { reason: 'symlinks are forbidden in board data directory' });
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !info.isDirectory()) {
      return fail(400, 'board_data_path_conflict', 'path', { reason: 'path parent collides with an existing file' });
    }
    if (isLast && info.isDirectory()) {
      return fail(400, 'board_data_path_conflict', 'path', { reason: 'path collides with an existing directory' });
    }
  }
  return cursor;
}

async function verifyInsideRoot(rootDir: string, targetPath: string): Promise<void> {
  const realRoot = await realpath(rootDir);
  const realParent = await realpath(dirname(targetPath));
  if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) {
    fail(400, 'forbidden_extension_path', 'path', { reason: 'resolved data path escapes board data root' });
  }
}

async function walkData(
  rootDir: string,
): Promise<{ entries: BoardDataEntry[]; totalBytes: number }> {
  const entries: BoardDataEntry[] = [];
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
          updated_at: info.mtime.toISOString(),
        });
      }
    }
  };

  await walk(rootDir, '');
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { entries, totalBytes };
}

function isCleanUtf8(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  const decoded = bytes.toString('utf8');
  return Buffer.from(decoded, 'utf8').equals(bytes);
}

export async function listBoardData(
  boardDirectory: string,
  repositoryId: string,
  options: { prefix?: string; offset?: number; limit?: number } = {},
): Promise<{
  files: BoardDataEntry[];
  matched_files: number;
  total_files: number;
  total_bytes: number;
  next_offset: number | null;
  limits: typeof BOARD_DATA_LIMITS;
}> {
  const rootDir = boardDataRoot(boardDirectory, repositoryId);
  const prefix = validateBoardDataPrefix(options.prefix, 'prefix');
  const { entries, totalBytes } = await walkData(rootDir);
  const filtered = prefix
    ? entries.filter(e => e.path === prefix || e.path.startsWith(`${prefix}/`))
    : entries;
  const offset = typeof options.offset === 'number' && Number.isSafeInteger(options.offset) && options.offset >= 0 ? options.offset : 0;
  const limit = typeof options.limit === 'number' && Number.isSafeInteger(options.limit) && options.limit >= 1
    ? Math.min(options.limit, 500)
    : 200;
  const page = filtered.slice(offset, offset + limit);
  const nextOffset = offset + page.length < filtered.length ? offset + page.length : null;
  return {
    files: page,
    matched_files: filtered.length,
    total_files: entries.length,
    total_bytes: totalBytes,
    next_offset: nextOffset,
    limits: BOARD_DATA_LIMITS,
  };
}

export async function readBoardData(
  boardDirectory: string,
  repositoryId: string,
  rawPath: unknown,
): Promise<BoardDataDetail> {
  const relPath = validateBoardDataPath(rawPath, 'path');
  const rootDir = boardDataRoot(boardDirectory, repositoryId);
  const target = await assertNoSymlinkPrefix(rootDir, relPath, false);
  await verifyInsideRoot(rootDir, target);

  let handle;
  try {
    handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return fail(404, 'board_data_not_found');
    throw err;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return fail(404, 'board_data_not_found');
    if (info.size > BOARD_DATA_LIMITS.max_file_bytes) {
      return fail(400, 'board_data_file_too_large', 'path', { limit: BOARD_DATA_LIMITS.max_file_bytes });
    }
    const bytes = await handle.readFile();
    const utf8 = isCleanUtf8(bytes);
    return {
      path: relPath,
      content: utf8 ? bytes.toString('utf8') : bytes.toString('base64'),
      encoding: utf8 ? 'utf8' : 'base64',
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      updated_at: info.mtime.toISOString(),
    };
  } finally {
    await handle.close();
  }
}

export function decodeBoardDataContent(rawContent: unknown, rawEncoding: unknown): Buffer {
  const encoding = rawEncoding === undefined ? 'utf8' : rawEncoding;
  if (encoding !== 'utf8' && encoding !== 'base64') {
    return fail(400, 'invalid_board_data_encoding', 'encoding');
  }
  if (typeof rawContent !== 'string') {
    return fail(400, 'invalid_board_data_content', 'content');
  }
  if (encoding === 'utf8') {
    if (rawContent.includes('\0')) {
      return fail(400, 'invalid_board_data_content', 'content');
    }
    return Buffer.from(rawContent, 'utf8');
  }
  const normalizedB64 = rawContent.replace(/\s+/g, '');
  if (!BASE64_RE.test(normalizedB64)) {
    return fail(400, 'invalid_board_data_content', 'content');
  }
  return Buffer.from(normalizedB64, 'base64');
}

function hasPathDirectoryCollision(a: string, b: string): boolean {
  const aLow = a.toLowerCase();
  const bLow = b.toLowerCase();
  return aLow.startsWith(`${bLow}/`) || bLow.startsWith(`${aLow}/`);
}

/**
 * Validates and atomically writes one or more files into `<boardDirectory>/data/<repository_id>/`.
 * All files are validated (paths, quotas, collisions, fail-closed secret scan) BEFORE any file is written,
 * so a single rejected file in a batch leaves disk untouched.
 */
export async function saveBoardDataBatch(
  store: Store,
  boardDirectory: string,
  repositoryId: string,
  items: readonly BoardDataWriteItem[],
  actorId: string,
  options: {
    allowOverwrite?: boolean;
    maxFileBytes?: number;
    auditAction?: string;
    skipAudit?: boolean;
  } = {},
): Promise<{ files: BoardDataEntry[]; total_files: number; total_bytes: number; revision: number }> {
  if (!items.length) return fail(400, 'invalid_board_data_batch', 'files');
  if (items.length > BOARD_DATA_LIMITS.max_batch_files) {
    return fail(400, 'board_data_batch_too_large', 'files', { limit: BOARD_DATA_LIMITS.max_batch_files });
  }
  const maxSingle = Math.min(
    BOARD_DATA_LIMITS.max_file_bytes,
    options.maxFileBytes ?? BOARD_DATA_LIMITS.max_file_bytes,
  );
  const allowOverwrite = options.allowOverwrite !== false;
  const redactorValues = collectRedactorValues(store, repositoryId);

  const normalized: Array<{ path: string; lower: string; bytes: Buffer; sha256: string }> = [];
  const seenLower = new Set<string>();
  let batchBytes = 0;

  for (const item of items) {
    const relPath = validateBoardDataPath(item.path, 'path');
    const lower = relPath.toLowerCase();
    if (seenLower.has(lower)) {
      return fail(409, 'board_data_path_conflict', 'path', { duplicate: relPath });
    }
    for (const prev of normalized) {
      if (hasPathDirectoryCollision(prev.path, relPath)) {
        return fail(409, 'board_data_path_conflict', 'path', { existing: prev.path });
      }
    }
    if (item.bytes.length > maxSingle) {
      return fail(413, 'board_data_file_too_large', 'content', {
        file: relPath,
        limit: maxSingle,
        length: item.bytes.length,
      });
    }
    batchBytes += item.bytes.length;
    if (batchBytes > BOARD_DATA_LIMITS.max_batch_bytes) {
      return fail(413, 'board_data_batch_too_large', 'files', {
        limit: BOARD_DATA_LIMITS.max_batch_bytes,
        length: batchBytes,
      });
    }
    scanBoardDataPayload(item.bytes, relPath, redactorValues);
    seenLower.add(lower);
    normalized.push({
      path: relPath,
      lower,
      bytes: item.bytes,
      sha256: createHash('sha256').update(item.bytes).digest('hex'),
    });
  }

  return withRepoDataLock(repositoryId, async () => {
    const rootDir = boardDataRoot(boardDirectory, repositoryId);
    const existing = await walkData(rootDir);
    const existingByExact = new Map(existing.entries.map(e => [e.path, e]));
    const existingByLower = new Map(existing.entries.map(e => [e.path.toLowerCase(), e]));

    let nextFileCount = existing.entries.length;
    let nextTotalBytes = existing.totalBytes;

    for (const item of normalized) {
      const sameExact = existingByExact.get(item.path);
      const sameLower = existingByLower.get(item.lower);
      if (sameLower && sameLower.path !== item.path) {
        return fail(409, 'board_data_path_conflict', 'path', { existing: sameLower.path });
      }
      if (sameExact && !allowOverwrite) {
        return fail(409, 'board_data_already_exists', 'path', { path: item.path });
      }
      for (const exist of existing.entries) {
        if (exist.path !== item.path && hasPathDirectoryCollision(exist.path, item.path)) {
          return fail(409, 'board_data_path_conflict', 'path', { existing: exist.path });
        }
      }
      if (sameExact) {
        nextTotalBytes -= sameExact.bytes;
      } else {
        nextFileCount += 1;
      }
      nextTotalBytes += item.bytes.length;
    }

    if (nextFileCount > BOARD_DATA_LIMITS.max_files) {
      return fail(400, 'board_data_limit_reached', 'path', { limit: BOARD_DATA_LIMITS.max_files });
    }
    if (nextTotalBytes > BOARD_DATA_LIMITS.max_total_bytes) {
      return fail(400, 'board_data_total_size_exceeded', 'content', {
        limit: BOARD_DATA_LIMITS.max_total_bytes,
        length: nextTotalBytes,
      });
    }

    await mkdir(rootDir, { recursive: true, mode: 0o700 });
    const savedEntries: BoardDataEntry[] = [];

    for (const item of normalized) {
      const target = await assertNoSymlinkPrefix(rootDir, item.path, true);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await verifyInsideRoot(rootDir, target);

      const tmpPath = join(
        dirname(target),
        `${TEMP_PREFIX}${process.pid}-${Math.random().toString(16).slice(2, 10)}`,
      );
      try {
        const handle = await open(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try {
          await handle.writeFile(item.bytes);
        } finally {
          await handle.close();
        }
        await rename(tmpPath, target);
      } catch (err) {
        await rm(tmpPath, { force: true }).catch(() => {});
        throw err;
      }

      const info = await lstat(target);
      savedEntries.push({
        path: item.path,
        bytes: item.bytes.length,
        sha256: item.sha256,
        updated_at: info.mtime.toISOString(),
      });
    }

    const revision = await bumpBoardDataRevision(store, repositoryId, () => {
      if (options.skipAudit) return;
      const action = options.auditAction || 'repository.board.data_saved';
      const targetRef = savedEntries.length === 1
        ? `${repositoryId}/${savedEntries[0]!.path}`
        : `${repositoryId}/(${savedEntries.length} files)`;
      store.audit(actorId, action, targetRef, repositoryId);
    });

    return {
      files: savedEntries,
      total_files: nextFileCount,
      total_bytes: nextTotalBytes,
      revision,
    };
  });
}

export async function saveBoardData(
  store: Store,
  boardDirectory: string,
  repositoryId: string,
  rawInput: unknown,
  actorId: string,
): Promise<{ file: BoardDataEntry; total_files: number; total_bytes: number; revision: number }> {
  const input = object(rawInput);
  fields(input, ['path', 'content', 'encoding']);
  const relPath = validateBoardDataPath(input.path, 'path');
  const bytes = decodeBoardDataContent(input.content, input.encoding);
  const res = await saveBoardDataBatch(
    store,
    boardDirectory,
    repositoryId,
    [{ path: relPath, bytes }],
    actorId,
  );
  return {
    file: res.files[0]!,
    total_files: res.total_files,
    total_bytes: res.total_bytes,
    revision: res.revision,
  };
}

export async function deleteBoardData(
  store: Store,
  boardDirectory: string,
  repositoryId: string,
  rawPath: unknown,
  actorId: string,
): Promise<{ deleted: true; path: string; total_files: number; total_bytes: number; revision: number }> {
  const relPath = validateBoardDataPath(rawPath, 'path');
  return withRepoDataLock(repositoryId, async () => {
    const rootDir = boardDataRoot(boardDirectory, repositoryId);
    const target = await assertNoSymlinkPrefix(rootDir, relPath, false);
    await verifyInsideRoot(rootDir, target);

    await rm(target, { force: false });

    let parent = dirname(target);
    while (parent !== rootDir && parent.startsWith(rootDir + sep)) {
      try {
        await rmdir(parent);
        parent = dirname(parent);
      } catch {
        break;
      }
    }

    const after = await walkData(rootDir);
    const revision = await bumpBoardDataRevision(store, repositoryId,
      () => store.audit(actorId, 'repository.board.data_deleted', `${repositoryId}/${relPath}`, repositoryId));

    return {
      deleted: true,
      path: relPath,
      total_files: after.entries.length,
      total_bytes: after.totalBytes,
      revision,
    };
  });
}

export async function removeProjectBoardData(boardDirectory: string, repositoryId: string): Promise<void> {
  const rootDir = boardDataRoot(boardDirectory, repositoryId);
  await rm(rootDir, { recursive: true, force: true }).catch(() => {});
}

/**
 * Loads all files in `<boardDirectory>/data/<repository_id>/` safely for read-only, non-executable
 * injection into `$BOARD_DATA_DIR` during a custom board tab build run.
 */
export async function loadBoardDataForRun(
  boardDirectory: string,
  repositoryId: string,
): Promise<BoardDataRunFile[]> {
  const rootDir = boardDataRoot(boardDirectory, repositoryId);
  const out: BoardDataRunFile[] = [];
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
        if (out.length >= BOARD_DATA_LIMITS.max_files) return;
        const checked = validateBoardRelativePath(rel, { forbidHidden: true, maxLength: BOARD_DATA_LIMITS.max_path_length });
        if (!checked.ok) continue;
        if (info.size > BOARD_DATA_LIMITS.max_file_bytes) continue;
        if (totalBytes + info.size > BOARD_DATA_LIMITS.max_total_bytes) continue;
        const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
        if (!handle) continue;
        try {
          const bytes = await handle.readFile();
          totalBytes += bytes.length;
          out.push({
            path: checked.path,
            bytes,
            executable: false,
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
