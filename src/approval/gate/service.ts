import { Redactor } from '../../agent/common.js';
import { GitHub, revokeInstallationToken } from '../../github/client.js';
import { pullRequestInMergeQueue } from '../../github/merge-enqueue.js';
import { postNamedCheckRun } from '../../review/check-run.js';
import { schedulePrProgressCardRefresh } from '../../review/progress-refresh.js';
import type { Store } from '../../storage/database.js';
import { readRepository } from '../../tasks/repo/reads.js';
import { evaluateApproval } from '../engine.js';
import { effectiveApprovals } from '../stickiness.js';
import { readApprovalPolicy } from '../storage.js';
import type { ApprovalPolicyDocument } from '../types.js';
import { activeBreakGlassWindow, breakGlassRelaxedPolicy, breakGlassRelaxationApplied, clearBreakGlassEvaluation, endedBreakGlassReliance, recordBreakGlassHead } from './break-glass.js';
import { buildClassifierMessages, classifierEnabled, parseClassifierOutput } from './classifier.js';
import { fetchGateChangedFiles, fetchGateHeadCheckRuns, fetchGatePullRequest, fetchGateReviews, gateApprovalActors, type GatePullRequest } from './collect.js';
import { announceInvalidation } from './invalidation-comment.js';
import { decideGateStickiness } from './sticky.js';
import { markStickyCommentPosted, unmarkSweepClosedPr, writeStickyState } from './sticky-storage.js';
import { classifierFailureCategory, createProjectClassifier, GateClassifierUnavailable, type GateClassifierCall, type GateClassifierCallOptions } from './model.js';
import { approvalGateHeadEvaluated, autoEnqueueAfterEvaluation } from './enqueue.js';
import { BREAK_GLASS_ENDED_LABEL, buildGateCheckView, buildGateFailureView, gateConclusion, gateOutcome } from './render.js';
import { gateSignalViews, satisfiedGateSignals } from './signals.js';
import { recordApprovalGateAction, upsertApprovalGateEvaluation } from './storage.js';
import {
  APPROVAL_GATE_CHECK_NAME,
  toFloorHitRecords,
  type ApprovalGateActionRecord,
  type ApprovalGateEvaluationRecord,
  type GateClassifierErrorCategory,
  type GateErrorCategory,
  type GateEvaluation,
  type GateEvaluationFailure,
  type GateSkipReason,
  type GateTriggerSource,
} from './types.js';

export type GateLog = (line: Record<string, unknown>) => void;
const defaultLog: GateLog = line => console.log(JSON.stringify({ scope: 'approval_gate', ...line }));

export interface EvaluateApprovalGateOptions {
  store: Store;
  repositoryId: string;
  prNumber: number;
  trigger: GateTriggerSource;
  /** The head the triggering event reported. When it is not the pull request's current head, nothing is evaluated. */
  eventHeadSha?: string | null;
  /**
   * True when the event was a check suite on the merge queue's temporary commit of this pull request. The evaluation
   * is then published on that commit (`eventHeadSha`), writes no evaluation row and never enqueues.
   */
  mergeGroup?: boolean;
  /** Injected by tests; otherwise a background installation client is opened for the evaluation. */
  github?: GitHub;
  githubUrl?: string;
  classifierFactory?: (store: Store, repositoryId: string) => Promise<GateClassifierCall>;
  /** Injected by tests; the second request's own limits are used otherwise. */
  classifierLimits?: GateClassifierCallOptions;
  now?: () => number;
  log?: GateLog;
}

export type EvaluateApprovalGateResult = GateEvaluation | { ok: true; skipped: GateSkipReason };

/** What a failure is recorded with; it exists before any GitHub access, unlike the client. */
interface EvaluationFailureContext {
  store: Store;
  repositoryId: string;
  /** Absent when the failure happened before a GitHub client was opened; nothing is then published on the head. */
  github?: GitHub | null;
  trigger: GateTriggerSource;
  policyRevision: number;
  mode: GateEvaluationFailure['mode'];
  nowIso: string;
  /** The evaluation's clock, in milliseconds since the epoch; `nowIso` is its ISO form. */
  now: number;
  log: GateLog;
  /**
   * The merge queue's temporary commit, when the check of a merge queue evaluation is published on it instead of on the
   * pull request head. Such an evaluation writes no evaluation row; its audit row is its only record.
   */
  queueSha?: string | null;
}

