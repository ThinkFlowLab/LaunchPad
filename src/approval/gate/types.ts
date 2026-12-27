/**
 * Approval gate (#46).
 *
 * The gate evaluates the project's saved approval policy for one pull request head and publishes the result as the
 * `launchpad/approval-gate` Check Run. In `shadow` mode the check only reports and its conclusion is `success` or
 * `neutral`, so it cannot fail a required check. In `enforced` mode the check fails when the policy does not allow the
 * merge (see `gatePublishedConclusion`), the platform refuses to enqueue such a head, and a head the policy allows may
 * be enqueued automatically.
 */
import type { ApprovalEvaluationResult, ApprovalFloorHit, ApprovalMode, ApprovalSignalId } from '../types.js';
import type { AutoEnqueueResult } from './enqueue.js';

export const APPROVAL_GATE_CHECK_NAME = 'launchpad/approval-gate';

/** The webhook events that start an evaluation. Every one is bound to a pull request head SHA. */
export const GATE_TRIGGER_SOURCES = ['pr_opened', 'pr_synchronize', 'review_changed', 'checks_completed'] as const;
export type GateTriggerSource = (typeof GATE_TRIGGER_SOURCES)[number];

/**
 * Why the semantic classifier gave no usable answer. The evaluator then fails closed onto the platform floor, so a
 * classifier failure is still a completed evaluation and never counts as an approval.
 */
export const GATE_CLASSIFIER_ERROR_CATEGORIES = [
  'model_not_configured',
  'timeout',
  'failed',
  'invalid_output',
  'unknown_risk_type',
] as const;
export type GateClassifierErrorCategory = (typeof GATE_CLASSIFIER_ERROR_CATEGORIES)[number];

/** Why a whole evaluation produced no result. Only the category is kept and shown, never the raw error text. */
/**
 * `classifier_unavailable`: the second request of approval stickiness (whether an approval survives a push) timed
 * out, failed or gave invalid output. Nothing is then decided about the carried approvals; the daily sweep and the
 * next pull request event evaluate the head again.
 */
export const GATE_ERROR_CATEGORIES = ['github_api', 'check_run_write', 'policy_unreadable', 'not_evaluated', 'storage', 'classifier_unavailable', 'internal'] as const;
export type GateErrorCategory = (typeof GATE_ERROR_CATEGORIES)[number];

export type GatePublishedConclusion = 'success' | 'neutral' | 'failure';

/**
 * The Check Run conclusion the gate publishes. This is the only place the rule lives: publishing a check and reading a
 * stored evaluation for display both go through it.
 *
 * - A failed evaluation is `neutral` in `shadow` mode and `failure` in every other case, including a mode that could not
 *   be read: GitHub counts `neutral` as passing a required check, so an unreadable policy must never produce `neutral`
 *   or `success`. A failure caused by an unreadable policy is not published on a pull request head at all (see the
 *   evaluator), so there the check simply stays absent and GitHub keeps waiting.
 * - A completed evaluation is `failure` only when the engine says the merge is blocked; signals such as
 *   `security_clean` never change the conclusion, they only decide whether an automatic enqueue is allowed.
 */
export function gatePublishedConclusion(input: {
  mode: ApprovalMode | null;
  outcome: GateOutcome;
  block_merge: boolean | null;
}): GatePublishedConclusion {
  if (input.outcome === 'evaluation_failed') return input.mode === 'shadow' ? 'neutral' : 'failure';
  return input.block_merge === true ? 'failure' : 'success';
}

/** Actions the gate records in `approval_gate_actions`. */
export const GATE_ACTION_NAMES = ['queue_check_published', 'enforced_failure_published', 'enqueue', 'merge'] as const;
export type GateActionName = (typeof GATE_ACTION_NAMES)[number];

export const GATE_ACTION_OUTCOMES = ['success', 'neutral', 'failure', 'enqueued', 'merged', 'failed', 'refused'] as const;
export type GateActionOutcome = (typeof GATE_ACTION_OUTCOMES)[number];

