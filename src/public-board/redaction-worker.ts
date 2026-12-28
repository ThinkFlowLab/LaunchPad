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

// Retired outputs from removed gate/E2E views (#938), retired declarative data/ext outputs, and retired managed board outputs are dropped when inheriting an older snapshot.
export const RETIRED_PREV_PATHS = ['gate.json', 'board/e2e', 'board/data/e2e', 'board/data/ext', 'board/managed'] as const;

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
          if (extSlug && droppedExtensionSlugs.has(extSlug)) continue;
          if (input.fullRedaction && entry.name.endsWith('.json')) {
            if (failClosed && input.isolateFailClosedSlugs && extSlug) {
              try {
                await redactJson(prevPath, targetPath, rel, false, true);
              } catch {
                droppedExtensionSlugs.add(extSlug);
              }
            } else {
              await redactJson(prevPath, targetPath, rel, false, failClosed);
            }
          } else if (input.fullRedaction && failClosed) {
            if (input.isolateFailClosedSlugs && extSlug) {
              try {
                await scanFailClosed(prevPath, rel);
                await linkOrCopy(prevPath, targetPath);
                reusedFiles++;
              } catch {
                droppedExtensionSlugs.add(extSlug);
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

  // Finalize manifest.json with dropped-slug status and finalized post-redaction asset digests.
  const manifestPath = join(input.stagingDir, 'board/data/manifest.json');
  try {
    const manifestRaw = await readFile(manifestPath, 'utf8');
    const manifest = JSON.parse(manifestRaw);
    if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
      let changed = false;
      if ('managed_board' in manifest) {
        delete manifest.managed_board;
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
  | { id?: number; ok: true; result: T }
  | { id?: number; ok: false; error: string; code?: string; security?: { code: SecurityViolationCode; file: string; reason: string } };

type PooledBoardWorkerPayload = FinalizeBoardStagingInput | ScanBoardDirectoryInput;

interface PooledBoardWorkerRequest {
  id: number;
  payload: PooledBoardWorkerPayload;
}

const DEFAULT_MAX_BOARD_WORKERS = 2;
const DEFAULT_MAX_BOARD_WORKER_QUEUE = 32;
const DEFAULT_BOARD_WORKER_IDLE_TTL_MS = 30_000;
const DEFAULT_BOARD_WORKER_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_MAX_BOARD_WORKER_REUSES = 32;

let configuredBoardMaxWorkers = DEFAULT_MAX_BOARD_WORKERS;
let configuredBoardMaxQueue = DEFAULT_MAX_BOARD_WORKER_QUEUE;
let configuredBoardIdleTtlMs = DEFAULT_BOARD_WORKER_IDLE_TTL_MS;
let configuredBoardTimeoutMs = DEFAULT_BOARD_WORKER_TIMEOUT_MS;
let configuredBoardMaxReuses = DEFAULT_MAX_BOARD_WORKER_REUSES;

interface BoardWorkerSlot {
  worker: Worker;
  busy: boolean;
  uses: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  broken: boolean;
  terminated: boolean;
}

interface BoardWorkerJob {
  id: number;
  payload: PooledBoardWorkerPayload;
  timeoutMs: number;
  resolve: (result: any) => void;
  reject: (err: Error) => void;
}

/**
 * Bounded pool of board redaction/security-scan workers with strict concurrency ceiling,
 * bounded wait queue, per-job watchdog timeout, idle eviction, reuse recycling, and explicit
 * `await worker.terminate()` so worker threads and transient buffers never linger in memory.
 */
class BoardRedactionWorkerPool {
  private readonly maxWorkers: number;
  private readonly maxQueueSize: number;
  private readonly idleTtlMs: number;
  private readonly maxReuses: number;
  private readonly slots = new Set<BoardWorkerSlot>();
  private readonly queue: BoardWorkerJob[] = [];
  private nextId = 1;
  private closed = false;
  private spawnedTotal = 0;
  private terminatedTotal = 0;
  private rejectedOverflow = 0;

  constructor(
    maxWorkers = DEFAULT_MAX_BOARD_WORKERS,
    maxQueueSize = DEFAULT_MAX_BOARD_WORKER_QUEUE,
    idleTtlMs = DEFAULT_BOARD_WORKER_IDLE_TTL_MS,
    maxReuses = DEFAULT_MAX_BOARD_WORKER_REUSES,
  ) {
    this.maxWorkers = Math.max(1, maxWorkers);
    this.maxQueueSize = Math.max(1, maxQueueSize);
    this.idleTtlMs = Math.max(10, idleTtlMs);
    this.maxReuses = Math.max(1, maxReuses);
  }

  private clearIdleTimer(slot: BoardWorkerSlot): void {
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
  }

  private createSlot(): BoardWorkerSlot {
    const worker = new Worker(new URL('./redaction-worker.js', import.meta.url), {
      workerData: { pooled: true },
    });
    const slot: BoardWorkerSlot = {
      worker,
      busy: false,
      uses: 0,
      idleTimer: null,
      broken: false,
      terminated: false,
    };
    this.spawnedTotal++;
    this.slots.add(slot);

    worker.on('error', () => {
      slot.broken = true;
      if (!slot.busy) void this.destroySlot(slot);
    });
    worker.on('exit', () => {
      slot.broken = true;
      slot.terminated = true;
      this.clearIdleTimer(slot);
      this.slots.delete(slot);
      if (!slot.busy && !this.closed) this.drainQueue();
    });

    worker.unref();
    return slot;
  }

  private armIdleTimer(slot: BoardWorkerSlot): void {
    this.clearIdleTimer(slot);
    if (slot.busy || slot.broken || slot.terminated || !this.slots.has(slot)) return;
    slot.worker.unref();
    slot.idleTimer = setTimeout(() => {
      slot.idleTimer = null;
      if (!slot.busy && this.slots.has(slot)) {
        void this.destroySlot(slot);
      }
    }, this.idleTtlMs);
    slot.idleTimer.unref?.();
  }

  private async destroySlot(slot: BoardWorkerSlot): Promise<void> {
    this.clearIdleTimer(slot);
    this.slots.delete(slot);
    slot.busy = false;
    slot.broken = true;
    if (!slot.terminated) {
      slot.terminated = true;
      this.terminatedTotal++;
      await slot.worker.terminate().catch(() => {});
    }
    if (!this.closed) this.drainQueue();
  }

  private runJobOnSlot(slot: BoardWorkerSlot, job: BoardWorkerJob): void {
    this.clearIdleTimer(slot);
    slot.busy = true;
    slot.uses++;
    slot.worker.ref();

    const worker = slot.worker;
    let settled = false;
    let healthy = false;

    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
      const shouldDestroy = !healthy || slot.broken || slot.terminated || this.closed || slot.uses >= this.maxReuses;
      if (shouldDestroy) {
        void this.destroySlot(slot).finally(cb);
      } else {
        slot.busy = false;
        cb();
        if (this.queue.length > 0) {
          this.drainQueue();
        } else {
          this.armIdleTimer(slot);
        }
      }
    };

    const timer = setTimeout(() => {
      slot.broken = true;
      const err = Object.assign(new Error(`board redaction worker timed out after ${job.timeoutMs} ms`), { code: 'board_worker_timeout' });
      finish(() => job.reject(err));
    }, job.timeoutMs);
    timer.unref?.();

    const onMessage = (message: WorkerResponse<any>) => {
      if (message.id !== undefined && message.id !== job.id) return;
      healthy = true;
      if (message.ok) {
        finish(() => job.resolve(message.result));
      } else if (message.security) {
        finish(() => job.reject(new BoardStagingSecurityError(message.security!.code, message.security!.file, message.security!.reason)));
      } else {
        const err = new Error(message.error || 'board_redaction_failed');
        if (message.code) (err as any).code = message.code;
        finish(() => job.reject(err));
      }
    };

    const onError = (error: Error) => {
      slot.broken = true;
      finish(() => job.reject(error));
    };

    const onExit = (code: number) => {
      slot.broken = true;
      slot.terminated = true;
      const label = 'mode' in job.payload && job.payload.mode === 'scan_directory' ? 'board scan worker' : 'board redaction worker';
      finish(() => job.reject(new Error(`${label} exited with code ${code}`)));
    };

    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);
    try {
      worker.postMessage({ id: job.id, payload: job.payload } satisfies PooledBoardWorkerRequest);
    } catch (error) {
      slot.broken = true;
      finish(() => job.reject(error instanceof Error ? error : new Error(String(error))));
    }
  }

  private drainQueue(): void {
    if (this.closed) return;
    while (this.queue.length > 0) {
      let free: BoardWorkerSlot | null = null;
      for (const slot of this.slots) {
        if (!slot.busy && !slot.broken && !slot.terminated) {
          free = slot;
          break;
        }
      }
      if (!free && this.slots.size < this.maxWorkers) {
        free = this.createSlot();
      }
      if (!free) return;
      const job = this.queue.shift()!;
      this.runJobOnSlot(free, job);
    }
  }

  submit<T>(payload: PooledBoardWorkerPayload, timeoutMs = configuredBoardTimeoutMs): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('Board redaction worker pool is closed'));
    }
    let hasFreeSlot = false;
    for (const slot of this.slots) {
      if (!slot.busy && !slot.broken && !slot.terminated) {
        hasFreeSlot = true;
        break;
      }
    }
    const canSpawn = this.slots.size < this.maxWorkers;
    if (!hasFreeSlot && !canSpawn && this.queue.length >= this.maxQueueSize) {
      this.rejectedOverflow++;
      return Promise.reject(Object.assign(new Error(`Board redaction worker queue limit exceeded (${this.maxQueueSize})`), { code: 'board_worker_queue_full' }));
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ id: this.nextId++, payload, timeoutMs, resolve, reject });
      this.drainQueue();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    while (this.queue.length > 0) {
      this.queue.shift()!.reject(new Error('Board redaction worker pool closed'));
    }
    const terminations: Array<Promise<void>> = [];
    for (const slot of [...this.slots]) {
      terminations.push(this.destroySlot(slot));
    }
    await Promise.allSettled(terminations);
  }

  stats() {
    let busy = 0;
    for (const slot of this.slots) if (slot.busy) busy++;
    return {
      workers: this.slots.size,
      busy,
      queued: this.queue.length,
      maxWorkers: this.maxWorkers,
      maxQueueSize: this.maxQueueSize,
      spawnedTotal: this.spawnedTotal,
      terminatedTotal: this.terminatedTotal,
      rejectedOverflow: this.rejectedOverflow,
    };
  }
}

