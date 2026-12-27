import { createHash } from 'node:crypto';
import { detectPlatformFloor } from './floor.js';
import { APPROVAL_STICKY_DEFAULTS, type ApprovalActor, type ApprovalPolicyDocument, type StickyApprovalMode } from './types.js';

/**
 * Approval stickiness (#46): whether a human approval still counts once the pull request moved on, or time passed.
 * This module is the one place the rule lives. The approval gate applies it with the `policy` profile; the formal
 * approval of a later slice calls it with the `formal` profile, where a new head always invalidates.
 *
 * An approval is bound to the commit it was given on (the review's `commit_id`). It is decided in two stages:
 *
 * 1. Deterministic, without a model. The approval is kept when the pull request's own content did not change: every
 *    listed file has the same path, status, line counts, blob SHA and patch as on the bound commit, whose listing was
 *    stored as a head snapshot when it was evaluated. The merge base moving on is not a change of the pull request, so
 *    no commit tree is compared.
 * 2. Incremental. Otherwise the change since the bound commit — the cumulative difference between the two listings,
 *    not the last push — must pass fixed checks: only files the bound commit had touched, no platform red-line path, no
 *    higher approval requirement and no new risk type, nobody asking for changes, and at most `max_increment_files`
 *    files and `max_increment_lines` lines. One second model request then reads that increment against the reviews.
 *
 * Anything that cannot be established invalidates the approval: a review without a commit, a listing that is
 * incomplete or has a file without a SHA, a missing snapshot, a change that cannot be read. No model is called here;
 * `decideApprovalStickiness` returns the increments that still wait for a review, and `settleStickyReviews` applies
 * its answer.
 */

/** Limits of this build. The two policy fields and their proposed defaults live in `APPROVAL_STICKY_DEFAULTS`. */
export const STICKY_LIMITS = Object.freeze({
  max_increment_files: 20,
  max_increment_lines: 400,
  /** Longest increment text sent to the model. */
  max_increment_chars: 60_000,
  max_increment_line_chars: 2_000,
  max_review_body_chars: 2_000,
  /** A head whose stored listing is longer never reaches the second stage. */
  max_snapshot_chars: 1_048_576,
  max_file_patch_chars: 65_536,
} as const);

export interface StickySettings {
  sticky_approvals: StickyApprovalMode;
  approval_ttl_days: number;
}

/** The stickiness settings of a policy. A document saved before the fields existed gets the defaults. */
export function approvalStickinessSettings(policy: Pick<ApprovalPolicyDocument, 'sticky_approvals' | 'approval_ttl_days'> | null | undefined): StickySettings {
  return {
    sticky_approvals: policy?.sticky_approvals ?? APPROVAL_STICKY_DEFAULTS.sticky_approvals,
    approval_ttl_days: policy?.approval_ttl_days ?? APPROVAL_STICKY_DEFAULTS.approval_ttl_days,
  };
}

export type StickyProfile = 'policy' | 'formal';

export type { StickyApprovalMode };

/** One file of a pull request listing. Paths are repository-relative. */
export interface StickyFileEntry {
  /** The path on the head; for a renamed or copied file, the path it was renamed or copied to. */
  filename: string;
  /** The path before a rename or copy; null otherwise. */
  previous_filename: string | null;
  status: string;
  additions: number;
  deletions: number;
  /**
   * The blob SHA GitHub lists. It is the head's blob for every file but a removed one, whose SHA is the blob just
   * before deletion. Null when GitHub gave none; such a file cannot be compared.
   */
  sha: string | null;
  /** The unified diff GitHub lists, clipped to `max_file_patch_chars`; null for a binary or large file. */
  patch: string | null;
  /** True when `patch` was clipped, so the file's change can no longer be read line by line. */
  patch_clipped: boolean;
}

/** The listing of one head, as stored when the head was evaluated. */
export interface StickyHeadSnapshot {
  head_sha: string;
  /** False when GitHub's listing is shorter than the pull request's changes. */
  complete: boolean;
  files: StickyFileEntry[];
  /** Null when the content of some file cannot be established, or the listing is incomplete. */
  fingerprint: string | null;
}

const HEX40 = /^[0-9a-f]{40}$/;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const byPath = (a: { filename: string }, b: { filename: string }) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0);

/** Clips one patch to the per-file limit, so the same head always yields the same fingerprint. */
export function clipStickyPatch(patch: string | null): Pick<StickyFileEntry, 'patch' | 'patch_clipped'> {
  if (patch === null) return { patch: null, patch_clipped: false };
  return patch.length > STICKY_LIMITS.max_file_patch_chars
    ? { patch: patch.slice(0, STICKY_LIMITS.max_file_patch_chars), patch_clipped: true }
    : { patch, patch_clipped: false };
}

