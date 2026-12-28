import { GitHub } from '../github/client.js';
import { CODE_REVIEW_CHECK_NAME, normalizeReviewCheckName } from './check-names.js';
import { HEX40 } from '../github/git-push.js';
import { Redactor, TaskError } from '../agent/common.js';
import type { Row, Store } from '../storage/database.js';
import { insertTaskLog, taskInput } from '../storage/payloads.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { readRepository } from '../tasks/repo/reads.js';
import { grantedWrites, reviewCheckGates } from '../tasks/grants.js';
import { ownedBotPr, readBotBranchQaPass } from './repo.js';
import {
  clipCheckSummary, clipCheckTitle, codeReviewCheckOutput, humanDismissOverrideCheckOutput,
  type CodeReviewCheckAnnotation, type CodeReviewCheckInput, type CodeReviewCheckOutput, type HumanDismissOverrideCheckInput,
} from './check-output.js';

export { CODE_REVIEW_CHECK_NAME, REVIEW_CHECK_NAME_PATTERN, normalizeReviewCheckName } from './check-names.js';
export {
  buildCodeReviewAnnotations, codeReviewCheckOutput, humanDismissOverrideCheckOutput,
  type CodeReviewCheckAnnotation, type CodeReviewCheckInput, type CodeReviewCheckOutput,
  type HumanDismissOverrideCheckInput, type HumanDismissOverrideCheckOutput, type HumanDismissOverrideFinding,
  type ReviewScanSummary, type ReviewVerdictSignal,
} from './check-output.js';

const MAX_CHECK_RUN_PAGES = 10;
const MAX_CLOCK_SKEW_CLAMP_MS = 5 * 60_000;

export interface CodeReviewCheckResult extends CodeReviewCheckOutput {
  id: number;
  checkName: string;
  updated: boolean;
  skipped?: string;
}

export interface StartCodeReviewCheckInput {
  headSha: string;
  checkName?: string;
  detail?: string;
  existingCheckRunId?: number | null;
}

export interface StartCodeReviewCheckResult {
  id: number;
  checkName: string;
  status: 'in_progress' | 'completed';
  title: string;
  summary: string;
  updated: boolean;
  skipped?: string;
}

export interface ConcludeCodeReviewCheckInput {
  headSha: string;
  checkName?: string;
  conclusion: 'success' | 'failure' | 'neutral';
  title: string;
  summary: string;
  existingCheckRunId?: number | null;
  onlyIfInProgress?: boolean;
  onlyIfNotCompleted?: boolean;
}

export interface ConcludeCodeReviewCheckResult {
  id: number;
  checkName: string;
  conclusion: 'success' | 'failure' | 'neutral';
  title: string;
  summary: string;
  updated: boolean;
  skipped?: string;
}

/**
 * Deterministically marks the PR head's `launchpad/code-review` Check Run as `success` in place after
 * a human dismisses the bot's blocking review, without invoking an LLM.
 */
export async function overrideCodeReviewCheckRun(
  github: GitHub,
  input: HumanDismissOverrideCheckInput,
): Promise<ConcludeCodeReviewCheckResult> {
  const output = humanDismissOverrideCheckOutput(input);
  return concludeCodeReviewCheckRun(github, {
    headSha: input.headSha,
    checkName: input.checkName,
    conclusion: 'success',
    title: output.title,
    summary: output.summary,
    existingCheckRunId: input.existingCheckRunId,
    onlyIfInProgress: false,
    onlyIfNotCompleted: false,
  });
}

function hasChecksWriteInstallation(github: GitHub): boolean {
  const installation = (github as any).installationPermissions;
  return !(installation && typeof installation === 'object' && installation.checks !== 'write');
}

function withChecksWrite<T>(github: GitHub, fn: (token?: string) => Promise<T>): Promise<T> {
  const permissions = (github as any).permissions && typeof (github as any).permissions === 'object' ? (github as any).permissions : {};
  if (permissions.checks === 'write') return fn(undefined);
  return github.withPermissions({ checks: 'write', metadata: 'read' }, token => fn(token));
}

