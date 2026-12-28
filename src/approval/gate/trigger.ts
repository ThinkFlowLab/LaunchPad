import type { Json } from '../../core/security.js';
import type { GitHub } from '../../github/client.js';
import type { Store } from '../../storage/database.js';
import { parseMergeQueueBranch } from '../../review/merge-queue.js';
import { evaluateApprovalGate, type EvaluateApprovalGateOptions, type EvaluateApprovalGateResult, type GateLog } from './service.js';
import type { GateTriggerSource } from './types.js';

/**
 * Webhook entry of the approval gate. It only decides which evaluations a delivery asks for and starts them in the
 * background; the delivery itself goes on and is never delayed or failed by an evaluation.
 */

export interface ApprovalGateTrigger {
  prNumber: number;
  /**
   * The head the event reported, or null when the event carried none for this pull request. For a merge queue suite
   * this is the queue's temporary commit, which the check is then published on instead of on the pull request head.
   */
  headSha: string | null;
  trigger: GateTriggerSource;
  /** True when the check suite ran on the merge queue's temporary commit for this pull request. */
  mergeGroup?: boolean;
}

export interface ApprovalGateWebhookOptions {
  githubUrl?: string;
  /** Injected by tests. */
  evaluate?: (options: EvaluateApprovalGateOptions) => Promise<EvaluateApprovalGateResult>;
  github?: GitHub;
  classifierFactory?: EvaluateApprovalGateOptions['classifierFactory'];
  log?: GateLog;
}

const prNumber = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null);
const sha = (value: unknown) => (typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value) ? value.toLowerCase() : null);

/**
 * The evaluations one webhook delivery asks for: a new or updated pull request, a submitted or dismissed review, or a
 * completed check suite. A suite raised by a direct branch push lists no pull request, so it asks for nothing, except
 * for a suite on the merge queue's temporary branch, which names its pull request.
 */
export function approvalGateTriggersFromWebhook(event: string, payload: Json): ApprovalGateTrigger[] {
  const action = typeof payload?.action === 'string' ? payload.action : '';
  const pullRequest = (payload?.pull_request ?? null) as Record<string, any> | null;
  const triggers: ApprovalGateTrigger[] = [];
  if (event === 'pull_request' && pullRequest && (action === 'opened' || action === 'synchronize')) {
    const number = prNumber(pullRequest.number);
    if (number) triggers.push({ prNumber: number, headSha: sha(pullRequest.head?.sha), trigger: action === 'opened' ? 'pr_opened' : 'pr_synchronize' });
  } else if (event === 'pull_request_review' && pullRequest && (action === 'submitted' || action === 'dismissed')) {
    const number = prNumber(pullRequest.number);
    if (number) triggers.push({ prNumber: number, headSha: sha(pullRequest.head?.sha), trigger: 'review_changed' });
  } else if (event === 'check_suite') {
    const suite = (payload?.check_suite ?? null) as Record<string, any> | null;
    if (suite && (action === 'completed' || (!action && suite.status === 'completed'))) {
      const suiteHead = sha(suite.head_sha);
      const entries = Array.isArray(suite.pull_requests) ? suite.pull_requests : [];
      if (!entries.length) {
        // A suite on the merge queue's temporary commit lists no pull request; the branch name names it.
        const queue = parseMergeQueueBranch(suite.head_branch);
        if (queue && suiteHead) triggers.push({ prNumber: queue.prNumber, headSha: suiteHead, trigger: 'checks_completed', mergeGroup: true });
      }
      const seen = new Set<number>();
      for (const entry of entries) {
        const number = prNumber(entry?.number);
        if (!number || seen.has(number)) continue;
        seen.add(number);
        triggers.push({ prNumber: number, headSha: sha(entry?.head?.sha) ?? suiteHead, trigger: 'checks_completed' });
      }
    }
  }
  return triggers;
}

export const DEFAULT_APPROVAL_GATE_MAX_CONCURRENCY = 4;
export const DEFAULT_APPROVAL_GATE_MAX_QUEUE = 128;

function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

let maxApprovalGateConcurrency = envPositiveInt('BOT_APPROVAL_GATE_MAX_CONCURRENCY', DEFAULT_APPROVAL_GATE_MAX_CONCURRENCY);
let maxApprovalGateQueue = envPositiveInt('BOT_APPROVAL_GATE_MAX_QUEUE', DEFAULT_APPROVAL_GATE_MAX_QUEUE);
let droppedQueueCount = 0;

type Launch = () => Promise<void>;
const runningKeys = new Set<string>();
const queuedKeys: string[] = [];
const queuedKeySet = new Set<string>();
const pendingLaunches = new Map<string, Launch>();
const rerun = new Set<string>();
const latestTrigger = new Map<string, ApprovalGateTrigger>();