/** The content fingerprint of one file, or null when its blob is unknown. */
export function stickyFileFingerprint(file: StickyFileEntry): string | null {
  const sha = typeof file.sha === 'string' && HEX40.test(file.sha) ? file.sha.toLowerCase() : null;
  if (!sha) return null;
  return sha256(JSON.stringify([file.filename, file.previous_filename ?? '', file.status, file.additions, file.deletions, sha, file.patch ?? '']));
}

/** The content fingerprint of a listing, or null when one file of it cannot be established. */
export function stickyHeadFingerprint(files: readonly StickyFileEntry[]): string | null {
  const parts: string[] = [];
  for (const file of [...files].sort(byPath)) {
    const fingerprint = stickyFileFingerprint(file);
    if (fingerprint === null) return null;
    parts.push(fingerprint);
  }
  return sha256(parts.join('\n'));
}

/** Builds the snapshot of a head from its complete listing. `reportedCount` is GitHub's own count of the files. */
export function buildStickySnapshot(headSha: string, files: readonly StickyFileEntry[], reportedCount: number | null, listingLimit: number): StickyHeadSnapshot {
  const complete = files.length < listingLimit && files.length > 0 && (reportedCount === null || reportedCount <= files.length);
  return { head_sha: headSha.toLowerCase(), complete, files: [...files].sort(byPath), fingerprint: complete ? stickyHeadFingerprint(files) : null };
}

/** Total length of the patches of a listing. */
export const stickySnapshotChars = (snapshot: StickyHeadSnapshot) => snapshot.files.reduce((total, file) => total + (file.patch?.length ?? 0), 0);

/** `id:<user id>` or `login:<login>`: the key reviews are folded by. Empty when the reviewer is unknown. */
export const stickyReviewerKey = (review: { user_id: string | null; login: string }): string =>
  review.user_id ? `id:${review.user_id}` : review.login ? `login:${review.login.toLowerCase()}` : '';

/** One reviewer, in their latest opinionated state. */
export interface StickyReview {
  reviewer: string;
  login: string;
  state: 'approved' | 'changes_requested' | 'commented' | 'dismissed';
  /** The commit the review was given on; null when GitHub gave none. */
  commit_id: string | null;
  /** When the review was submitted; null when GitHub gave no time. */
  submitted_at: string | null;
  /** True when the approval would count if stickiness were not considered. */
  qualifies: boolean;
  /** What the reviewer wrote. Untrusted text. */
  body: string;
}

/** Why an approval stopped to count, as the decision records it. */
export const STICKY_INVALIDATION_REASONS = [
  /** The review names no commit. */
  'bound_unknown',
  /** The current listing is incomplete or has a file whose blob is unknown. */
  'head_unreadable',
  /** The bound commit was never evaluated, so its listing was never stored. */
  'bound_snapshot_missing',
  /** The stored listing of the bound commit is incomplete or has a file whose blob is unknown. */
  'bound_unreadable',
  /** The `formal` profile never carries an approval to a new head. */
  'formal_profile',
  /** The content changed and the policy allows no second stage. */
  'net_diff_changed',
  /** The change touches a file the bound commit had not touched. */
  'increment_file_added',
  /** The change is larger than the limits, or its text is too long. */
  'increment_too_large',
  /** A changed file has no readable patch on one side. */
  'increment_unreadable',
  /** The change touches a platform red-line path. */
  'red_line_path',
  /** The bound commit has no recorded evaluation to compare the requirement with. */
  'requirement_unknown',
  /** The new head requires more approvals, or matches a risk type the bound commit did not. */
  'requirement_raised',
  /** A reviewer's latest opinion asks for changes. */
  'changes_requested',
  /** The second request judged the change to be outside what the reviews approved. */
  'increment_declined',
  /** The project has no model the gate may use, so the second request cannot be made. */
  'increment_unreviewed',
  /** The approval is older than the policy's validity. */
  'approval_expired',
] as const;
export type StickyInvalidationReason = (typeof STICKY_INVALIDATION_REASONS)[number];

export type StickyOutcome = 'kept_direct' | 'kept_sync' | 'kept_incremental' | 'kept_unchecked' | 'needs_review' | 'invalidated';

