import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fail, randomId } from '../core/security.js';
import { ALLOWED_APP_OUTPUT_EXTENSIONS, scanPublicBoardBuffer } from './security-scan.js';
import { RESERVED_SLUGS } from './extensions.js';

export const BOARD_WIDGET_ARCHIVE_LIMITS = {
  max_period_bytes: 20 * 1024 * 1024, // 20 MiB total across all archived widgets for one period
  max_repo_bytes: 200 * 1024 * 1024, // 200 MiB cumulative CAS blob quota per repository
  max_period_files: 500,
  max_single_file_bytes: 10 * 1024 * 1024,
} as const;

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PERIOD_KEY_RE = /^(?:[0-9]{4}-W(?:0[1-9]|[1-4][0-9]|5[0-3])|[A-Za-z0-9][A-Za-z0-9._-]{1,23})$/;

export type BoardWidgetArchiveStatus = 'archived' | 'skipped_too_large' | 'skipped_not_found' | 'skipped_security';

export interface BoardArchivedWidgetRecord {
  id: string;
  slug: string;
  tab_title: string;
  title: string;
  entry: string;
  placement: 'section' | 'replace_scheduled_ci';
  height?: number;
  routing_mode: 'static' | 'spa';
  archive_base_path: string | null;
  file_count: number;
  total_bytes: number;
  status: BoardWidgetArchiveStatus;
  reason?: string;
}

export interface WidgetArchiveRequestItem {
  id: string;
  slug: string;
  tab_title: string;
  title: string;
  entry: string;
  placement: 'section' | 'replace_scheduled_ci';
  height?: number;
  routing_mode: 'static' | 'spa';
}

export function boardWidgetArchivesRepoRoot(boardDirectory: string, repositoryId: string): string {
  const cleanId = String(repositoryId || '').trim();
  if (!cleanId || cleanId.includes('/') || cleanId.includes('\\') || cleanId === '.' || cleanId === '..') {
    return fail(400, 'invalid_repository_id');
  }
  return resolve(boardDirectory, 'report-archives', cleanId);
}

export function boardWidgetArchiveAppDir(
  boardDirectory: string,
  repositoryId: string,
  periodKey: string,
  slug: string,
): string | null {
  const cleanPeriod = String(periodKey || '').trim();
  const cleanSlug = String(slug || '').trim().toLowerCase();
  if (!PERIOD_KEY_RE.test(cleanPeriod) || cleanPeriod === 'roadmap' || cleanPeriod === '.' || cleanPeriod === '..') {
    return null;
  }
  if (!SLUG_RE.test(cleanSlug) || RESERVED_SLUGS.has(cleanSlug)) return null;
  return join(boardWidgetArchivesRepoRoot(boardDirectory, repositoryId), cleanPeriod, 'apps', cleanSlug);
}

