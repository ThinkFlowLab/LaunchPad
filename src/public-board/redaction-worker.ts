import { createHash } from 'node:crypto';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { copyFile, link, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, posix } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { Redactor, publicContent, publicText } from '../../runner/credential-redaction.mjs';
import {
  ALLOWED_APP_OUTPUT_EXTENSIONS,
  buildPublicBoardRedactor,
  scanPublicBoardBuffer,
  scanPublicBoardText,
  type SecurityViolationCode,
} from './security-scan.js';

const gzipAsync = promisify(gzip);

/** Minimum raw byte size to pre-generate a `.gz` sidecar for exported public-board JSON data. */
export const PRECOMPRESS_MIN_BYTES = 4096;

function computeContentDigest(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('base64url').slice(0, 27);
}

function isPrecompressTarget(rel: string): boolean {
  if (!rel.endsWith('.json') || rel === 'board/data/manifest.json') return false;
  return rel.startsWith('board/data/') || rel.startsWith('public/data/');
}

function isManifestDigestTarget(rel: string): boolean {
  return (
    rel === 'board/data/snapshot.json'
    || rel === 'board/data/board.json'
    || rel === 'board/data/details.json'
    || (rel.startsWith('board/data/ci/') && rel.endsWith('.json'))
  );
}

function isValidDigestToken(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{27}$/.test(value);
}

// Retired outputs from removed gate/E2E views (#938) and retired declarative data/ext outputs are dropped when inheriting an older snapshot.
export const RETIRED_PREV_PATHS = ['gate.json', 'board/e2e', 'board/data/e2e', 'board/data/ext'] as const;

export class BoardStagingSecurityError extends Error {
  constructor(
    readonly code: SecurityViolationCode,
    readonly file: string,
    readonly reason: string,
  ) {
    super(`${code}: ${file} (${reason})`);
    this.name = 'BoardStagingSecurityError';
  }
}

export interface SeedExtensionCacheEntry {
  slug: string;
  appCacheDir?: string;
}

export interface FinalizeBoardStagingInput {
  stagingDir: string;
  prevDir?: string;
  /** In-process registered credential values (never written to disk or logged). */
  redactorValues: string[];
  /** True on first collection or whenever the deployment credential fingerprint changed. */
  fullRedaction: boolean;
  skipPrevPaths?: readonly string[];
  /** Relative path prefixes (POSIX) whose staged files must pass fail-closed secret/PEM/presigned-URL scanning. */
  failClosedPrefixes?: readonly string[];
  /** Optional published-apps caches to scan fail-closed off the main thread before seeding into staging. */
  seedCaches?: readonly SeedExtensionCacheEntry[];
  /** Optional published managed structured board cache directory (`state/published-managed`) to scan & seed into `board/managed/`. */
  seedManagedCacheDir?: string;
  /**
   * When true during fullRedaction, a reused historical extension file under board/apps/<slug>/
   * that fails fail-closed scanning drops only that extension slug (and updates manifest.json)
   * instead of failing the entire repository's built-in board snapshot.
   */
  isolateFailClosedSlugs?: boolean;
  /** Optional board state root (`public-boards/<account>/<repo>/state`) for purging caches of isolated tainted slugs. */
  stateRoot?: string;
}

export interface FinalizeBoardStagingResult {
  snapshotRepoName: string | null;
  redactedFiles: number;
  reusedFiles: number;
  rewrittenFiles: number;
  droppedExtensionSlugs: string[];
}

export interface ScanBoardDirectoryInput {
  mode: 'scan_directory';
  directory: string;
  redactorValues: string[];
  validateJson?: boolean;
}

export interface ScanBoardDirectoryResult {
  scannedFiles: number;
  totalBytes: number;
}

const linkFallbackCodes = new Set(['EXDEV', 'EPERM', 'ENOTSUP', 'ENOSYS', 'EMLINK']);

async function linkOrCopy(source: string, target: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  try {
    await link(source, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code && linkFallbackCodes.has(code)) await copyFile(source, target);
    else throw error;
  }
}