interface EvaluationContext extends EvaluationFailureContext {
  github: GitHub;
  repository: NonNullable<Awaited<ReturnType<typeof readRepository>>>;
}

const normalizedSha = (value: string | null | undefined) => {
  const sha = typeof value === 'string' ? value.toLowerCase() : '';
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
};

function failureRecord(context: EvaluationFailureContext, headSha: string, prNumber: number, errorCategory: GateErrorCategory, checkRunId: number | null): ApprovalGateEvaluationRecord {
  return {
    head_sha: headSha,
    pr_number: prNumber,
    policy_revision: context.policyRevision,
    policy_definitions_version: '',
    mode: context.mode,
    trigger_source: context.trigger,
    outcome: 'evaluation_failed',
    conclusion: 'neutral',
    required_approvals: 0,
    qualifying_approvals: 0,
    missing_approvals: 0,
    would_auto_enqueue: false,
    platform_floor_triggered: false,
    platform_floor_hits: [],
    matched_risk_types: [],
    signals: [],
    missing_signals: [],
    classifier_error_category: null,
    error_category: errorCategory,
    check_run_id: checkRunId,
    evaluated_at: context.nowIso,
  };
}

/** Writes one audit row. The check is already published when this runs, so a row that cannot be written is logged, never thrown. */
async function audit(context: EvaluationFailureContext, record: Omit<ApprovalGateActionRecord, 'initiator'>): Promise<void> {
  try {
    await recordApprovalGateAction(context.store.pg.sql, context.repositoryId, { initiator: 'approval_check', ...record });
  } catch {
    context.log({ type: 'approval_gate_action_unrecorded', repository_id: context.repositoryId, pr_number: record.pr_number, head_sha: record.head_sha, action: record.action, outcome: record.outcome });
  }
}

/**
 * Records a failed evaluation and publishes it where a check can be shown: on the pull request head, or on the merge
 * queue's temporary commit for a queue evaluation. A failure caused by an unreadable policy is never published on a
 * pull request head: the check then stays absent and GitHub keeps waiting. Inside the merge queue it is published and
 * fails, because the queue would otherwise let the pull request through. Neither write may throw: the result is
 * reported to the caller either way.
 */
async function fail(context: EvaluationFailureContext, errorCategory: GateErrorCategory, headSha: string | null, prNumber: number): Promise<GateEvaluationFailure> {
  const queueSha = context.queueSha ?? null;
  // The commit the failure is shown on: the queue's temporary commit for a queue evaluation, otherwise the head.
  const shownOn = queueSha ?? headSha;
  context.log({ type: 'approval_gate_failed', repository_id: context.repositoryId, pr_number: prNumber, head_sha: headSha, trigger: context.trigger, error_category: errorCategory, ...(queueSha ? { queue_sha: queueSha } : {}) });
  const view = buildGateFailureView({ trigger: context.trigger, error_category: errorCategory, policy_revision: context.policyRevision, mode: context.mode });
  const publishable = !!shownOn && !!context.github && !(errorCategory === 'policy_unreadable' && !queueSha);
  let checkRunId: number | null = null;
  if (publishable && shownOn && context.github) {
    try {
      const posted = await postNamedCheckRun(context.github, { checkName: APPROVAL_GATE_CHECK_NAME, headSha: shownOn, ...view });
      checkRunId = posted.id || null;
    } catch {
      checkRunId = null;
    }
  }
  let record: ApprovalGateEvaluationRecord | null = null;
  if (headSha && !queueSha) {
    record = failureRecord(context, headSha, prNumber, errorCategory, checkRunId);
    try {
      await upsertApprovalGateEvaluation(context.store, context.repositoryId, record);
    } catch {
      record = null;
    }
    if (record) await schedulePrProgressCardRefresh(context.store, context.repositoryId, prNumber).catch(() => 0);
  }
  if (checkRunId && shownOn) {
    // Every check published inside a merge queue is audited, and on a head every failing check of an enforced policy.
    if (queueSha) {
      // Without a readable pull request the head is unknown; the row then says so and keeps the queue commit in both columns.
      const headKnown = !!headSha;
      await audit(context, { pr_number: prNumber, head_sha: headKnown ? headSha! : queueSha, target_sha: queueSha, action: 'queue_check_published', outcome: view.conclusion, check_run_id: checkRunId, detail: { reason: errorCategory, ...(!headKnown ? { pr_head_unknown: true } : {}) } });
    } else if (view.conclusion === 'failure') {
      await audit(context, { pr_number: prNumber, head_sha: shownOn, target_sha: shownOn, action: 'enforced_failure_published', outcome: 'failure', check_run_id: checkRunId, detail: { reason: errorCategory } });
    }
  }
  return { ok: false, trigger: context.trigger, error_category: errorCategory, policy_revision: context.policyRevision, mode: context.mode, record };
}