let sharedBoardWorkerPool: BoardRedactionWorkerPool | null = null;

function getSharedBoardWorkerPool(): BoardRedactionWorkerPool {
  if (!sharedBoardWorkerPool) {
    sharedBoardWorkerPool = new BoardRedactionWorkerPool(
      configuredBoardMaxWorkers,
      configuredBoardMaxQueue,
      configuredBoardIdleTtlMs,
      configuredBoardMaxReuses,
    );
  }
  return sharedBoardWorkerPool;
}

/** Terminates pooled public-board redaction/scan workers cleanly (graceful shutdown & test teardown). */
export async function closeBoardRedactionWorkers(): Promise<void> {
  if (!sharedBoardWorkerPool) return;
  const pool = sharedBoardWorkerPool;
  sharedBoardWorkerPool = null;
  await pool.close();
}

/** Allows tests to configure public-board worker pool concurrency, queue, idle TTL, timeout, and reuse caps. */
export async function configureBoardRedactionWorkerPoolForTest(
  overrides: { maxWorkers?: number; maxQueueSize?: number; idleTtlMs?: number; timeoutMs?: number; maxReuses?: number } | null,
): Promise<void> {
  await closeBoardRedactionWorkers();
  configuredBoardMaxWorkers = overrides?.maxWorkers !== undefined ? Math.max(1, Math.floor(overrides.maxWorkers)) : DEFAULT_MAX_BOARD_WORKERS;
  configuredBoardMaxQueue = overrides?.maxQueueSize !== undefined ? Math.max(1, Math.floor(overrides.maxQueueSize)) : DEFAULT_MAX_BOARD_WORKER_QUEUE;
  configuredBoardIdleTtlMs = overrides?.idleTtlMs !== undefined ? Math.max(10, Math.floor(overrides.idleTtlMs)) : DEFAULT_BOARD_WORKER_IDLE_TTL_MS;
  configuredBoardTimeoutMs = overrides?.timeoutMs !== undefined ? Math.max(50, Math.floor(overrides.timeoutMs)) : DEFAULT_BOARD_WORKER_TIMEOUT_MS;
  configuredBoardMaxReuses = overrides?.maxReuses !== undefined ? Math.max(1, Math.floor(overrides.maxReuses)) : DEFAULT_MAX_BOARD_WORKER_REUSES;
}

