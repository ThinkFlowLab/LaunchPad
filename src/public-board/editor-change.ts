import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, realpath, rename, rm, rmdir } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import type { Store } from '../storage/database.js';
import type { Actor } from '../app/auth.js';
import { authorize, type ActorContext } from '../identity/authorization.js';
import { configuredRedactor } from '../core/redaction.js';
import { fail, fields, object, randomId, type Json } from '../core/security.js';
import {
  assertBoardExtensionGithubReadSupported,
  getBoardExtensionDetail,
  getBoardExtensionRow,
  parseBoardExtensionRuntimeInput,
  parseBoardExtensionTriggersInput,
  projectExtensionRow,
  updateBoardExtension,
  validateBoardExtensionCommand,
  validateBoardExtensionOutputDir,
  validateBoardExtensionRoutingMode,
  validateBoardExtensionSlug,
  validateBoardExtensionSortOrder,
  validateBoardExtensionTitle,
  type BoardExtensionDetailView,
  type BoardExtensionDraftOverride,
  type BoardExtensionRunView,
  type BoardExtensionView,
} from './extensions.js';
import {
  BOARD_SCRIPTS_LIMITS,
  boardScriptsRevision,
  boardScriptsRoot,
  loadBoardScriptsForRun,
  type BoardScriptRunFile,
} from './scripts.js';
import { scanPublicBoardBuffer, validateBoardRelativePath } from './security-scan.js';
import { independentBoardOrigin, publishedRepositories } from './state.js';
import type { PublicBoards } from './service.js';

export interface BoardExtensionScriptChange {
  op: 'upsert' | 'delete';
  path: string;
  content?: string;
  encoding?: 'utf8' | 'base64';
  executable?: boolean;
}

export interface BoardExtensionPatchInput {
  title?: string;
  sort_order?: number;
  enabled?: boolean;
  command?: string;
  output_dir?: string | null;
  routing_mode?: 'static' | 'spa';
  triggers?: Record<string, unknown>;
  runtime?: Record<string, unknown>;
}

export interface BoardExtensionFileDiff {
  path: string;
  op: 'create' | 'update' | 'delete';
  before_bytes: number;
  after_bytes: number;
  executable: boolean;
  added_lines: number;
  removed_lines: number;
  unified_diff: string;
}

export interface BoardExtensionConfigFieldDiff {
  field: string;
  before: unknown;
  after: unknown;
}

export interface BoardExtensionDryRunSummary {
  executed: boolean;
  skipped_reason: string | null;
  status: string | null;
  preview_run_id: string | null;
  output_files: number;
  output_bytes: number;
  log_excerpt: string | null;
  error_code: string | null;
  error_message: string | null;
}

export interface BoardExtensionChangePreview {
  kind: 'board_extension_change';
  preview_id: string;
  project_id: string;
  slug: string;
  expected_revision: number;
  expected_scripts_revision: number;
  summary: string;
  file_diffs: BoardExtensionFileDiff[];
  extension_diff: BoardExtensionConfigFieldDiff[];
  script_changes: BoardExtensionScriptChange[] | null;
  extension_patch: BoardExtensionPatchInput | null;
  dry_run: BoardExtensionDryRunSummary;
}

interface CachedExtensionPreview {
  previewId: string;
  repositoryId: string;
  slug: string;
  expectedRevision: number;
  expectedScriptsRevision: number;
  summary: string;
  scriptChanges: BoardExtensionScriptChange[];
  extensionPatch: BoardExtensionPatchInput | null;
  principalId: string;
  createdAt: number;
  expiresAt: number;
}

const PREVIEW_TTL_MS = 30 * 60_000;
const MAX_CACHED_PREVIEWS = 300;
const MAX_SCRIPT_CHANGES = 20;
const MAX_INLINE_SCRIPT_CHANGES_BYTES = 16 * 1024;
const MAX_UNIFIED_DIFF_CHARS = 16_000;
const MAX_LCS_LINES = 600;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const TEMP_PREFIX = '.board-script-tmp-';

const cachedPreviews = new Map<string, CachedExtensionPreview>();
const applyLocks = new Map<string, Promise<unknown>>();