async function classify(
  options: EvaluateApprovalGateOptions,
  context: EvaluationContext,
  policyDocument: ApprovalPolicyDocument,
  change: { title: string; files: string[]; changed_file_count?: number },
): Promise<{ matched_risk_type_ids: string[]; classifier_error: boolean; category: GateClassifierErrorCategory | null }> {
  let classifyRiskTypes: GateClassifierCall;
  try {
    classifyRiskTypes = await (options.classifierFactory ?? createProjectClassifier)(context.store, context.repositoryId);
  } catch (error) {
    if (error instanceof GateClassifierUnavailable) return { matched_risk_type_ids: [], classifier_error: true, category: 'model_not_configured' };
    return { matched_risk_type_ids: [], classifier_error: true, category: 'failed' };
  }
  let raw: unknown;
  try {
    raw = await classifyRiskTypes(buildClassifierMessages(policyDocument, change));
  } catch (error) {
    return { matched_risk_type_ids: [], classifier_error: true, category: classifierFailureCategory(error) };
  }
  const parsed = parseClassifierOutput(raw, policyDocument);
  if (!parsed.ok) return { matched_risk_type_ids: [], classifier_error: true, category: 'invalid_output' };
  return {
    matched_risk_type_ids: parsed.matched_risk_type_ids,
    classifier_error: parsed.unknown_risk_type_ids.length > 0,
    category: parsed.unknown_risk_type_ids.length ? 'unknown_risk_type' : null,
  };
}

