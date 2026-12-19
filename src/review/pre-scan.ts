import { Redactor, safePath } from '../agent/common.js';
import type { GitCache } from '../agent/git-cache.js';
import { registeredRedactor } from '../core/redaction.js';
import {
  HEX40,
  MAX_BLOB_SCAN_BYTES,
  MAX_TEXT_SCAN_BYTES,
  dirtyPathPattern,
  inspectBlobSizes,
  parseRawDiffZ,
  runGit,
  scanBlobStreaming,
  type ScanPattern,
} from '../github/git-push.js';
import type { Store } from '../storage/database.js';
import { isTestFixturePath } from '../tasks/acceptance.js';

export const REVIEW_SCAN_VERSION = 1 as const;
export const REVIEW_SCAN_MAX_FINDINGS = 50;

export type ReviewScanRule =
  | 'registered_credential'
  | 'credential_pattern'
  | 'private_key'
  | 'conflict_marker'
  | 'dirty_path'
  | 'unsafe_path';

export interface ReviewScanFinding {
  rule: ReviewScanRule;
  severity: 'high';
  path: string;
  message: string;
  blob_sha?: string;
  pattern?: string;
}

export interface ReviewScanSkip {
  path: string;
  reason: 'blob_too_large' | 'blob_scan_failed' | 'submodule' | 'unsafe_path' | 'blob_size_unavailable';
}

export interface ReviewScanResult {
  version: typeof REVIEW_SCAN_VERSION;
  scanner: 'deterministic-pre-scan';
  status: 'pass' | 'issues' | 'unavailable';
  base_sha: string | null;
  head_sha: string;
  comparison_base_sha: string | null;
  changed_files: number;
  scanned_files: number;
  findings: ReviewScanFinding[];
  truncated: boolean;
  skipped_files: ReviewScanSkip[];
  reason?: string;
}

/**
 * High-confidence credential shapes. These are heuristics for credentials that are not registered in the control
 * plane; registered credentials are matched byte-exact through `needles` and never exempted.
 */
