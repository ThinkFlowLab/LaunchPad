import YAML from 'yaml';
import type { Store } from '../storage/database.js';
import type { GitHub } from '../github/client.js';
import { githubMaintainer } from '../github/merge-policy.js';
import {
  type MergeQueueMethod,
  type MergeQueueValidationMode,
  type RequiredCheckRow,
  PLATFORM_QUEUE_BRANCH_PREFIX,
} from './types.js';

export interface CheckEvaluationItem {
  check_key: string;
  display_name: string;
  state: 'passed' | 'failed' | 'pending' | 'missing';
  raw_status: string | null;
  raw_conclusion: string | null;
  details_url: string | null;
  updated_at: string | null;
}

export interface RequiredChecksEvaluation {
  overall: 'passed' | 'failed' | 'pending';
  items: CheckEvaluationItem[];
  failed: CheckEvaluationItem[];
  pending: CheckEvaluationItem[];
  missing: CheckEvaluationItem[];
}

const PASSING_CHECK_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);
const HEX_TOKEN_RE = /(?<![0-9a-f])[0-9a-f]{7,40}(?![0-9a-f])/gi;
const ACTIONS_RUN_URL_RE = /\/actions\/runs\/(\d+)(?:\/|$|\?)/i;

/**
 * Whether a Commit Status carries the expected target base commit SHA (7–40 hex prefix) in its
 * `description` or `target_url`, proving the status was produced against that exact base commit.
 */
export function statusContainsBaseSha(
  status: { description?: unknown; target_url?: unknown },
  expectedBaseSha: string,
): boolean {
  const base = expectedBaseSha.trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(base)) return false;
  for (const field of [status.description, status.target_url]) {
    if (typeof field !== 'string' || !field) continue;
    const matches = field.match(HEX_TOKEN_RE);
    if (!matches) continue;
    for (const token of matches) {
      if (base.startsWith(token.toLowerCase())) return true;
    }
  }
  return false;
}

/**
 * Extracts a GitHub Actions workflow run ID from a Commit Status `target_url`.
 * When `repoFullName` is provided, requires the URL path to reference that exact repository so a URL
 * pointing at another repository's Actions run cannot satisfy provenance.
 */