/** O(1) runtime snapshot of the public-board redaction worker pool for runtime health gauges and tests. */
export function getBoardRedactionWorkerPoolStats() {
  return sharedBoardWorkerPool?.stats() ?? {
    workers: 0,
    busy: 0,
    queued: 0,
    maxWorkers: configuredBoardMaxWorkers,
    maxQueueSize: configuredBoardMaxQueue,
    spawnedTotal: 0,
    terminatedTotal: 0,
    rejectedOverflow: 0,
  };
}

/** Diagnostic snapshot of the public-board worker pool, for tests. */
export function getBoardRedactionWorkerPoolStatsForTest() {
  return getBoardRedactionWorkerPoolStats();
}

export function runFinalizeBoardStagingWorker(input: FinalizeBoardStagingInput): Promise<FinalizeBoardStagingResult> {
  return getSharedBoardWorkerPool().submit<FinalizeBoardStagingResult>(input);
}

export function runScanBoardDirectoryWorker(input: Omit<ScanBoardDirectoryInput, 'mode'>): Promise<ScanBoardDirectoryResult> {
  const payload: ScanBoardDirectoryInput = { mode: 'scan_directory', ...input };
  return getSharedBoardWorkerPool().submit<ScanBoardDirectoryResult>(payload);
}

if (!isMainThread && parentPort && workerData && typeof workerData === 'object') {
  const sendError = (error: unknown, id?: number) => {
    const prefix = id !== undefined ? { id } : {};
    if (error instanceof BoardStagingSecurityError) {
      parentPort!.postMessage({
        ...prefix,
        ok: false,
        error: error.message,
        security: { code: error.code, file: error.file, reason: error.reason },
      });
    } else {
      parentPort!.postMessage({
        ...prefix,
        ok: false,
        error: error instanceof Error ? error.message : 'board_redaction_failed',
        ...(typeof (error as any)?.code === 'string' ? { code: (error as any).code } : {}),
      });
    }
  };

  const executePayload = async (payload: PooledBoardWorkerPayload, id?: number) => {
    try {
      const result = 'mode' in payload && payload.mode === 'scan_directory'
        ? await scanBoardDirectoryFailClosed(payload)
        : await finalizeBoardStaging(payload as FinalizeBoardStagingInput);
      parentPort!.postMessage({ ...(id !== undefined ? { id } : {}), ok: true, result });
    } catch (error) {
      sendError(error, id);
    }
  };

  if ((workerData as any).pooled === true) {
    parentPort.on('message', (req: PooledBoardWorkerRequest) => {
      if (!req || typeof req !== 'object' || !req.payload) return;
      void executePayload(req.payload, req.id);
    });
  } else if ((workerData as any).mode === 'scan_directory') {
    void executePayload(workerData as ScanBoardDirectoryInput);
  } else if ('stagingDir' in workerData) {
    void executePayload(workerData as FinalizeBoardStagingInput);
  }
}