export const REVIEW_CREDENTIAL_PATTERNS: ScanPattern[] = [
  { name: 'github_token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: 'aws_access_key_id', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'google_api_key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'slack_token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'stripe_secret_key', pattern: /\bsk_live_[0-9A-Za-z]{20,}\b/ },
];

/** Registered platform secrets plus the task's own redactor values, the same needle set the push gate scans for. */
export function reviewScanNeedles(store: Store, redactor: Redactor): Buffer[] {
  const full = registeredRedactor(store);
  for (const value of redactor.values) full.add(value);
  return [...full.values]
    .filter(value => typeof value === 'string' && value.trim().length >= 8)
    .map(value => Buffer.from(value));
}

/** Paths in findings/skips are untrusted PR data: escape control characters and bound the displayed length. */
function displayPath(path: string): string {
  const clipped = path.length > 200 ? path.slice(0, 200) + '…' : path;
  return clipped.replace(/[\u0000-\u001f\u007f]/g, ch => JSON.stringify(ch).slice(1, -1));
}

function normalizeBaseSha(value: string | null | undefined): string | null {
  const sha = String(value || '').toLowerCase();
  return HEX40.test(sha) ? sha : null;
}

function unavailable(baseSha: string | null, headSha: string, reason: string): ReviewScanResult {
  return {
    version: REVIEW_SCAN_VERSION,
    scanner: 'deterministic-pre-scan',
    status: 'unavailable',
    base_sha: baseSha,
    head_sha: headSha,
    comparison_base_sha: null,
    changed_files: 0,
    scanned_files: 0,
    findings: [],
    truncated: false,
    skipped_files: [],
    reason,
  };
}

/**
 * Deterministic, zero-model pre-scan of the files a pull request changes between `baseSha` and `headSha`.
 * Mirrors the pre-push gate (`src/tasks/git-push.ts`): registered credential needles (streamed through
 * `scanBlobStreaming`), private-key blocks, unresolved conflict markers, forbidden/dirty paths and unsafe paths, and
 * high-confidence credential shapes. Heuristic checks (private keys and credential shapes) skip test-fixture paths, as
 * the push gate does for private keys; registered credentials stay strict everywhere.
 */
export async function scanPullRequestChanges(options: {
  cwd: string;
  baseSha: string | null | undefined;
  headSha: string;
  needles?: Array<string | Buffer>;
  patterns?: ScanPattern[];
  maxTextBytes?: number;
  maxFindings?: number;
}): Promise<ReviewScanResult> {
  const headSha = String(options.headSha || '').toLowerCase();
  const baseSha = normalizeBaseSha(options.baseSha);
  if (!HEX40.test(headSha)) return unavailable(baseSha, headSha, 'invalid_head_sha');
  if (!baseSha) return unavailable(null, headSha, 'missing_base_sha');
  const cwd = options.cwd;
  const needles = (options.needles ?? [])
    .map(value => (Buffer.isBuffer(value) ? value : Buffer.from(String(value))))
    .filter(value => value.length >= 8);
  const patterns = options.patterns ?? [];
  const maxTextBytes = options.maxTextBytes ?? MAX_TEXT_SCAN_BYTES;
  const maxFindings = Math.max(1, options.maxFindings ?? REVIEW_SCAN_MAX_FINDINGS);

  const hasBase = (await runGit(['cat-file', '-e', baseSha + '^{commit}'], { cwd })).code === 0;
  const hasHead = (await runGit(['cat-file', '-e', headSha + '^{commit}'], { cwd })).code === 0;
  if (!hasHead) return unavailable(baseSha, headSha, 'head_commit_unavailable');
  if (!hasBase) return unavailable(baseSha, headSha, 'base_commit_unavailable');

  const mergeBase = await runGit(['merge-base', baseSha, headSha], { cwd });
  const comparisonBaseSha = mergeBase.code === 0 && HEX40.test(mergeBase.stdout.toString('utf8').trim())
    ? mergeBase.stdout.toString('utf8').trim().toLowerCase()
    : baseSha;
  const diff = await runGit(['diff', '--raw', '--no-abbrev', '--no-renames', '-r', '-z', comparisonBaseSha, headSha], { cwd });
  if (diff.code !== 0) return unavailable(baseSha, headSha, 'diff_unavailable:' + diff.stderr.trim().slice(0, 200));

  const entries = parseRawDiffZ(diff.stdout);
  const findings: ReviewScanFinding[] = [];
  const skipped: ReviewScanSkip[] = [];
  const blobPaths = new Map<string, Set<string>>();
  let scannedFiles = 0;

  for (const entry of entries) {
    const paths = [entry.path, ...(entry.oldPath && entry.oldPath !== entry.path ? [entry.oldPath] : [])];
    let safe = true;
    for (const p of paths) {
      try {
        safePath(p);
      } catch {
        safe = false;
        if (entry.status !== 'D') {
          const shown = displayPath(p);
          skipped.push({ path: shown, reason: 'unsafe_path' });
          findings.push({ rule: 'unsafe_path', severity: 'high', path: shown, message: `Unsafe repository path in pull request: ${shown}` });
        }
      }
    }
    if (!safe || entry.status === 'D') continue;
    const entryPath = displayPath(entry.path);
    if (dirtyPathPattern.test(entry.path)) {
      findings.push({
        rule: 'dirty_path',
        severity: 'high',
        path: entryPath,
        message: `Forbidden or dirty file changed in pull request: ${entryPath} (remove .env, private keys, .DS_Store, or node_modules).`,
      });
    }
    scannedFiles += 1;
    if (entry.newMode === '160000') {
      skipped.push({ path: entry.path, reason: 'submodule' });
      continue;
    }
    if (!entry.newSha || entry.newSha === '0'.repeat(40) || !HEX40.test(entry.newSha)) continue;
    let set = blobPaths.get(entry.newSha);
    if (!set) blobPaths.set(entry.newSha, set = new Set());
    set.add(entry.path);
  }

  if (blobPaths.size) {
    let blobSizes: Map<string, number>;
    try {
      blobSizes = await inspectBlobSizes(cwd, [...blobPaths.keys()]);
    } catch (error) {
      return unavailable(baseSha, headSha, 'blob_sizes_unavailable:' + (error instanceof Error ? error.message : String(error)).slice(0, 200));
    }
    for (const [blobSha, paths] of [...blobPaths].sort(([a], [b]) => a.localeCompare(b))) {
      const pathList = [...paths].sort();
      const size = blobSizes.get(blobSha.toLowerCase());
      if (size === undefined) {
        for (const p of pathList) skipped.push({ path: displayPath(p), reason: 'blob_size_unavailable' });
        continue;
      }
      if (size > MAX_BLOB_SCAN_BYTES) {
        for (const p of pathList) skipped.push({ path: displayPath(p), reason: 'blob_too_large' });
        continue;
      }
      const nonTest = pathList.filter(p => !isTestFixturePath(p));
      let scanned;
      try {
        scanned = await scanBlobStreaming(cwd, blobSha, size, {
          needles,
          maxTextBytes,
          checkPrivateKey: nonTest.length > 0,
          checkConflictMarkers: true,
          patterns: nonTest.length ? patterns : [],
        });
      } catch {
        for (const p of pathList) skipped.push({ path: displayPath(p), reason: 'blob_scan_failed' });
        continue;
      }
      if (scanned.secretHit) {
        for (const p of pathList) {
          const shown = displayPath(p);
          findings.push({
            rule: 'registered_credential',
            severity: 'high',
            path: shown,
            blob_sha: blobSha,
            message: `Registered secret/credential leaked in ${shown} (blob ${blobSha.slice(0, 12)}).`,
          });
        }
      }
      if (scanned.privateKeyHit) {
        for (const p of nonTest) {
          const shown = displayPath(p);
          findings.push({
            rule: 'private_key',
            severity: 'high',
            path: shown,
            blob_sha: blobSha,
            message: `Private key block found in ${shown}.`,
          });
        }
      }
      if (scanned.conflictMarkerHit) {
        for (const p of pathList) {
          const shown = displayPath(p);
          findings.push({
            rule: 'conflict_marker',
            severity: 'high',
            path: shown,
            blob_sha: blobSha,
            message: `Unresolved Git merge conflict markers found in ${shown}.`,
          });
        }
      }
      for (const pattern of scanned.patternHits ?? []) {
        for (const p of nonTest) {
          const shown = displayPath(p);
          findings.push({
            rule: 'credential_pattern',
            severity: 'high',
            path: shown,
            blob_sha: blobSha,
            pattern,
            message: `Credential-like secret (${pattern}) found in ${shown}.`,
          });
        }
      }
    }
  }

  const order = (a: ReviewScanFinding, b: ReviewScanFinding) =>
    a.path.localeCompare(b.path) || a.rule.localeCompare(b.rule) || (a.pattern ?? '').localeCompare(b.pattern ?? '') || a.message.localeCompare(b.message);
  const unique = [...new Map(findings.map(item => [JSON.stringify(item), item] as const)).values()].sort(order);
  const truncated = unique.length > maxFindings;
  const kept = truncated ? unique.slice(0, maxFindings) : unique;
  const unverifiedSkips = skipped.filter(item => item.reason === 'blob_too_large' || item.reason === 'blob_scan_failed' || item.reason === 'blob_size_unavailable');
  const status = kept.length ? 'issues' : unverifiedSkips.length ? 'unavailable' : 'pass';
  return {
    version: REVIEW_SCAN_VERSION,
    scanner: 'deterministic-pre-scan',
    status,
    base_sha: baseSha,
    head_sha: headSha,
    comparison_base_sha: comparisonBaseSha,
    changed_files: entries.length,
    scanned_files: scannedFiles,
    findings: kept,
    truncated,
    skipped_files: skipped.sort((a, b) => a.path.localeCompare(b.path) || a.reason.localeCompare(b.reason)),
    ...(status === 'unavailable' ? { reason: `unverified_skipped_files:${unverifiedSkips.length}` } : {}),
  };
}

/** Run the configured scan for a review task. Missing cache or scan errors still produce a review result. */
export async function runReviewPreScan(options: {
  store: Store;
  redactor: Redactor;
  gitCache?: Pick<GitCache, 'path'>;
  repositoryId: string;
  headSha: string;
  baseSha: string | null | undefined;
  log: (event: Record<string, unknown>) => void;
}): Promise<ReviewScanResult> {
  const { store, redactor, gitCache, repositoryId, headSha, baseSha, log } = options;
  const failed = (reason: string) => {
    const result = unavailable(normalizeBaseSha(baseSha), String(headSha || '').toLowerCase(), reason);
    log({ type: 'review_pre_scan', status: result.status, head_sha: result.head_sha, reason });
    return result;
  };
  if (!gitCache) return failed('git_cache_unavailable');
  try {
    const result = await scanPullRequestChanges({
      cwd: gitCache.path(String(repositoryId)),
      baseSha,
      headSha,
      needles: reviewScanNeedles(store, redactor),
      patterns: REVIEW_CREDENTIAL_PATTERNS,
    });
    log({
      type: 'review_pre_scan', status: result.status, head_sha: result.head_sha,
      changed_files: result.changed_files, findings: result.findings.length, truncated: result.truncated,
      ...(result.reason ? { reason: result.reason } : {}),
    });
    return result;
  } catch (error) {
    return failed('scan_failed:' + (error instanceof Error ? error.message : String(error)).slice(0, 200));
  }
}

export function reviewScanSummary(result: ReviewScanResult | undefined) {
  if (!result) return null;
  return {
    version: result.version,
    scanner: result.scanner,
    status: result.status,
    base_sha: result.base_sha,
    head_sha: result.head_sha,
    changed_files: result.changed_files,
    scanned_files: result.scanned_files,
    findings: result.findings,
    truncated: result.truncated,
    skipped_files: result.skipped_files,
    ...(result.reason ? { reason: result.reason } : {}),
  };
}