function startKey(key: string): void {
  const launch = pendingLaunches.get(key);
  if (!launch) {
    latestTrigger.delete(key);
    rerun.delete(key);
    return;
  }
  runningKeys.add(key);
  void (async () => {
    try {
      await launch();
    } catch {
      // An evaluation reports its own failures; nothing here may reject.
    } finally {
      runningKeys.delete(key);
      if (rerun.delete(key)) {
        if (runningKeys.size < maxApprovalGateConcurrency) {
          startKey(key);
        } else if (!queuedKeySet.has(key)) {
          queuedKeySet.add(key);
          queuedKeys.push(key);
        }
      } else {
        pendingLaunches.delete(key);
        latestTrigger.delete(key);
      }
      drainApprovalGateQueue();
    }
  })();
}

function drainApprovalGateQueue(): void {
  while (runningKeys.size < maxApprovalGateConcurrency && queuedKeys.length > 0) {
    const next = queuedKeys.shift()!;
    queuedKeySet.delete(next);
    if (runningKeys.has(next)) {
      rerun.add(next);
      continue;
    }
    startKey(next);
  }
}

/**
 * Starts one evaluation in the background under a bounded global concurrency ceiling and waiting queue.
 * One head of one pull request is evaluated by one run at a time; a trigger that arrives while running or queued
 * coalesces to the latest trigger instead of duplicating slots. Returns false when coalesced onto an existing run/queue
 * entry or rejected because the global waiting queue is full.
 */
export function scheduleApprovalGateEvaluation(store: Store, repositoryId: string, trigger: ApprovalGateTrigger, options: ApprovalGateWebhookOptions = {}): boolean {
  const key = `${repositoryId}:${trigger.prNumber}:${trigger.headSha ?? ''}`;
  const launch: Launch = async () => {
    const current = latestTrigger.get(key) ?? trigger;
    await (options.evaluate ?? evaluateApprovalGate)({
      store,
      repositoryId,
      prNumber: current.prNumber,
      trigger: current.trigger,
      eventHeadSha: current.headSha,
      mergeGroup: current.mergeGroup === true,
      githubUrl: options.githubUrl,
      github: options.github,
      classifierFactory: options.classifierFactory,
      log: options.log,
    });
  };

  if (runningKeys.has(key)) {
    latestTrigger.set(key, trigger);
    pendingLaunches.set(key, launch);
    rerun.add(key);
    return false;
  }
  if (queuedKeySet.has(key)) {
    latestTrigger.set(key, trigger);
    pendingLaunches.set(key, launch);
    return false;
  }
  if (runningKeys.size < maxApprovalGateConcurrency) {
    latestTrigger.set(key, trigger);
    pendingLaunches.set(key, launch);
    startKey(key);
    return true;
  }
  if (queuedKeys.length >= maxApprovalGateQueue) {
    droppedQueueCount++;
    options.log?.({
      event: 'approval_gate_queue_full',
      repository_id: repositoryId,
      pr_number: trigger.prNumber,
      head_sha: trigger.headSha,
      queued: queuedKeys.length,
      max_queue: maxApprovalGateQueue,
    });
    return false;
  }
  latestTrigger.set(key, trigger);
  pendingLaunches.set(key, launch);
  queuedKeySet.add(key);
  queuedKeys.push(key);
  return true;
}

/** Called from webhook delivery processing. It never throws: the delivery's own work is not this gate's to fail. */
export async function approvalGateWebhook(store: Store, repositoryId: string, event: string, payload: Json, options: ApprovalGateWebhookOptions = {}): Promise<void> {
  try {
    for (const trigger of approvalGateTriggersFromWebhook(event, payload)) scheduleApprovalGateEvaluation(store, repositoryId, trigger, options);
  } catch {
    // A malformed payload asks for nothing.
  }
}

/** Evaluations currently running or queued, for tests and diagnostics. */
export const approvalGateInflightCount = () => runningKeys.size + queuedKeys.length;

/** Detailed queue/concurrency snapshot for diagnostics and tests. */
export const approvalGateQueueStats = () => ({
  running: runningKeys.size,
  queued: queuedKeys.length,
  maxConcurrency: maxApprovalGateConcurrency,
  maxQueue: maxApprovalGateQueue,
  dropped: droppedQueueCount,
});

/** Allows tests to configure approval-gate global concurrency and queue bounds deterministically. */
export function configureApprovalGateConcurrencyForTest(
  overrides: { maxConcurrency?: number; maxQueue?: number; resetDropped?: boolean } | null,
): void {
  if (overrides === null) {
    maxApprovalGateConcurrency = envPositiveInt('BOT_APPROVAL_GATE_MAX_CONCURRENCY', DEFAULT_APPROVAL_GATE_MAX_CONCURRENCY);
    maxApprovalGateQueue = envPositiveInt('BOT_APPROVAL_GATE_MAX_QUEUE', DEFAULT_APPROVAL_GATE_MAX_QUEUE);
    droppedQueueCount = 0;
    return;
  }
  if (overrides.maxConcurrency !== undefined) {
    maxApprovalGateConcurrency = Math.max(1, Math.floor(overrides.maxConcurrency));
  }
  if (overrides.maxQueue !== undefined) {
    maxApprovalGateQueue = Math.max(0, Math.floor(overrides.maxQueue));
  }
  if (overrides.resetDropped) droppedQueueCount = 0;
}