export function resolveCheckRunTimestamp(minCompletedAt?: string | null, nowMs = Date.now()): { ms: number; iso: string } {
  const floorMs = minCompletedAt ? Date.parse(minCompletedAt) : NaN;
  const clampedFloor = Number.isFinite(floorMs) ? Math.min(floorMs, nowMs + MAX_CLOCK_SKEW_CLAMP_MS) : NaN;
  const ms = Number.isFinite(clampedFloor) ? Math.max(nowMs, clampedFloor) : nowMs;
  return { ms, iso: new Date(ms).toISOString() };
}

function matchesReviewExternalId(run: any, checkName: string, baseExternalId: string): boolean {
  if (run?.name !== checkName) return false;
  const ext = String(run?.external_id ?? '');
  return ext === baseExternalId || ext.startsWith(baseExternalId + ':');
}

function isStaleCheckRunForPullRequest(
  existing: any,
  minCompletedAt?: string | null,
  prNumber?: number | null,
): boolean {
  const floorMs = minCompletedAt ? Date.parse(minCompletedAt) : NaN;
  if (Number.isFinite(floorMs)) {
    const completedMs = Date.parse(String(existing?.completed_at ?? ''));
    const startedMs = Date.parse(String(existing?.started_at ?? ''));
    if (Number.isFinite(completedMs) && completedMs < floorMs) return true;
    if (Number.isFinite(startedMs) && startedMs < floorMs) return true;
  }
  const prNum = Number.isSafeInteger(Number(prNumber)) && Number(prNumber) > 0 ? Number(prNumber) : null;
  if (prNum !== null && Array.isArray(existing?.pull_requests)) {
    if (!existing.pull_requests.some((p: any) => Number(p?.number) === prNum)) return true;
  }
  return false;
}

async function inspectExistingCheckRuns(
  github: GitHub,
  headSha: string,
  checkName: string,
  externalId: string,
  token?: string,
): Promise<{ latest: any | null; usedExternalIds: Set<string> }> {
  let latest: any | null = null;
  const usedExternalIds = new Set<string>();
  for (let page = 1; page <= MAX_CHECK_RUN_PAGES; page++) {
    const listed = await github.request(
      'GET',
      github.path(`/commits/${headSha}/check-runs?check_name=${encodeURIComponent(checkName)}&filter=all&per_page=100&page=${page}`),
      undefined,
      false,
      token,
    );
    const runs = Array.isArray(listed?.check_runs) ? listed.check_runs : [];
    for (const run of runs) {
      if (run?.external_id != null) usedExternalIds.add(String(run.external_id));
      if (!matchesReviewExternalId(run, checkName, externalId)) continue;
      if (!latest || Number(run?.id ?? 0) >= Number(latest?.id ?? 0)) latest = run;
    }
    if (runs.length < 100) break;
  }
  return { latest, usedExternalIds };
}

async function findExistingCheckRun(
  github: GitHub,
  headSha: string,
  checkName: string,
  externalId: string,
  token?: string,
): Promise<any | null> {
  return (await inspectExistingCheckRuns(github, headSha, checkName, externalId, token)).latest;
}

/**
 * Creates or updates one `launchpad/*` Check Run for a commit. Existing runs are found by our external_id
 * marker (or optional `existingCheckRunId`) so re-running a review or push for the same head updates that run
 * instead of stacking history. When `minCompletedAt` or `prNumber` reveals an older pre-PR Check Run whose
 * timestamp predates the PR or whose `pull_requests` list omits the PR, a fresh Check Run is created via POST
 * so GitHub records `completed_at >= pr.created_at` and links the PR cleanly.
 */