async function ensureCasBlob(casDir: string, bytes: Buffer): Promise<{ sha256: string; casPath: string }> {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const casPath = join(casDir, sha256);
  const existing = await stat(casPath).catch(() => null);
  if (existing?.isFile()) return { sha256, casPath };
  await mkdir(casDir, { recursive: true });
  const tmpPath = join(casDir, `.tmp-${randomId().slice(0, 12)}-${sha256}`);
  try {
    await writeFile(tmpPath, bytes, { mode: 0o444 });
    try {
      await rename(tmpPath, casPath);
    } catch (renameErr) {
      await unlink(tmpPath).catch(() => {});
      const raced = await stat(casPath).catch(() => null);
      if (!raced?.isFile()) throw renameErr;
    }
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  return { sha256, casPath };
}

async function linkOrCopyFromCas(casPath: string, destPath: string): Promise<void> {
  await mkdir(dirname(destPath), { recursive: true });
  try {
    await link(casPath, destPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') {
      await unlink(destPath).catch(() => {});
      try {
        await link(casPath, destPath);
        return;
      } catch {
        // Fallback below
      }
    }
    await copyFile(casPath, destPath);
  }
}

interface CollectedWidgetFile {
  relPath: string;
  bytes: Buffer;
}

type WalkResult =
  | { ok: true; files: CollectedWidgetFile[]; totalBytes: number }
  | { ok: false; status: Exclude<BoardWidgetArchiveStatus, 'archived'>; reason: string };

async function walkAndValidateWidgetDir(
  sourceDir: string,
  slug: string,
  redactorValues: readonly string[],
  budget: { remainingBytes: number; remainingFiles: number },
): Promise<WalkResult> {
  const rootInfo = await lstat(sourceDir).catch(() => null);
  if (!rootInfo || !rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    return { ok: false, status: 'skipped_not_found', reason: 'artifact_dir_missing' };
  }

  const collected: CollectedWidgetFile[] = [];
  let totalBytes = 0;

  const visit = async (absDir: string, relPrefix: string): Promise<WalkResult | null> => {
    const entries = await readdir(absDir, { withFileTypes: true }).catch(() => null);
    if (!entries) return { ok: false, status: 'skipped_not_found', reason: 'readdir_failed' };
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (!entry.name || entry.name === '.' || entry.name === '..' || entry.name.startsWith('.')) {
        continue;
      }
      const absPath = join(absDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const info = await lstat(absPath).catch(() => null);
      if (!info) continue;
      if (info.isSymbolicLink()) {
        return { ok: false, status: 'skipped_security', reason: 'symlink_blocked' };
      }
      if (info.isDirectory()) {
        const subErr = await visit(absPath, relPath);
        if (subErr) return subErr;
        continue;
      }
      if (!info.isFile()) continue;

      const ext = extname(entry.name).toLowerCase();
      if (!ALLOWED_APP_OUTPUT_EXTENSIONS.has(ext)) {
        return { ok: false, status: 'skipped_security', reason: `disallowed_extension:${ext || 'none'}` };
      }
      if (collected.length + 1 > budget.remainingFiles) {
        return { ok: false, status: 'skipped_too_large', reason: 'file_count_limit_exceeded' };
      }
      if (info.size > BOARD_WIDGET_ARCHIVE_LIMITS.max_single_file_bytes || totalBytes + info.size > budget.remainingBytes) {
        return { ok: false, status: 'skipped_too_large', reason: 'byte_quota_exceeded' };
      }

      let fh: Awaited<ReturnType<typeof open>> | null = null;
      let bytes: Buffer;
      try {
        const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
        fh = await open(absPath, flags);
        const fstat = await fh.stat();
        if (!fstat.isFile()) continue;
        if (fstat.size > BOARD_WIDGET_ARCHIVE_LIMITS.max_single_file_bytes || totalBytes + fstat.size > budget.remainingBytes) {
          return { ok: false, status: 'skipped_too_large', reason: 'byte_quota_exceeded' };
        }
        bytes = await fh.readFile();
      } catch {
        return { ok: false, status: 'skipped_not_found', reason: 'read_failed' };
      } finally {
        await fh?.close().catch(() => {});
      }

      if (totalBytes + bytes.length > budget.remainingBytes) {
        return { ok: false, status: 'skipped_too_large', reason: 'byte_quota_exceeded' };
      }
      const violation = scanPublicBoardBuffer(bytes, `report-archives/apps/${slug}/${relPath}`, redactorValues);
      if (violation) {
        return { ok: false, status: 'skipped_security', reason: violation.reason };
      }
      totalBytes += bytes.length;
      collected.push({ relPath, bytes });
    }
    return null;
  };

  const err = await visit(sourceDir, '');
  if (err) return err;
  if (!collected.some(f => f.relPath === 'index.html')) {
    return { ok: false, status: 'skipped_not_found', reason: 'index_html_missing' };
  }
  return { ok: true, files: collected, totalBytes };
}

async function measureCasTotalBytes(casDir: string): Promise<number> {
  const entries = await readdir(casDir, { withFileTypes: true }).catch(() => []);
  let total = 0;
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue;
    const info = await stat(join(casDir, entry.name)).catch(() => null);
    if (info?.isFile()) total += info.size;
  }
  return total;
}

export interface StagedWidgetArchive {
  slug: string;
  stageDir: string;
  destDir: string;
}

export interface StageMountedWidgetsResult {
  records: BoardArchivedWidgetRecord[];
  staged: StagedWidgetArchive[];
}

/**
 * Stages all mounted custom static widgets for `periodKey` into private `.stage-*` directories
 * backed by a repository-local content-addressed `.cas/<sha256>` hardlink store so unchanging
 * HTML/JS/CSS assets occupy zero duplicate disk space across weeks.
 *
 * Immutability is strictly database-driven: only slugs present in `existingArchivedRecords` with
 * `status === 'archived'` are preserved untouched. Uncommitted/staged directories are never
 * published to the live archive path until `publishStagedWidgetArchives` runs for a winning DB seal.
 */
