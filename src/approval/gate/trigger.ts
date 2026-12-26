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

type Launch = () => Promise<void>;
const inflight = new Map<string, Promise<void>>();
const rerun = new Set<string>();
const latestTrigger = new Map<string, ApprovalGateTrigger>();

async function runKey(key: string, launch: Launch): Promise<void> {
  try {
    await launch();
  } catch {
    // An evaluation reports its own failures; nothing here may reject.
  } finally {
    if (rerun.delete(key)) {
      inflight.set(key, runKey(key, launch));
    } else {
      inflight.delete(key);
      latestTrigger.delete(key);
    }
  }
}

/**
 * Starts one evaluation in the background. One head of one pull request is evaluated by one run at a time; a trigger
 * that arrives meanwhile is not dropped but followed by one more run, so a check that completed during the first run is
 * still reported. Returns false when that follow-up run was queued instead of started now.
 */
export function scheduleApprovalGateEvaluation(store: Store, repositoryId: string, trigger: ApprovalGateTrigger, options: ApprovalGateWebhookOptions = {}): boolean {
  const key = `${repositoryId}:${trigger.prNumber}:${trigger.headSha ?? ''}`;
  latestTrigger.set(key, trigger);
  if (inflight.has(key)) {
    rerun.add(key);
    return false;
  }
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
  inflight.set(key, runKey(key, launch));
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

/** Evaluations running now, for tests and diagnostics. */
export const approvalGateInflightCount = () => inflight.size;