export async function upsertCodeReviewCheckRun(github: GitHub, input: CodeReviewCheckInput, token?: string): Promise<CodeReviewCheckResult> {
  const headSha = String(input.headSha || '').toLowerCase();
  if (!HEX40.test(headSha)) throw new Error('invalid_check_run_head_sha');
  const checkName = normalizeReviewCheckName(input.checkName);
  const output = codeReviewCheckOutput(input);
  const externalId = `${checkName}:${headSha}`;
  const timestamp = resolveCheckRunTimestamp(input.minCompletedAt);
  const payload = {
    status: 'completed',
    conclusion: output.conclusion,
    completed_at: timestamp.iso,
    output: {
      title: output.title,
      summary: output.summary,
      ...(output.annotations.length ? { annotations: output.annotations } : {}),
    },
  };
  const knownId = Number.isSafeInteger(Number(input.existingCheckRunId)) && Number(input.existingCheckRunId) > 0
    ? Number(input.existingCheckRunId)
    : null;
  if (knownId !== null) {
    const patched = await github.request('PATCH', github.path(`/check-runs/${knownId}`), payload, true, token);
    if (patched && typeof patched === 'object' && patched.id) {
      return { ...output, checkName, id: Number(patched.id ?? knownId), updated: true };
    }
  }
  const { latest: existing, usedExternalIds } = await inspectExistingCheckRuns(github, headSha, checkName, externalId, token);
  if (existing && !isStaleCheckRunForPullRequest(existing, input.minCompletedAt, input.prNumber)) {
    const updated = await github.request('PATCH', github.path(`/check-runs/${existing.id}`), payload, false, token);
    return { ...output, checkName, id: Number(updated?.id ?? existing.id), updated: true };
  }
  let createExternalId = externalId;
  if (existing) {
    const prNum = Number.isSafeInteger(Number(input.prNumber)) && Number(input.prNumber) > 0 ? Number(input.prNumber) : null;
    const scoped = prNum !== null ? `${externalId}:pr-${prNum}` : `${externalId}:${timestamp.ms}`;
    createExternalId = !usedExternalIds.has(scoped)
      ? scoped
      : !usedExternalIds.has(`${scoped}:${timestamp.ms}`)
        ? `${scoped}:${timestamp.ms}`
        : `${scoped}:${timestamp.ms}-${usedExternalIds.size + 1}`;
  }
  const created = await github.request('POST', github.path('/check-runs'), {
    name: checkName,
    head_sha: headSha,
    external_id: createExternalId,
    started_at: timestamp.iso,
    ...payload,
  }, false, token);
  return { ...output, checkName, id: Number(created?.id ?? 0), updated: false };
}

/** Posts the completed check run with the installation's `checks: write` permission, reusing an existing token that has it. */
export async function postCodeReviewCheckRun(github: GitHub, input: CodeReviewCheckInput): Promise<CodeReviewCheckResult> {
  const checkName = normalizeReviewCheckName(input.checkName);
  if (!hasChecksWriteInstallation(github)) {
    return { ...codeReviewCheckOutput(input), checkName, id: 0, updated: false, skipped: 'checks_permission_missing' };
  }
  return withChecksWrite(github, token => upsertCodeReviewCheckRun(github, input, token));
}

export interface BotPrCheckRunCandidate {
  prNumber: number;
  branch: string;
  headSha: string;
  minCompletedAt?: string | null;
  trigger: 'pr_opened' | 'pr_ready_for_review';
}

/**
 * Publishes a green `launchpad/code-review` Check Run for a newly opened or un-drafted Bot PR ONLY when
 * `(repository_id, branch, head_sha)` has an exact verified QA pass recorded by `push_bot_branch` in
 * `bot_branch_qa_passes` and matches an owned Bot PR in the same repository. Uses an isolated short-lived
 * `{ checks: 'write', metadata: 'read' }` installation token and never throws back to break PR writes/webhooks.
 */
