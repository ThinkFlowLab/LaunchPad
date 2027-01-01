import { Redactor, TaskError } from '../../agent/common.js';
import { GitHub, revokeInstallationToken } from '../../github/client.js';
import { autoMergePolicy, isBotPullRequest, mergeNeedsRequest } from '../../github/merge-policy.js';
import { pullRequestInMergeQueue } from '../../github/merge-enqueue.js';
import {
  enqueueNativeMergeQueue,
  enqueuePlatformMergeQueue,
  resolveMergeRoute,
  verifyPullRequestNoWorkflowChanges,
} from '../../github/merge-dispatch.js';
import { readActiveEntryForPr, readLatestFinishedEntryForPrHead } from '../../merge-queue/storage.js';
import { readPolicy } from '../../projects/repo/configuration.js';
import type { Store } from '../../storage/database.js';
import type { readRepository } from '../../tasks/repo/reads.js';
import type { ApprovalMode } from '../types.js';
import { readApprovalPolicy } from '../storage.js';
import { activeBreakGlassWindow, endedBreakGlassReliance, recordBreakGlassHead } from './break-glass.js';
import { recordApprovalGateAction } from './storage.js';
import { stickyApprovalExpired } from './sticky-storage.js';
import type { GateLog } from './service.js';
import type { GateActionInitiator, GateOutcome } from './types.js';

/**
 * The approval gate's say in every merge and enqueue the platform performs (#46), and the automatic enqueue it performs
 * itself. `github_write` and the console's merge endpoint both ask `approvalGateMergeDecision` before they send anything.
 */


/**
 * `evaluation_stale`: the head's latest evaluation allows the merge but no longer speaks for the head. `detail_code`
 * says why: `policy_changed`, the policy was revised after the evaluation; `approval_expired`, an approval the
 * evaluation counted has run out of time since; `break_glass_ended`, the evaluation rested on a break-glass window
 * that is over.
 */
export type GateMergeRefusalReason = 'policy_unreadable' | 'evaluation_unreadable' | 'not_evaluated' | 'blocked' | 'evaluation_failed' | 'evaluation_stale' | 'auto_enqueue_not_allowed';
export type GateStaleDetail = 'policy_changed' | 'approval_expired' | 'break_glass_ended';

export type GateMergeDecision = { allowed: true } | { allowed: false; reason: GateMergeRefusalReason; detail: string; detail_code?: GateStaleDetail };


export interface GateMergeDecisionOptions {
  store: Pick<Store, 'pg'>;
  repositoryId: string;
  prNumber: number;
  /** The pull request's current head. Without it no evaluation can be matched. */
  headSha: string;
  initiator: GateActionInitiator;
  /** `merge` when the platform would merge directly, `enqueue` when it would use the merge queue. */
  via: 'merge' | 'enqueue';
  /** True for the gate's own automatic path, which also needs the head's evaluation to allow an automatic enqueue. */
  automatic?: boolean;
  /** Injected by tests; otherwise the wall clock decides whether an approval has expired. */
  now?: () => number;
}

interface EvaluationHead {
  mode: ApprovalMode | null;
  outcome: GateOutcome;
  would_auto_enqueue: number;
  policy_revision: number;
  missing_approvals: number;
}

/**
 * Whether the platform may merge or enqueue this pull request head.
 *
 * - A repository without a saved policy, and a `shadow` policy, never hold a merge back: the check only advises there.
 * - An `enforced` policy is judged by the latest recorded evaluation of the head: one that does not allow the merge
 *   (approvals still missing, or the evaluation failed) refuses it, and so does a head without any evaluation, because
 *   the policy has not had its say yet. The person is asked to wait for the check.
 * - A satisfied evaluation speaks for the head only while what it was made with still stands: it is refused as
 *   `evaluation_stale` when the policy was revised after it, or when an approval it counted has expired since. The
 *   head is then evaluated again by its next pull request event or by the daily sweep.
 * - A break-glass window open for the pull request lets a merge through that the evaluation under it allows, and
 *   records it with the window; it never lets an automatic enqueue through. An evaluation that rested on a window is
 *   refused as `evaluation_stale` once the window is over.
 * - The automatic path additionally needs the evaluation to allow an automatic enqueue.
 * - A policy or an evaluation that cannot be read refuses as well: nothing is let through on an unknown mode.
 *
 * Every refusal is written to `approval_gate_actions`.
 */
