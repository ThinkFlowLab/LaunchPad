/**
 * Approval policy types and safe defaults (#46).
 *
 * The policy document lives in the control plane, versioned per project. Nothing in this slice enforces a branch
 * protection or auto-merges a pull request: the platform floor below is deterministic and always wins over the
 * project's semantic risk types, and the default policy starts in `shadow` mode (evaluate and advise only).
 */
export const APPROVAL_POLICY_DEFINITIONS_VERSION = '2026-12-approval-policy-v1';

export type ApprovalMode = 'shadow' | 'enforced';
export type ApprovalCount = 0 | 1 | 2;
export const APPROVAL_MODES: readonly ApprovalMode[] = ['shadow', 'enforced'];

/**
 * Whether a human approval still counts after the pull request got a new commit; the rule is `stickiness.ts`. `off`
 * keeps every approval, `net_diff` keeps one only while the pull request's own content is unchanged, and
 * `net_diff_and_incremental` additionally lets a second model request keep it across a small change.
 */
export const APPROVAL_STICKY_MODES = ['off', 'net_diff', 'net_diff_and_incremental'] as const;
export type StickyApprovalMode = (typeof APPROVAL_STICKY_MODES)[number];

/** Proposed defaults, pending Owner sign-off. */
export const APPROVAL_STICKY_DEFAULTS = Object.freeze({
  sticky_approvals: 'net_diff_and_incremental',
  approval_ttl_days: 30,
  max_approval_ttl_days: 365,
} as const);

/** Green signals a risk type may require before auto-enqueueing. */
export const APPROVAL_SIGNAL_IDS = [
  'ci_green',
  'unit_green',
  'e2e_green',
  'review_clean',
  'security_clean',
  'ai_review_clean',
] as const;
export type ApprovalSignalId = (typeof APPROVAL_SIGNAL_IDS)[number];

export interface ApprovalRiskType {
  id: string;
  name: string;
  description: string;
  positive_examples: string[];
  negative_examples: string[];
  required_approvals: ApprovalCount;
  /** Whether the author's own approval counts towards the required approvals. Defaults to false. */
  self_approval_counts: boolean;
  /** Whether a formal AI approval may count towards the required approvals. Defaults to false. */
  ai_approval_allowed: boolean;
  required_signals: ApprovalSignalId[];
  /** Whether all required approvals, required signals and a clean floor allow enqueueing once green. Defaults to false. */
  auto_enqueue_when_green: boolean;
  high_risk_sla_hours: number;
}

export interface ApprovalInvariant {
  id: string;
  description: string;
}

export interface ApprovalPolicyDocument {
  definitions_version: string;
  mode: ApprovalMode;
  /** Natural-language description of the project's business surface, user impact and rollback cost. */
  background: string;
  risk_types: ApprovalRiskType[];
  /** Architectural invariants that must not be broken. */
  invariants: ApprovalInvariant[];
  /** Change classes that must always be decided by a human. */
  human_decision_triggers: string[];
  /**
   * Whether a human approval still counts after the pull request got a new commit (`stickiness.ts`). `off` keeps every
   * approval; `net_diff` keeps one only while the pull request's own content is unchanged; `net_diff_and_incremental`
   * additionally lets a second model request keep it across a small change. A saved document may lack the field: it
   * then has the default, `net_diff_and_incremental`.
   */
  sticky_approvals: StickyApprovalMode;
  /**
   * How many calendar days a human approval counts, from the moment it was submitted. A carried approval keeps the
   * time of its review. A saved document may lack the field: it then has the default, 30.
   */
  approval_ttl_days: number;
}

export interface ApprovalActor {
  login?: string;
  kind: 'human' | 'ai' | 'bot';
  is_maintainer?: boolean;
  is_author?: boolean;
  state?: 'approved' | 'changes_requested' | 'commented' | 'dismissed';
  /** Optional explicit identity; login is used when present. */
  id?: string;
  /**
   * Set by `effectiveApprovals` when the approval no longer counts although the reviewer still approves: a new commit
   * invalidated it, or it expired. The evaluator then reports it with that reason.
   */
  invalidated?: 'invalidated_by_push' | 'approval_expired';
}

export interface ApprovalEvaluationInput {
  files?: string[];
  matched_risk_type_ids?: string[];
  classifier_error?: boolean;
  /** True when the evaluation itself concerns a change to the approval policy configuration. */
  policy_changed?: boolean;
  approvals?: ApprovalActor[];
  /** Green signal ids currently satisfied. */
  signals?: string[];
  /** Author login, so self-approval can be detected from the approval login as well. */
  author?: string;
}

export interface ApprovalFloorHit {
  risk_type_id: string;
  reason: string;
  files: string[];
  codes: string[];
}

export interface ApprovalMatchedRiskType {
  id: string;
  name: string;
  source: 'policy' | 'platform';
  required_approvals: ApprovalCount;
  auto_enqueue_when_green: boolean;
}

export interface ApprovalIgnoredApproval {
  actor: string;
  /**
   * `invalidated_by_push` and `approval_expired` come from approval stickiness (`stickiness.ts`): the reviewer still
   * approves, but the pull request moved on, or the approval grew older than the policy allows.
   */
  reason: 'self_approval_not_counted' | 'ai_approval_not_allowed' | 'not_maintainer' | 'bot' | 'not_approved' | 'duplicate' | 'invalidated_by_push' | 'approval_expired';
}

export interface ApprovalEvaluationResult {
  definitions_version: string;
  mode: ApprovalMode;
  shadow: boolean;
  /** Required approvals after taking the strictest of every matched risk type and the platform floor. */
  required_approvals: ApprovalCount;
  /** Whether the qualifying approvals satisfy the requirement. */
  approval_satisfied: boolean;
  qualifying_approvals: number;
  missing_approvals: number;
  ai_approval_allowed: boolean;
  self_approval_counts: boolean;
  auto_enqueue_when_green: boolean;
  /** Advisory outcome ignoring `shadow`: a human may merge once approvals are satisfied. */
  would_allow_merge: boolean;
  /** Advisory outcome ignoring `shadow`: approvals, signals, policy and floor would permit auto-enqueue. */
  would_auto_enqueue: boolean;
  /** Effective outcome under `mode`: shadow never blocks and never auto-enqueues. */
  block_merge: boolean;
  auto_enqueue_allowed: boolean;
  floor_triggered: boolean;
  floor_hits: ApprovalFloorHit[];
  classifier_error: boolean;
  fallback_used: boolean;
  matched_risk_types: ApprovalMatchedRiskType[];
  required_signals: string[];
  missing_signals: string[];
  high_risk_sla_hours: number;
  ignored_approvals: ApprovalIgnoredApproval[];
}

export function defaultApprovalPolicy(): ApprovalPolicyDocument {
  return {
    definitions_version: APPROVAL_POLICY_DEFINITIONS_VERSION,
    mode: 'shadow',
    background: '',
    risk_types: [],
    invariants: [],
    human_decision_triggers: [],
    sticky_approvals: APPROVAL_STICKY_DEFAULTS.sticky_approvals,
    approval_ttl_days: APPROVAL_STICKY_DEFAULTS.approval_ttl_days,
  };
}