/**
 * Who asked for the action. `approval_check` is the gate itself acting on its own evaluation; `github_write` is an
 * agent's or a person's merge through that tool; `console` is the console's merge endpoint; `personal_delegate` is a
 * merge a person asked for with their own working-App token.
 */
export const GATE_ACTION_INITIATORS = ['approval_check', 'github_write', 'console', 'personal_delegate'] as const;
export type GateActionInitiator = (typeof GATE_ACTION_INITIATORS)[number];

/** The structured row of `approval_gate_actions`: enums, counts and identifiers only. */
export interface ApprovalGateActionRecord {
  pr_number: number;
  /** The pull request head the action was decided on. */
  head_sha: string;
  /** The commit the action was published on or aimed at: the head itself, or the merge queue's temporary commit. */
  target_sha: string;
  action: GateActionName;
  outcome: GateActionOutcome;
  initiator: GateActionInitiator;
  check_run_id: number | null;
  /** Short reason codes and categories only, e.g. `{ reason: 'blocked' }`. */
  detail: Record<string, string | number | boolean | null>;
}

/** `no_source`: no check feeds this signal yet. Adding a source is a registry change, not a policy change. */
export type GateSignalState = 'satisfied' | 'failed' | 'pending' | 'absent' | 'no_source';

export interface GateSignalView {
  signal: ApprovalSignalId;
  /** The check name the signal is read from; null when the signal reads every check on the head or has no source. */
  check_name: string | null;
  state: GateSignalState;
}

export type GateOutcome = 'satisfied' | 'pending' | 'evaluation_failed';

export interface GateFloorHitRecord {
  risk_type_id: string;
  codes: string[];
  /** Repository-relative paths only. */
  files: string[];
}

/** The structured row of `approval_gate_evaluations`: enums, counts and identifiers only. */
export interface ApprovalGateEvaluationRecord {
  head_sha: string;
  pr_number: number;
  policy_revision: number;
  policy_definitions_version: string;
  mode: ApprovalMode | null;
  trigger_source: GateTriggerSource;
  outcome: GateOutcome;
  conclusion: 'success' | 'neutral';
  required_approvals: number;
  qualifying_approvals: number;
  missing_approvals: number;
  would_auto_enqueue: boolean;
  platform_floor_triggered: boolean;
  platform_floor_hits: GateFloorHitRecord[];
  matched_risk_types: { id: string; source: 'policy' | 'platform' }[];
  signals: GateSignalView[];
  missing_signals: string[];
  classifier_error_category: GateClassifierErrorCategory | null;
  error_category: GateErrorCategory | null;
  check_run_id: number | null;
  evaluated_at: string;
}

export interface GateEvaluationSuccess {
  ok: true;
  trigger: GateTriggerSource;
  policy_revision: number;
  evaluation: ApprovalEvaluationResult;
  signals: GateSignalView[];
  classifier_error_category: GateClassifierErrorCategory | null;
  record: ApprovalGateEvaluationRecord;
  /** The result of the automatic enqueue this evaluation asked for; absent when the policy allows none. */
  auto_enqueued?: AutoEnqueueResult;
}

export interface GateEvaluationFailure {
  ok: false;
  trigger: GateTriggerSource;
  error_category: GateErrorCategory;
  /** Known when the policy itself could be read; null otherwise. */
  policy_revision: number | null;
  mode: ApprovalMode | null;
  record: ApprovalGateEvaluationRecord | null;
}

export type GateEvaluation = GateEvaluationSuccess | GateEvaluationFailure;

export type GateSkipReason = 'repository_missing' | 'policy_not_saved' | 'pull_request_missing' | 'stale_head' | 'pull_request_closed' | 'not_in_queue';

export interface GateCheckRunView {
  conclusion: GatePublishedConclusion;
  title: string;
  summary: string;
}

export const toFloorHitRecords = (hits: ApprovalFloorHit[]): GateFloorHitRecord[] => hits
  .map(hit => ({ risk_type_id: hit.risk_type_id, codes: [...hit.codes].sort(), files: [...hit.files].sort() }));