export async function approvalGateMergeDecision(options: GateMergeDecisionOptions): Promise<GateMergeDecision> {
  const { store, repositoryId, prNumber, headSha, initiator, via, automatic } = options;
  const refuse = async (reason: GateMergeRefusalReason, detail: string, evaluation: EvaluationHead | null, detailCode?: GateStaleDetail, extra: Record<string, string | number> = {}): Promise<GateMergeDecision> => {
    if (/^[0-9a-f]{40}$/.test(headSha)) {
      try {
        await recordApprovalGateAction(store.pg.sql, repositoryId, {
          pr_number: prNumber,
          head_sha: headSha,
          target_sha: headSha,
          action: via,
          outcome: 'refused',
          initiator,
          check_run_id: null,
          detail: { reason, policy_revision: evaluation ? evaluation.policy_revision : null, mode: evaluation?.mode ?? null, evaluation_outcome: evaluation?.outcome ?? null, ...(detailCode ? { stale_detail: detailCode } : {}), ...extra },
        });
      } catch {
        // The refusal stands without its audit row; the caller reports it either way.
      }
    }
    return { allowed: false, reason, detail, ...(detailCode ? { detail_code: detailCode } : {}) };
  };
  // The policy's current mode decides whether the gate has a say at all.
  let enforced: boolean;
  let policyRevision: number | null = null;
  try {
    const policy = await readApprovalPolicy(store as Store, repositoryId);
    enforced = policy.source === 'stored' && policy.policy.mode === 'enforced';
    policyRevision = enforced ? policy.active_revision : null;
  } catch {
    return refuse('policy_unreadable', "the repository's approval policy could not be read, so the approval gate cannot allow it.", null);
  }
  if (!enforced) return { allowed: true };
  if (!/^[0-9a-f]{40}$/.test(headSha)) return refuse('not_evaluated', 'the pull request has no head to match an evaluation to.', null);
  // Only an evaluation this pull request wrote itself is adopted. Evaluations are kept one per head, and two pull
  // requests can point at the same head; the other pull request's evaluation counts as none.
  let evaluation: EvaluationHead | undefined;
  try {
    evaluation = (await store.pg.sql`SELECT mode, outcome, would_auto_enqueue, policy_revision, missing_approvals FROM approval_gate_evaluations WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} AND head_sha = ${headSha}`)[0] as EvaluationHead | undefined;
  } catch {
    return refuse('evaluation_unreadable', "the head's evaluation could not be read.", null);
  }
  if (!evaluation) return refuse('not_evaluated', 'the head has not been evaluated yet. Wait for the launchpad/approval-gate check to evaluate it, then try again.', null);
  if (evaluation.outcome !== 'satisfied') {
    return evaluation.outcome === 'evaluation_failed'
      ? refuse('evaluation_failed', `its latest evaluation (policy r${evaluation.policy_revision}) failed, so the policy cannot allow it.`, evaluation)
      : refuse('blocked', `its latest evaluation (policy r${evaluation.policy_revision}) is still waiting for ${evaluation.missing_approvals} human approval${evaluation.missing_approvals === 1 ? '' : 's'}.`, evaluation);
  }
  const nowIso = new Date(options.now?.() ?? Date.now()).toISOString();
  const stale = await staleEvaluation(store, repositoryId, prNumber, headSha, evaluation, policyRevision, nowIso);
  if (stale === 'unreadable') return refuse('evaluation_unreadable', "the approvals of the head's evaluation could not be checked for expiry.", evaluation);
  if (stale) return refuse('evaluation_stale', stale.message, evaluation, stale.code, stale.window_number ? { break_glass_window: stale.window_number } : {});
  // A break-glass window lets a merge through that a person asked for, never an automatic enqueue. Windows that cannot
  // be read refuse: nothing is let through on an unknown window.
  let breakGlass: { window_number: number } | null;
  try {
    breakGlass = await activeBreakGlassWindow(store.pg.sql, repositoryId, prNumber, nowIso);
  } catch {
    return refuse('evaluation_unreadable', "the pull request's break-glass windows could not be read.", evaluation);
  }
  const windowDetail: Record<string, string | number> = breakGlass ? { break_glass_window: breakGlass.window_number } : {};
  if (automatic && !evaluation.would_auto_enqueue) {
    return refuse('auto_enqueue_not_allowed', `its latest evaluation (policy r${evaluation.policy_revision}) allows the merge but not an automatic enqueue.`, evaluation, undefined, windowDetail);
  }
  if (automatic && breakGlass) {
    return refuse('auto_enqueue_not_allowed', `break-glass window #${breakGlass.window_number} of this pull request is open: it lets through a merge a person asks for, never an automatic enqueue.`, evaluation, undefined, windowDetail);
  }
  if (breakGlass) {
    // The merge or the enqueue is recorded with the window that let it through. One that cannot be recorded is not
    // sent: every merge under a window stays on record.
    try {
      await recordBreakGlassHead(store.pg.sql, { repositoryId, prNumber, windowNumber: breakGlass.window_number, headSha, purpose: via, initiator });
    } catch {
      return refuse('evaluation_unreadable', "the merge could not be recorded with the pull request's break-glass window.", evaluation, undefined, windowDetail);
    }
  }
  return { allowed: true };
}