export async function publishBotPrCodeReviewCheckRunIfVerified(params: {
  store: Store;
  repository: Row;
  candidate: BotPrCheckRunCandidate;
  redactor?: Redactor;
  guard?: () => Promise<void>;
  apiUrl?: string;
  taskId?: string | null;
}): Promise<CodeReviewCheckResult | null> {
  const { store, repository, candidate } = params;
  const repositoryId = String(repository.id);
  const headSha = String(candidate.headSha || '').trim().toLowerCase();
  const branch = String(candidate.branch || '').trim();
  if (!Number.isSafeInteger(candidate.prNumber) || candidate.prNumber < 1 || !branch || !HEX40.test(headSha)) {
    return null;
  }

  const qaPass = await readBotBranchQaPass(store, repositoryId, branch, headSha);
  if (!qaPass) return null;

  const owned = await ownedBotPr(store, repositoryId, candidate.prNumber);
  if (!owned || String(owned.head_repository_id) !== repositoryId || String(owned.branch) !== branch) {
    return null;
  }

  const redactor = params.redactor ?? new Redactor();
  const guard = params.guard ?? (async () => {});
  const logTaskId = String(params.taskId || qaPass.task_id || owned.source_task_id || '').trim();
  const writeTaskLog = async (entry: Record<string, unknown>) => {
    if (!logTaskId) return;
    await insertTaskLog(store, { id: logTaskId, repository_id: repositoryId }, JSON.stringify(entry)).catch(() => {});
  };

  const gates = reviewCheckGates(await readPolicy(store, repositoryId));
  const github = new GitHub(store, repository, redactor, guard, params.apiUrl);
  github.purpose = 'review';
  try {
    try {
      await github.connect(false, { checks: 'write' }, { checks: 'write', metadata: 'read' }, false);
    } catch (error) {
      if (error instanceof TaskError && error.code === 'github_permissions_insufficient') {
        const skippedResult: CodeReviewCheckResult = {
          ...codeReviewCheckOutput({
            headSha,
            source: 'bot',
            qaOutcome: qaPass.qa_outcome,
            blockingConclusion: gates.blocking_conclusion,
          }),
          checkName: CODE_REVIEW_CHECK_NAME,
          id: 0,
          updated: false,
          skipped: 'checks_permission_missing',
        };
        await writeTaskLog({
          type: 'review_check_run',
          source: 'bot',
          trigger: candidate.trigger,
          pr_number: candidate.prNumber,
          head_sha: headSha,
          id: 0,
          updated: false,
          conclusion: skippedResult.conclusion,
          skipped: 'checks_permission_missing',
        });
        return skippedResult;
      }
      throw error;
    }

    const result = await postCodeReviewCheckRun(github, {
      headSha,
      source: 'bot',
      qaOutcome: qaPass.qa_outcome,
      blockingConclusion: gates.blocking_conclusion,
      prNumber: candidate.prNumber,
      minCompletedAt: candidate.minCompletedAt,
    });
    await writeTaskLog({
      type: 'review_check_run',
      source: 'bot',
      trigger: candidate.trigger,
      pr_number: candidate.prNumber,
      head_sha: headSha,
      id: result.id,
      updated: result.updated,
      conclusion: result.conclusion,
      ...(result.skipped ? { skipped: result.skipped } : {}),
    });
    return result;
  } catch (error) {
    const code = error instanceof TaskError ? error.code : 'review_check_run_failed';
    const detail = redactor.text(error instanceof Error ? error.message : String(error)).slice(0, 500);
    await writeTaskLog({
      type: 'review_check_run_failed',
      source: 'bot',
      trigger: candidate.trigger,
      pr_number: candidate.prNumber,
      head_sha: headSha,
      code,
      detail,
    });
    console.error(`[review] failed to publish bot PR #${candidate.prNumber} check run (${candidate.trigger}, ${code}): ${detail}`);
    return null;
  } finally {
    await github.revokeTokens('bot_pr_check_run').catch(() => {});
  }
}

export interface NamedCheckRunInput {
  checkName: string;
  headSha: string;
  /** `failure` is published only by a feature that enforces a rule, such as the approval gate in `enforced` mode. */
  conclusion: 'success' | 'neutral' | 'skipped' | 'failure';
  title: string;
  summary: string;
  annotations?: CodeReviewCheckAnnotation[];
  existingCheckRunId?: number | string | null;
}

/**
 * Creates or updates one completed `launchpad/*` Check Run for a commit, whatever feature owns it. An existing run of
 * the same name on the same head is found by its `external_id` marker and updated, so evaluating a head again never
 * stacks a second run. Returns `skipped` when the installation cannot write checks.
 */
