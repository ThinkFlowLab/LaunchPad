import type { Store } from '../../storage/database.js';
import {
  approvalStickinessSettings,
  buildStickySnapshot,
  clipStickyPatch,
  decideApprovalStickiness,
  settleStickyReviews,
  type StickyApprovalDecision,
  type StickyHeadSnapshot,
  type StickyIncrementReview,
  type StickyRequirement,
  type StickyReview,
} from '../stickiness.js';
import type { ApprovalActor, ApprovalPolicyDocument } from '../types.js';
import { GATE_MAX_CHANGED_FILES, type GateChangedFile } from './collect.js';
import { buildIncrementMessages, GATE_INCREMENT_LIMITS, parseIncrementOutput } from './increment-review.js';
import { classifierFailureCategory, createProjectClassifier, GateClassifierUnavailable, type GateClassifierCall, type GateClassifierCallOptions } from './model.js';
import { readStickyDecisions, readStickySnapshots, type StickyDecisionRow, type StickyInitiator, type StickyStateWrite } from './sticky-storage.js';

/**
 * Approval stickiness of one evaluation: the decisions for every approval the head has, and what the evaluation
 * stores for the head. The rules themselves are pure (`../stickiness.ts`); this module reads the stored listings
 * and decisions of earlier evaluations and makes the second request when the rules leave one open.
 */

/** Why the second request gave no usable answer. The evaluation then fails instead of deciding. */
export type StickyUnavailable = 'timeout' | 'failed' | 'invalid_output';

export interface StickyGateOutcome {
  decisions: StickyApprovalDecision[];
  /** What the evaluation stores for the head. */
  state: StickyStateWrite;
  /** Set when the second request could not be made; the decisions are then not usable. */
  unavailable: StickyUnavailable | null;
  /** True when an earlier evaluation of this head already announced its invalidations on the pull request. */
  comment_posted: boolean;
}

/** The answers a stored decision already holds for a bound commit, so the same change is not asked of the model twice. */
const REUSABLE = new Set(['kept_incremental']);

function reusableVerdicts(stored: readonly StickyDecisionRow[], boundSha: string, reviewers: readonly string[]): boolean | undefined {
  const rows = reviewers.map(reviewer => stored.find(row => row.reviewer === reviewer && row.bound_sha === boundSha
    && (REUSABLE.has(row.outcome) || (row.outcome === 'invalidated' && row.reason === 'increment_declined'))));
  // Only a change every waiting approval was already decided for is answered from the store.
  if (!rows.length || rows.some(row => !row)) return undefined;
  return rows.some(row => row!.outcome === 'kept_incremental');
}

const reviewerKey = (review: { user_id: string | null; login: string }) => (review.user_id ? `id:${review.user_id}` : review.login ? `login:${review.login.toLowerCase()}` : '');