/**
 * Why a satisfied evaluation no longer speaks for its head, or null while it does. The policy it names must still be
 * the active one, the evaluation must not rest on a break-glass window that is over, and none of the approvals it
 * counted may have expired. The approvals' expiry times are the ones the evaluation stored with its decisions; a head
 * evaluated before they were kept has none, and is then not refused here (the daily sweep evaluates such a head again).
 * Tables that cannot be read refuse as an unreadable evaluation.
 */
async function staleEvaluation(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  prNumber: number,
  headSha: string,
  evaluation: EvaluationHead,
  activeRevision: number | null,
  nowIso: string,
): Promise<{ code: GateStaleDetail; message: string; window_number?: number } | 'unreadable' | null> {
  if (activeRevision !== null && activeRevision !== evaluation.policy_revision) {
    return { code: 'policy_changed', message: `its latest evaluation (policy r${evaluation.policy_revision}) was made before the policy was revised (now r${activeRevision}); wait for the launchpad/approval-gate check to evaluate the head again.` };
  }
  // An evaluation that rested on a break-glass window says so for as long as it is the head's latest evaluation.
  let endedWindow: { window_number: number } | null;
  try {
    endedWindow = await endedBreakGlassReliance(store.pg.sql, repositoryId, prNumber, headSha, nowIso);
  } catch {
    return 'unreadable';
  }
  if (endedWindow) {
    return {
      code: 'break_glass_ended',
      window_number: endedWindow.window_number,
      message: `its latest evaluation (policy r${evaluation.policy_revision}) rested on break-glass window #${endedWindow.window_number} of this pull request, which is over; wait for the launchpad/approval-gate check to evaluate the head again, or ask for the approvals the policy requires.`,
    };
  }
  let expired: boolean;
  try {
    expired = await stickyApprovalExpired(store.pg.sql, repositoryId, prNumber, headSha, nowIso);
  } catch {
    return 'unreadable';
  }
  return expired
    ? { code: 'approval_expired', message: `an approval its latest evaluation (policy r${evaluation.policy_revision}) counted has expired; wait for the launchpad/approval-gate check to evaluate the head again, or ask for a fresh approval.` }
    : null;
}

/** Whether the pull request's own evaluation of the head was recorded. One that cannot be read counts as none. */
export async function approvalGateHeadEvaluated(store: Pick<Store, 'pg'>, repositoryId: string, prNumber: number, headSha: string): Promise<boolean> {
  try {
    return (await store.pg.sql`SELECT 1 FROM approval_gate_evaluations WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} AND head_sha = ${headSha} LIMIT 1`).length > 0;
  } catch {
    return false;
  }
}

export type AutoEnqueueRefusal = GateMergeRefusalReason
  | 'pull_request_changed' | 'draft' | 'already_queued' | 'cancelled_by_user' | 'prior_queue_failure' | 'workflow_files' | 'auto_merge_policy' | 'no_merge_queue' | 'merge_queue_unknown' | 'permission_missing' | 'merge_queue_paused' | 'fork_pr_maintainer_approval_required' | 'github_api' | 'internal';

export type AutoEnqueueResult = { enqueued: true; position: number | null } | { enqueued: false; reason: AutoEnqueueRefusal };

const DECISION_REASONS = new Set<string>(['policy_unreadable', 'blocked', 'evaluation_failed', 'evaluation_unreadable', 'not_evaluated', 'evaluation_stale', 'auto_enqueue_not_allowed']);

/**
 * Platform-queue `removed` failure codes that reflect temporary, recoverable PR/policy preconditions rather than a
 * failed verification or merge attempt on the commit. Every code here is gated again before re-entry (so it cannot
 * loop); all verification/merge failures and unknown/null codes fail closed as `prior_queue_failure`.
 */