export interface StickyApprovalDecision {
  reviewer: string;
  login: string;
  /** The commit the approval was given on. */
  bound_sha: string | null;
  outcome: StickyOutcome;
  /** Why the approval was invalidated; null unless the outcome is `invalidated`. */
  reason: StickyInvalidationReason | null;
  /** The same, as the evaluator reports an ignored approval. */
  ignored_reason: 'invalidated_by_push' | 'approval_expired' | null;
  submitted_at: string | null;
  /** When the approval stops to count by time; kept approvals keep the time of their review. */
  expires_at: string | null;
  /** Paths changed since the bound commit, when the second stage was reached. */
  increment_files: string[];
  increment_lines: number;
}

/** The approvals a head requires, as its evaluation matched them. */
export interface StickyRequirement {
  required_approvals: number;
  matched_risk_type_ids: readonly string[];
}

/** One file whose content differs between two listings. */
export interface StickyIncrementFile {
  filename: string;
  /** The file on the bound commit; null when the pull request did not touch it there. */
  bound: StickyFileEntry | null;
  /** The file on the current head; null when the pull request no longer touches it. */
  current: StickyFileEntry | null;
  /** Changed lines the current head has and the bound commit had not. Untrusted text. */
  added_lines: string[];
  /** Changed lines the bound commit had and the current head no longer has. Untrusted text. */
  removed_lines: string[];
  /** False when one side's patch is missing or clipped, so the change cannot be read. */
  readable: boolean;
}

const patchLineCounts = (patch: string | null) => {
  const counts = new Map<string, number>();
  if (!patch) return counts;
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (!inHunk || line.startsWith('\\')) continue;
    const sign = line.charAt(0);
    if (sign !== '+' && sign !== '-') continue;
    const key = sign + line.slice(1).replace(/\r$/, '');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
};

/** The lines of `patch` that occur more often in `own` than in `other`, in patch order. */
const surplusLines = (patch: string | null, own: Map<string, number>, other: Map<string, number>): string[] => {
  const waiting = new Map<string, number>();
  for (const [key, count] of own) {
    const extra = count - (other.get(key) ?? 0);
    if (extra > 0) waiting.set(key, extra);
  }
  const out: string[] = [];
  if (!patch) return out;
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (!inHunk || line.startsWith('\\')) continue;
    const sign = line.charAt(0);
    if (sign !== '+' && sign !== '-') continue;
    const key = sign + line.slice(1).replace(/\r$/, '');
    const left = waiting.get(key) ?? 0;
    if (left <= 0) continue;
    waiting.set(key, left - 1);
    out.push(sign + line.slice(1).slice(0, STICKY_LIMITS.max_increment_line_chars));
  }
  return out;
};

const readableSide = (file: StickyFileEntry | null) => file === null || (file.patch !== null && !file.patch_clipped);

/**
 * The cumulative change between two listings of one pull request, file by file. A file whose fingerprint is the same
 * on both sides is not part of it. A file missing on one side counts as an empty patch on that side.
 */
export function stickyIncrement(bound: StickyHeadSnapshot, current: StickyHeadSnapshot): StickyIncrementFile[] {
  const before = new Map(bound.files.map(file => [file.filename, file]));
  const after = new Map(current.files.map(file => [file.filename, file]));
  const out: StickyIncrementFile[] = [];
  for (const filename of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const b = before.get(filename) ?? null;
    const c = after.get(filename) ?? null;
    if (b && c && stickyFileFingerprint(b) !== null && stickyFileFingerprint(b) === stickyFileFingerprint(c)) continue;
    const removed = patchLineCounts(b?.patch ?? null);
    const added = patchLineCounts(c?.patch ?? null);
    out.push({
      filename,
      bound: b,
      current: c,
      added_lines: surplusLines(c?.patch ?? null, added, removed),
      removed_lines: surplusLines(b?.patch ?? null, removed, added),
      readable: readableSide(b) && readableSide(c),
    });
  }
  return out;
}

export interface StickyIncrementReview {
  bound_sha: string;
  increment: StickyIncrementFile[];
  increment_lines: number;
  /** The approvals given on that commit which wait for the review, with what their reviewers wrote. */
  approvals: { reviewer: string; login: string; submitted_at: string | null; body: string }[];
}

export interface StickyDecisionResult {
  decisions: StickyApprovalDecision[];
  /** One entry per bound commit whose approvals still wait for the second request. */
  reviews: StickyIncrementReview[];
}

export interface StickyDecisionInput {
  profile: StickyProfile;
  settings: StickySettings;
  head_sha: string;
  /** The listing of the current head. */
  current: StickyHeadSnapshot;
  /** The stored listings of earlier heads, by SHA. */
  snapshots: ReadonlyMap<string, StickyHeadSnapshot>;
  /** Every reviewer in their latest opinionated state. */
  reviews: readonly StickyReview[];
  /** What the current head requires. */
  current_requirement: StickyRequirement;
  /** What the bound commits required, by SHA; a missing entry counts as unknown. */
  bound_requirements?: ReadonlyMap<string, StickyRequirement | null>;
  now: number;
}

