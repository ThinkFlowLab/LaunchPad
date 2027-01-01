const MERGE_QUEUE_BRANCH = /^(?:gh-readonly-queue|launchpad-queue)\/(.+)\/pr-(\d+)-([0-9a-f]{7,40})$/i;
const PLATFORM_MERGE_QUEUE_BRANCH = /^launchpad-queue\/(.+)\/pr-(\d+)-([0-9a-f]{7,40})$/i;
const DEQUEUED_IGNORED_REASONS = new Set([
  'MERGE',
  'MERGED',
  'ALREADY_MERGED',
  'MANUAL',
  'PR_CLOSED',
  'CLOSED',
  'BRANCH_DELETED',
  'PR_CONVERTED_TO_DRAFT',
  'DRAFT',
  'MERGE_CONFLICT',
  'CONFLICT',
]);

export interface ParsedMergeQueueBranch {
  branch: string;
  baseRef: string;
  prNumber: number;
  baseShaPrefix: string;
}

/** Parses GitHub native (`[refs/heads/]gh-readonly-queue/...`) and LaunchPad platform (`[refs/heads/]launchpad-queue/...`) merge queue branches. */
export function parseMergeQueueBranch(headBranch: unknown): ParsedMergeQueueBranch | null {
  if (typeof headBranch !== 'string') return null;
  const trimmed = headBranch.trim().replace(/^refs\/heads\//, '');
  const m = MERGE_QUEUE_BRANCH.exec(trimmed);
  if (!m) return null;
  const baseRef = m[1]!;
  const prNumber = Number(m[2]);
  const baseShaPrefix = m[3]!.toLowerCase();
  if (!baseRef || baseRef.startsWith('/') || baseRef.endsWith('/') || baseRef.includes('//') || /\s/.test(baseRef)) return null;
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) return null;
  return { branch: trimmed, baseRef, prNumber, baseShaPrefix };
}

/** Whether a branch name is a LaunchPad platform merge queue verification branch (`launchpad-queue/<base>/pr-<N>-<sha>`). */
export function isPlatformMergeQueueBranch(headBranch: unknown): boolean {
  if (typeof headBranch !== 'string') return false;
  return PLATFORM_MERGE_QUEUE_BRANCH.test(headBranch.trim()) && parseMergeQueueBranch(headBranch) !== null;
}

/** Classifies `pull_request.dequeued` reasons caused by CI/check failure or timeout (excluding merge, manual, closed, conflict). */
export function isDequeuedCheckFailureReason(reason: unknown): boolean {
  const norm = String(reason ?? '').trim().toUpperCase();
  if (!norm || DEQUEUED_IGNORED_REASONS.has(norm)) return false;
  if (/CONFLICT|DIRTY|MANUAL|CLOSED|DRAFT|DELETED/.test(norm)) return false;
  if (norm === 'MERGE' || norm === 'MERGED' || norm === 'ALREADY_MERGED') return false;
  return /CI_FAILURE|CHECK|STATUS_CHECK|TIMEOUT|TIMED_OUT|BUILD_FAIL/i.test(norm);
}

export function isMergeGroupRunFresh(
  parsed: { mergeGroupBaseRef: string | null; createdAt?: string | null; completedAt?: string | null },
  target: { baseRef: string | null; createdAt: string | null; headUpdatedAt: string | null },
  headCommitDate?: string | null,
): boolean {
  if (parsed.mergeGroupBaseRef && target.baseRef && parsed.mergeGroupBaseRef !== target.baseRef) return false;
  const runCreated = parsed.createdAt ? Date.parse(parsed.createdAt) : NaN;
  const runCompleted = parsed.completedAt ? Date.parse(parsed.completedAt) : NaN;
  const runRefTime = Number.isFinite(runCompleted) ? runCompleted : runCreated;
  if (target.createdAt) {
    const prCreated = Date.parse(target.createdAt);
    if (Number.isFinite(runRefTime) && Number.isFinite(prCreated) && runRefTime < prCreated) return false;
  }
  const commitMs = headCommitDate ? Date.parse(headCommitDate) : NaN;
  const headUpd = target.headUpdatedAt ? Date.parse(target.headUpdatedAt) : NaN;
  // When the authoritative head commit timestamp is available, clamp with `headUpdatedAt` so a late-observed
  // head change (e.g. missed `synchronize` webhook seen on a later comment) never drops a genuine merge_group failure.
  const lowerBoundMs = Number.isFinite(commitMs)
    ? (Number.isFinite(headUpd) ? Math.min(commitMs, headUpd) : commitMs)
    : headUpd;
  if (Number.isFinite(lowerBoundMs)) {
    const runStartOrRef = Number.isFinite(runCreated) ? runCreated : runCompleted;
    if (Number.isFinite(runStartOrRef) && runStartOrRef < lowerBoundMs) return false;
  }
  return true;
}