function withRepoApplyLock<T>(repositoryId: string, fn: () => Promise<T>): Promise<T> {
  const prev = applyLocks.get(repositoryId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(() => {}, () => {});
  applyLocks.set(repositoryId, tail);
  void tail.then(() => { if (applyLocks.get(repositoryId) === tail) applyLocks.delete(repositoryId); });
  return next;
}

function pruneCachedPreviews(nowMs = Date.now()): void {
  for (const [id, item] of cachedPreviews) {
    if (item.expiresAt <= nowMs) cachedPreviews.delete(id);
  }
  while (cachedPreviews.size > MAX_CACHED_PREVIEWS) {
    const oldest = cachedPreviews.keys().next().value;
    if (oldest === undefined) break;
    cachedPreviews.delete(oldest);
  }
}

export function clearBoardExtensionChangePreviews(): void {
  cachedPreviews.clear();
}

export function invalidateBoardExtensionPreviewsForRepo(repositoryId: string, slug?: string): void {
  for (const [id, item] of cachedPreviews) {
    if (item.repositoryId === repositoryId && (!slug || item.slug === slug)) {
      cachedPreviews.delete(id);
    }
  }
}

function collectRedactorValues(store: Store, repositoryId: string): string[] {
  const values = new Set<string>();
  for (const v of configuredRedactor(store).values) values.add(v);
  for (const v of configuredRedactor(store, repositoryId).values) values.add(v);
  return [...values];
}

function isCleanUtf8(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  const decoded = bytes.toString('utf8');
  return Buffer.from(decoded, 'utf8').equals(bytes);
}

function splitDiffLines(text: string | null): string[] {
  if (text === null || text === '') return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (normalized.endsWith('\n')) lines.pop();
  return lines;
}

/**
 * Pure line-based unified diff builder (zero external deps, bounded time/memory).
 */
export function buildUnifiedDiff(
  path: string,
  beforeText: string | null,
  afterText: string | null,
): { unified_diff: string; added_lines: number; removed_lines: number } {
  const beforeLines = splitDiffLines(beforeText);
  const afterLines = splitDiffLines(afterText);

  const headerA = beforeText === null ? '--- /dev/null' : `--- a/${path}`;
  const headerB = afterText === null ? '+++ /dev/null' : `+++ b/${path}`;

  if (beforeText === afterText) {
    return { unified_diff: `${headerA}\n${headerB}\n(no textual changes)`, added_lines: 0, removed_lines: 0 };
  }

  // Fallback for very large files to keep CPU & memory strictly bounded.
  if (beforeLines.length > MAX_LCS_LINES || afterLines.length > MAX_LCS_LINES) {
    const removed = beforeLines.length;
    const added = afterLines.length;
    const previewLines: string[] = [
      headerA,
      headerB,
      `@@ -1,${removed} +1,${added} @@`,
      ...beforeLines.slice(0, 20).map(l => `-${l}`),
      ...(removed > 20 ? [`-... (${removed - 20} more removed lines)`] : []),
      ...afterLines.slice(0, 40).map(l => `+${l}`),
      ...(added > 40 ? [`+... (${added - 40} more added lines)`] : []),
    ];
    let text = previewLines.join('\n');
    if (text.length > MAX_UNIFIED_DIFF_CHARS) text = `${text.slice(0, MAX_UNIFIED_DIFF_CHARS)}\n... [diff truncated]`;
    return { unified_diff: text, added_lines: added, removed_lines: removed };
  }

  // Trim shared prefix/suffix to shrink DP table.
  let start = 0;
  while (start < beforeLines.length && start < afterLines.length && beforeLines[start] === afterLines[start]) {
    start++;
  }
  let endA = beforeLines.length - 1;
  let endB = afterLines.length - 1;
  while (endA >= start && endB >= start && beforeLines[endA] === afterLines[endB]) {
    endA--;
    endB--;
  }

  const midA = beforeLines.slice(start, endA + 1);
  const midB = afterLines.slice(start, endB + 1);
  const n = midA.length;
  const m = midB.length;

  // Classic LCS DP over mid slice.
  const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = m - 1; j >= 0; j--) {
      if (midA[i] === midB[j]) row[j] = nextRow[j + 1]! + 1;
      else row[j] = nextRow[j]! >= row[j + 1]! ? nextRow[j]! : row[j + 1]!;
    }
  }

  type Op = { kind: ' ' | '+' | '-'; line: string };
  const ops: Op[] = [];
  for (let i = 0; i < start; i++) ops.push({ kind: ' ', line: beforeLines[i]! });
  let i = 0;
  let j = 0;
  let added = 0;
  let removed = 0;
  while (i < n && j < m) {
    if (midA[i] === midB[j]) {
      ops.push({ kind: ' ', line: midA[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ kind: '-', line: midA[i]! });
      removed++;
      i++;
    } else {
      ops.push({ kind: '+', line: midB[j]! });
      added++;
      j++;
    }
  }
  while (i < n) { ops.push({ kind: '-', line: midA[i]! }); removed++; i++; }
  while (j < m) { ops.push({ kind: '+', line: midB[j]! }); added++; j++; }
  for (let k = endA + 1; k < beforeLines.length; k++) ops.push({ kind: ' ', line: beforeLines[k]! });

  // Format unified hunks with 3 lines of context.
  const context = 3;
  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx]!.kind !== ' ') changedIndices.push(idx);
  }
  if (!changedIndices.length) {
    return { unified_diff: `${headerA}\n${headerB}\n(no textual changes)`, added_lines: 0, removed_lines: 0 };
  }

  const hunks: Array<{ from: number; to: number }> = [];
  for (const idx of changedIndices) {
    const lo = Math.max(0, idx - context);
    const hi = Math.min(ops.length - 1, idx + context);
    const last = hunks[hunks.length - 1];
    if (last && lo <= last.to + 1) last.to = Math.max(last.to, hi);
    else hunks.push({ from: lo, to: hi });
  }

  const out: string[] = [headerA, headerB];
  for (const hunk of hunks) {
    let oldStart = 1;
    let newStart = 1;
    for (let k = 0; k < hunk.from; k++) {
      if (ops[k]!.kind !== '+') oldStart++;
      if (ops[k]!.kind !== '-') newStart++;
    }
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let k = hunk.from; k <= hunk.to; k++) {
      const op = ops[k]!;
      if (op.kind !== '+') oldCount++;
      if (op.kind !== '-') newCount++;
      body.push(`${op.kind}${op.line}`);
    }
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...body);
  }

  let unified = out.join('\n');
  if (unified.length > MAX_UNIFIED_DIFF_CHARS) {
    unified = `${unified.slice(0, MAX_UNIFIED_DIFF_CHARS)}\n... [diff truncated]`;
  }
  return { unified_diff: unified, added_lines: added, removed_lines: removed };
}