export function extractActionsRunId(targetUrl: unknown, repoFullName?: string | null): number | null {
  if (typeof targetUrl !== 'string' || !/^https?:\/\//i.test(targetUrl)) return null;
  let pathname: string;
  try {
    pathname = new URL(targetUrl).pathname;
  } catch {
    return null;
  }
  if (repoFullName) {
    const expectedPrefix = `/${repoFullName.trim().toLowerCase()}/actions/runs/`;
    if (!pathname.toLowerCase().includes(expectedPrefix)) return null;
  }
  const m = ACTIONS_RUN_URL_RE.exec(pathname);
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isSafeInteger(id) && id >= 1 ? id : null;
}

const EVAL_STATE_RANK: Record<CheckEvaluationItem['state'], number> = {
  failed: 0,
  pending: 1,
  missing: 2,
  passed: 3,
};

function evaluateSingleCommitStatus(
  key: string,
  displayName: string,
  st: any,
  opts: {
    minUpdatedAtMs: number | null;
    expectedBaseSha: string | null;
    verifiedActionRunIds?: ReadonlySet<number>;
    repoFullName?: string | null;
  },
): CheckEvaluationItem {
  const updatedIso = typeof st.updated_at === 'string' ? st.updated_at : typeof st.created_at === 'string' ? st.created_at : null;
  const updatedMs = updatedIso ? Date.parse(updatedIso) : NaN;
  const stateRaw = String(st.state || 'pending').toLowerCase();
  const detailsUrl = typeof st.target_url === 'string' && /^https?:\/\//i.test(st.target_url) ? st.target_url : null;
  const hasBaseToken = Boolean(opts.expectedBaseSha && statusContainsBaseSha(st, opts.expectedBaseSha));
  const linkedRunId = opts.expectedBaseSha ? extractActionsRunId(st.target_url, opts.repoFullName) : null;
  const linkedRunVerified = linkedRunId !== null && Boolean(opts.verifiedActionRunIds?.has(linkedRunId));
  // GitHub Commit Status timestamps are truncated to whole seconds. When provenance already proves the status
  // belongs to `expectedBaseSha` (base SHA token or verified base-bound Actions run), compare against the
  // dispatch timestamp floored to whole seconds so a genuine same-second status is never falsely rejected.
  const statusMinMs = opts.minUpdatedAtMs === null
    ? null
    : (opts.expectedBaseSha && (hasBaseToken || linkedRunVerified))
      ? Math.floor(opts.minUpdatedAtMs / 1000) * 1000
      : opts.minUpdatedAtMs;
  if (statusMinMs !== null && (!Number.isFinite(updatedMs) || updatedMs < statusMinMs)) {
    return {
      check_key: key,
      display_name: displayName,
      state: 'pending',
      raw_status: 'stale',
      raw_conclusion: stateRaw,
      details_url: detailsUrl,
      updated_at: updatedIso,
    };
  }
  if (opts.minUpdatedAtMs !== null && opts.expectedBaseSha) {
    // If the status explicitly links to an Actions run that failed freshness/base verification, ignore it as stale
    // (even if it posted success or failure after our dispatch, because it ran on an older base).
    if (!hasBaseToken && linkedRunId !== null && !linkedRunVerified) {
      return {
        check_key: key,
        display_name: displayName,
        state: 'pending',
        raw_status: 'stale',
        raw_conclusion: stateRaw,
        details_url: detailsUrl,
        updated_at: updatedIso,
      };
    }
    // A passing status without base-SHA binding or a verified Actions run link cannot be attributed to the
    // dispatched base and MUST fail closed instead of merging on a potentially stale run.
    if (stateRaw === 'success' && !hasBaseToken && !linkedRunVerified) {
      return {
        check_key: key,
        display_name: displayName,
        state: 'pending',
        raw_status: 'unverified_origin',
        raw_conclusion: stateRaw,
        details_url: detailsUrl,
        updated_at: updatedIso,
      };
    }
  }
  const state: CheckEvaluationItem['state'] = stateRaw === 'success'
    ? 'passed'
    : stateRaw === 'pending'
      ? 'pending'
      : 'failed';
  return {
    check_key: key,
    display_name: displayName,
    state,
    raw_status: stateRaw === 'pending' ? 'in_progress' : 'completed',
    raw_conclusion: stateRaw,
    details_url: detailsUrl,
    updated_at: updatedIso,
  };
}

function evaluateSingleCheckRun(
  key: string,
  displayName: string,
  run: any,
  minUpdatedAtMs: number | null,
): CheckEvaluationItem {
  const statusRaw = String(run.status || 'in_progress').toLowerCase();
  const conclusionRaw = run.conclusion == null ? null : String(run.conclusion).toLowerCase();
  const startedIso = typeof run.started_at === 'string' ? run.started_at : null;
  const startedMs = startedIso ? Date.parse(startedIso) : NaN;
  const updatedIso = typeof run.completed_at === 'string'
    ? run.completed_at
    : startedIso;
  const updatedMs = updatedIso ? Date.parse(updatedIso) : NaN;
  const detailsUrl = typeof run.html_url === 'string' && /^https?:\/\//i.test(run.html_url)
    ? run.html_url
    : typeof run.details_url === 'string' && /^https?:\/\//i.test(run.details_url)
      ? run.details_url
      : null;
  // When minUpdatedAtMs is enforced (Mode B after base advance / reverify dispatch), a Check Run must have
  // STARTED at or after minUpdatedAtMs — otherwise a run that started on the old base and finished after
  // dispatch would falsely pass as fresh re-verification.
  const runFresh = minUpdatedAtMs === null
    ? true
    : Number.isFinite(startedMs) && startedMs >= minUpdatedAtMs && Number.isFinite(updatedMs) && updatedMs >= minUpdatedAtMs;
  if (!runFresh) {
    return {
      check_key: key,
      display_name: displayName,
      state: 'pending',
      raw_status: 'stale',
      raw_conclusion: conclusionRaw,
      details_url: detailsUrl,
      updated_at: updatedIso,
    };
  }
  let state: CheckEvaluationItem['state'];
  if (statusRaw !== 'completed') {
    state = 'pending';
  } else if (conclusionRaw && PASSING_CHECK_CONCLUSIONS.has(conclusionRaw)) {
    state = 'passed';
  } else {
    state = 'failed';
  }
  return {
    check_key: key,
    display_name: displayName,
    state,
    raw_status: statusRaw,
    raw_conclusion: conclusionRaw,
    details_url: detailsUrl,
    updated_at: updatedIso,
  };
}

/**
 * Evaluates configured required checks (`status:<context>`, `check:<name>`, or unprefixed GitHub contexts from
 * rulesets / branch protection) against GitHub check-runs and commit statuses for a commit SHA.
 *
 * Security / consistency invariants:
 * - Every configured required check MUST be evaluated and fail closed: a missing or unsupported check key (such as
 *   a legacy `workflow:` entry) is NEVER skipped and NEVER treated as passing; it stays `missing` (causing overall
 *   `pending` until it appears or the queue timeout removes the PR).
 * - Unprefixed GitHub contexts match either a Commit Status (`context`) or a Check Run (`name`); when both exist on
 *   the same commit, the stricter outcome wins (`failed` > `pending` > `missing` > `passed`).
 * - When `minUpdatedAtMs` is provided (mode B after base branch advance / reverify dispatch):
 *   - Check Runs must have BOTH `started_at >= minUpdatedAtMs` and `completed_at >= minUpdatedAtMs`.
 *   - Commit Statuses must have `updated_at >= minUpdatedAtMs` AND, when `expectedBaseSha` is set, provable
 *     provenance for the dispatched base (either carrying `expectedBaseSha` in `description`/`target_url` or linking
 *     `target_url` to a verified GitHub Actions run in `verifiedActionRunIds`). Statuses lacking provenance fail
 *     closed (`pending` / `unverified_origin`) so an older base's run finishing after dispatch can never pass.
 */
export function evaluateRequiredChecks(
  requiredChecks: readonly Pick<RequiredCheckRow, 'check_key' | 'display_name'>[],
  checkRuns: readonly any[],
  commitStatuses: readonly any[],
  options: {
    minUpdatedAtMs?: number | null;
    expectedBaseSha?: string | null;
    verifiedActionRunIds?: ReadonlySet<number>;
    repoFullName?: string | null;
  } = {},
): RequiredChecksEvaluation {
  const minUpdatedAtMs = typeof options.minUpdatedAtMs === 'number' && Number.isFinite(options.minUpdatedAtMs)
    ? options.minUpdatedAtMs
    : null;
  const expectedBaseSha = typeof options.expectedBaseSha === 'string' && /^[0-9a-f]{40}$/i.test(options.expectedBaseSha.trim())
    ? options.expectedBaseSha.trim().toLowerCase()
    : null;

  // Pick the newest check run per exact name (and lowercased fallback for unprefixed GitHub contexts).
  const latestRunByName = new Map<string, any>();
  const latestRunByNameLower = new Map<string, any>();
  for (const run of checkRuns) {
    if (!run || typeof run !== 'object') continue;
    const name = typeof run.name === 'string' ? run.name.trim() : '';
    if (!name) continue;
    const prev = latestRunByName.get(name);
    if (!prev || Number(run.id ?? 0) >= Number(prev.id ?? 0)) {
      latestRunByName.set(name, run);
    }
    const lower = name.toLowerCase();
    const prevLower = latestRunByNameLower.get(lower);
    if (!prevLower || Number(run.id ?? 0) >= Number(prevLower.id ?? 0)) {
      latestRunByNameLower.set(lower, run);
    }
  }

  // Pick the newest commit status per exact context (and lowercased fallback for unprefixed GitHub contexts).
  const latestStatusByContext = new Map<string, any>();
  const latestStatusByContextLower = new Map<string, any>();
  for (const st of commitStatuses) {
    if (!st || typeof st !== 'object') continue;
    const ctx = typeof st.context === 'string' ? st.context.trim() : '';
    if (!ctx) continue;
    const curMs = Date.parse(String(st.updated_at || st.created_at || ''));
    const prev = latestStatusByContext.get(ctx);
    const prevMs = prev ? Date.parse(String(prev.updated_at || prev.created_at || '')) : -Infinity;
    if (!prev || (Number.isFinite(curMs) && (!Number.isFinite(prevMs) || curMs >= prevMs))) {
      latestStatusByContext.set(ctx, st);
    }
    const lower = ctx.toLowerCase();
    const prevLower = latestStatusByContextLower.get(lower);
    const prevLowerMs = prevLower ? Date.parse(String(prevLower.updated_at || prevLower.created_at || '')) : -Infinity;
    if (!prevLower || (Number.isFinite(curMs) && (!Number.isFinite(prevLowerMs) || curMs >= prevLowerMs))) {
      latestStatusByContextLower.set(lower, st);
    }
  }

  const statusOpts = {
    minUpdatedAtMs,
    expectedBaseSha,
    verifiedActionRunIds: options.verifiedActionRunIds,
    repoFullName: options.repoFullName,
  };

  const missingItem = (checkKey: string, displayName: string, rawStatus: string | null = null): CheckEvaluationItem => ({
    check_key: checkKey,
    display_name: displayName,
    state: 'missing',
    raw_status: rawStatus,
    raw_conclusion: null,
    details_url: null,
    updated_at: null,
  });

  const items: CheckEvaluationItem[] = [];
  for (const req of requiredChecks) {
    const rawKey = typeof req.check_key === 'string' ? req.check_key.trim() : '';
    const displayName = req.display_name || rawKey;
    if (!rawKey || /^workflow:/i.test(rawKey)) {
      items.push(missingItem(req.check_key, displayName, 'unsupported_key'));
      continue;
    }
    if (rawKey.startsWith('status:')) {
      const ctxName = rawKey.slice('status:'.length).trim();
      if (!ctxName) {
        items.push(missingItem(rawKey, displayName, 'unsupported_key'));
        continue;
      }
      const st = latestStatusByContext.get(ctxName);
      items.push(st ? evaluateSingleCommitStatus(rawKey, displayName, st, statusOpts) : missingItem(rawKey, displayName));
    } else if (rawKey.startsWith('check:')) {
      const runName = rawKey.slice('check:'.length).trim();
      if (!runName) {
        items.push(missingItem(rawKey, displayName, 'unsupported_key'));
        continue;
      }
      const run = latestRunByName.get(runName);
      items.push(run ? evaluateSingleCheckRun(rawKey, displayName, run, minUpdatedAtMs) : missingItem(rawKey, displayName));
    } else {
      // Unprefixed GitHub context (from ruleset / classic branch protection sync or bare manual entry):
      // match Commit Status or Check Run; when both exist on the commit, the stricter outcome wins.
      const st = latestStatusByContext.get(rawKey) ?? latestStatusByContextLower.get(rawKey.toLowerCase());
      const run = latestRunByName.get(rawKey) ?? latestRunByNameLower.get(rawKey.toLowerCase());
      if (!st && !run) {
        items.push(missingItem(rawKey, displayName));
      } else if (st && !run) {
        items.push(evaluateSingleCommitStatus(rawKey, displayName, st, statusOpts));
      } else if (!st && run) {
        items.push(evaluateSingleCheckRun(rawKey, displayName, run, minUpdatedAtMs));
      } else {
        const stEval = evaluateSingleCommitStatus(rawKey, displayName, st, statusOpts);
        const runEval = evaluateSingleCheckRun(rawKey, displayName, run, minUpdatedAtMs);
        items.push(EVAL_STATE_RANK[runEval.state] < EVAL_STATE_RANK[stEval.state] ? runEval : stEval);
      }
    }
  }

  const failed = items.filter(i => i.state === 'failed');
  const pending = items.filter(i => i.state === 'pending');
  const missing = items.filter(i => i.state === 'missing');
  const overall: RequiredChecksEvaluation['overall'] = !items.length
    ? 'pending'
    : failed.length
      ? 'failed'
      : pending.length || missing.length
        ? 'pending'
        : 'passed';
  return { overall, items, failed, pending, missing };
}

/** Matches a GitHub Actions branch glob pattern (e.g. `launchpad-queue/**`, `**`, `*`) against a candidate branch. */
function matchWorkflowBranchGlob(pattern: string, branch: string): boolean {
  const clean = pattern.trim();
  if (!clean || clean.startsWith('!')) return false;
  // Convert GitHub Actions glob to regex: `**` matches any path segments, `*` matches within one segment.
  let regex = '^';
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === '*' && clean[i + 1] === '*') {
      regex += '.*';
      i++;
    } else if (clean[i] === '*') {
      regex += '[^/]*';
    } else if (clean[i] === '?') {
      regex += '[^/]';
    } else {
      regex += clean[i]!.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  regex += '$';
  try {
    return new RegExp(regex).test(branch);
  } catch {
    return false;
  }
}

export type WorkflowLaunchpadQueueTriggerKind = 'explicit' | 'unrestricted' | 'none';

/**
 * Classifies how a GitHub Actions workflow YAML triggers on `push` to `launchpad-queue/<baseBranch>/pr-1-0123456789ab`:
 * - `'explicit'`: `on.push.branches` explicitly targets `launchpad-queue/...` (not a catch-all glob).
 * - `'unrestricted'`: triggers `launchpad-queue/...` via an unrestricted `push` trigger (e.g. `on: push`, `on: [push]`,
 *   `on.push` without `branches`, catch-all `branches: ['**']`, or `branches-ignore` that does not exclude `launchpad-queue/**`).
 *   Administrators must be warned about these workflows (e.g. deploy workflows) before/when enabling `temp_branch` mode.
 * - `'none'`: does not trigger on `launchpad-queue/<baseBranch>/...`.
 */
export function classifyWorkflowLaunchpadQueueTrigger(yamlContent: string, baseBranch: string): WorkflowLaunchpadQueueTriggerKind {
  const sampleBranch = `${PLATFORM_QUEUE_BRANCH_PREFIX}${baseBranch}/pr-1-0123456789ab`;
  let doc: unknown;
  try {
    doc = YAML.parse(yamlContent);
  } catch {
    return 'none';
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return 'none';
  const record = doc as Record<string, unknown>;
  const onNode = record.on ?? record.true;
  if (onNode == null) return 'none';
  if (typeof onNode === 'string') {
    return onNode.trim() === 'push' ? 'unrestricted' : 'none';
  }
  if (Array.isArray(onNode)) {
    return onNode.some(item => typeof item === 'string' && item.trim() === 'push') ? 'unrestricted' : 'none';
  }
  if (typeof onNode !== 'object') return 'none';
  const onObj = onNode as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(onObj, 'push')) return 'none';
  const push = onObj.push;
  // `on: { push: null }` or `on: { push: {} }` triggers on all branch pushes.
  if (push == null) return 'unrestricted';
  if (typeof push !== 'object' || Array.isArray(push)) return 'none';
  const pushObj = push as Record<string, unknown>;
  const branches = Array.isArray(pushObj.branches) ? pushObj.branches.map(String) : null;
  const branchesIgnore = Array.isArray(pushObj['branches-ignore']) ? pushObj['branches-ignore'].map(String) : null;

  if (branches && branches.length > 0) {
    let matched = false;
    let matchedExplicit = false;
    let matchedUnrestricted = false;
    for (const pat of branches) {
      const clean = pat.trim();
      if (clean.startsWith('!')) {
        if (matchWorkflowBranchGlob(clean.slice(1), sampleBranch)) {
          matched = false;
          matchedExplicit = false;
          matchedUnrestricted = false;
        }
      } else if (matchWorkflowBranchGlob(clean, sampleBranch)) {
        matched = true;
        if (clean.startsWith(PLATFORM_QUEUE_BRANCH_PREFIX) || clean === 'launchpad-queue/**') {
          matchedExplicit = true;
        } else {
          matchedUnrestricted = true;
        }
      }
    }
    if (!matched) return 'none';
    if (matchedExplicit && !matchedUnrestricted) return 'explicit';
    return 'unrestricted';
  }
  if (branchesIgnore && branchesIgnore.length > 0) {
    let ignored = false;
    for (const pat of branchesIgnore) {
      const clean = pat.trim();
      if (clean.startsWith('!')) {
        if (matchWorkflowBranchGlob(clean.slice(1), sampleBranch)) ignored = false;
      } else if (matchWorkflowBranchGlob(clean, sampleBranch)) {
        ignored = true;
      }
    }
    return ignored ? 'none' : 'unrestricted';
  }
  // If only `tags` / `tags-ignore` is configured without `branches`, branch pushes do not trigger.
  if (pushObj.tags !== undefined || pushObj['tags-ignore'] !== undefined) return 'none';
  return 'unrestricted';
}

/**
 * Checks whether a parsed GitHub Actions workflow YAML triggers on `push` to `launchpad-queue/<baseBranch>/pr-1-0123456789ab`.
 * Also handles YAML 1.1 quirk where unquoted `on:` parses as boolean key `true`.
 */
export function workflowTriggersLaunchpadQueue(yamlContent: string, baseBranch: string): boolean {
  return classifyWorkflowLaunchpadQueueTrigger(yamlContent, baseBranch) !== 'none';
}

export function workflowHasWorkflowDispatch(yamlContent: string): boolean {
  let doc: unknown;
  try {
    doc = YAML.parse(yamlContent);
  } catch {
    return false;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;
  const record = doc as Record<string, unknown>;
  const onNode = record.on ?? record.true;
  if (typeof onNode === 'string') return onNode.trim() === 'workflow_dispatch';
  if (Array.isArray(onNode)) return onNode.some(item => typeof item === 'string' && item.trim() === 'workflow_dispatch');
  if (onNode && typeof onNode === 'object') {
    return Object.prototype.hasOwnProperty.call(onNode, 'workflow_dispatch');
  }
  return false;
}

export interface RepositoryMergeCapabilities {
  allow_merge_commit: boolean;
  allow_squash_merge: boolean;
  allow_rebase_merge: boolean;
  default_branch: string;
}

export async function readRepositoryMergeCapabilities(github: Pick<GitHub, 'request' | 'path' | 'defaultBranch'>): Promise<RepositoryMergeCapabilities> {
  const repo = await github.request('GET', github.path(''));
  return {
    allow_merge_commit: repo?.allow_merge_commit !== false,
    allow_squash_merge: repo?.allow_squash_merge !== false,
    allow_rebase_merge: repo?.allow_rebase_merge !== false,
    default_branch: typeof repo?.default_branch === 'string' && repo.default_branch ? repo.default_branch : github.defaultBranch || 'main',
  };
}

export function isMergeMethodAllowed(method: MergeQueueMethod, caps: RepositoryMergeCapabilities): boolean {
  if (method === 'merge') return caps.allow_merge_commit;
  if (method === 'squash') return caps.allow_squash_merge;
  return caps.allow_rebase_merge;
}

export function allowedMergeMethods(caps: RepositoryMergeCapabilities): MergeQueueMethod[] {
  const list: MergeQueueMethod[] = [];
  if (caps.allow_squash_merge) list.push('squash');
  if (caps.allow_merge_commit) list.push('merge');
  if (caps.allow_rebase_merge) list.push('rebase');
  return list;
}

export interface QueueWorkflowScanResult {
  explicitWorkflows: string[];
  unrestrictedPushWorkflows: string[];
  matchingWorkflows: string[];
}

/** Scans `.github/workflows/*.{yml,yaml}` on `baseBranch` to identify explicit `launchpad-queue/**` triggers and unrestricted `push` workflows. */
export async function scanLaunchpadQueueWorkflows(
  github: Pick<GitHub, 'request' | 'path'>,
  baseBranch: string,
): Promise<QueueWorkflowScanResult> {
  const entries = await github.request(
    'GET',
    github.path(`/contents/.github/workflows?ref=${encodeURIComponent(baseBranch)}`),
    undefined,
    true,
  );
  const files = Array.isArray(entries)
    ? entries.filter((item: any) => item?.type === 'file' && /\.(?:ya?ml)$/i.test(String(item?.name || '')))
    : [];
  const explicitWorkflows: string[] = [];
  const unrestrictedPushWorkflows: string[] = [];
  for (const file of files.slice(0, 60)) {
    const filePath = String(file.path || `.github/workflows/${file.name}`);
    try {
      const contentRes = await github.request(
        'GET',
        github.path(`/contents/${filePath.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(baseBranch)}`),
        undefined,
        true,
      );
      if (!contentRes || typeof contentRes.content !== 'string') continue;
      const decoded = Buffer.from(contentRes.content, 'base64').toString('utf8');
      const kind = classifyWorkflowLaunchpadQueueTrigger(decoded, baseBranch);
      if (kind === 'explicit') explicitWorkflows.push(String(file.name));
      else if (kind === 'unrestricted') unrestrictedPushWorkflows.push(String(file.name));
    } catch {
      // Ignore single unreadable workflow file; others may still match.
    }
  }
  return {
    explicitWorkflows,
    unrestrictedPushWorkflows,
    matchingWorkflows: [...explicitWorkflows, ...unrestrictedPushWorkflows],
  };
}

export type EnablementValidationResult =
  | {
      ok: true;
      capabilities: RepositoryMergeCapabilities;
      matchingWorkflows: string[];
      explicitWorkflows: string[];
      unrestrictedPushWorkflows: string[];
    }
  | { ok: false; code: string; detail: string; allowed_methods?: MergeQueueMethod[] };

/**
 * Strong pre-enablement check enforced whenever an administrator enables the LaunchPad platform merge queue:
 * 1. At least one required check (`status:*` or `check:*`) must be configured.
 * 2. The chosen `merge_method` must be allowed by GitHub repository settings (`allow_*_merge`).
 * 3. In `temp_branch` mode, at least one workflow under `.github/workflows/` on `baseBranch` must trigger on
 *    `push` to `launchpad-queue/**`.
 * 4. In `pr_checks_reverify` mode, if `reverifyWorkflow` is specified, verify that workflow file exists on `baseBranch`
 *    and supports `workflow_dispatch` (when specified as a filename).
 */
export async function validateMergeQueueEnablement(
  github: Pick<GitHub, 'request' | 'path' | 'defaultBranch'>,
  params: {
    baseBranch: string;
    validationMode: MergeQueueValidationMode;
    mergeMethod: MergeQueueMethod;
    requiredChecks: readonly { check_key: string; display_name: string }[];
    reverifyWorkflow?: string | null;
  },
): Promise<EnablementValidationResult> {
  if (!params.requiredChecks.length) {
    return {
      ok: false,
      code: 'required_checks_empty',
      detail: '开启平台合并队列前至少需要配置 1 个必需检查（支持 Commit Status 与 Check Run）。',
    };
  }

  let capabilities: RepositoryMergeCapabilities;
  try {
    capabilities = await readRepositoryMergeCapabilities(github);
  } catch {
    return {
      ok: false,
      code: 'repository_settings_unreadable',
      detail: '无法读取 GitHub 仓库合入设置（allow_*_merge），请确认应用令牌权限后重试。',
    };
  }

  if (!isMergeMethodAllowed(params.mergeMethod, capabilities)) {
    const allowed = allowedMergeMethods(capabilities);
    return {
      ok: false,
      code: 'merge_method_not_allowed',
      detail: `当前 GitHub 仓库未启用 ${params.mergeMethod} 合入方式（仓库允许：${allowed.join(' / ') || '无'}）。`,
      allowed_methods: allowed,
    };
  }

  const matchingWorkflows: string[] = [];
  let explicitWorkflows: string[] = [];
  let unrestrictedPushWorkflows: string[] = [];
  if (params.validationMode === 'temp_branch') {
    let scan: QueueWorkflowScanResult;
    try {
      scan = await scanLaunchpadQueueWorkflows(github, params.baseBranch);
    } catch {
      return {
        ok: false,
        code: 'workflows_unreadable',
        detail: `无法读取目标分支 ${params.baseBranch} 的 .github/workflows/ 目录，无法确认是否包含 launchpad-queue/** 触发配置。`,
      };
    }
    explicitWorkflows = scan.explicitWorkflows;
    unrestrictedPushWorkflows = scan.unrestrictedPushWorkflows;
    matchingWorkflows.push(...scan.matchingWorkflows);
    if (!matchingWorkflows.length) {
      return {
        ok: false,
        code: 'temp_branch_workflow_trigger_missing',
        detail: `目标分支 ${params.baseBranch} 的 .github/workflows/ 中未检测到监听 launchpad-queue/** 的 push 工作流。请在工作流添加 on.push.branches: ['launchpad-queue/**']，或改用「PR 门禁复验模式」。`,
      };
    }
  } else if (params.reverifyWorkflow && /\.(?:ya?ml)$/i.test(params.reverifyWorkflow)) {
    const cleanName = params.reverifyWorkflow.replace(/^\.github\/workflows\//, '');
    const wfPath = `.github/workflows/${cleanName}`;
    try {
      const contentRes = await github.request(
        'GET',
        github.path(`/contents/${wfPath.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(params.baseBranch)}`),
        undefined,
        true,
      );
      if (!contentRes || typeof contentRes.content !== 'string') {
        return {
          ok: false,
          code: 'reverify_workflow_not_found',
          detail: `目标分支 ${params.baseBranch} 上找不到复验工作流 ${wfPath}。`,
        };
      }
      const decoded = Buffer.from(contentRes.content, 'base64').toString('utf8');
      if (!workflowHasWorkflowDispatch(decoded)) {
        return {
          ok: false,
          code: 'reverify_workflow_missing_dispatch',
          detail: `复验工作流 ${wfPath} 未声明 workflow_dispatch 触发器，主干前进后将无法自动触发复验。`,
        };
      }
      matchingWorkflows.push(cleanName);
    } catch {
      return {
        ok: false,
        code: 'reverify_workflow_unreadable',
        detail: `无法读取复验工作流 ${wfPath}，请确认文件名及权限。`,
      };
    }
  }

  return { ok: true, capabilities, matchingWorkflows, explicitWorkflows, unrestrictedPushWorkflows };
}

/** Determines whether a GitHub PR object originates from a fork (or a deleted head fork repository). */
export function isForkPullRequest(pr: any): boolean {
  const head = pr?.head;
  const base = pr?.base;
  if (head && typeof head === 'object' && Object.prototype.hasOwnProperty.call(head, 'repo') && head.repo === null) {
    // GitHub sets `head.repo = null` when the contributor deleted their fork repository.
    return true;
  }
  const headRepo = head?.repo;
  const baseRepo = base?.repo;
  if (headRepo && baseRepo) {
    if (headRepo.id != null && baseRepo.id != null) {
      return String(headRepo.id) !== String(baseRepo.id);
    }
    if (typeof headRepo.full_name === 'string' && typeof baseRepo.full_name === 'string') {
      return headRepo.full_name.toLowerCase() !== baseRepo.full_name.toLowerCase();
    }
  }
  if (headRepo?.fork === true) return true;
  if (typeof head?.label === 'string' && typeof base?.label === 'string') {
    const headOwner = head.label.split(':')[0]?.toLowerCase();
    const baseOwner = base.label.split(':')[0]?.toLowerCase();
    if (headOwner && baseOwner && headOwner !== baseOwner) return true;
  }
  return false;
}

export interface ForkApprovalCheckResult {
  allowed: boolean;
  approvedBy: string | null;
  reason?: string;
}

/**
 * Enforces the Fork PR security boundary (aligned with GitHub's native merge queue policy):
 * - A Fork PR may enter and stay in the platform merge queue ONLY if a human maintainer with write/maintain/admin
 *   repository access has either:
 *     (a) explicitly requested/confirmed enqueueing this exact `headSha` (e.g. console maintainer action, verified
 *         maintainer `merge_request`, or interactive personal delegate), OR
 *     (b) submitted an active (non-dismissed, non-superseded) `APPROVED` GitHub review pinned to this exact `headSha`.
 * - Furthermore, if any human maintainer's latest review on this PR is `CHANGES_REQUESTED`, or if a previously
 *   relied-upon `github_review:<id>` approval is dismissed/superseded, the Fork PR is immediately rejected / evicted.
 */
export async function verifyForkPrMaintainerApproval(
  store: Store,
  github: Pick<GitHub, 'pages' | 'path'>,
  repositoryId: string,
  prNumber: number,
  lockedHeadSha: string,
  options: {
    explicitApprover?: string | null;
    priorApprovedBy?: string | null;
  } = {},
): Promise<ForkApprovalCheckResult> {
  const sha = lockedHeadSha.toLowerCase();
  let reviews: any[];
  try {
    reviews = await github.pages(github.path(`/pulls/${prNumber}/reviews`));
  } catch {
    return {
      allowed: false,
      approvedBy: null,
      reason: '无法读取 Fork PR 的维护者检视记录，按安全默认拒绝入队/继续验证。',
    };
  }

  // Track each human reviewer's latest decisive review state (`APPROVED` / `CHANGES_REQUESTED` / `DISMISSED`).
  const latestByUser = new Map<string, { state: string; commitId: string; login: string }>();
  for (const rev of reviews) {
    if (!rev || typeof rev !== 'object') continue;
    const user = rev.user;
    if (!user || user.type === 'Bot' || user.id == null) continue;
    const userId = String(user.id);
    const state = String(rev.state || '').toUpperCase();
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(state)) continue;
    const commitId = typeof rev.commit_id === 'string' ? rev.commit_id.toLowerCase() : '';
    latestByUser.set(userId, { state, commitId, login: String(user.login || userId) });
  }

  let validMaintainerApprover: { userId: string; login: string } | null = null;
  for (const [userId, info] of latestByUser) {
    const isMaint = await githubMaintainer(store, repositoryId, userId);
    if (!isMaint) continue;
    // Any active maintainer CHANGES_REQUESTED vetoes Fork PR execution even if previously approved.
    if (info.state === 'CHANGES_REQUESTED') {
      return {
        allowed: false,
        approvedBy: null,
        reason: `维护者 @${info.login} 对该 Fork PR 提交了修改要求（CHANGES_REQUESTED），已禁止/移出队列。`,
      };
    }
    if (info.state === 'APPROVED' && info.commitId === sha) {
      validMaintainerApprover = { userId, login: info.login };
    }
  }

  // If this entry previously relied on a GitHub review approval, that review (or another maintainer's exact-SHA
  // approval) must still be active; dismissal immediately evicts it.
  if (options.priorApprovedBy?.startsWith('github_review:')) {
    if (validMaintainerApprover) {
      return { allowed: true, approvedBy: `github_review:${validMaintainerApprover.userId}:${validMaintainerApprover.login}` };
    }
    return {
      allowed: false,
      approvedBy: null,
      reason: `Fork PR 对当前提交 ${sha.slice(0, 12)} 的维护者批准已被撤销或失效，已立即移出队列。`,
    };
  }

  if (options.explicitApprover) {
    return { allowed: true, approvedBy: options.explicitApprover };
  }
  if (options.priorApprovedBy?.startsWith('explicit:')) {
    return { allowed: true, approvedBy: options.priorApprovedBy };
  }
  if (validMaintainerApprover) {
    return { allowed: true, approvedBy: `github_review:${validMaintainerApprover.userId}:${validMaintainerApprover.login}` };
  }

  return {
    allowed: false,
    approvedBy: null,
    reason: `Fork PR 必须先由具备仓库写权限的人类维护者对当前精确提交 ${sha.slice(0, 12)} 提交 APPROVED 检视或显式确认入队，才能进入平台合并队列。`,
  };
}

export interface MergeQueueCommentCommand {
  action: 'enqueue' | 'dequeue';
  raw: string;
  /** Optional 7–40 char hex commit SHA prefix explicitly pinned by the commenter (e.g. `/enqueue 1a2b3c4d`). */
  expectedSha: string | null;
}

const ENQUEUE_CMD_RE = /^\/(?:enqueue|mq|merge-queue(?:\s+(?:add|enqueue))?)(?:\s+([0-9a-f]{7,40}))?$/i;
const DEQUEUE_CMD_RE = /^\/(?:dequeue|unqueue|merge-queue\s+(?:remove|cancel))$/i;

/**
 * Strips HTML comment spans (`<!-- ... -->`) using an index scanner rather than regex replacement so
 * nested/adjacent comment tokens cannot survive sanitization and unterminated `<!--` hides everything to EOF
 * (matching GitHub Markdown rendering).
 */
function stripHtmlComments(input: string): string {
  let out = '';
  let i = 0;
  while (i < input.length) {
    const start = input.indexOf('<!--', i);
    if (start < 0) {
      out += input.slice(i);
      break;
    }
    out += input.slice(i, start);
    const end = input.indexOf('-->', start + 4);
    if (end < 0) {
      break;
    }
    i = end + 3;
  }
  return out;
}

/**
 * Parses deterministic slash commands from a GitHub PR comment (`issue_comment.created`),
 * ignoring HTML comments, fenced code blocks, and `>` blockquotes so quoting a command in
 * discussion or documentation never triggers queue mutations.
 *
 * Supported standalone lines (case-insensitive):
 * - Enqueue: `/enqueue [sha]`, `/merge-queue [sha]`, `/merge-queue add [sha]`, `/merge-queue enqueue [sha]`, `/mq [sha]`
 * - Dequeue: `/dequeue`, `/unqueue`, `/merge-queue remove`, `/merge-queue cancel`
 * Returns `null` if no command is found or if both enqueue and dequeue appear in the same comment.
 */
export function parseMergeQueueCommentCommand(body: unknown): MergeQueueCommentCommand | null {
  if (typeof body !== 'string' || !body.trim()) return null;
  const withoutComments = stripHtmlComments(body);
  const lines = withoutComments.split(/\r?\n/);
  let inFence: string | null = null;
  let found: MergeQueueCommentCommand | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!inFence) inFence = marker;
      else if (inFence === marker) inFence = null;
      continue;
    }
    if (inFence) continue;
    if (trimmed.startsWith('>')) continue;

    let cmd: MergeQueueCommentCommand | null = null;
    const enqMatch = ENQUEUE_CMD_RE.exec(trimmed);
    if (enqMatch) {
      cmd = { action: 'enqueue', raw: trimmed, expectedSha: enqMatch[1] ? enqMatch[1].toLowerCase() : null };
    } else if (DEQUEUE_CMD_RE.test(trimmed)) {
      cmd = { action: 'dequeue', raw: trimmed, expectedSha: null };
    }
    if (!cmd) continue;

    if (found && found.action !== cmd.action) {
      // Conflicting commands in the same comment -> refuse ambiguously (fail closed).
      return null;
    }
    found = cmd;
  }
  return found;
}