export async function stageMountedWidgetsForPeriod(options: {
  boardDirectory: string;
  repositoryId: string;
  periodKey: string;
  activePath: string | null | undefined;
  widgets: readonly WidgetArchiveRequestItem[];
  redactorValues: readonly string[];
  existingArchivedRecords?: readonly BoardArchivedWidgetRecord[];
}): Promise<StageMountedWidgetsResult> {
  const { boardDirectory, repositoryId, periodKey, activePath, widgets, redactorValues, existingArchivedRecords } = options;
  if (!widgets.length) return { records: [], staged: [] };

  const repoRoot = boardWidgetArchivesRepoRoot(boardDirectory, repositoryId);
  const casDir = join(repoRoot, '.cas');
  let repoCasBytes = await measureCasTotalBytes(casDir);
  const budget: { remainingBytes: number; remainingFiles: number } = {
    remainingBytes: BOARD_WIDGET_ARCHIVE_LIMITS.max_period_bytes,
    remainingFiles: BOARD_WIDGET_ARCHIVE_LIMITS.max_period_files,
  };

  const existingArchivedBySlug = new Map<string, BoardArchivedWidgetRecord>();
  for (const rec of existingArchivedRecords ?? []) {
    if (!rec || rec.status !== 'archived') continue;
    const slug = String(rec.slug || '').trim().toLowerCase();
    if (!slug || existingArchivedBySlug.has(slug)) continue;
    existingArchivedBySlug.set(slug, rec);
    budget.remainingBytes = Math.max(0, budget.remainingBytes - Math.max(0, Number(rec.total_bytes || 0)));
    budget.remainingFiles = Math.max(0, budget.remainingFiles - Math.max(0, Number(rec.file_count || 0)));
  }

  const seenSlug = new Map<string, BoardArchivedWidgetRecord>();
  const results: BoardArchivedWidgetRecord[] = [];
  const staged: StagedWidgetArchive[] = [];

  for (const w of widgets) {
    const cleanSlug = String(w.slug || '').trim().toLowerCase();
    const prevSameSlug = seenSlug.get(cleanSlug);
    if (prevSameSlug) {
      results.push({
        ...prevSameSlug,
        id: w.id,
        title: w.title,
        entry: w.entry,
        placement: w.placement,
        ...(w.height !== undefined ? { height: w.height } : {}),
      });
      continue;
    }

    const baseMeta = {
      id: w.id,
      slug: cleanSlug,
      tab_title: w.tab_title || cleanSlug,
      title: w.title || w.tab_title || cleanSlug,
      entry: w.entry || '',
      placement: w.placement,
      ...(w.height !== undefined ? { height: w.height } : {}),
      routing_mode: w.routing_mode,
    };

    const alreadyArchived = existingArchivedBySlug.get(cleanSlug);
    if (alreadyArchived) {
      const preserved: BoardArchivedWidgetRecord = {
        ...alreadyArchived,
        id: w.id,
        title: w.title || alreadyArchived.title,
        entry: w.entry || alreadyArchived.entry,
        placement: w.placement,
        ...(w.height !== undefined ? { height: w.height } : {}),
      };
      seenSlug.set(cleanSlug, preserved);
      results.push(preserved);
      continue;
    }

    const destDir = boardWidgetArchiveAppDir(boardDirectory, repositoryId, periodKey, cleanSlug);
    if (!destDir) {
      const rec: BoardArchivedWidgetRecord = {
        ...baseMeta,
        archive_base_path: null,
        file_count: 0,
        total_bytes: 0,
        status: 'skipped_not_found',
        reason: 'invalid_period_or_slug',
      };
      seenSlug.set(cleanSlug, rec);
      results.push(rec);
      continue;
    }

    if (!activePath) {
      const rec: BoardArchivedWidgetRecord = {
        ...baseMeta,
        archive_base_path: null,
        file_count: 0,
        total_bytes: 0,
        status: 'skipped_not_found',
        reason: 'active_snapshot_missing',
      };
      seenSlug.set(cleanSlug, rec);
      results.push(rec);
      continue;
    }

    const sourceDir = join(activePath, 'board/apps', cleanSlug);
    const walked = await walkAndValidateWidgetDir(sourceDir, cleanSlug, redactorValues, budget);
    if (!walked.ok) {
      const rec: BoardArchivedWidgetRecord = {
        ...baseMeta,
        archive_base_path: null,
        file_count: 0,
        total_bytes: 0,
        status: walked.status,
        reason: walked.reason,
      };
      seenSlug.set(cleanSlug, rec);
      results.push(rec);
      continue;
    }

    // Enforce per-repository CAS blob quota for newly added blobs only (deduped blobs are free).
    let addedCasBytes = 0;
    const seenHashesInWidget = new Set<string>();
    for (const file of walked.files) {
      const hash = createHash('sha256').update(file.bytes).digest('hex');
      if (seenHashesInWidget.has(hash)) continue;
      seenHashesInWidget.add(hash);
      const existsInCas = await stat(join(casDir, hash)).catch(() => null);
      if (!existsInCas?.isFile()) addedCasBytes += file.bytes.length;
    }
    if (repoCasBytes + addedCasBytes > BOARD_WIDGET_ARCHIVE_LIMITS.max_repo_bytes) {
      const rec: BoardArchivedWidgetRecord = {
        ...baseMeta,
        archive_base_path: null,
        file_count: 0,
        total_bytes: 0,
        status: 'skipped_too_large',
        reason: 'repo_archive_quota_exceeded',
      };
      seenSlug.set(cleanSlug, rec);
      results.push(rec);
      continue;
    }

    const parentDir = dirname(destDir);
    await mkdir(parentDir, { recursive: true });
    const stageDir = join(parentDir, `.stage-${cleanSlug}-${randomId().slice(0, 10)}`);
    try {
      await mkdir(stageDir, { recursive: true });
      for (const file of walked.files) {
        const { casPath } = await ensureCasBlob(casDir, file.bytes);
        await linkOrCopyFromCas(casPath, join(stageDir, ...file.relPath.split('/')));
      }
      repoCasBytes += addedCasBytes;
      staged.push({ slug: cleanSlug, stageDir, destDir });
    } catch (err) {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      const rec: BoardArchivedWidgetRecord = {
        ...baseMeta,
        archive_base_path: null,
        file_count: 0,
        total_bytes: 0,
        status: 'skipped_not_found',
        reason: err instanceof Error ? err.message.slice(0, 120) : 'archive_write_failed',
      };
      seenSlug.set(cleanSlug, rec);
      results.push(rec);
      continue;
    }

    budget.remainingBytes = Math.max(0, budget.remainingBytes - walked.totalBytes);
    budget.remainingFiles = Math.max(0, budget.remainingFiles - walked.files.length);

    const rec: BoardArchivedWidgetRecord = {
      ...baseMeta,
      archive_base_path: `./report-archives/${encodeURIComponent(periodKey)}/apps/${encodeURIComponent(cleanSlug)}/`,
      file_count: walked.files.length,
      total_bytes: walked.totalBytes,
      status: 'archived',
    };
    seenSlug.set(cleanSlug, rec);
    results.push(rec);
  }

  return { records: results, staged };
}