const RECOVERABLE_PRECONDITION_REMOVAL_CODES = new Set<string>([
  'approval_gate_blocked',
  'pr_converted_to_draft',
  'fork_approval_revoked',
  'capability_ceiling_insufficient',
  'pr_closed',
  'base_branch_changed',
]);

/**
 * Whether a client the gate opened itself may enqueue. An installation token carries the permissions GitHub granted
 * and is refused without pull request write; the token of a bot account declares none, so it is judged by GitHub's
 * answer to the enqueue alone.
 */
export const autoEnqueueClientPermitted = (client: Pick<GitHub, 'isAppInstallation' | 'permissions'>): boolean =>
  !client.isAppInstallation || client.permissions.pull_requests === 'write';

export interface AutoEnqueueOptions {
  store: Store;
  /** The repository row; the client is opened against it. */
  repository: NonNullable<Awaited<ReturnType<typeof readRepository>>>;
  repositoryId: string;
  prNumber: number;
  /** The head that was just evaluated. */
  headSha: string;
  githubUrl?: string;
  /** Injected by tests; otherwise a background installation client with pull request write is opened. */
  github?: GitHub;
  now?: () => number;
  log?: GateLog;
}

/**
 * Puts a pull request into its base branch's merge queue after an evaluation allowed it, without anyone asking. It is
 * one of the platform's enqueue paths, so it asks the same questions first: the gate's own decision on the head, an open
 * pull request still at the evaluated head, no workflow file among its changes, the project's auto-merge policy
 * allowing a merge nobody requested, a base branch that uses a merge queue, and no earlier entry. A repository whose
 * base branch has no merge queue is never merged automatically. Every attempt is written to `approval_gate_actions`;
 * the function never throws.
 */