interface ParsedScriptChange {
  op: 'upsert' | 'delete';
  path: string;
  bytes?: Buffer;
  encoding?: 'utf8' | 'base64';
  content?: string;
  executable?: boolean;
}

export function validateAndStageScriptChanges(
  existingFiles: readonly BoardScriptRunFile[],
  rawChanges: unknown,
  redactorValues: readonly string[],
): {
  parsedChanges: ParsedScriptChange[];
  mergedFiles: BoardScriptRunFile[];
  fileDiffs: BoardExtensionFileDiff[];
} {
  if (rawChanges === undefined || rawChanges === null) {
    return { parsedChanges: [], mergedFiles: [...existingFiles], fileDiffs: [] };
  }
  if (!Array.isArray(rawChanges) || rawChanges.length > MAX_SCRIPT_CHANGES) {
    return fail(400, 'invalid_script_changes', 'script_changes', { max: MAX_SCRIPT_CHANGES });
  }

  const fileMap = new Map<string, BoardScriptRunFile>();
  const lowerMap = new Map<string, string>();
  for (const f of existingFiles) {
    fileMap.set(f.path, { path: f.path, bytes: f.bytes, executable: f.executable });
    lowerMap.set(f.path.toLowerCase(), f.path);
  }

  const seenPaths = new Set<string>();
  const parsedChanges: ParsedScriptChange[] = [];
  const fileDiffs: BoardExtensionFileDiff[] = [];

  for (let i = 0; i < rawChanges.length; i++) {
    const item = object(rawChanges[i]);
    fields(item, ['op', 'path', 'content', 'encoding', 'executable']);
    const op = item.op === 'upsert' || item.op === 'delete'
      ? item.op
      : fail(400, 'invalid_script_change_op', `script_changes[${i}].op`);
    const checked = validateBoardRelativePath(item.path, {
      forbidHidden: false,
      maxLength: BOARD_SCRIPTS_LIMITS.max_path_length,
    });
    if (!checked.ok) {
      return fail(400, checked.code, `script_changes[${i}].path`, { reason: checked.reason });
    }
    const cleanPath = checked.path;
    const baseName = cleanPath.split('/').pop() || '';
    if (baseName.startsWith(TEMP_PREFIX)) {
      return fail(400, 'forbidden_extension_path', `script_changes[${i}].path`, {
        reason: 'reserved temporary filename prefix',
      });
    }
    const lower = cleanPath.toLowerCase();
    if (seenPaths.has(lower)) {
      return fail(400, 'duplicate_script_change_path', `script_changes[${i}].path`);
    }
    seenPaths.add(lower);

    const existingCaseMatch = lowerMap.get(lower);
    if (existingCaseMatch && existingCaseMatch !== cleanPath) {
      return fail(409, 'board_script_path_conflict', `script_changes[${i}].path`, {
        existing: existingCaseMatch,
      });
    }

    const beforeEntry = fileMap.get(cleanPath) ?? null;

    if (op === 'delete') {
      if (!beforeEntry) {
        return fail(404, 'board_script_not_found', `script_changes[${i}].path`);
      }
      fileMap.delete(cleanPath);
      lowerMap.delete(lower);
      parsedChanges.push({ op: 'delete', path: cleanPath });
      const beforeText = isCleanUtf8(beforeEntry.bytes) ? beforeEntry.bytes.toString('utf8') : '[binary file]';
      const diff = buildUnifiedDiff(cleanPath, beforeText, null);
      fileDiffs.push({
        path: cleanPath,
        op: 'delete',
        before_bytes: beforeEntry.bytes.length,
        after_bytes: 0,
        executable: false,
        added_lines: diff.added_lines,
        removed_lines: diff.removed_lines,
        unified_diff: diff.unified_diff,
      });
      continue;
    }

    // op === 'upsert'
    const encoding = item.encoding === undefined ? 'utf8' : item.encoding;
    if (encoding !== 'utf8' && encoding !== 'base64') {
      return fail(400, 'invalid_board_script_encoding', `script_changes[${i}].encoding`);
    }
    if (typeof item.content !== 'string') {
      return fail(400, 'invalid_board_script_content', `script_changes[${i}].content`);
    }
    if (item.executable !== undefined && typeof item.executable !== 'boolean') {
      return fail(400, 'invalid_field', `script_changes[${i}].executable`);
    }
    const executable = item.executable !== undefined ? item.executable : (beforeEntry?.executable ?? false);

    let bytes: Buffer;
    if (encoding === 'utf8') {
      if (item.content.includes('\0')) {
        return fail(400, 'invalid_board_script_content', `script_changes[${i}].content`);
      }
      bytes = Buffer.from(item.content, 'utf8');
    } else {
      const normalized = item.content.replace(/\s+/g, '');
      if (!BASE64_RE.test(normalized)) {
        return fail(400, 'invalid_board_script_content', `script_changes[${i}].content`);
      }
      bytes = Buffer.from(normalized, 'base64');
    }

    if (bytes.length > BOARD_SCRIPTS_LIMITS.max_file_bytes) {
      return fail(400, 'board_script_file_too_large', `script_changes[${i}].content`, {
        limit: BOARD_SCRIPTS_LIMITS.max_file_bytes,
        length: bytes.length,
      });
    }

    const violation = scanPublicBoardBuffer(bytes, cleanPath, redactorValues);
    if (violation) {
      return fail(400, 'board_script_secret_blocked', `script_changes[${i}].content`, {
        file: violation.file,
        reason: violation.reason,
      });
    }

    fileMap.set(cleanPath, { path: cleanPath, bytes, executable });
    lowerMap.set(lower, cleanPath);
    parsedChanges.push({
      op: 'upsert',
      path: cleanPath,
      bytes,
      encoding,
      content: item.content,
      executable,
    });

    const beforeText = beforeEntry
      ? (isCleanUtf8(beforeEntry.bytes) ? beforeEntry.bytes.toString('utf8') : '[binary file]')
      : null;
    const afterText = isCleanUtf8(bytes) ? bytes.toString('utf8') : '[binary file]';
    const diff = buildUnifiedDiff(cleanPath, beforeText, afterText);
    fileDiffs.push({
      path: cleanPath,
      op: beforeEntry ? 'update' : 'create',
      before_bytes: beforeEntry?.bytes.length ?? 0,
      after_bytes: bytes.length,
      executable,
      added_lines: diff.added_lines,
      removed_lines: diff.removed_lines,
      unified_diff: diff.unified_diff,
    });
  }

  // Validate directory/file path collisions (e.g., cannot have both `a` and `a/b.js`) and aggregate quotas.
  const mergedFiles = [...fileMap.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (mergedFiles.length > BOARD_SCRIPTS_LIMITS.max_files) {
    return fail(400, 'board_script_limit_reached', 'script_changes', {
      limit: BOARD_SCRIPTS_LIMITS.max_files,
    });
  }
  let totalBytes = 0;
  const pathSet = new Set(mergedFiles.map(f => f.path.toLowerCase()));
  for (const f of mergedFiles) {
    totalBytes += f.bytes.length;
    const segs = f.path.toLowerCase().split('/');
    for (let k = 1; k < segs.length; k++) {
      if (pathSet.has(segs.slice(0, k).join('/'))) {
        return fail(400, 'invalid_extension_path', 'script_changes', {
          reason: 'path parent collides with an existing file',
        });
      }
    }
  }
  if (totalBytes > BOARD_SCRIPTS_LIMITS.max_total_bytes) {
    return fail(400, 'board_script_total_size_exceeded', 'script_changes', {
      limit: BOARD_SCRIPTS_LIMITS.max_total_bytes,
      length: totalBytes,
    });
  }

  return { parsedChanges, mergedFiles, fileDiffs };
}

async function validateExtensionPatch(
  store: Store,
  repositoryId: string,
  current: BoardExtensionView,
  rawPatch: unknown,
  redactorValues: readonly string[],
  isSuperAdmin: boolean,
): Promise<{
  normalizedPatch: BoardExtensionPatchInput | null;
  fieldDiffs: BoardExtensionConfigFieldDiff[];
  draftOverride: BoardExtensionDraftOverride;
}> {
  if (rawPatch === undefined || rawPatch === null) {
    return {
      normalizedPatch: null,
      fieldDiffs: [],
      draftOverride: {
        command: current.command,
        output_dir: current.output_dir,
        routing_mode: current.routing_mode,
        runtime: current.runtime,
      },
    };
  }
  const patchObj = object(rawPatch);
  fields(patchObj, [
    'title',
    'sort_order',
    'enabled',
    'command',
    'output_dir',
    'routing_mode',
    'triggers',
    'runtime',
  ]);
  if (!Object.keys(patchObj).length) {
    return {
      normalizedPatch: null,
      fieldDiffs: [],
      draftOverride: {
        command: current.command,
        output_dir: current.output_dir,
        routing_mode: current.routing_mode,
        runtime: current.runtime,
      },
    };
  }

  const nextTitle = patchObj.title !== undefined ? validateBoardExtensionTitle(patchObj.title, 'extension_patch.title') : current.title;
  const nextSort = patchObj.sort_order !== undefined ? validateBoardExtensionSortOrder(patchObj.sort_order, 'extension_patch.sort_order') : current.sort_order;
  const nextEnabled = patchObj.enabled !== undefined
    ? (typeof patchObj.enabled === 'boolean' ? patchObj.enabled : fail(400, 'invalid_field', 'extension_patch.enabled'))
    : current.enabled;
  if (nextEnabled && !independentBoardOrigin(store)) {
    return fail(409, 'board_origin_required', 'extension_patch.enabled');
  }
  const nextCommand = patchObj.command !== undefined
    ? validateBoardExtensionCommand(patchObj.command, redactorValues, 'extension_patch.command')
    : current.command;
  const nextOutputDir = patchObj.output_dir !== undefined
    ? validateBoardExtensionOutputDir(patchObj.output_dir, 'extension_patch.output_dir')
    : current.output_dir;
  const nextRoutingMode = patchObj.routing_mode !== undefined
    ? validateBoardExtensionRoutingMode(patchObj.routing_mode, 'extension_patch.routing_mode')
    : current.routing_mode;
  const nextTriggers = patchObj.triggers !== undefined
    ? parseBoardExtensionTriggersInput(patchObj.triggers, current.triggers, 'extension_patch.triggers')
    : current.triggers;
  const nextRuntime = patchObj.runtime !== undefined
    ? parseBoardExtensionRuntimeInput(patchObj.runtime, current.runtime, { isSuperAdmin, field: 'extension_patch.runtime' })
    : current.runtime;
  await assertBoardExtensionGithubReadSupported(store, repositoryId, nextRuntime.github_read, 'extension_patch.runtime.github_read');

  const normalizedPatch: BoardExtensionPatchInput = {};
  const fieldDiffs: BoardExtensionConfigFieldDiff[] = [];
  const checkDiff = <K extends keyof BoardExtensionPatchInput>(field: K, before: unknown, after: unknown) => {
    if (patchObj[field] !== undefined && JSON.stringify(before) !== JSON.stringify(after)) {
      (normalizedPatch as any)[field] = after;
      fieldDiffs.push({ field, before, after });
    }
  };
  checkDiff('title', current.title, nextTitle);
  checkDiff('sort_order', current.sort_order, nextSort);
  checkDiff('enabled', current.enabled, nextEnabled);
  checkDiff('command', current.command, nextCommand);
  checkDiff('output_dir', current.output_dir, nextOutputDir);
  checkDiff('routing_mode', current.routing_mode, nextRoutingMode);
  checkDiff('triggers', current.triggers, nextTriggers);
  checkDiff('runtime', current.runtime, nextRuntime);

  return {
    normalizedPatch: Object.keys(normalizedPatch).length ? normalizedPatch : null,
    fieldDiffs,
    draftOverride: {
      command: nextCommand,
      output_dir: nextOutputDir,
      routing_mode: nextRoutingMode,
      runtime: nextRuntime,
    },
  };
}

function canConfigureProject(actor: ActorContext, repositoryId: string): boolean {
  try {
    authorize(actor, 'config.write', { project_id: repositoryId });
    return true;
  } catch {
    return false;
  }
}

/**
 * Read-only change preview (`preview_board_extension_change`):
 * - Zero writes to `$BOARD_SCRIPTS_DIR` or `public_board_extensions` (and zero DB writes).
 * - Validates optimistic lock (`expected_revision` & `expected_scripts_revision`), fail-closed secret scan,
 *   quotas, and extension config patch.
 * - Computes unified diffs for every changed script and extension field.
 * - When `run_dry_run !== false`, actor holds `config.write`, and project computer is available, executes an
 *   isolated in-memory `scriptOverrides` dry-run that saves its verified preview artifact to
 *   `<boardRoot>/state/preview-apps/<slug>/<previewRunId>/` without touching live site or DB.
 */
export async function previewBoardExtensionChange(
  store: Store,
  boards: PublicBoards | undefined,
  actor: ActorContext,
  user: Actor,
  repositoryId: string,
  rawArgs: Record<string, unknown>,
): Promise<BoardExtensionChangePreview> {
  if (!boards) return fail(503, 'board_service_unavailable');
  const input = object(rawArgs);
  fields(input, [
    'slug',
    'expected_revision',
    'expected_scripts_revision',
    'summary',
    'script_changes',
    'extension_patch',
    'run_dry_run',
  ]);

  const slug = validateBoardExtensionSlug(input.slug, 'slug');
  const expectedRevision = input.expected_revision;
  if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    return fail(400, 'expected_revision_required', 'expected_revision');
  }
  const expectedScriptsRevision = input.expected_scripts_revision;
  if (typeof expectedScriptsRevision !== 'number' || !Number.isSafeInteger(expectedScriptsRevision) || expectedScriptsRevision < 0) {
    return fail(400, 'expected_scripts_revision_required', 'expected_scripts_revision');
  }
  if (typeof input.summary !== 'string' || !input.summary.trim() || input.summary.trim().length > 240) {
    return fail(400, 'invalid_preview_summary', 'summary');
  }
  const summary = input.summary.trim();
  const runDryRun = input.run_dry_run === undefined
    ? true
    : (typeof input.run_dry_run === 'boolean' ? input.run_dry_run : fail(400, 'invalid_field', 'run_dry_run'));

  const extRow = await getBoardExtensionRow(store, repositoryId, slug);
  if (!extRow) return fail(404, 'board_extension_not_found');
  const currentExt = projectExtensionRow(extRow);

  if (currentExt.revision !== expectedRevision) {
    return fail(409, 'board_extension_revision_conflict', 'expected_revision', {
      expected_revision: expectedRevision,
      current_revision: currentExt.revision,
    });
  }
  const currentScriptsRev = boardScriptsRevision(store, repositoryId);
  if (currentScriptsRev !== expectedScriptsRevision) {
    return fail(409, 'board_scripts_revision_conflict', 'expected_scripts_revision', {
      expected_scripts_revision: expectedScriptsRevision,
      current_scripts_revision: currentScriptsRev,
    });
  }

  const redactorValues = collectRedactorValues(store, repositoryId);
  const existingScripts = await loadBoardScriptsForRun(boards.directory, repositoryId);
  const { parsedChanges, fileDiffs } = validateAndStageScriptChanges(existingScripts, input.script_changes, redactorValues);
  const { normalizedPatch, fieldDiffs, draftOverride } = await validateExtensionPatch(
    store,
    repositoryId,
    currentExt,
    input.extension_patch,
    redactorValues,
    user.role === 'super_admin',
  );

  if (!parsedChanges.length && !normalizedPatch) {
    return fail(400, 'empty_board_extension_preview', 'script_changes');
  }

  const cleanChanges: BoardExtensionScriptChange[] = parsedChanges.map(ch =>
    ch.op === 'delete'
      ? { op: 'delete', path: ch.path }
      : {
          op: 'upsert',
          path: ch.path,
          content: ch.content!,
          encoding: ch.encoding ?? 'utf8',
          executable: Boolean(ch.executable),
        },
  );

  const canWrite = canConfigureProject(actor, repositoryId);
  let dryRunSummary: BoardExtensionDryRunSummary = {
    executed: false,
    skipped_reason: !runDryRun
      ? 'disabled_by_request'
      : !canWrite
        ? 'config_write_required'
        : null,
    status: null,
    preview_run_id: null,
    output_files: 0,
    output_bytes: 0,
    log_excerpt: null,
    error_code: null,
    error_message: null,
  };

  if (runDryRun && canWrite) {
    try {
      const run = await boards.runExtension({
        repositoryId,
        slug: currentExt.slug,
        mode: 'dry_run',
        triggerKind: 'assistant',
        triggerRef: `preview:${actor.principal_id}`,
        draft: draftOverride,
        scriptOverrides: cleanChanges,
        persistRunRecord: false,
      });
      const previewObj = run.preview && typeof run.preview === 'object' ? (run.preview as Record<string, unknown>) : null;
      const previewRunId = run.status === 'succeeded' && previewObj?.has_preview_artifact === true && typeof previewObj.preview_run_id === 'string'
        ? previewObj.preview_run_id
        : null;
      dryRunSummary = {
        executed: true,
        skipped_reason: run.error_code === 'project_computer_unavailable' ? 'project_computer_unavailable' : null,
        status: run.status,
        preview_run_id: previewRunId,
        output_files: run.output_files,
        output_bytes: run.output_bytes,
        log_excerpt: run.log_excerpt ? run.log_excerpt.slice(0, 4000) : null,
        error_code: run.error_code,
        error_message: run.error_message,
      };
    } catch (err) {
      dryRunSummary = {
        executed: false,
        skipped_reason: 'dry_run_error',
        status: 'failed',
        preview_run_id: null,
        output_files: 0,
        output_bytes: 0,
        log_excerpt: null,
        error_code: 'board_extension_dry_run_failed',
        error_message: err instanceof Error ? err.message.slice(0, 400) : 'dry_run_failed',
      };
    }
  }

  const previewId = `bep_${randomId().slice(0, 20)}`;
  const nowMs = Date.now();
  pruneCachedPreviews(nowMs);
  cachedPreviews.set(previewId, {
    previewId,
    repositoryId,
    slug: currentExt.slug,
    expectedRevision: currentExt.revision,
    expectedScriptsRevision: currentScriptsRev,
    summary,
    scriptChanges: cleanChanges,
    extensionPatch: normalizedPatch,
    principalId: actor.principal_id,
    createdAt: nowMs,
    expiresAt: nowMs + PREVIEW_TTL_MS,
  });

  const changesBytes = Buffer.byteLength(JSON.stringify(cleanChanges), 'utf8');
  return {
    kind: 'board_extension_change',
    preview_id: previewId,
    project_id: repositoryId,
    slug: currentExt.slug,
    expected_revision: currentExt.revision,
    expected_scripts_revision: currentScriptsRev,
    summary,
    file_diffs: fileDiffs,
    extension_diff: fieldDiffs,
    script_changes: changesBytes <= MAX_INLINE_SCRIPT_CHANGES_BYTES ? cleanChanges : null,
    extension_patch: normalizedPatch,
    dry_run: dryRunSummary,
  };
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
        if (allowMissingLeaf) return join(rootDir, ...segments);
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

async function writeScriptBatchAtomically(
  store: Store,
  boardDirectory: string,
  repositoryId: string,
  parsedChanges: readonly ParsedScriptChange[],
  existingFiles: readonly BoardScriptRunFile[],
  actorId: string,
): Promise<{ revision: number; appliedPaths: string[] }> {
  if (!parsedChanges.length) {
    return { revision: boardScriptsRevision(store, repositoryId), appliedPaths: [] };
  }
  const rootDir = boardScriptsRoot(boardDirectory, repositoryId);
  await mkdir(rootDir, { recursive: true, mode: 0o700 });
  const realRoot = await realpath(rootDir);

  const existingByPath = new Map(existingFiles.map(f => [f.path, f]));
  const rollbackStack: Array<() => Promise<void>> = [];
  const appliedPaths: string[] = [];

  try {
    for (const change of parsedChanges) {
      if (change.op === 'delete') {
        const target = await assertNoSymlinkPrefix(rootDir, change.path, false);
        const realParent = await realpath(dirname(target));
        if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) {
          fail(400, 'forbidden_extension_path', 'path', { reason: 'resolved script path escapes scripts root' });
        }
        const prev = existingByPath.get(change.path);
        await rm(target, { force: false });
        if (prev) {
          rollbackStack.push(async () => {
            await mkdir(dirname(target), { recursive: true, mode: 0o700 });
            const h = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, prev.executable ? 0o700 : 0o600);
            try { await h.writeFile(prev.bytes); } finally { await h.close(); }
          });
        }
        let parent = dirname(target);
        while (parent !== rootDir && parent.startsWith(rootDir + sep)) {
          try { await rmdir(parent); parent = dirname(parent); } catch { break; }
        }
        appliedPaths.push(change.path);
      } else {
        const target = await assertNoSymlinkPrefix(rootDir, change.path, true);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        const realParent = await realpath(dirname(target));
        if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) {
          fail(400, 'forbidden_extension_path', 'path', { reason: 'resolved script path escapes scripts root' });
        }
        const prev = existingByPath.get(change.path);
        const tmpPath = join(dirname(target), `${TEMP_PREFIX}${process.pid}-${Math.random().toString(16).slice(2, 10)}`);
        const mode = change.executable ? 0o700 : 0o600;
        try {
          const h = await open(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
          try { await h.writeFile(change.bytes!); } finally { await h.close(); }
          await rename(tmpPath, target);
        } catch (err) {
          await rm(tmpPath, { force: true }).catch(() => {});
          throw err;
        }
        rollbackStack.push(async () => {
          if (prev) {
            const h = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, prev.executable ? 0o700 : 0o600);
            try { await h.writeFile(prev.bytes); } finally { await h.close(); }
          } else {
            await rm(target, { force: true }).catch(() => {});
          }
        });
        appliedPaths.push(change.path);
      }
    }
  } catch (err) {
    for (const undo of rollbackStack.reverse()) {
      await undo().catch(() => {});
    }
    throw err;
  }

  const digest = createHash('sha256').update(appliedPaths.join('\n')).digest('hex').slice(0, 12);
  const revision = await store.pg.transaction(async () => {
    const next = await store.settings.add(`board_scripts_rev:${repositoryId}`, 1);
    store.audit(actorId, 'repository.board.scripts_batch_applied', `${repositoryId}:${appliedPaths.length}:${digest}`, repositoryId);
    return next;
  });

  return { revision, appliedPaths };
}