/**
 * Publishes staged widget directories to their final paths under the caller's DB lock.
 * Atomically replaces any unreferenced leftover directory at `destDir` (e.g. from a reopened
 * period whose old directory remained on disk).
 */
export async function publishStagedWidgetArchives(
  staged: readonly StagedWidgetArchive[] | null | undefined,
  allowedSlugs?: ReadonlySet<string>,
): Promise<void> {
  if (!staged?.length) return;
  for (const item of staged) {
    if (allowedSlugs && !allowedSlugs.has(item.slug)) {
      await rm(item.stageDir, { recursive: true, force: true }).catch(() => {});
      continue;
    }
    const parentDir = dirname(item.destDir);
    await mkdir(parentDir, { recursive: true });
    let backupDir: string | null = null;
    const existing = await lstat(item.destDir).catch(() => null);
    if (existing) {
      backupDir = join(parentDir, `.replace-${item.slug}-${randomId().slice(0, 8)}`);
      await rename(item.destDir, backupDir);
    }
    try {
      await rename(item.stageDir, item.destDir);
    } catch (err) {
      if (backupDir) {
        await rename(backupDir, item.destDir).catch(() => {});
      }
      throw err;
    }
    if (backupDir) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function cleanupStagedWidgetArchives(
  staged: readonly StagedWidgetArchive[] | null | undefined,
): Promise<void> {
  if (!staged?.length) return;
  for (const item of staged) {
    await rm(item.stageDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Convenience wrapper that stages and immediately publishes mounted widgets for a period.
 * Callers sealing inside a PostgreSQL transaction should use `stageMountedWidgetsForPeriod` +
 * `publishStagedWidgetArchives` directly so failed/raced transactions never publish stale files.
 */
export async function archiveMountedWidgetsForPeriod(options: {
  boardDirectory: string;
  repositoryId: string;
  periodKey: string;
  activePath: string | null | undefined;
  widgets: readonly WidgetArchiveRequestItem[];
  redactorValues: readonly string[];
  existingArchivedRecords?: readonly BoardArchivedWidgetRecord[];
}): Promise<BoardArchivedWidgetRecord[]> {
  const { records, staged } = await stageMountedWidgetsForPeriod(options);
  try {
    await publishStagedWidgetArchives(staged);
    return records;
  } finally {
    await cleanupStagedWidgetArchives(staged);
  }
}

/**
 * Resolves a request subpath inside an archived custom static widget directory using the exact
 * static/SPA fallback and extension allowlist rules used by live `/apps/<slug>/*`.
 */
export async function resolveArchivedWidgetFile(options: {
  boardDirectory: string;
  repositoryId: string;
  periodKey: string;
  slug: string;
  rawSubpath: string;
  routingMode: 'static' | 'spa';
}): Promise<
  | { kind: 'redirect_dir' }
  | { kind: 'file'; filePath: string; status: 200 | 404 }
  | { kind: 'not_found' }
> {
  const appRoot = boardWidgetArchiveAppDir(options.boardDirectory, options.repositoryId, options.periodKey, options.slug);
  if (!appRoot) return { kind: 'not_found' };
  const rootInfo = await lstat(appRoot).catch(() => null);
  if (!rootInfo || !rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return { kind: 'not_found' };

  const trailingSlash = options.rawSubpath.endsWith('/');
  const cleanSub = trailingSlash ? options.rawSubpath.slice(0, -1) : options.rawSubpath;
  const segments = cleanSub ? cleanSub.split('/') : [];
  if (segments.some(p => !p || p === '.' || p === '..' || p.startsWith('.'))) {
    return { kind: 'not_found' };
  }

  const isSafeRegularFile = async (target: string): Promise<boolean> => {
    const info = await lstat(target).catch(() => null);
    return Boolean(info && info.isFile() && !info.isSymbolicLink());
  };

  let walkDir = appRoot;
  let ancestorMissing = false;
  const dirCheckCount = trailingSlash ? segments.length : Math.max(0, segments.length - 1);
  for (let i = 0; i < dirCheckCount; i++) {
    walkDir = join(walkDir, segments[i]!);
    const dirInfo = await lstat(walkDir).catch(() => null);
    if (!dirInfo) {
      ancestorMissing = true;
      break;
    }
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      return { kind: 'not_found' };
    }
  }

  if (!ancestorMissing) {
    if (!cleanSub || trailingSlash) {
      const indexCandidate = join(appRoot, ...segments, 'index.html');
      if (await isSafeRegularFile(indexCandidate)) {
        return { kind: 'file', filePath: indexCandidate, status: 200 };
      }
    } else {
      const candidate = join(appRoot, ...segments);
      const info = await lstat(candidate).catch(() => null);
      if (info?.isSymbolicLink()) return { kind: 'not_found' };
      if (info?.isDirectory()) return { kind: 'redirect_dir' };
      if (info?.isFile()) {
        if (!ALLOWED_APP_OUTPUT_EXTENSIONS.has(extname(candidate).toLowerCase())) {
          return { kind: 'not_found' };
        }
        return { kind: 'file', filePath: candidate, status: 200 };
      }
    }
  }

  const lastSeg = segments.length ? segments[segments.length - 1]! : '';
  const hasFileExt = !trailingSlash && Boolean(extname(lastSeg));
  if (options.routingMode === 'spa' && !hasFileExt) {
    const rootIndex = join(appRoot, 'index.html');
    if (await isSafeRegularFile(rootIndex)) {
      return { kind: 'file', filePath: rootIndex, status: 200 };
    }
  } else if (options.routingMode === 'static') {
    const custom404 = join(appRoot, '404.html');
    if (await isSafeRegularFile(custom404)) {
      return { kind: 'file', filePath: custom404, status: 404 };
    }
  }
  return { kind: 'not_found' };
}

export async function removePeriodWidgetArchives(
  boardDirectory: string,
  repositoryId: string,
  periodKey: string,
): Promise<void> {
  const cleanPeriod = String(periodKey || '').trim();
  if (!PERIOD_KEY_RE.test(cleanPeriod) || cleanPeriod === 'roadmap' || cleanPeriod === '.' || cleanPeriod === '..') {
    return;
  }
  try {
    await rm(join(boardWidgetArchivesRepoRoot(boardDirectory, repositoryId), cleanPeriod), { recursive: true, force: true });
  } catch { /* ignore */ }
}

export async function removeProjectWidgetArchives(boardDirectory: string, repositoryId: string): Promise<void> {
  try {
    await rm(boardWidgetArchivesRepoRoot(boardDirectory, repositoryId), { recursive: true, force: true });
  } catch { /* ignore */ }
}