async function runEvaluation(options: EvaluateApprovalGateOptions, context: EvaluationContext, policyDocument: ApprovalPolicyDocument, eventHeadSha: string | null): Promise<EvaluateApprovalGateResult> {
  const { store, repositoryId, github, trigger } = context;
  const prNumber = options.prNumber;
  // A merge queue evaluation shows its check on the queue's temporary commit instead of on the pull request head.
  const queueSha = context.queueSha ?? null;
  let pullRequest: GatePullRequest | null;
  try {
    pullRequest = await fetchGatePullRequest(github, prNumber);
  } catch {
    // The event's own head is the one head a failure can be shown on when the pull request cannot be read; a queue
    // evaluation shows it on the queue's commit and then does not know the pull request's head.
    return fail(context, 'github_api', queueSha ? null : eventHeadSha, prNumber);
  }
  if (!pullRequest) return { ok: true, skipped: 'pull_request_missing' };
  const headSha = pullRequest.head_sha;
  if (!queueSha && eventHeadSha && eventHeadSha !== headSha) return { ok: true, skipped: 'stale_head' };
  if (pullRequest.state !== 'open' || pullRequest.merged) return { ok: true, skipped: 'pull_request_closed' };
  // A pull request the sweep found closed or gone may be considered by the sweep again once an event finds it open.
  await unmarkSweepClosedPr(context.store.pg.sql, context.repositoryId, prNumber).catch(() => undefined);
  // The suite may outlive the pull request's stay in the queue; a check on a commit nobody waits for is noise.
  if (queueSha && !await pullRequestInMergeQueue(github, prNumber)) return { ok: true, skipped: 'not_in_queue' };
  // The queue's check stands in for the head's: an enforced policy fails a head that was never evaluated.
  if (queueSha && !await approvalGateHeadEvaluated(store, repositoryId, prNumber, headSha)) return fail(context, 'not_evaluated', headSha, prNumber);

  let files: Awaited<ReturnType<typeof fetchGateChangedFiles>>;
  let reviews: Awaited<ReturnType<typeof fetchGateReviews>>;
  let checkRuns: Awaited<ReturnType<typeof fetchGateHeadCheckRuns>>;
  try {
    [files, reviews, checkRuns] = await Promise.all([
      fetchGateChangedFiles(github, prNumber),
      fetchGateReviews(github, prNumber),
      fetchGateHeadCheckRuns(github, headSha),
    ]);
  } catch {
    return fail(context, 'github_api', headSha, prNumber);
  }

  const filesList = files.map(file => file.filename);
  const approvals = await gateApprovalActors(store, repositoryId, reviews, pullRequest.author_login, github);
  const signals = gateSignalViews(checkRuns);
  // A policy without risk types never reaches a model: the evaluator then applies the general default.
  const classification = classifierEnabled(policyDocument)
    ? await classify(options, context, policyDocument, {
      title: pullRequest.title,
      files: filesList,
      // GitHub's own count: the listing stops at 3000 files and the classifier's input long before that.
      changed_file_count: pullRequest.changed_files || filesList.length,
    })
    : { matched_risk_type_ids: [], classifier_error: false, category: null };

  const judged = { matched_risk_type_ids: classification.matched_risk_type_ids, classifier_error: classification.classifier_error, signals: satisfiedGateSignals(signals), author: pullRequest.author_login ?? undefined };
  // What the head requires does not depend on its approvals. It is settled first: the requirement is one input of the
  // decision whether an approval carried over from an earlier commit still counts.
  const required = evaluateApproval(policyDocument, { files: filesList, ...judged, approvals });
  // Whether each approval counts on this head. A carried approval whose change could not be judged makes the whole
  // evaluation fail, so nothing is decided for it until a later evaluation can.
  const sticky = await decideGateStickiness({
    store,
    repositoryId,
    prNumber: pullRequest.number,
    headSha,
    title: pullRequest.title,
    files,
    reportedFileCount: pullRequest.changed_files || null,
    reviews,
    actors: approvals,
    policy: policyDocument,
    requirement: { required_approvals: required.required_approvals, matched_risk_type_ids: required.matched_risk_types.map(type => type.id) },
    selfApprovalCounts: required.self_approval_counts,
    initiator: 'approval_check',
    policyRevision: context.policyRevision,
    now: context.now,
    classifierFactory: options.classifierFactory,
    classifierLimits: options.classifierLimits,
  });
  if (sticky.unavailable) return fail(context, 'classifier_unavailable', headSha, prNumber);
  const invalidated = sticky.decisions.some(decision => decision.outcome === 'invalidated');
  const counted = invalidated ? effectiveApprovals(approvals, sticky.decisions) : approvals;
  const strict = invalidated ? evaluateApproval(policyDocument, { files: filesList, ...judged, approvals: counted }) : required;
  // A break-glass window open for the pull request lifts the approvals of the project's own risk types. The stickiness
  // of the head's approvals was decided on the requirement without the window, so the window leaves no trace in it.
  // Both tables are read here, and one that cannot be read relaxes nothing.
  const breakGlass = policyDocument.mode === 'enforced' ? await activeBreakGlassWindow(store.pg.sql, repositoryId, prNumber, context.nowIso).catch(() => null) : null;
  const endedBreakGlass = policyDocument.mode === 'enforced' ? await endedBreakGlassReliance(store.pg.sql, repositoryId, prNumber, headSha, context.nowIso).catch(() => null) : null;
  const relaxed = breakGlass ? evaluateApproval(breakGlassRelaxedPolicy(policyDocument), { files: filesList, ...judged, approvals: counted }) : null;
  // The evaluation rests on the window only when the window is what made the head ask for fewer approvals.
  const restsOnBreakGlass = !!relaxed && breakGlassRelaxationApplied(strict, relaxed);
  const evaluation = restsOnBreakGlass ? relaxed : strict;
  const breakGlassDetail: Record<string, string | number> = restsOnBreakGlass && breakGlass ? { break_glass_window: breakGlass.window_number } : {};
  const view = buildGateCheckView({
    trigger,
    policy_revision: context.policyRevision,
    evaluation,
    signals,
    classifier_error_category: classification.category,
    classifier_not_configured: !classifierEnabled(policyDocument),
    queue_commit_sha: queueSha,
    sticky_decisions: sticky.decisions,
    break_glass: restsOnBreakGlass && breakGlass ? { window_number: breakGlass.window_number, expires_at: breakGlass.expires_at } : null,
  });

  // The commit the check is published on: the queue's temporary commit for a queue evaluation, otherwise the head.
  const publishedOn = queueSha ?? headSha;
  let checkRunId: number;
  try {
    const posted = await postNamedCheckRun(github, { checkName: APPROVAL_GATE_CHECK_NAME, headSha: publishedOn, conclusion: view.conclusion, title: view.title, summary: view.summary });
    checkRunId = posted.id;
    // Without the `checks: write` permission nothing was shown for this head, so the head has no delivered result.
    if (posted.skipped || !checkRunId) return await fail(context, 'check_run_write', headSha, prNumber);
  } catch {
    return fail(context, 'check_run_write', headSha, prNumber);
  }

  const record: ApprovalGateEvaluationRecord = {
    head_sha: headSha,
    pr_number: pullRequest.number,
    policy_revision: context.policyRevision,
    policy_definitions_version: evaluation.definitions_version,
    mode: evaluation.mode,
    trigger_source: trigger,
    outcome: gateOutcome(evaluation),
    conclusion: gateConclusion(evaluation),
    required_approvals: evaluation.required_approvals,
    qualifying_approvals: evaluation.qualifying_approvals,
    missing_approvals: evaluation.missing_approvals,
    would_auto_enqueue: evaluation.would_auto_enqueue,
    platform_floor_triggered: evaluation.floor_triggered,
    platform_floor_hits: toFloorHitRecords(evaluation.floor_hits),
    matched_risk_types: evaluation.matched_risk_types.map(type => ({ id: type.id, source: type.source })),
    signals,
    missing_signals: [...evaluation.missing_signals],
    classifier_error_category: classification.category,
    error_category: null,
    check_run_id: checkRunId,
    evaluated_at: context.nowIso,
  };
  // The head's listing and decisions are stored before its evaluation, so a head with a stored result always has
  // the state a later evaluation of the same pull request reads.
  if (!queueSha) {
    try {
      await writeStickyState(store, repositoryId, pullRequest.number, sticky.state);
      // Whether the head's evaluation rests on a window follows its latest evaluation.
      if (restsOnBreakGlass && breakGlass) {
        await recordBreakGlassHead(store.pg.sql, {
          repositoryId,
          prNumber: pullRequest.number,
          windowNumber: breakGlass.window_number,
          headSha,
          purpose: 'evaluation',
          initiator: 'approval_check',
          strict: { required_approvals: strict.required_approvals, matched_risk_type_ids: strict.matched_risk_types.map(type => type.id) },
        });
      } else if (breakGlass || endedBreakGlass) {
        await clearBreakGlassEvaluation(store.pg.sql, repositoryId, pullRequest.number, headSha);
      }
      await upsertApprovalGateEvaluation(store, repositoryId, record);
    } catch {
      return fail(context, 'storage', headSha, prNumber);
    }
    await schedulePrProgressCardRefresh(store, repositoryId, pullRequest.number).catch(() => 0);
  }
  // Every check published inside a merge queue is audited, and on a head every failing check of an enforced policy.
  if (queueSha) {
    await audit(context, { pr_number: pullRequest.number, head_sha: headSha, target_sha: queueSha, action: 'queue_check_published', outcome: view.conclusion, check_run_id: checkRunId, detail: { outcome: record.outcome, missing_approvals: record.missing_approvals, policy_revision: context.policyRevision, ...breakGlassDetail } });
  } else if (view.conclusion === 'failure') {
    await audit(context, { pr_number: pullRequest.number, head_sha: headSha, target_sha: headSha, action: 'enforced_failure_published', outcome: 'failure', check_run_id: checkRunId, detail: { outcome: record.outcome, missing_approvals: record.missing_approvals, policy_revision: context.policyRevision, ...breakGlassDetail } });
  }
  context.log({
    type: 'approval_gate_evaluated',
    repository_id: repositoryId,
    pr_number: pullRequest.number,
    head_sha: headSha,
    trigger,
    published_conclusion: view.conclusion,
    ...(queueSha ? { queue_sha: queueSha } : {}),
    outcome: record.outcome,
    conclusion: record.conclusion,
    required_approvals: record.required_approvals,
    missing_approvals: record.missing_approvals,
    missing_signals: record.missing_signals,
    platform_floor_triggered: record.platform_floor_triggered,
    classifier_error_category: classification.category,
    ...(breakGlass ? { break_glass_window: breakGlass.window_number, break_glass_applied: restsOnBreakGlass } : {}),
    check_run_id: checkRunId,
  });
  // An enforced policy tells the pull request which approvals stopped to count; the comment is posted once per head.
  // When the head's last evaluation rested on a break-glass window that is over, and the head now waits for approvals
  // again, the same comment says so by its reason label alone.
  if (!queueSha && policyDocument.mode === 'enforced') {
    await announceInvalidation({
      github,
      log: context.log,
      repositoryId,
      prNumber: pullRequest.number,
      headSha,
      decisions: sticky.decisions,
      posted: sticky.comment_posted,
      markPosted: () => markStickyCommentPosted(store.pg.sql, repositoryId, pullRequest.number, headSha),
      reasons: endedBreakGlass && evaluation.block_merge ? [BREAK_GLASS_ENDED_LABEL] : [],
    });
  }
  // The one automatic action of the gate: a merge nobody has to request, once the policy and the project both allow it.
  // A break-glass window never enqueues by itself: the merge decision refuses an automatic enqueue under one as well.
  if (!queueSha && evaluation.auto_enqueue_allowed && !breakGlass) {
    const enqueued = await autoEnqueueAfterEvaluation({ store, repository: context.repository, repositoryId, prNumber: pullRequest.number, headSha, githubUrl: options.githubUrl, github: options.github, now: options.now, log: context.log });
    return { ok: true, trigger, policy_revision: context.policyRevision, evaluation, signals, classifier_error_category: classification.category, record, auto_enqueued: enqueued };
  }
  return { ok: true, trigger, policy_revision: context.policyRevision, evaluation, signals, classifier_error_category: classification.category, record };
}

