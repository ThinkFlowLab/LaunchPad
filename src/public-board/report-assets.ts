import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Store } from '../storage/database.js';
import { configuredRedactor } from '../core/redaction.js';
import { fail, fields, object, randomId } from '../core/security.js';
import { detectHostedMediaFormat, isVideoFormat } from '../github/media-format.js';
import { scanPublicBoardBuffer } from './security-scan.js';

export const BOARD_REPORT_ASSET_LIMITS = {
  max_file_bytes: 5 * 1024 * 1024, // 5 MiB per bitmap image
  max_total_bytes: 100 * 1024 * 1024, // 100 MiB per repository
  max_files: 1000,
} as const;

export const BOARD_REPORT_ASSET_NAME_RE = /^([0-9a-f]{64})\.(png|jpg|gif|webp)$/;

const ASSET_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

export interface SavedBoardReportAsset {
  asset_path: string;
  url: string;
  sha256: string;
  ext: 'png' | 'jpg' | 'gif' | 'webp';
  mime: string;
  bytes: number;
  deduplicated: boolean;
}

const repoAssetLocks = new Map<string, Promise<unknown>>();

function withRepoAssetLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoAssetLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tail = next.finally(() => {
    if (repoAssetLocks.get(key) === tail) repoAssetLocks.delete(key);
  });
  repoAssetLocks.set(key, tail);
  return next;
}

export function boardReportAssetsDir(boardDirectory: string, repositoryId: string): string {
  const cleanId = String(repositoryId || '').trim();
  if (!cleanId || cleanId.includes('/') || cleanId.includes('\\') || cleanId === '.' || cleanId === '..') {
    return fail(400, 'invalid_repository_id');
  }
  return resolve(boardDirectory, 'report-assets', cleanId);
}

function collectRedactorValues(store: Store, repositoryId: string): string[] {
  const values = new Set<string>();
  for (const v of configuredRedactor(store).values) values.add(v);
  for (const v of configuredRedactor(store, repositoryId).values) values.add(v);
  return [...values];
}

function decodeBase64Payload(raw: unknown): Buffer {
  if (typeof raw !== 'string') return fail(400, 'invalid_board_report_asset', 'content_base64');
  let cleaned = raw.trim();
  // Strip optional data URI prefix (`data:image/png;base64,...`) while still enforcing strict magic-byte check below.
  const dataUri = /^data:image\/[a-z0-9.+-]+;base64,([\s\S]+)$/i.exec(cleaned);
  if (dataUri) cleaned = dataUri[1]!.trim();
  const compact = cleaned.replace(/\s+/g, '');
  if (!compact || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    return fail(400, 'invalid_board_report_asset', 'content_base64');
  }
  const estimatedBytes = Math.floor((compact.length * 3) / 4) - (compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0);
  if (estimatedBytes <= 0 || estimatedBytes > BOARD_REPORT_ASSET_LIMITS.max_file_bytes) {
    return fail(400, 'board_report_asset_too_large', 'content_base64', {
      bytes: estimatedBytes,
      limit: BOARD_REPORT_ASSET_LIMITS.max_file_bytes,
    });
  }
  const bytes = Buffer.from(compact, 'base64');
  if (bytes.length <= 0 || bytes.length > BOARD_REPORT_ASSET_LIMITS.max_file_bytes) {
    return fail(400, 'board_report_asset_too_large', 'content_base64', {
      bytes: bytes.length,
      limit: BOARD_REPORT_ASSET_LIMITS.max_file_bytes,
    });
  }
  return bytes;
}

/**
 * Validates and persists an uploaded bitmap image (`png` | `jpg` | `webp` | `gif` only — strictly rejects SVG,
 * video, and unknown formats via magic-byte inspection) under `<boardDirectory>/report-assets/<repoId>/<sha256>.<ext>`.
 * Runs fail-closed credential scanning before writing to disk.
 */