async function writeAtomic(target: string, content: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  try {
    await writeFile(temp, content, 'utf8');
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

async function writeAtomicBuffer(target: string, content: Buffer): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  try {
    await writeFile(temp, content);
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

async function isRegularFile(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
}

function isSkipped(rel: string, skipSet: Set<string>): boolean {
  return skipSet.has(rel);
}

function matchesPrefix(rel: string, prefixes: readonly string[]): boolean {
  for (const prefix of prefixes) {
    if (rel === prefix || rel.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`)) return true;
  }
  return false;
}

function extractExtensionSlug(rel: string): string | null {
  const match = /^board\/apps\/([^/]+)\//.exec(rel);
  return match ? match[1]! : null;
}

async function readTreeFilesForScan(sourceDir: string): Promise<Array<{ rel: string; bytes: Buffer }> | null> {
  const files: Array<{ rel: string; bytes: Buffer }> = [];
  let rootMissing = false;
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let list;
    try { list = await readdir(dir, { withFileTypes: true }); }
    catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        if (!prefix) rootMissing = true;
        return;
      }
      throw err;
    }
    for (const entry of list) {
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile()) {
        files.push({ rel, bytes: await readFile(full) });
      }
    }
  };
  await walk(sourceDir, '');
  return rootMissing ? null : files;
}

function isCachedTreeSafe(
  files: ReadonlyArray<{ rel: string; bytes: Buffer }>,
  allowedExtensions: ReadonlySet<string>,
  redactor: Redactor,
  scanRedactor: Redactor,
  redactorValues: readonly string[],
): boolean {
  for (const file of files) {
    const ext = extname(file.rel).toLowerCase();
    if (!allowedExtensions.has(ext)) return false;
    if (scanPublicBoardBuffer(file.bytes, file.rel, redactorValues, { redactor: scanRedactor })) return false;
    const text = file.bytes.toString('utf8');
    if (publicText(text, redactor) !== text) return false;
    if (ext === '.json') {
      try {
        const parsed = JSON.parse(text);
        if (JSON.stringify(publicContent(parsed, redactor)) !== JSON.stringify(parsed)) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

async function writeTreeFiles(targetDir: string, files: ReadonlyArray<{ rel: string; bytes: Buffer }>): Promise<void> {
  for (const file of files) {
    const dst = join(targetDir, ...file.rel.split('/'));
    await mkdir(dirname(dst), { recursive: true });
    await writeFile(dst, file.bytes);
  }
}

/**
 * Off-main-thread fail-closed security scanner for a staged custom static-site output directory.
 * Used during `dry_run` and before publishing when no built-in snapshot exists yet.
 */
export async function scanBoardDirectoryFailClosed(input: ScanBoardDirectoryInput): Promise<ScanBoardDirectoryResult> {
  const redactor = new Redactor();
  for (const value of input.redactorValues) redactor.addExact(value);
  const scanRedactor = buildPublicBoardRedactor(input.redactorValues);
  let scannedFiles = 0;
  let totalBytes = 0;

  const walk = async (dir: string, prefix: string): Promise<void> => {
    let list;
    try { list = await readdir(dir, { withFileTypes: true }); }
    catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw err;
    }
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of list) {
      const rel = prefix ? posix.join(prefix, entry.name) : entry.name;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, rel);
      } else if (entry.isFile()) {
        const bytes = await readFile(fullPath);
        scannedFiles++;
        totalBytes += bytes.length;
        const violation = scanPublicBoardBuffer(bytes, rel, input.redactorValues, { redactor: scanRedactor });
        if (violation) {
          throw new BoardStagingSecurityError(violation.code, violation.file, violation.reason);
        }
        const text = bytes.toString('utf8');
        if (publicText(text, redactor) !== text) {
          throw new BoardStagingSecurityError('board_output_secret_blocked', rel, 'redactor_modified_output');
        }
        if (input.validateJson !== false && extname(rel).toLowerCase() === '.json') {
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            throw Object.assign(new Error(`Output file ${rel} is not valid JSON.`), { code: 'board_output_invalid_json', file: rel });
          }
          if (JSON.stringify(publicContent(parsed, redactor)) !== JSON.stringify(parsed)) {
            throw new BoardStagingSecurityError('board_output_secret_blocked', rel, 'redactor_modified_json_output');
          }
        }
      }
    }
  };

  await walk(input.directory, '');
  return { scannedFiles, totalBytes };
}

/**
 * Redacts newly written JSON files in `stagingDir`, enforces fail-closed security scans on custom static-site
 * output prefixes, scans & seeds cached extension outputs off the main thread, merges unchanged files
 * from `prevDir` via hard links (re-redacting historical JSON & extension files when `fullRedaction` is true),
 * and extracts the repository name from `board/data/snapshot.json` without touching the main event loop.
 */
export async function finalizeBoardStaging(input: FinalizeBoardStagingInput): Promise<FinalizeBoardStagingResult> {
  const redactor = new Redactor();
  for (const value of input.redactorValues) redactor.addExact(value);
  const scanRedactor = buildPublicBoardRedactor(input.redactorValues);
  const failClosedPrefixes = input.failClosedPrefixes ?? [];
  const written = new Set<string>();
  const alreadyValidated = new Set<string>();
  const droppedExtensionSlugs = new Set<string>();
  let droppedManagedBoard = false;
  const assetDigests = new Map<string, string>();
  const prevManifestAssets = new Map<string, string>();
  let snapshotRepoName: string | null | undefined;
  let redactedFiles = 0, reusedFiles = 0, rewrittenFiles = 0;

  if (input.prevDir && !input.fullRedaction) {
    try {
      const prevManifest = JSON.parse(await readFile(join(input.prevDir, 'board/data/manifest.json'), 'utf8'));
      const rawAssets = prevManifest?.assets;
      if (rawAssets && typeof rawAssets === 'object' && !Array.isArray(rawAssets)) {
        for (const [k, v] of Object.entries(rawAssets)) {
          if (typeof k === 'string' && isValidDigestToken(v)) {
            prevManifestAssets.set(`board/data/${k}`, v);
          }
        }
      }
      if (isValidDigestToken(prevManifest?.snapshot_etag)) prevManifestAssets.set('board/data/snapshot.json', prevManifest.snapshot_etag);
      if (isValidDigestToken(prevManifest?.board_etag)) prevManifestAssets.set('board/data/board.json', prevManifest.board_etag);
      if (isValidDigestToken(prevManifest?.details_etag)) prevManifestAssets.set('board/data/details.json', prevManifest.details_etag);
    } catch { /* previous snapshot may predate manifest.json or asset digests */ }
  }

  async function finalizeJsonSidecar(targetPath: string, rel: string, finalBuf: Buffer): Promise<void> {
    if (isManifestDigestTarget(rel)) {
      assetDigests.set(rel, computeContentDigest(finalBuf));
    }
    if (isPrecompressTarget(rel)) {
      const gzPath = `${targetPath}.gz`;
      if (finalBuf.length >= PRECOMPRESS_MIN_BYTES) {
        const compressed = await gzipAsync(finalBuf);
        await writeAtomicBuffer(gzPath, compressed);
      } else {
        await rm(gzPath, { force: true }).catch(() => {});
      }
    }
  }

  // Off-main-thread fail-closed scan and seeding of cached published-apps trees.
  if (input.seedCaches?.length) {
    for (const seed of input.seedCaches) {
      const cachedApp = seed.appCacheDir ? await readTreeFilesForScan(seed.appCacheDir) : null;
      if (cachedApp && !isCachedTreeSafe(cachedApp, ALLOWED_APP_OUTPUT_EXTENSIONS, redactor, scanRedactor, input.redactorValues)) {
        await rm(seed.appCacheDir!, { recursive: true, force: true }).catch(() => {});
        droppedExtensionSlugs.add(seed.slug);
        continue;
      }
      if (cachedApp && cachedApp.length > 0) {
        await writeTreeFiles(join(input.stagingDir, 'board/apps', seed.slug), cachedApp);
        for (const f of cachedApp) {
          alreadyValidated.add(posix.join('board/apps', seed.slug, f.rel));
        }
      }
    }
  }
  if (input.seedManagedCacheDir) {
    const cachedManaged = await readTreeFilesForScan(input.seedManagedCacheDir);
    if (cachedManaged && !isCachedTreeSafe(cachedManaged, ALLOWED_APP_OUTPUT_EXTENSIONS, redactor, scanRedactor, input.redactorValues)) {
      await rm(input.seedManagedCacheDir, { recursive: true, force: true }).catch(() => {});
      droppedManagedBoard = true;
    } else if (cachedManaged && cachedManaged.length > 0) {
      await writeTreeFiles(join(input.stagingDir, 'board/managed'), cachedManaged);
      for (const f of cachedManaged) {
        alreadyValidated.add(posix.join('board/managed', f.rel));
      }
    }
  }

  async function scanFailClosed(sourcePath: string, rel: string): Promise<void> {
    const bytes = await readFile(sourcePath);
    const violation = scanPublicBoardBuffer(bytes, rel, input.redactorValues, { redactor: scanRedactor });
    if (violation) {
      throw new BoardStagingSecurityError(violation.code, violation.file, violation.reason);
    }
    const text = bytes.toString('utf8');
    if (publicText(text, redactor) !== text) {
      throw new BoardStagingSecurityError('board_output_secret_blocked', rel, 'redactor_modified_output');
    }
  }

  async function redactJson(sourcePath: string, targetPath: string, rel: string, sameFile: boolean, failClosed: boolean): Promise<void> {
    const raw = await readFile(sourcePath, 'utf8');
    if (failClosed) {
      const violation = scanPublicBoardText(raw, rel, input.redactorValues, { redactor: scanRedactor });
      if (violation) {
        throw new BoardStagingSecurityError(violation.code, violation.file, violation.reason);
      }
    }
    // JSON escaping on disk must not hide newlines or quotes inside a registered value.
    const original = JSON.parse(raw);
    const cleaned = publicContent(original, redactor);
    const safe = JSON.stringify(cleaned);
    const changed = safe !== JSON.stringify(original);
    if (failClosed && changed) {
      throw new BoardStagingSecurityError('board_output_secret_blocked', rel, 'redactor_modified_json_output');
    }
    redactedFiles++;
    if (rel === 'board/data/snapshot.json') {
      snapshotRepoName = cleaned?.repository?.name != null ? String(cleaned.repository.name) : null;
    }
    if (changed) {
      await writeAtomic(targetPath, safe);
      rewrittenFiles++;
    } else if (!sameFile) {
      await linkOrCopy(sourcePath, targetPath);
      reusedFiles++;
    }
    if (isManifestDigestTarget(rel) || isPrecompressTarget(rel)) {
      const finalBuf = Buffer.from(changed ? safe : raw, 'utf8');
      await finalizeJsonSidecar(targetPath, rel, finalBuf);
    }
  }

  async function walkStaging(dir: string, prefix: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = prefix ? posix.join(prefix, entry.name) : entry.name;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walkStaging(fullPath, rel);
      } else if (entry.isFile()) {
        written.add(rel);
        if (alreadyValidated.has(rel)) {
          if (entry.name.endsWith('.json')) redactedFiles++;
          continue;
        }
        const failClosed = matchesPrefix(rel, failClosedPrefixes);
        if (entry.name.endsWith('.json')) {
          await redactJson(fullPath, fullPath, rel, true, failClosed);
        } else if (failClosed) {
          await scanFailClosed(fullPath, rel);
        }
      }
    }
  }

  await walkStaging(input.stagingDir, '');

  if (input.prevDir) {
    const skipSet = new Set(input.skipPrevPaths ?? RETIRED_PREV_PATHS);
    const walkPrev = async (dir: string, prefix: string): Promise<void> => {
      let entries;
      try { entries = await readdir(dir, { withFileTypes: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return; throw error; }
      for (const entry of entries) {
        const rel = prefix ? posix.join(prefix, entry.name) : entry.name;
        if (isSkipped(rel, skipSet)) continue;
        const prevPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walkPrev(prevPath, rel);
        } else if (entry.isFile()) {
          // Precompressed `.gz` sidecars are managed alongside their parent asset, never inherited blindly.
          if (entry.name.endsWith('.gz')) continue;
          if (written.has(rel)) continue;
          const targetPath = join(input.stagingDir, ...rel.split('/'));
          const failClosed = matchesPrefix(rel, failClosedPrefixes);
          const extSlug = failClosed ? extractExtensionSlug(rel) : null;
          const isManagedFile = failClosed && rel.startsWith('board/managed/');
          if (extSlug && droppedExtensionSlugs.has(extSlug)) continue;
          if (isManagedFile && droppedManagedBoard) continue;
          if (input.fullRedaction && entry.name.endsWith('.json')) {
            if (failClosed && input.isolateFailClosedSlugs && (extSlug || isManagedFile)) {
              try {
                await redactJson(prevPath, targetPath, rel, false, true);
              } catch {
                if (extSlug) droppedExtensionSlugs.add(extSlug);
                else droppedManagedBoard = true;
              }
            } else {
              await redactJson(prevPath, targetPath, rel, false, failClosed);
            }
          } else if (input.fullRedaction && failClosed) {
            if (input.isolateFailClosedSlugs && (extSlug || isManagedFile)) {
              try {
                await scanFailClosed(prevPath, rel);
                await linkOrCopy(prevPath, targetPath);
                reusedFiles++;
              } catch {
                if (extSlug) droppedExtensionSlugs.add(extSlug);
                else droppedManagedBoard = true;
              }
            } else {
              await scanFailClosed(prevPath, rel);
              await linkOrCopy(prevPath, targetPath);
              reusedFiles++;
            }
          } else {
            await linkOrCopy(prevPath, targetPath);
            reusedFiles++;
            if (isPrecompressTarget(rel) || isManifestDigestTarget(rel)) {
              const prevGzPath = `${prevPath}.gz`;
              const gzSkipped = isSkipped(`${rel}.gz`, skipSet);
              let reusedGz = false;
              if (isPrecompressTarget(rel) && !gzSkipped && await isRegularFile(prevGzPath)) {
                await linkOrCopy(prevGzPath, `${targetPath}.gz`);
                reusedGz = true;
              }
              const cachedDigest = isManifestDigestTarget(rel) ? prevManifestAssets.get(rel) : undefined;
              if (cachedDigest) assetDigests.set(rel, cachedDigest);
              const needsDigest = isManifestDigestTarget(rel) && !assetDigests.has(rel);
              const needsGzCheck = isPrecompressTarget(rel) && !reusedGz;
              if (needsDigest || needsGzCheck) {
                const buf = await readFile(targetPath);
                if (needsDigest) assetDigests.set(rel, computeContentDigest(buf));
                if (needsGzCheck && buf.length >= PRECOMPRESS_MIN_BYTES) {
                  await writeAtomicBuffer(`${targetPath}.gz`, await gzipAsync(buf));
                }
              }
            }
          }
        }
      }
    };
    await walkPrev(input.prevDir, '');
  }

  // Remove any isolated tainted extension outputs from staging & caches, and reflect published: false in manifest.json.
  if (droppedExtensionSlugs.size > 0) {
    for (const slug of droppedExtensionSlugs) {
      await rm(join(input.stagingDir, 'board/apps', slug), { recursive: true, force: true }).catch(() => {});
      if (input.stateRoot) {
        await rm(join(input.stateRoot, 'published-apps', slug), { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  if (droppedManagedBoard) {
    await rm(join(input.stagingDir, 'board/managed'), { recursive: true, force: true }).catch(() => {});
    if (input.stateRoot) {
      await rm(join(input.stateRoot, 'published-managed'), { recursive: true, force: true }).catch(() => {});
    }
  }

  // Finalize manifest.json with dropped-slug status and finalized post-redaction asset digests.
  const manifestPath = join(input.stagingDir, 'board/data/manifest.json');
  try {
    const manifestRaw = await readFile(manifestPath, 'utf8');
    const manifest = JSON.parse(manifestRaw);
    if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
      let changed = false;
      if (droppedManagedBoard && manifest.managed_board && typeof manifest.managed_board === 'object') {
        manifest.managed_board.published = false;
        changed = true;
      }
      if (droppedExtensionSlugs.size > 0 && Array.isArray(manifest.extensions)) {
        for (const entry of manifest.extensions) {
          if (entry && typeof entry === 'object' && typeof entry.slug === 'string' && droppedExtensionSlugs.has(entry.slug) && entry.published !== false) {
            entry.published = false;
            changed = true;
          }
        }
      }
      // Ensure core data digests are populated if present in staging.
      for (const rel of ['board/data/snapshot.json', 'board/data/board.json', 'board/data/details.json'] as const) {
        if (!assetDigests.has(rel)) {
          const candidate = join(input.stagingDir, ...rel.split('/'));
          if (await isRegularFile(candidate)) {
            assetDigests.set(rel, computeContentDigest(await readFile(candidate)));
          }
        }
      }
      if (assetDigests.size > 0) {
        const sortedAssets: Record<string, string> = {};
        for (const rel of [...assetDigests.keys()].sort()) {
          if (rel.startsWith('board/data/')) {
            sortedAssets[rel.slice('board/data/'.length)] = assetDigests.get(rel)!;
          }
        }
        const nextSnapshotEtag = sortedAssets['snapshot.json'] ?? null;
        const nextBoardEtag = sortedAssets['board.json'] ?? null;
        const nextDetailsEtag = sortedAssets['details.json'] ?? null;
        if (nextSnapshotEtag && manifest.snapshot_etag !== nextSnapshotEtag) {
          manifest.snapshot_etag = nextSnapshotEtag;
          changed = true;
        }
        if (nextBoardEtag && manifest.board_etag !== nextBoardEtag) {
          manifest.board_etag = nextBoardEtag;
          changed = true;
        } else if (!nextBoardEtag && 'board_etag' in manifest) {
          delete manifest.board_etag;
          changed = true;
        }
        if (nextDetailsEtag && manifest.details_etag !== nextDetailsEtag) {
          manifest.details_etag = nextDetailsEtag;
          changed = true;
        } else if (!nextDetailsEtag && 'details_etag' in manifest) {
          delete manifest.details_etag;
          changed = true;
        }
        if (JSON.stringify(manifest.assets ?? null) !== JSON.stringify(sortedAssets)) {
          manifest.assets = sortedAssets;
          changed = true;
        }
      }
      if (changed) {
        await writeAtomic(manifestPath, JSON.stringify(manifest));
      }
    }
  } catch { /* manifest may not exist in minimal unit test fixtures */ }

  if (snapshotRepoName === undefined) {
    const snapshot = JSON.parse(await readFile(join(input.stagingDir, 'board/data/snapshot.json'), 'utf8'));
    snapshotRepoName = snapshot?.repository?.name != null ? String(snapshot.repository.name) : null;
  }

  return { snapshotRepoName, redactedFiles, reusedFiles, rewrittenFiles, droppedExtensionSlugs: [...droppedExtensionSlugs] };
}

type WorkerResponse<T = FinalizeBoardStagingResult> =
  | { ok: true; result: T }
  | { ok: false; error: string; code?: string; security?: { code: SecurityViolationCode; file: string; reason: string } };

export function runFinalizeBoardStagingWorker(input: FinalizeBoardStagingInput): Promise<FinalizeBoardStagingResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const worker = new Worker(new URL('./redaction-worker.js', import.meta.url), { workerData: input });
    let settled = false;
    worker.once('message', (message: WorkerResponse<FinalizeBoardStagingResult>) => {
      settled = true;
      if (message.ok) {
        resolvePromise(message.result);
      } else if (message.security) {
        rejectPromise(new BoardStagingSecurityError(message.security.code, message.security.file, message.security.reason));
      } else {
        const err = new Error(message.error || 'board_redaction_failed');
        if (message.code) (err as any).code = message.code;
        rejectPromise(err);
      }
    });
    worker.once('error', error => {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    });
    worker.once('exit', code => {
      if (settled) return;
      settled = true;
      rejectPromise(new Error(`board redaction worker exited with code ${code}`));
    });
  });
}

export function runScanBoardDirectoryWorker(input: Omit<ScanBoardDirectoryInput, 'mode'>): Promise<ScanBoardDirectoryResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const payload: ScanBoardDirectoryInput = { mode: 'scan_directory', ...input };
    const worker = new Worker(new URL('./redaction-worker.js', import.meta.url), { workerData: payload });
    let settled = false;
    worker.once('message', (message: WorkerResponse<ScanBoardDirectoryResult>) => {
      settled = true;
      if (message.ok) {
        resolvePromise(message.result);
      } else if (message.security) {
        rejectPromise(new BoardStagingSecurityError(message.security.code, message.security.file, message.security.reason));
      } else {
        const err = new Error(message.error || 'board_scan_failed');
        if (message.code) (err as any).code = message.code;
        rejectPromise(err);
      }
    });
    worker.once('error', error => {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    });
    worker.once('exit', code => {
      if (settled) return;
      settled = true;
      rejectPromise(new Error(`board scan worker exited with code ${code}`));
    });
  });
}

if (!isMainThread && parentPort && workerData && typeof workerData === 'object') {
  const handleError = (error: unknown) => {
    if (error instanceof BoardStagingSecurityError) {
      parentPort!.postMessage({
        ok: false,
        error: error.message,
        security: { code: error.code, file: error.file, reason: error.reason },
      });
    } else {
      parentPort!.postMessage({
        ok: false,
        error: error instanceof Error ? error.message : 'board_redaction_failed',
        ...(typeof (error as any)?.code === 'string' ? { code: (error as any).code } : {}),
      });
    }
  };

  if ((workerData as any).mode === 'scan_directory') {
    scanBoardDirectoryFailClosed(workerData as ScanBoardDirectoryInput).then(
      result => parentPort!.postMessage({ ok: true, result }),
      handleError,
    );
  } else if ('stagingDir' in workerData) {
    finalizeBoardStaging(workerData as FinalizeBoardStagingInput).then(
      result => parentPort!.postMessage({ ok: true, result }),
      handleError,
    );
  }
}