const DAY_MS = 86_400_000;

/** When an approval given at `submittedAt` stops to count, or null when the time is unknown. */
export function stickyExpiry(submittedAt: string | null, ttlDays: number): string | null {
  if (!submittedAt) return null;
  const time = new Date(submittedAt).getTime();
  return Number.isFinite(time) ? new Date(time + ttlDays * DAY_MS).toISOString() : null;
}

const invalidation = (reason: StickyInvalidationReason): 'invalidated_by_push' | 'approval_expired' =>
  reason === 'approval_expired' ? 'approval_expired' : 'invalidated_by_push';

type SecondStage = { ok: true; increment: StickyIncrementFile[]; lines: number } | { ok: false; reason: StickyInvalidationReason; increment: StickyIncrementFile[]; lines: number };

/** The fixed checks every approval of one bound commit shares, before any model reads the change. */
function secondStage(input: StickyDecisionInput, boundSha: string, bound: StickyHeadSnapshot): SecondStage {
  const files = stickyIncrement(bound, input.current);
  const done = (ok: boolean, reason: StickyInvalidationReason, lines: number): SecondStage => ({ ok, reason, increment: files, lines });
  if (stickySnapshotChars(bound) > STICKY_LIMITS.max_snapshot_chars || stickySnapshotChars(input.current) > STICKY_LIMITS.max_snapshot_chars) return done(false, 'increment_too_large', 0);
  if (!files.length) return { ok: true, increment: [], lines: 0 };
  let lines = 0;
  let chars = 0;
  for (const file of files) {
    // A file the bound commit had not touched was added to the pull request since.
    if (!file.bound) return done(false, 'increment_file_added', lines);
    if (!file.readable) return done(false, 'increment_unreadable', lines);
    lines += file.added_lines.length + file.removed_lines.length;
    chars += file.added_lines.reduce((total, line) => total + line.length, 0) + file.removed_lines.reduce((total, line) => total + line.length, 0);
  }
  if (files.length > STICKY_LIMITS.max_increment_files || lines > STICKY_LIMITS.max_increment_lines || chars > STICKY_LIMITS.max_increment_chars) return done(false, 'increment_too_large', lines);
  if (detectPlatformFloor({ files: files.map(file => file.filename) }).length) return done(false, 'red_line_path', lines);
  const required = input.bound_requirements?.get(boundSha) ?? null;
  if (!required) return done(false, 'requirement_unknown', lines);
  if (input.current_requirement.required_approvals > required.required_approvals) return done(false, 'requirement_raised', lines);
  if (input.current_requirement.matched_risk_type_ids.some(id => !required.matched_risk_type_ids.includes(id))) return done(false, 'requirement_raised', lines);
  return { ok: true, increment: files, lines };
}

/**
 * Decides every approval the pull request currently has. Reviews that would not count anyway (a bot, the author, a
 * non-maintainer) are left out by the caller with `qualifies`; a reviewer asking for changes invalidates every carried
 * approval, not only their own. The function is pure: it reads nothing and calls no model.
 */