export async function postNamedCheckRun(
  github: GitHub,
  input: NamedCheckRunInput,
): Promise<{ id: number; updated: boolean; skipped?: 'checks_permission_missing' }> {
  const checkName = normalizeReviewCheckName(input.checkName);
  if (!hasChecksWriteInstallation(github)) return { id: 0, updated: false, skipped: 'checks_permission_missing' };
  const headSha = String(input.headSha || '').toLowerCase();
  if (!HEX40.test(headSha)) throw new Error('invalid_check_run_head_sha');
  const externalId = `${checkName}:${headSha}`;
  const payload = {
    status: 'completed',
    conclusion: input.conclusion,
    completed_at: new Date().toISOString(),
    output: {
      title: input.title,
      summary: input.summary,
      ...(input.annotations?.length ? { annotations: input.annotations } : {}),
    },
  };
  return withChecksWrite(github, async token => {
    const knownId = Number.isSafeInteger(Number(input.existingCheckRunId)) && Number(input.existingCheckRunId) > 0
      ? Number(input.existingCheckRunId)
      : null;
    if (knownId !== null) {
      const patched = await github.request('PATCH', github.path(`/check-runs/${knownId}`), payload, true, token);
      if (patched && typeof patched === 'object' && patched.id) return { id: Number(patched.id ?? knownId), updated: true };
    }
    const existing = await findExistingCheckRun(github, headSha, checkName, externalId, token);
    if (existing) {
      // An unchanged result is not rewritten: re-posting identical output would only raise another check event.
      if (existing.status === 'completed' && existing.conclusion === payload.conclusion
        && existing.output?.title === payload.output.title && existing.output?.summary === payload.output.summary) {
        return { id: Number(existing.id ?? 0), updated: false };
      }
      const updated = await github.request('PATCH', github.path(`/check-runs/${existing.id}`), payload, false, token);
      return { id: Number(updated?.id ?? existing.id), updated: true };
    }
    const created = await github.request('POST', github.path('/check-runs'), {
      name: checkName,
      head_sha: headSha,
      external_id: externalId,
      ...payload,
    }, false, token);
    return { id: Number(created?.id ?? 0), updated: false };
  });
}

/** Marks a PR commit's review check run as `in_progress` when review starts or advances to a new head. */
export async function startCodeReviewCheckRun(github: GitHub, input: StartCodeReviewCheckInput): Promise<StartCodeReviewCheckResult> {
  const headSha = String(input.headSha || '').toLowerCase();
  if (!HEX40.test(headSha)) throw new Error('invalid_check_run_head_sha');
  const checkName = normalizeReviewCheckName(input.checkName);
  const title = '正在检视 PR…';
  const summary = clipCheckSummary([
    `提交：\`${headSha}\``,
    input.detail ? String(input.detail) : 'LaunchPad 正在对该提交执行代码检视，完成后会自动更新最终结果。',
  ].join('\n'));
  if (!hasChecksWriteInstallation(github)) {
    return { id: 0, checkName, status: 'in_progress', title, summary, updated: false, skipped: 'checks_permission_missing' };
  }
  const externalId = `${checkName}:${headSha}`;
  return withChecksWrite(github, async token => {
    const knownId = Number.isSafeInteger(Number(input.existingCheckRunId)) && Number(input.existingCheckRunId) > 0
      ? Number(input.existingCheckRunId)
      : null;
    const patchBody = { status: 'in_progress', output: { title, summary } };
    if (knownId !== null) {
      const fetched = await github.request('GET', github.path(`/check-runs/${knownId}`), undefined, true, token);
      if (fetched && typeof fetched === 'object' && fetched.id && matchesReviewExternalId(fetched, checkName, externalId)) {
        if (String(fetched.status || '') === 'completed') {
          return { id: Number(fetched.id), checkName, status: 'completed' as const, title, summary, updated: false, skipped: 'already_completed' };
        }
        const patched = await github.request('PATCH', github.path(`/check-runs/${knownId}`), patchBody, true, token);
        if (patched && typeof patched === 'object' && patched.id) {
          return { id: Number(patched.id ?? knownId), checkName, status: 'in_progress' as const, title, summary, updated: true };
        }
      }
    }
    const existing = await findExistingCheckRun(github, headSha, checkName, externalId, token);
    if (existing) {
      // GitHub's Checks API does not allow transitioning a completed Check Run back to in_progress (422);
      // preserve the prior verdict until publication updates it in place via existingCheckRunId.
      if (String(existing.status || '') === 'completed') {
        return { id: Number(existing.id), checkName, status: 'completed' as const, title, summary, updated: false, skipped: 'already_completed' };
      }
      const updated = await github.request('PATCH', github.path(`/check-runs/${existing.id}`), patchBody, false, token);
      return { id: Number(updated?.id ?? existing.id), checkName, status: 'in_progress' as const, title, summary, updated: true };
    }
    const created = await github.request('POST', github.path('/check-runs'), {
      name: checkName,
      head_sha: headSha,
      external_id: externalId,
      status: 'in_progress',
      started_at: new Date().toISOString(),
      output: { title, summary },
    }, false, token);
    return { id: Number(created?.id ?? 0), checkName, status: 'in_progress' as const, title, summary, updated: false };
  });
}

