import { Redactor, TaskError } from '../../agent/common.js';
import { GitHub, revokeInstallationToken } from '../../github/client.js';
import { autoMergePolicy, isBotPullRequest, mergeNeedsRequest } from '../../github/merge-policy.js';
import { baseMergeQueueState, enqueuePullRequest, pullRequestChangedFiles, pullRequestInMergeQueue, touchedWorkflowFiles } from '../../github/merge-enqueue.js';
import { readPolicy } from '../../projects/repo/configuration.js';
import type { Store } from '../../storage/database.js';
import type { readRepository } from '../../tasks/repo/reads.js';
import type { ApprovalMode } from '../types.js';
import { readApprovalPolicy } from '../storage.js';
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
 * evaluation counted has run out of time since.
 */
export type GateMergeRefusalReason = 'policy_unreadable' | 'evaluation_unreadable' | 'not_evaluated' | 'blocked' | 'evaluation_failed' | 'evaluation_stale' | 'auto_enqueue_not_allowed';
export type GateStaleDetail = 'policy_changed' | 'approval_expired';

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
 * - The automatic path additionally needs the evaluation to allow an automatic enqueue.
 * - A policy or an evaluation that cannot be read refuses as well: nothing is let through on an unknown mode.
 *
 * Every refusal is written to `approval_gate_actions`.
 */
export async function approvalGateMergeDecision(options: GateMergeDecisionOptions): Promise<GateMergeDecision> {
  const { store, repositoryId, prNumber, headSha, initiator, via, automatic } = options;
  const refuse = async (reason: GateMergeRefusalReason, detail: string, evaluation: EvaluationHead | null, detailCode?: GateStaleDetail): Promise<GateMergeDecision> => {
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
          detail: { reason, policy_revision: evaluation ? evaluation.policy_revision : null, mode: evaluation?.mode ?? null, evaluation_outcome: evaluation?.outcome ?? null, ...(detailCode ? { stale_detail: detailCode } : {}) },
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
  let evaluation: EvaluationHead | undefined;
  try {
    evaluation = (await store.pg.sql`SELECT mode, outcome, would_auto_enqueue, policy_revision, missing_approvals FROM approval_gate_evaluations WHERE repository_id = ${repositoryId} AND head_sha = ${headSha}`)[0] as EvaluationHead | undefined;
  } catch {
    return refuse('evaluation_unreadable', "the head's evaluation could not be read.", null);
  }
  if (!evaluation) return refuse('not_evaluated', 'the head has not been evaluated yet. Wait for the launchpad/approval-gate check to evaluate it, then try again.', null);
  if (evaluation.outcome !== 'satisfied') {
    return evaluation.outcome === 'evaluation_failed'
      ? refuse('evaluation_failed', `its latest evaluation (policy r${evaluation.policy_revision}) failed, so the policy cannot allow it.`, evaluation)
      : refuse('blocked', `its latest evaluation (policy r${evaluation.policy_revision}) is still waiting for ${evaluation.missing_approvals} human approval${evaluation.missing_approvals === 1 ? '' : 's'}.`, evaluation);
  }
  const stale = await staleEvaluation(store, repositoryId, prNumber, headSha, evaluation, policyRevision, new Date(options.now?.() ?? Date.now()).toISOString());
  if (stale === 'unreadable') return refuse('evaluation_unreadable', "the approvals of the head's evaluation could not be checked for expiry.", evaluation);
  if (stale) return refuse('evaluation_stale', stale.message, evaluation, stale.code);
  if (automatic && !evaluation.would_auto_enqueue) {
    return refuse('auto_enqueue_not_allowed', `its latest evaluation (policy r${evaluation.policy_revision}) allows the merge but not an automatic enqueue.`, evaluation);
  }
  return { allowed: true };
}

/**
 * Why a satisfied evaluation no longer speaks for its head, or null while it does. The policy it names must still be
 * the active one, and none of the approvals it counted may have expired. The approvals' expiry times are the ones the
 * evaluation stored with its decisions; a head evaluated before they were kept has none, and is then not refused here
 * (the daily sweep evaluates such a head again). Decisions that cannot be read refuse as an unreadable evaluation.
 */
async function staleEvaluation(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  prNumber: number,
  headSha: string,
  evaluation: EvaluationHead,
  activeRevision: number | null,
  nowIso: string,
): Promise<{ code: GateStaleDetail; message: string } | 'unreadable' | null> {
  if (activeRevision !== null && activeRevision !== evaluation.policy_revision) {
    return { code: 'policy_changed', message: `its latest evaluation (policy r${evaluation.policy_revision}) was made before the policy was revised (now r${activeRevision}); wait for the launchpad/approval-gate check to evaluate the head again.` };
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

/** Whether an evaluation of the head was recorded. One that cannot be read counts as none. */
export async function approvalGateHeadEvaluated(store: Pick<Store, 'pg'>, repositoryId: string, headSha: string): Promise<boolean> {
  try {
    return (await store.pg.sql`SELECT 1 FROM approval_gate_evaluations WHERE repository_id = ${repositoryId} AND head_sha = ${headSha} LIMIT 1`).length > 0;
  } catch {
    return false;
  }
}

export type AutoEnqueueRefusal = GateMergeRefusalReason
  | 'pull_request_changed' | 'draft' | 'already_queued' | 'workflow_files' | 'auto_merge_policy' | 'no_merge_queue' | 'permission_missing' | 'github_api' | 'internal';

export type AutoEnqueueResult = { enqueued: true; position: number | null } | { enqueued: false; reason: AutoEnqueueRefusal };

const DECISION_REASONS = new Set<string>(['policy_unreadable', 'blocked', 'evaluation_failed', 'evaluation_unreadable', 'not_evaluated', 'evaluation_stale', 'auto_enqueue_not_allowed']);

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
    // Workflow changes are merged by people on GitHub, never automatically; an unreadable file list counts as a change.
    const files = await pullRequestChangedFiles(client, prNumber);
    if (!files || files.length >= 3000 || touchedWorkflowFiles(files).length) return await decline('workflow_files');
    const own = await isBotPullRequest(store, repositoryId, prNumber, pr.user ?? null, client.actorId);
    const policy = autoMergePolicy(store, repositoryId, await readPolicy(store, repositoryId) ?? {});
    if (mergeNeedsRequest(policy, own)) return await decline('auto_merge_policy');
    const queue = await baseMergeQueueState(client, String(pr.base?.ref ?? ''));
    if (queue.state !== 'enabled') return await decline('no_merge_queue');
    const entry = await enqueuePullRequest(client, String(pr.node_id), headSha);
    await record('enqueued', 'policy_allowed', { position: entry.position });
    return { enqueued: true, position: entry.position };
  } catch (error) {
    const reason = error instanceof TaskError && /^github_/.test(error.code) ? 'github_api' : 'internal';
    await record('failed', reason, { error_code: error instanceof TaskError ? error.code : null });
    return { enqueued: false, reason };
  } finally {
    if (owned && github?.token) await revokeInstallationToken(githubUrl, github.token).catch(() => false);
  }
}