export async function saveBoardReportAsset(
  store: Store,
  boardDirectory: string,
  repositoryId: string,
  rawInput: unknown,
  actorId: string,
): Promise<SavedBoardReportAsset> {
  const input = object(rawInput);
  fields(input, ['content_base64', 'filename']);
  const bytes = decodeBase64Payload(input.content_base64);
  const rawName = typeof input.filename === 'string' && input.filename.trim()
    ? input.filename.trim().slice(0, 120)
    : 'upload';

  const detected = detectHostedMediaFormat(bytes);
  if (!detected || isVideoFormat(detected)) {
    return fail(400, 'unsupported_board_report_asset_type', 'content_base64', {
      allowed: ['png', 'jpg', 'webp', 'gif'],
    });
  }
  const ext = detected as 'png' | 'jpg' | 'gif' | 'webp';
  const mime = ASSET_MIME_BY_EXT[ext]!;

  const redactorValues = collectRedactorValues(store, repositoryId);
  const violation = scanPublicBoardBuffer(bytes, rawName, redactorValues);
  if (violation) {
    return fail(400, 'board_report_secret_blocked', 'content_base64', {
      reason: violation.reason,
      violation_code: violation.code,
    });
  }

  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const fileName = `${sha256}.${ext}`;
  const dir = boardReportAssetsDir(boardDirectory, repositoryId);
  const targetPath = join(dir, fileName);

  const deduplicated = await withRepoAssetLock(`${boardDirectory}\0${repositoryId}`, async () => {
    await mkdir(dir, { recursive: true });
    const existing = await stat(targetPath).catch(() => null);
    if (existing?.isFile()) {
      return true;
    }

    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    let fileCount = 0;
    let totalBytes = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !BOARD_REPORT_ASSET_NAME_RE.test(entry.name)) continue;
      fileCount++;
      const info = await stat(join(dir, entry.name)).catch(() => null);
      if (info?.isFile()) totalBytes += info.size;
    }
    if (fileCount >= BOARD_REPORT_ASSET_LIMITS.max_files) {
      return fail(400, 'board_report_asset_quota_exceeded', undefined, {
        files: fileCount,
        limit: BOARD_REPORT_ASSET_LIMITS.max_files,
      });
    }
    if (totalBytes + bytes.length > BOARD_REPORT_ASSET_LIMITS.max_total_bytes) {
      return fail(400, 'board_report_asset_quota_exceeded', undefined, {
        bytes: totalBytes + bytes.length,
        limit: BOARD_REPORT_ASSET_LIMITS.max_total_bytes,
      });
    }

    const tmpPath = join(dir, `.tmp-${randomId().slice(0, 12)}-${fileName}`);
    try {
      await writeFile(tmpPath, bytes, { mode: 0o644 });
      await rename(tmpPath, targetPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
    return false;
  });

  store.audit(actorId, 'repository.board.report_asset_uploaded', `${repositoryId}/${fileName}`, repositoryId);
  const asset_path = `data/report-assets/${fileName}`;
  return {
    asset_path,
    url: `./${asset_path}`,
    sha256,
    ext,
    mime,
    bytes: bytes.length,
    deduplicated,
  };
}

/**
 * Safely reads a content-addressed report bitmap image via `O_NOFOLLOW`, verifying filename format,
 * size bounds, magic bytes, and fail-closed redaction scanning against live registered secrets.
 */
export async function readBoardReportAsset(
  boardDirectory: string,
  repositoryId: string,
  fileName: string,
  redactorValues: readonly string[] = [],
): Promise<{ bytes: Buffer; mime: string; etag: string } | null> {
  const match = BOARD_REPORT_ASSET_NAME_RE.exec(fileName);
  if (!match) return null;
  const sha256 = match[1]!;
  const ext = match[2]!;
  const mime = ASSET_MIME_BY_EXT[ext];
  if (!mime) return null;

  const targetPath = join(boardReportAssetsDir(boardDirectory, repositoryId), fileName);
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    fh = await open(targetPath, flags);
    const info = await fh.stat();
    if (!info.isFile() || info.size <= 0 || info.size > BOARD_REPORT_ASSET_LIMITS.max_file_bytes) return null;
    const bytes = await fh.readFile();
    if (bytes.length <= 0 || bytes.length > BOARD_REPORT_ASSET_LIMITS.max_file_bytes) return null;
    const detected = detectHostedMediaFormat(bytes);
    if (detected !== ext) return null;
    if (scanPublicBoardBuffer(bytes, `data/report-assets/${fileName}`, redactorValues)) return null;
    return { bytes, mime, etag: `"${sha256}"` };
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

export async function removeProjectReportAssets(boardDirectory: string, repositoryId: string): Promise<void> {
  try {
    await rm(boardReportAssetsDir(boardDirectory, repositoryId), { recursive: true, force: true });
  } catch { /* ignore */ }
}