/**
 * Evaluates the project's saved approval policy for one pull request head and publishes `launchpad/approval-gate`.
 *
 * A repository without a saved policy, and an event whose head is no longer the pull request's current head, are
 * skipped without a check run and without a row. Every other outcome is published: a result, or a failure with its
 * category. The one exception is a policy that cannot be read: on a pull request head it publishes nothing, so the
 * check stays absent, while inside the merge queue it is published as a failure. The function never throws.
 *
 * An evaluation for the merge queue (`mergeGroup`) judges the pull request's approvals again and publishes the check on
 * the queue's temporary commit, so a pull request whose approvals were withdrawn after it was queued fails there. It
 * writes no evaluation row and never enqueues.
 *
 * A break-glass window open for the pull request (`break-glass.ts`) lifts the approvals of the project's own risk types
 * for the evaluation; the platform floor, the required signals and the rule against automatic enqueueing stand. A head
 * whose latest evaluation rested on a window that is over is evaluated again without one.
 */
export async function evaluateApprovalGate(options: EvaluateApprovalGateOptions): Promise<EvaluateApprovalGateResult> {
  const { store, repositoryId, prNumber, trigger } = options;
  const log = options.log ?? defaultLog;
  const nowIso = new Date(options.now?.() ?? Date.now()).toISOString();
  const eventHeadSha = normalizedSha(options.eventHeadSha);
  const githubUrl = options.githubUrl || 'https://api.github.com';
  const queueSha = options.mergeGroup ? eventHeadSha : null;
  // Known before anything is read; a failure of the first steps is recorded with it.
  const start: EvaluationFailureContext = { store, repositoryId, trigger, policyRevision: 0, mode: null, nowIso, now: options.now?.() ?? Date.now(), log, queueSha };

  let repository: Awaited<ReturnType<typeof readRepository>> | undefined;
  let policy: Awaited<ReturnType<typeof readApprovalPolicy>> | undefined;
  // A policy that cannot be read, or whose mode is neither `shadow` nor `enforced`, counts as unreadable. It is never
  // reported as passing: on a head nothing is published, inside the merge queue the check fails.
  let policyUnreadable = false;
  try {
    repository = await readRepository(store, repositoryId);
    // Read before any GitHub access: a repository without a saved policy never opens a client.
    policy = repository ? await readApprovalPolicy(store, repositoryId) : undefined;
  } catch {
    if (!repository) return await fail(start, 'storage', eventHeadSha, prNumber);
    policyUnreadable = true;
  }
  if (!repository) return { ok: true, skipped: 'repository_missing' };
  const stored = !policyUnreadable && policy?.source === 'stored' ? policy : null;
  if (!policyUnreadable && !stored) return { ok: true, skipped: 'policy_not_saved' };
  if (stored && stored.policy.mode !== 'shadow' && stored.policy.mode !== 'enforced') policyUnreadable = true;

  let github = options.github;
  let owned = false;
  // The one case in which a client is opened for an unreadable policy: a queue evaluation must show the failure.
  if (!github && (!policyUnreadable || queueSha)) {
    const client = new GitHub(store, repository, new Redactor(), async () => {}, options.githubUrl);
    client.purpose = 'approval_gate';
    // Low-watermark quota stays reserved for interactive work.
    client.priority = 'background';
    try {
      // `issues: write` + `pull_requests: write` only post the invalidation comment on PRs; without them the evaluation still completes.
      await client.connect(false, { metadata: 'read', pull_requests: 'read' }, { contents: 'read', checks: 'read', issues: 'write', pull_requests: 'write' }, false);
    } catch {
      // The installation token may have been minted before a later step of the connection failed; it is not left alive.
      if (client.token) await revokeInstallationToken(githubUrl, client.token).catch(() => false);
      return await fail(start, 'github_api', queueSha ? null : eventHeadSha, prNumber);
    }
    github = client;
    owned = true;
  }
  const context: EvaluationContext = {
    ...start,
    github: github!,
    repository,
    queueSha,
    policyRevision: stored && !policyUnreadable ? stored.active_revision : 0,
    mode: stored && !policyUnreadable ? stored.policy.mode : null,
  };
  const release = async () => {
    if (owned && github?.token) await revokeInstallationToken(githubUrl, github.token).catch(() => false);
  };
  if (policyUnreadable) {
    // On a head the pull request's head is recorded and nothing is published; in the queue the failure is shown on the
    // queue's commit, whose pull request head has not been read.
    const failure = await fail({ ...context, github }, 'policy_unreadable', queueSha ? null : eventHeadSha, prNumber);
    await release();
    return failure;
  }
  try {
    return await runEvaluation(options, context, stored!.policy, eventHeadSha);
  } catch {
    return await fail(context, 'internal', eventHeadSha, prNumber);
  } finally {
    await release();
  }
}
