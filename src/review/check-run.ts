import { GitHub } from '../github/client.js';
import { CODE_REVIEW_CHECK_NAME } from './check-names.js';
import { HEX40 } from '../github/git-push.js';
import { publicText } from '../core/redaction.js';
import { Redactor, TaskError } from '../agent/common.js';
import type { Row, Store } from '../storage/database.js';
import { insertTaskLog, taskInput } from '../storage/payloads.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { readRepository } from '../tasks/repo/reads.js';
import { grantedWrites, reviewCheckGates, type ReviewCheckBlockingConclusion } from '../tasks/grants.js';
import { ownedBotPr, readBotBranchQaPass } from './repo.js';
import type { ReviewScanResult } from './pre-scan.js';

export { CODE_REVIEW_CHECK_NAME } from './check-names.js';
export const REVIEW_CHECK_NAME_PATTERN = /^launchpad\/[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_SUMMARY_CHARS = 4000;
const MAX_REVIEW_EXCERPT_CHARS = 1800;
const MAX_SCAN_ITEMS = 10;
const MAX_CHECK_RUN_PAGES = 10;
const MAX_ANNOTATIONS = 50;
const MAX_ANNOTATION_TITLE = 160;
const MAX_ANNOTATION_MESSAGE = 1000;
const MAX_CLOCK_SKEW_CLAMP_MS = 5 * 60_000;

export type ReviewScanSummary = Pick<ReviewScanResult, 'status' | 'findings' | 'truncated' | 'reason'> &
  Partial<Pick<ReviewScanResult, 'changed_files' | 'scanned_files'>>;

export type ReviewVerdictSignal = 'pass' | 'veto';

export interface CodeReviewCheckAnnotation {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: 'failure' | 'warning' | 'notice';
  message: string;
  title?: string;
}

export interface CodeReviewCheckInput {
  headSha: string;
  source: 'review' | 'bot';
  checkName?: string;
  scan?: ReviewScanSummary | null;
  actionableFindings?: number;
  totalFindings?: number;
  qaOutcome?: string | null;
  verdict?: ReviewVerdictSignal | null;
  blockingConclusion?: ReviewCheckBlockingConclusion;
  reviewSummary?: string | null;
  annotations?: CodeReviewCheckAnnotation[];
  existingCheckRunId?: number | null;
  prNumber?: number | null;
  minCompletedAt?: string | null;
  redactor?: Pick<Redactor, 'publicationPattern'> | null;
}

export interface CodeReviewCheckOutput {
  conclusion: 'success' | ReviewCheckBlockingConclusion;
  title: string;
  summary: string;
  annotations: CodeReviewCheckAnnotation[];
}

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

export interface HumanDismissOverrideFinding {
  title?: string | null;
  body_excerpt?: string | null;
  severity?: string | null;
  path?: string | null;
}

export interface HumanDismissOverrideCheckInput {
  headSha: string;
  reviewId: number;
  actorLogin: string;
  dismissedByAuthor: boolean;
  reason?: string | null;
  waivedFindings?: readonly HumanDismissOverrideFinding[];
  checkName?: string;
  existingCheckRunId?: number | null;
  prNumber?: number | null;
  minCompletedAt?: string | null;
  redactor?: Pick<Redactor, 'publicationPattern'> | null;
}

export interface HumanDismissOverrideCheckOutput {
  conclusion: 'success';
  title: string;
  summary: string;
}

const clip = (value: unknown, limit: number): string => {
  const text = String(value ?? '');
  return text.length > limit ? text.slice(0, limit - 1).trimEnd() + '…' : text;
};

const safeText = (value: unknown, redactor?: Pick<Redactor, 'publicationPattern'> | null): string => {
  const raw = String(value ?? '');
  if (!raw) return '';
  return redactor ? publicText(raw, redactor) : raw;
};

export function normalizeReviewCheckName(raw?: unknown): string {
  if (raw === undefined || raw === null || raw === '') return CODE_REVIEW_CHECK_NAME;
  if (typeof raw !== 'string') throw new Error('invalid_check_run_name');
  const trimmed = raw.trim();
  if (!REVIEW_CHECK_NAME_PATTERN.test(trimmed)) throw new Error('invalid_check_run_name');
  return trimmed;
}

/**
 * Converts blocking inline PR findings into GitHub Check Run annotations (max 50 per request).
 * Non-inline or non-actionable findings stay in the review summary without cluttering diff failure markers.
 */
export function buildCodeReviewAnnotations(
  findings: readonly any[],
  redactor?: Pick<Redactor, 'publicationPattern'> | null,
): CodeReviewCheckAnnotation[] {
  const annotations: CodeReviewCheckAnnotation[] = [];
  for (const finding of findings) {
    if (annotations.length >= MAX_ANNOTATIONS) break;
    if (!finding || finding.format !== 'inline' || finding.actionable !== true) continue;
    const path = typeof finding.path === 'string' ? finding.path.trim() : '';
    const line = Number(finding.line);
    if (!path || !Number.isSafeInteger(line) || line < 1) continue;
    const rawStart = finding.start_line !== undefined ? Number(finding.start_line) : line;
    const startLine = Number.isSafeInteger(rawStart) && rawStart >= 1 && rawStart <= line ? rawStart : line;
    const titleRaw = typeof finding.title === 'string' && finding.title.trim()
      ? finding.title.trim()
      : (typeof finding.id === 'string' && finding.id.trim() ? `${finding.id.trim()} 待修复问题` : '待修复问题');
    const messageRaw = safeText(finding.body ?? titleRaw, redactor).trim();
    if (!messageRaw) continue;
    annotations.push({
      path,
      start_line: startLine,
      end_line: line,
      annotation_level: 'failure',
      title: clip(safeText(titleRaw, redactor).replace(/[\r\n]+/g, ' '), MAX_ANNOTATION_TITLE),
      message: clip(messageRaw, MAX_ANNOTATION_MESSAGE),
    });
  }
  return annotations;
}

/**
 * A deterministic verdict for the `launchpad/code-review` Check Run. Blocking sources are explicit prompt/skill veto
 * (`verdict === 'veto'`), must-fix review findings (`actionable > 0`), high-severity deterministic pre-scan findings
 * (reused from `review_scan`), and — for a Bot PR — internal QA that did not pass. `verdict: 'pass'` can never
 * override actionable findings or deterministic pre-scan hits. An unavailable pre-scan never blocks a review by itself.
 */
export function codeReviewCheckOutput(input: CodeReviewCheckInput): CodeReviewCheckOutput {
  const scan = input.scan ?? null;
  const scanFindings = Array.isArray(scan?.findings) ? scan!.findings : [];
  const scanIssues = scan?.status === 'issues' || scanFindings.length > 0;
  const actionable = Number.isFinite(Number(input.actionableFindings)) ? Math.max(0, Math.trunc(Number(input.actionableFindings))) : 0;
  const total = Number.isFinite(Number(input.totalFindings)) ? Math.max(0, Math.trunc(Number(input.totalFindings))) : 0;
  const qaOutcome = String(input.qaOutcome ?? '');
  const qaPassed = qaOutcome === 'pass' || qaOutcome === 'pass_with_issues';
  const vetoed = input.verdict === 'veto';
  const blocking = vetoed || actionable > 0 || scanIssues || (input.source === 'bot' && !qaPassed);
  const blockingConclusion: ReviewCheckBlockingConclusion = input.blockingConclusion === 'failure' ? 'failure' : 'action_required';
  const head = String(input.headSha || '').toLowerCase();
  const lines: string[] = [`提交：\`${head || 'unknown'}\``];

  if (input.source === 'bot') {
    lines.push(`内部独立检视与 QA 验收：${qaPassed ? '通过' : '未通过'}${qaOutcome ? `（${qaOutcome}）` : ''}`);
    lines.push('确定性安全扫描（推送门禁）：通过');
  } else {
    const verdictNote = vetoed ? '（已否决）' : '';
    lines.push(`语义检视：${actionable} 条待修复问题，共 ${total} 条发现${verdictNote}`);
    if (scan) {
      const counts = [
        typeof scan.changed_files === 'number' ? `变更 ${scan.changed_files} 个文件` : '',
        typeof scan.scanned_files === 'number' ? `扫描 ${scan.scanned_files} 个文件` : '',
      ].filter(Boolean).join('，');
      lines.push(`确定性前置扫描（review_scan）：${String(scan.status || 'unknown')}（${scanFindings.length} 项命中${counts ? `，${counts}` : ''}${scan.reason ? `；原因：${clip(scan.reason, 160)}` : ''}）`);
    } else {
      lines.push('确定性前置扫描（review_scan）：未运行');
    }
  }

  if (scanFindings.length) {
    lines.push('', '扫描命中：');
    for (const finding of scanFindings.slice(0, MAX_SCAN_ITEMS)) {
      lines.push(`- ${clip(`${String(finding.rule || '')} ${String(finding.path || '')}`.trim(), 220)}`);
    }
    if (scanFindings.length > MAX_SCAN_ITEMS || scan?.truncated) {
      lines.push(`- …（其余 ${Math.max(0, scanFindings.length - MAX_SCAN_ITEMS)} 项已省略）`);
    }
  }
  if (vetoed && actionable === 0 && !scanIssues) {
    lines.push('', '检视结论为否决：请根据检视摘要修改并推送新提交后重新检视。');
  } else if (actionable > 0) {
    lines.push('', '存在待修复问题：修复并重新检视后会自动更新本检查。');
  }
  if (input.source === 'bot' && !qaPassed) lines.push('', '内部独立检视与 QA 未通过，本检查不会落绿。');

  const reviewExcerpt = safeText(input.reviewSummary ?? '', input.redactor).trim();
  if (reviewExcerpt) {
    lines.push('', '---', '', clip(reviewExcerpt, MAX_REVIEW_EXCERPT_CHARS));
  }

  const title = blocking
    ? (input.source === 'bot'
      ? '内部检视或 QA 未通过'
      : vetoed && actionable === 0 && !scanIssues
        ? '检视未通过：已否决'
        : '发现问题')
    : (input.source === 'bot' ? '内部检视与 QA 已通过' : '检视通过：未发现问题');

  const annotations = Array.isArray(input.annotations) ? input.annotations.slice(0, MAX_ANNOTATIONS) : [];
  return {
    conclusion: blocking ? blockingConclusion : 'success',
    title,
    summary: clip(lines.join('\n'), MAX_SUMMARY_CHARS),
    annotations,
  };
}

/**
 * Formats the deterministic green Check Run output when a human dismisses the bot's blocking
 * `CHANGES_REQUESTED` review via GitHub's native Dismiss review action. Transparently records the
 * actor, whether the PR author self-dismissed, the dismissal reason (when available), and a summary
 * of the original blocking findings waived for this commit.
 */
export function humanDismissOverrideCheckOutput(input: HumanDismissOverrideCheckInput): HumanDismissOverrideCheckOutput {
  const head = String(input.headSha || '').toLowerCase();
  const safeActor = safeText(input.actorLogin, input.redactor).replace(/[\r\n`]+/g, ' ').trim() || 'unknown';
  const safeReason = safeText(input.reason ?? '', input.redactor).replace(/\r\n/g, '\n').trim();
  const findings = Array.isArray(input.waivedFindings) ? input.waivedFindings : [];
  const title = clip(
    input.dismissedByAuthor
      ? `由 PR 作者 @${safeActor} 自行撤销阻断并放行`
      : `由 @${safeActor} 撤销阻断并放行`,
    160,
  );
  const lines: string[] = [
    `提交：\`${head || 'unknown'}\``,
    `操作人：\`@${safeActor}\`（${input.dismissedByAuthor ? 'PR 作者自行撤销' : '审阅人撤销'}，Review #${Number(input.reviewId) || 0}）`,
    `撤销理由：${safeReason ? clip(safeReason, 600) : '未填写'}`,
    `作用范围：已跟随 GitHub 原生 Dismiss review 权限放行当前提交 \`${head ? head.slice(0, 7) : 'unknown'}\` 及当时存在的阻塞项；后续推送新提交仍会正常检视。`,
  ];
  if (findings.length > 0) {
    lines.push('', `原阻塞项摘要（${findings.length} 项）：`);
    for (const item of findings.slice(0, MAX_SCAN_ITEMS)) {
      const sev = typeof item?.severity === 'string' && item.severity.trim() ? `[${item.severity.trim()}] ` : '';
      const rawLabel = (typeof item?.title === 'string' && item.title.trim())
        || (typeof item?.body_excerpt === 'string' && item.body_excerpt.trim())
        || '待修复问题';
      const label = clip(safeText(rawLabel, input.redactor).replace(/[\r\n]+/g, ' ').trim(), 200);
      const path = typeof item?.path === 'string' && item.path.trim()
        ? `（\`${clip(safeText(item.path.trim(), input.redactor).replace(/[\r\n`]+/g, ''), 160)}\`）`
        : '';
      lines.push(`- ${sev}${label}${path}`);
    }
    if (findings.length > MAX_SCAN_ITEMS) {
      lines.push(`- …（其余 ${findings.length - MAX_SCAN_ITEMS} 项已省略）`);
    }
  }
  return {
    conclusion: 'success',
    title,
    summary: clip(lines.join('\n'), MAX_SUMMARY_CHARS),
  };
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
  const summary = clip([
    `提交：\`${headSha}\``,
    input.detail ? String(input.detail) : 'LaunchPad 正在对该提交执行代码检视，完成后会自动更新最终结果。',
  ].join('\n'), MAX_SUMMARY_CHARS);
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
  const title = clip(input.title, 160);
  const summary = clip(input.summary, MAX_SUMMARY_CHARS);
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