/**
 * Concludes an existing or pending review check run on terminal non-publish outcomes:
 * - Superseded head / closed or draft PR: `neutral` with `onlyIfInProgress: true` so completed verdicts stay intact.
 * - Fail-closed task error/cancellation: `failure` with `onlyIfNotCompleted: true` so already-published checks stay intact.
 */
export async function concludeCodeReviewCheckRun(github: GitHub, input: ConcludeCodeReviewCheckInput): Promise<ConcludeCodeReviewCheckResult> {
  const headSha = String(input.headSha || '').toLowerCase();
  if (!HEX40.test(headSha)) throw new Error('invalid_check_run_head_sha');
  const checkName = normalizeReviewCheckName(input.checkName);
  const title = clipCheckTitle(input.title);
  const summary = clipCheckSummary(input.summary);
  if (!hasChecksWriteInstallation(github)) {
    return { id: 0, checkName, conclusion: input.conclusion, title, summary, updated: false, skipped: 'checks_permission_missing' };
  }
  const externalId = `${checkName}:${headSha}`;
  return withChecksWrite(github, async token => {
    let existing: any = null;
    const knownId = Number.isSafeInteger(Number(input.existingCheckRunId)) && Number(input.existingCheckRunId) > 0
      ? Number(input.existingCheckRunId)
      : null;
    if (knownId !== null) {
      const fetched = await github.request('GET', github.path(`/check-runs/${knownId}`), undefined, true, token);
      if (fetched && typeof fetched === 'object' && fetched.id && matchesReviewExternalId(fetched, checkName, externalId)) {
        existing = fetched;
      }
    }
    if (!existing) existing = await findExistingCheckRun(github, headSha, checkName, externalId, token);

    const status = String(existing?.status || '');
    if (input.onlyIfInProgress && (!existing || (status !== 'in_progress' && status !== 'queued'))) {
      return { id: Number(existing?.id ?? 0), checkName, conclusion: input.conclusion, title, summary, updated: false, skipped: 'not_in_progress' };
    }
    if (input.onlyIfNotCompleted && existing && status === 'completed') {
      return { id: Number(existing.id ?? 0), checkName, conclusion: input.conclusion, title, summary, updated: false, skipped: 'already_completed' };
    }
    const payload = {
      status: 'completed',
      conclusion: input.conclusion,
      completed_at: new Date().toISOString(),
      output: { title, summary },
    };
    if (existing) {
      const updated = await github.request('PATCH', github.path(`/check-runs/${existing.id}`), payload, false, token);
      return { id: Number(updated?.id ?? existing.id), checkName, conclusion: input.conclusion, title, summary, updated: true };
    }
    const created = await github.request('POST', github.path('/check-runs'), {
      name: checkName,
      head_sha: headSha,
      external_id: externalId,
      ...payload,
    }, false, token);
    return { id: Number(created?.id ?? 0), checkName, conclusion: input.conclusion, title, summary, updated: false };
  });
}