export async function decideGateStickiness(input: {
  store: Pick<Store, 'pg'>;
  repositoryId: string;
  prNumber: number;
  headSha: string;
  title: string;
  files: readonly GateChangedFile[];
  /** GitHub's own count of the pull request's changed files, when it reports one. */
  reportedFileCount: number | null;
  /** Every review of the pull request; they are folded to each reviewer's latest opinionated state here. */
  reviews: readonly { login: string; user_id: string | null; user_type: string; state: string; commit_id: string | null; submitted_at: string | null; body: string }[];
  /** The actors the gate derived from the same reviews. */
  actors: readonly ApprovalActor[];
  policy: ApprovalPolicyDocument;
  /** What the current head requires. */
  requirement: StickyRequirement;
  selfApprovalCounts: boolean;
  initiator: StickyInitiator;
  policyRevision: number;
  now: number;
  /** Injected by tests; otherwise the project's default model is bound for the second request. */
  classifierFactory?: (store: Store, repositoryId: string, limits: GateClassifierCallOptions) => Promise<GateClassifierCall>;
  classifierLimits?: GateClassifierCallOptions;
}): Promise<StickyGateOutcome> {
  const { store, repositoryId, prNumber, headSha } = input;
  const settings = approvalStickinessSettings(input.policy);
  const current = buildStickySnapshot(
    headSha,
    input.files.map(file => ({ ...file, ...clipStickyPatch(file.patch) })),
    input.reportedFileCount,
    GATE_MAX_CHANGED_FILES,
  );
  const actors = new Map(input.actors.map(actor => [actor.id ? `id:${actor.id}` : actor.login ? `login:${actor.login.toLowerCase()}` : '', actor]));
  // Every reviewer in their latest opinionated state: an approval counts once, and a later `CHANGES_REQUESTED` or
  // `DISMISSED` replaces an earlier approval.
  const latest = new Map<string, StickyReview>();
  for (const review of input.reviews) {
    const key = reviewerKey(review);
    if (!key) continue;
    const state = review.state.toUpperCase();
    const actor = actors.get(key);
    const qualifies = !!actor && actor.kind !== 'bot' && actor.is_maintainer === true && !(actor.is_author && !input.selfApprovalCounts);
    const normalized = state === 'APPROVED' ? 'approved' : state === 'CHANGES_REQUESTED' ? 'changes_requested' : state === 'DISMISSED' ? 'dismissed' : 'commented';
    const entry: StickyReview = {
      reviewer: key,
      login: review.login,
      state: normalized,
      commit_id: review.commit_id,
      submitted_at: review.submitted_at,
      qualifies,
      body: review.body,
    };
    // `COMMENTED` leaves an earlier opinion as it is, as the gate folds reviews.
    if (normalized === 'commented' && latest.has(key)) continue;
    latest.set(key, entry);
  }
  const reviews = [...latest.values()];
  const boundShas = [...new Set(reviews.filter(review => review.qualifies && review.state === 'approved' && review.commit_id && /^[0-9a-f]{40}$/i.test(review.commit_id)).map(review => review.commit_id!.toLowerCase()))];

  let snapshots = new Map<string, StickyHeadSnapshot>();
  let boundRequirements: Map<string, StickyRequirement | null> | undefined;
  if (settings.sticky_approvals !== 'off' && boundShas.length) {
    snapshots = await readStickySnapshots(store.pg.sql, repositoryId, prNumber, boundShas);
    const evaluations = await store.pg.sql`SELECT head_sha, outcome, required_approvals, matched_risk_types FROM approval_gate_evaluations
      WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} AND head_sha = ANY(${boundShas}::text[])`;
    boundRequirements = new Map(boundShas.map(sha => [sha, null]));
    for (const row of evaluations as unknown as { head_sha: string; outcome: string; required_approvals: number; matched_risk_types: unknown }[]) {
      // A head whose evaluation failed recorded no requirement that a change could be compared with.
      if (row.outcome === 'evaluation_failed') continue;
      const matched = Array.isArray(row.matched_risk_types) ? row.matched_risk_types.map((type: { id?: unknown }) => String(type?.id ?? '')) : [];
      boundRequirements.set(String(row.head_sha), { required_approvals: Number(row.required_approvals) || 0, matched_risk_type_ids: matched });
    }
    // A head evaluated under a break-glass window asked for fewer approvals than it would have without one, and kept
    // what it would have asked for (`break-glass.ts`). An approval given under the window is compared with that, as it
    // would have been without the window. A pull request that never had a window reads nothing more, and a table that
    // cannot be read leaves the requirement as the evaluation recorded it.
    const windowed = await store.pg.sql`SELECT 1 FROM approval_break_glass_windows WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} LIMIT 1`
      .then(rows => rows.length > 0, () => false);
    if (windowed) {
      try {
        const strict = await store.pg.sql`SELECT head_sha, strict_required_approvals, strict_matched_risk_types FROM approval_break_glass_heads
          WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} AND head_sha = ANY(${boundShas}::text[]) AND purpose = 'evaluation'`;
        for (const row of strict as unknown as { head_sha: string; strict_required_approvals: number | null; strict_matched_risk_types: unknown }[]) {
          if (row.strict_required_approvals === null || row.strict_required_approvals === undefined) continue;
          const matched = Array.isArray(row.strict_matched_risk_types) ? row.strict_matched_risk_types.map((id: unknown) => String(id ?? '')) : [];
          boundRequirements.set(String(row.head_sha), { required_approvals: Number(row.strict_required_approvals), matched_risk_type_ids: matched });
        }
      } catch {
        // The requirement the evaluation recorded stays: a lower one only invalidates a carried approval.
      }
    }
  }

  const decided = decideApprovalStickiness({
    profile: 'policy',
    settings,
    head_sha: headSha,
    current,
    snapshots,
    reviews,
    current_requirement: input.requirement,
    bound_requirements: boundRequirements,
    now: input.now,
  });

  // The second request, per bound commit the rules left open. A change every waiting approval was already decided
  // for is answered from the stored decisions, so one head is judged once however often it is evaluated.
  const verdicts = new Map<string, boolean>();
  const pending: StickyIncrementReview[] = [];
  // The head's earlier decisions are always read: they hold the verdicts the second request gave before, and whether
  // this head's invalidations were already announced, whatever stage the approvals reach this time.
  const stored = await readStickyDecisions(store.pg.sql, repositoryId, prNumber, headSha);
  const commentPosted = stored.some(row => row.comment_posted);
  if (decided.reviews.length) {
    for (const review of decided.reviews) {
      const reviewers = decided.decisions.filter(decision => decision.outcome === 'needs_review' && decision.bound_sha === review.bound_sha).map(decision => decision.reviewer);
      const verdict = reusableVerdicts(stored, review.bound_sha, reviewers);
      if (verdict === undefined) pending.push(review);
      else verdicts.set(review.bound_sha, verdict);
    }
  }
  const unreviewed = new Set<string>();
  const empty = (unavailable: StickyUnavailable | null): StickyGateOutcome => ({
    decisions: [],
    state: { snapshot: current, decisions: [], keepSnapshots: [], initiator: input.initiator, policyRevision: input.policyRevision },
    unavailable,
    comment_posted: commentPosted,
  });
  if (pending.length) {
    let call: GateClassifierCall | null = null;
    // The second request has its own limits, whether the project's model is bound here or by a factory.
    const limits = input.classifierLimits ?? GATE_INCREMENT_LIMITS;
    try {
      call = input.classifierFactory
        ? await input.classifierFactory(store as Store, repositoryId, limits)
        : await createProjectClassifier(store as Store, repositoryId, undefined, limits);
    } catch (error) {
      // Without a model the question stays open for good: the approvals are invalidated, not the evaluation failed.
      if (!(error instanceof GateClassifierUnavailable)) return empty(classifierFailureCategory(error));
      for (const review of pending) {
        verdicts.set(review.bound_sha, false);
        unreviewed.add(review.bound_sha);
      }
    }
    if (call) for (const review of pending) {
      let raw: unknown;
      try {
        raw = await call(buildIncrementMessages({ title: input.title, review, ttlDays: settings.approval_ttl_days }));
      } catch (error) {
        return empty(classifierFailureCategory(error));
      }
      const parsed = parseIncrementOutput(raw);
      if (!parsed.ok) return empty('invalid_output');
      verdicts.set(review.bound_sha, parsed.keep);
    }
  }
  const result = settleStickyReviews(decided, verdicts);
  const decisions = result.decisions.map(decision =>
    decision.outcome === 'invalidated' && decision.reason === 'increment_declined' && decision.bound_sha && unreviewed.has(decision.bound_sha)
      ? { ...decision, reason: 'increment_unreviewed' as const }
      : decision);
  // The listing of a bound commit stays stored as long as an approval carried over from it counts.
  const keepSnapshots = [...new Set(decisions
    .filter(decision => (decision.outcome === 'kept_sync' || decision.outcome === 'kept_incremental') && decision.bound_sha)
    .map(decision => decision.bound_sha!))]
    .filter(sha => snapshots.has(sha));
  return {
    decisions,
    state: { snapshot: current, decisions, keepSnapshots, initiator: input.initiator, policyRevision: input.policyRevision },
    unavailable: null,
    comment_posted: commentPosted,
  };
}