/**
 * Optimistic-lock confirmed apply (`POST /api/repositories/:id/board/extensions/:slug/apply-preview`):
 * - Strictly requires human `config.write` (enforced by caller).
 * - Verifies BOTH `expected_revision` (extension) AND `expected_scripts_revision` (`$BOARD_SCRIPTS_DIR`).
 * - Atomically writes `$BOARD_SCRIPTS_DIR` changes and updates `public_board_extensions`.
 * - Optionally triggers `publish` when `publish: true`.
 */
export async function applyBoardExtensionPreview(
  store: Store,
  boards: PublicBoards | undefined,
  user: Actor,
  repositoryId: string,
  slug: string,
  rawInput: unknown,
): Promise<{
  extension: BoardExtensionDetailView;
  scripts_revision: number;
  applied_files: string[];
  summary: string;
  run?: BoardExtensionRunView;
}> {
  if (!boards) return fail(503, 'board_service_unavailable');
  const input = object(rawInput);
  fields(input, [
    'preview_id',
    'expected_revision',
    'expected_scripts_revision',
    'summary',
    'script_changes',
    'extension_patch',
    'publish',
  ]);

  const expectedRevision = input.expected_revision;
  if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    return fail(400, 'expected_revision_required', 'expected_revision');
  }
  const expectedScriptsRevision = input.expected_scripts_revision;
  if (typeof expectedScriptsRevision !== 'number' || !Number.isSafeInteger(expectedScriptsRevision) || expectedScriptsRevision < 0) {
    return fail(400, 'expected_scripts_revision_required', 'expected_scripts_revision');
  }
  const publish = input.publish === undefined
    ? false
    : (typeof input.publish === 'boolean' ? input.publish : fail(400, 'invalid_field', 'publish'));

  const cleanSlug = validateBoardExtensionSlug(slug, 'slug');

  // Resolve payload either from cached preview_id (verifying ownership + repo + slug) or inline fields.
  let rawScriptChanges: unknown = input.script_changes;
  let rawExtensionPatch: unknown = input.extension_patch;
  let summary = typeof input.summary === 'string' && input.summary.trim() ? input.summary.trim().slice(0, 240) : '应用看板预览变更';
  const previewId = typeof input.preview_id === 'string' && input.preview_id.trim() ? input.preview_id.trim() : null;

  if (previewId) {
    pruneCachedPreviews();
    const cached = cachedPreviews.get(previewId);
    if (cached) {
      const principalId = user.context?.principal_id ?? user.id;
      if (cached.repositoryId !== repositoryId || cached.slug !== cleanSlug || cached.principalId !== principalId) {
        return fail(409, 'board_preview_scope_mismatch', 'preview_id');
      }
      if (cached.expectedRevision !== expectedRevision || cached.expectedScriptsRevision !== expectedScriptsRevision) {
        return fail(409, 'board_extension_revision_conflict', 'expected_revision');
      }
      if (rawScriptChanges === undefined || rawScriptChanges === null) rawScriptChanges = cached.scriptChanges;
      if (rawExtensionPatch === undefined || rawExtensionPatch === null) rawExtensionPatch = cached.extensionPatch;
      summary = cached.summary;
    } else if (rawScriptChanges === undefined && rawExtensionPatch === undefined) {
      return fail(409, 'board_preview_expired', 'preview_id');
    }
  }

  const applied = await withRepoApplyLock(repositoryId, async () => {
    const extRow = await getBoardExtensionRow(store, repositoryId, cleanSlug);
    if (!extRow) return fail(404, 'board_extension_not_found');
    const currentExt = projectExtensionRow(extRow);

    if (currentExt.revision !== expectedRevision) {
      return fail(409, 'board_extension_revision_conflict', 'expected_revision', {
        expected_revision: expectedRevision,
        current_revision: currentExt.revision,
      });
    }
    const currentScriptsRev = boardScriptsRevision(store, repositoryId);
    if (currentScriptsRev !== expectedScriptsRevision) {
      return fail(409, 'board_scripts_revision_conflict', 'expected_scripts_revision', {
        expected_scripts_revision: expectedScriptsRevision,
        current_scripts_revision: currentScriptsRev,
      });
    }

    const redactorValues = collectRedactorValues(store, repositoryId);
    const existingScripts = await loadBoardScriptsForRun(boards.directory, repositoryId);
    const { parsedChanges } = validateAndStageScriptChanges(existingScripts, rawScriptChanges, redactorValues);
    const { normalizedPatch } = await validateExtensionPatch(
      store,
      repositoryId,
      currentExt,
      rawExtensionPatch,
      redactorValues,
      user.role === 'super_admin',
    );

    if (!parsedChanges.length && !normalizedPatch) {
      return fail(400, 'empty_board_extension_preview', 'script_changes');
    }

    const resultingEnabled = normalizedPatch?.enabled !== undefined ? normalizedPatch.enabled : currentExt.enabled;
    if (publish) {
      if (!independentBoardOrigin(store)) return fail(409, 'board_origin_required');
      if (!resultingEnabled) return fail(409, 'board_extension_disabled');
      const isPublished = (await publishedRepositories(store, repositoryId)).some(
        row => String(row.repository_id) === repositoryId,
      );
      if (!isPublished) return fail(409, 'board_not_enabled');
    }

    // 1. Atomically apply script changes to $BOARD_SCRIPTS_DIR.
    const scriptResult = await writeScriptBatchAtomically(
      store,
      boards.directory,
      repositoryId,
      parsedChanges,
      existingScripts,
      user.id,
    );

    // 2. Apply extension metadata patch if present.
    let updatedDetail: BoardExtensionDetailView;
    if (normalizedPatch) {
      const updated = await updateBoardExtension(
        store,
        repositoryId,
        cleanSlug,
        { ...normalizedPatch, expected_revision: expectedRevision },
        user.id,
        { isSuperAdmin: user.role === 'super_admin' },
      );
      updatedDetail = updated.detail;
      if (updated.metadataChanged) {
        await boards.syncManifestAndPruneExtension(repositoryId).catch(() => {});
      }
    } else {
      updatedDetail = (await getBoardExtensionDetail(store, repositoryId, cleanSlug))!;
    }

    if (previewId) cachedPreviews.delete(previewId);
    invalidateBoardExtensionPreviewsForRepo(repositoryId, cleanSlug);
    store.audit(user.id, 'repository.board.extension_preview_applied', `${repositoryId}/${cleanSlug}`, repositoryId);

    return {
      extension: updatedDetail,
      scripts_revision: scriptResult.revision,
      applied_files: scriptResult.appliedPaths,
      summary,
    };
  });

  if (publish) {
    store.audit(user.id, 'repository.board.extension_publish_requested', `${repositoryId}/${cleanSlug}`, repositoryId);
    const run = await boards.runExtension({
      repositoryId,
      slug: cleanSlug,
      mode: 'publish',
      triggerKind: 'manual',
      triggerRef: `user:${user.id}`,
    });
    const freshDetail = (await getBoardExtensionDetail(store, repositoryId, cleanSlug)) ?? applied.extension;
    return {
      ...applied,
      extension: freshDetail,
      run,
    };
  }

  return applied;
}

export type EditorChangeJson = Json;