export async function autoEnqueueAfterEvaluation(options: AutoEnqueueOptions): Promise<AutoEnqueueResult> {
  const { store, repository, repositoryId, prNumber, headSha } = options;
  const githubUrl = options.githubUrl || 'https://api.github.com';
  const log = options.log ?? (line => console.log(JSON.stringify({ scope: 'approval_gate', ...line })));
  const record = async (outcome: 'enqueued' | 'failed' | 'refused', reason: string, extra: Record<string, string | number | boolean | null> = {}) => {
    log({ type: 'approval_gate_auto_enqueue', repository_id: repositoryId, pr_number: prNumber, head_sha: headSha, outcome, reason });
    try {
      await recordApprovalGateAction(store.pg.sql, repositoryId, {
        pr_number: prNumber,
        head_sha: headSha,
        target_sha: headSha,
        action: 'enqueue',
        outcome,
        initiator: 'approval_check',
        check_run_id: null,
        detail: { reason, ...extra },
      });
    } catch {
      // The attempt happened and is logged; a row that cannot be written is not thrown.
    }
  };
  const decline = async (reason: AutoEnqueueRefusal): Promise<AutoEnqueueResult> => {
    // A refusal by the gate's own decision was audited by that decision.
    if (!DECISION_REASONS.has(reason)) await record('refused', reason);
    else log({ type: 'approval_gate_auto_enqueue', repository_id: repositoryId, pr_number: prNumber, head_sha: headSha, outcome: 'refused', reason });
    return { enqueued: false, reason };
  };

  let decision: GateMergeDecision;
  try {
    decision = await approvalGateMergeDecision({ store, repositoryId, prNumber, headSha, initiator: 'approval_check', via: 'enqueue', automatic: true });
  } catch {
    decision = { allowed: false, reason: 'evaluation_unreadable', detail: '' };
  }
  if (!decision.allowed) return decline(decision.reason);

  let github = options.github;
  let owned = false;
  try {
    if (!github) {
      const client = new GitHub(store, repository, new Redactor(), async () => {}, githubUrl);
      client.purpose = 'approval_gate';
      // Low-watermark quota stays reserved for interactive work.
      client.priority = 'background';
      try {
        // The actor identity tells the project's own pull requests apart for the auto-merge policy.
        await client.connect(false, { metadata: 'read', pull_requests: 'read' }, { contents: 'read', pull_requests: 'write' }, true);
      } catch (error) {
        if (client.token) await revokeInstallationToken(githubUrl, client.token).catch(() => false);
        throw error;
      }
      github = client;
      owned = true;
    }
    const client = github;
    if (owned && !autoEnqueueClientPermitted(client)) return await decline('permission_missing');
    const pr = await client.request('GET', client.path('/pulls/' + prNumber), undefined, true);
    if (!pr || pr.state !== 'open' || pr.merged || String(pr.head?.sha ?? '').toLowerCase() !== headSha) return await decline('pull_request_changed');
    if (pr.draft) return await decline('draft');
    if (await pullRequestInMergeQueue(client, prNumber)) return await decline('already_queued');
    // Unified hard gate (#609): workflow changes are merged by people on GitHub, never automatically; an unreadable file list counts as a change.
    const wfCheck = await verifyPullRequestNoWorkflowChanges(client, prNumber);
    if (!wfCheck.ok) return await decline('workflow_files');
    const own = await isBotPullRequest(store, repositoryId, prNumber, pr.user ?? null, client.actorId);
    const policy = autoMergePolicy(store, repositoryId, await readPolicy(store, repositoryId) ?? {});
    if (mergeNeedsRequest(policy, own)) return await decline('auto_merge_policy');
    const baseBranch = String(pr.base?.ref ?? '');
    // Unified merge queue routing (#609 Step 2): fail-closed on unknown; prefer GitHub native merge queue when
    // enabled, otherwise enqueue into LaunchPad's platform serial merge queue when enabled on `baseBranch`.
    const routeResult = await resolveMergeRoute(store, client, repositoryId, baseBranch, { allowPlatformQueue: true });
    if (!routeResult.ok) return await decline('merge_queue_unknown');
    if (routeResult.route === 'github_native_queue') {
      const entry = await enqueueNativeMergeQueue(store, client, {
        repositoryId,
        prNumber,
        prNodeId: String(pr.node_id),
        headSha,
        baseBranch,
      });
      await record('enqueued', 'policy_allowed', { position: entry.position, via: 'github_native_queue' });
      return { enqueued: true, position: entry.position };
    }
    if (routeResult.route === 'platform_queue') {
      if (await readActiveEntryForPr(store, repositoryId, prNumber)) return await decline('already_queued');
      // Never re-enqueue an unchanged head after a human removed/cancelled it or after it already failed verification;
      // explicit human enqueue remains unaffected and pushing a new head clears this guard.
      const priorFinished = await readLatestFinishedEntryForPrHead(store, repositoryId, prNumber, headSha);
      if (priorFinished) {
        if (priorFinished.state === 'cancelled') return await decline('cancelled_by_user');
        if (priorFinished.state === 'merged') return await decline('pull_request_changed');
        if (
          priorFinished.state === 'removed'
          && (!priorFinished.failure_code || !RECOVERABLE_PRECONDITION_REMOVAL_CODES.has(priorFinished.failure_code))
        ) {
          return await decline('prior_queue_failure');
        }
      }
      // Automatic approval-gate enqueue never bypasses Fork PR human maintainer approval (`explicitMaintainerApprover: null`).
      const enqueued = await enqueuePlatformMergeQueue({
        store,
        reader: client,
        repositoryId,
        pr,
        headSha,
        baseBranch,
        enqueuedBy: 'approval_gate',
        enqueuedSource: 'approval_gate',
        explicitMaintainerApprover: null,
      });
      if (!enqueued.ok) {
        if (enqueued.code === 'capability_ceiling_insufficient') return await decline('permission_missing');
        if (enqueued.code === 'merge_queue_paused') return await decline('merge_queue_paused');
        if (enqueued.code === 'fork_pr_maintainer_approval_required') return await decline('fork_pr_maintainer_approval_required');
        if (enqueued.code === 'merge_queue_disabled') return await decline('no_merge_queue');
        if (enqueued.code === 'pr_is_draft') return await decline('draft');
        if (enqueued.code === 'head_sha_mismatch' || enqueued.code === 'pr_not_open' || enqueued.code === 'pr_has_conflicts') {
          return await decline('pull_request_changed');
        }
        await record('refused', 'no_merge_queue', { platform_code: enqueued.code });
        return { enqueued: false, reason: 'no_merge_queue' };
      }
      if (enqueued.alreadyQueued) return await decline('already_queued');
      await record('enqueued', 'policy_allowed', { position: enqueued.queueRank, via: 'platform_merge_queue' });
      return { enqueued: true, position: enqueued.queueRank };
    }
    return await decline('no_merge_queue');
  } catch (error) {
    const reason = error instanceof TaskError && /^github_/.test(error.code) ? 'github_api' : 'internal';
    await record('failed', reason, { error_code: error instanceof TaskError ? error.code : null });
    return { enqueued: false, reason };
  } finally {
    if (owned && github?.token) await revokeInstallationToken(githubUrl, github.token).catch(() => false);
  }
}