export function decideApprovalStickiness(input: StickyDecisionInput): StickyDecisionResult {
  const result: StickyDecisionResult = { decisions: [], reviews: [] };
  const headSha = input.head_sha.toLowerCase();
  const settings = input.settings;
  const changesRequested = input.reviews.some(review => review.state === 'changes_requested');
  // The second stage is shared by every approval of one bound commit.
  const stages = new Map<string, SecondStage>();
  const waiting = new Map<string, StickyIncrementReview>();

  for (const review of input.reviews) {
    if (!review.qualifies || review.state !== 'approved') continue;
    const expiresAt = stickyExpiry(review.submitted_at, settings.approval_ttl_days);
    const decision: StickyApprovalDecision = {
      reviewer: review.reviewer,
      login: review.login,
      /** The commit the review names, even when it is not a usable SHA. */
      bound_sha: review.commit_id,
      outcome: 'kept_direct',
      reason: null,
      ignored_reason: null,
      submitted_at: review.submitted_at,
      expires_at: expiresAt,
      increment_files: [],
      increment_lines: 0,
    };
    const record = (outcome: StickyOutcome, reason: StickyInvalidationReason | null) => {
      decision.outcome = outcome;
      decision.reason = reason;
      decision.ignored_reason = outcome === 'invalidated' ? invalidation(reason ?? 'bound_unknown') : null;
      result.decisions.push(decision);
    };
    // Time first: it ends an approval given on the current head as well as one carried over.
    if (!expiresAt || new Date(expiresAt).getTime() <= input.now) { record('invalidated', 'approval_expired'); continue; }
    const boundSha = (review.commit_id ?? '').toLowerCase();
    if (!HEX40.test(boundSha)) { record('invalidated', 'bound_unknown'); continue; }
    if (boundSha === headSha) { record('kept_direct', null); continue; }
    if (input.profile === 'formal') { record('invalidated', 'formal_profile'); continue; }
    // `off` leaves a carried approval alone; GitHub's own dismissal of stale approvals then is the only rule.
    if (settings.sticky_approvals === 'off') { record('kept_unchecked', null); continue; }
    const bound = input.snapshots.get(boundSha);
    if (!bound) { record('invalidated', 'bound_snapshot_missing'); continue; }
    if (!bound.complete || !bound.fingerprint) { record('invalidated', 'bound_unreadable'); continue; }
    if (!input.current.complete || !input.current.fingerprint) { record('invalidated', 'head_unreadable'); continue; }
    if (bound.fingerprint === input.current.fingerprint) { record('kept_sync', null); continue; }
    if (settings.sticky_approvals === 'net_diff') { record('invalidated', 'net_diff_changed'); continue; }
    let stage = stages.get(boundSha);
    if (!stage) {
      stage = changesRequested ? { ok: false, reason: 'changes_requested', increment: [], lines: 0 } : secondStage(input, boundSha, bound);
      stages.set(boundSha, stage);
    }
    decision.increment_files = stage.increment.map(file => file.filename);
    decision.increment_lines = stage.lines;
    if (!stage.ok) { record('invalidated', stage.reason); continue; }
    record('needs_review', null);
    let entry = waiting.get(boundSha);
    if (!entry) {
      entry = { bound_sha: boundSha, increment: stage.increment, increment_lines: stage.lines, approvals: [] };
      waiting.set(boundSha, entry);
      result.reviews.push(entry);
    }
    entry.approvals.push({ reviewer: review.reviewer, login: review.login, submitted_at: review.submitted_at, body: review.body.slice(0, STICKY_LIMITS.max_review_body_chars) });
  }
  return result;
}

/** Applies the answer of the second request for each bound commit: kept, or declined. */
export function settleStickyReviews(result: StickyDecisionResult, verdicts: ReadonlyMap<string, boolean>): StickyDecisionResult {
  return {
    reviews: result.reviews.filter(review => !verdicts.has(review.bound_sha)),
    decisions: result.decisions.map(decision => {
      if (decision.outcome !== 'needs_review' || !decision.bound_sha || !verdicts.has(decision.bound_sha)) return decision;
      return verdicts.get(decision.bound_sha)
        ? { ...decision, outcome: 'kept_incremental' }
        : { ...decision, outcome: 'invalidated', reason: 'increment_declined', ignored_reason: 'invalidated_by_push' };
    }),
  };
}

/** Whether a decision keeps the approval, so its reviewer is not asked again. */
export const stickyKeeps = (decision: Pick<StickyApprovalDecision, 'outcome'>): boolean => decision.outcome !== 'invalidated';

/** The text of one increment for the second request: per file the lines removed since the bound commit and the lines added. */
export function stickyIncrementText(review: Pick<StickyIncrementReview, 'increment'>): string {
  const lines: string[] = [];
  for (const file of review.increment) {
    lines.push(`### ${file.filename} (${file.current?.status ?? file.bound?.status ?? 'unknown'})`);
    // A line the approved commit's diff had and the head's no longer has is the reverse of what it was then.
    lines.push(...file.removed_lines.map(line => (line.startsWith('-') ? '+' : '-') + line.slice(1)));
    lines.push(...file.added_lines);
  }
  return lines.join('\n');
}

/**
 * The actors with every invalidated approval marked, so the evaluator ignores it with the recorded reason. Actors
 * whose decision keeps the approval, and actors without one, are returned unchanged.
 */
export function effectiveApprovals<T extends ApprovalActor>(actors: readonly T[], decisions: readonly StickyApprovalDecision[]): T[] {
  const invalidated = new Map<string, 'invalidated_by_push' | 'approval_expired'>();
  for (const decision of decisions) {
    if (decision.outcome === 'invalidated' && decision.ignored_reason) invalidated.set(decision.reviewer, decision.ignored_reason);
  }
  return actors.map(actor => {
    if (actor.state !== 'approved') return actor;
    const reason = invalidated.get(stickyReviewerKey({ user_id: actor.id ?? null, login: actor.login ?? '' }));
    return reason ? { ...actor, invalidated: reason } : actor;
  });
}