const TERMINAL_UNPUBLISHED_CHECK_STATES = new Set(['superseded', 'failed', 'cancelled', 'needs_replan']);

/**
 * Settles a PR review task's Check Run when the task ends without publishing:
 * - Superseded or closed/draft PR -> `neutral` (only if currently `in_progress`, preserving completed verdicts).
 * - Terminal failure/cancellation/needs_replan -> fail-closed `failure` (unless already completed or fail-closed disabled,
 *   in which case any lingering `in_progress` run closes as `neutral`).
 */
export async function settleReviewCheckRunOnTaskEnd(
  store: Store,
  task: Row,
  currentStatus: string,
  currentErrorCode: string | null | undefined,
  githubUrl?: string,
): Promise<ConcludeCodeReviewCheckResult | null> {
  if (!TERMINAL_UNPUBLISHED_CHECK_STATES.has(currentStatus)) return null;
  if (Number(task.publication_started) === 1) return null;

  const input = (() => { try { return taskInput(store, task.input); } catch { return {}; } })();
  const startedCheck = input?.review_check_run && typeof input.review_check_run === 'object' ? input.review_check_run : null;
  const isPrTarget = task.kind === 'review.pr' || input?.target?.type === 'pr';
  if (!isPrTarget) return null;

  const writes = (await grantedWrites(store, String(task.id)).catch(() => null)) ?? [];
  if (writes.includes('pull_request')) return null;
  const isReviewTask = task.kind === 'review.pr'
    || writes.includes('review')
    || input?.intent === 'review'
    || input?.delivery === 'review'
    || input?.contract?.endpoint === 'review'
    || Boolean(startedCheck);
  if (!isReviewTask) return null;

  const headSha = String(task.head_sha || startedCheck?.head_sha || '').toLowerCase();
  if (!HEX40.test(headSha)) return null;

  const repo = await readRepository(store, String(task.repository_id));
  if (!repo) return null;
  const policy = await readPolicy(store, String(task.repository_id));
  const gates = reviewCheckGates(policy);
  const checkName = (() => {
    try { return normalizeReviewCheckName(startedCheck?.check_name); } catch { return CODE_REVIEW_CHECK_NAME; }
  })();
  const existingCheckRunId = startedCheck
    && String(startedCheck.head_sha || '').toLowerCase() === headSha
    && Number.isSafeInteger(Number(startedCheck.id))
    && Number(startedCheck.id) > 0
      ? Number(startedCheck.id)
      : null;

  const neutralClose = currentStatus === 'superseded' || currentErrorCode === 'object_closed_or_draft';
  const conclusion: 'failure' | 'neutral' = neutralClose || !gates.fail_closed ? 'neutral' : 'failure';
  const title = currentStatus === 'superseded'
    ? '已被新提交替代'
    : currentErrorCode === 'object_closed_or_draft'
      ? 'PR 已关闭或转为草稿'
      : conclusion === 'failure'
        ? '检视未完成'
        : '检视已终止';
  const reasonLine = currentErrorCode ? `（状态：${currentStatus}，原因：${currentErrorCode}）` : `（状态：${currentStatus}）`;
  const summary = neutralClose
    ? `提交：\`${headSha}\`\n本轮检视已结束${reasonLine}。`
    : conclusion === 'failure'
      ? `提交：\`${headSha}\`\nPR 检视未发布结果即终止${reasonLine}。按项目 fail-closed 策略标为红灯，修复或重试后会自动更新。`
      : `提交：\`${headSha}\`\nPR 检视未发布结果即终止${reasonLine}。`;

  const github = new GitHub(store, repo, new Redactor(), async () => {}, githubUrl);
  github.purpose = 'review';
  try {
    await github.connect(true, undefined, { checks: 'write' }, false);
    return await concludeCodeReviewCheckRun(github, {
      headSha,
      checkName,
      conclusion,
      title,
      summary,
      existingCheckRunId,
      onlyIfInProgress: neutralClose || !gates.fail_closed,
      onlyIfNotCompleted: conclusion === 'failure',
    });
  } catch {
    return null;
  } finally {
    await github.revokeTokens('review_check_settle').catch(() => {});
  }
}
