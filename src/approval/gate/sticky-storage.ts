import type { Queryable } from '../../db/database.js';
import type { Store } from '../../storage/database.js';
import {
  STICKY_LIMITS,
  stickySnapshotChars,
  type StickyApprovalDecision,
  type StickyFileEntry,
  type StickyHeadSnapshot,
  type StickyInvalidationReason,
  type StickyOutcome,
} from '../stickiness.js';
import type { GateActionInitiator } from './types.js';

/**
 * Storage of approval stickiness: the listing of a head (`approval_head_snapshots`) and, per head and reviewer,
 * whether an approval counts (`approval_sticky_decisions`). Both belong to one pull request head. Writing a head's
 * rows keeps only what a later evaluation of that pull request can still need: the current head's rows, the rows of
 * the heads its kept approvals are bound to, and nothing of any earlier head.
 */

export interface StickyDecisionRow {
  head_sha: string;
  reviewer: string;
  bound_sha: string | null;
  outcome: StickyOutcome;
  reason: StickyInvalidationReason | null;
  login: string;
  increment_files: string[];
  increment_lines: number;
  submitted_at: string | null;
  expires_at: string | null;
  initiator: GateActionInitiator;
  policy_revision: number;
  comment_posted: boolean;
}

export type StickyInitiator = GateActionInitiator;

const OUTCOMES = new Set(['kept_direct', 'kept_sync', 'kept_incremental', 'kept_unchecked', 'invalidated']);
const hex40 = /^[0-9a-f]{40}$/;

const parseJson = <T>(value: unknown, fallback: T): T => {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value as T;
  try {
    return JSON.parse(String(value)) as T;
  } catch {
    return fallback;
  }
};

const stringList = (value: unknown): string[] => {
  const parsed = parseJson<unknown>(value, []);
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
};

function storedFiles(snapshot: StickyHeadSnapshot): StickyFileEntry[] {
  // A listing whose patches exceed the limit can never reach the second stage, so its patches are not kept; the
  // fingerprint, computed from the complete listing, still lets the first stage compare two heads.
  const keepPatches = stickySnapshotChars(snapshot) <= STICKY_LIMITS.max_snapshot_chars;
  return snapshot.files.map(file => {
    const entry: StickyFileEntry = { ...file };
    if (!keepPatches) entry.patch = null;
    return entry;
  });
}

function readSnapshot(row: Record<string, unknown>): StickyHeadSnapshot {
  const files = parseJson<unknown>(row.files, []);
  return {
    head_sha: String(row.head_sha),
    complete: Number(row.complete) === 1,
    fingerprint: typeof row.fingerprint === 'string' && row.fingerprint ? row.fingerprint : null,
    files: Array.isArray(files)
      ? files.flatMap(item => {
          if (!item || typeof item !== 'object') return [];
          const file = item as Record<string, unknown>;
          if (typeof file.filename !== 'string' || !file.filename) return [];
          return [{
            filename: file.filename,
            previous_filename: typeof file.previous_filename === 'string' && file.previous_filename ? file.previous_filename : null,
            status: typeof file.status === 'string' ? file.status : '',
            additions: Number(file.additions) || 0,
            deletions: Number(file.deletions) || 0,
            sha: typeof file.sha === 'string' && hex40.test(file.sha) ? file.sha : null,
            patch: typeof file.patch === 'string' ? file.patch : null,
            patch_clipped: file.patch_clipped === true,
          }];
        })
      : [],
  };
}

function readDecision(row: Record<string, unknown>): StickyDecisionRow {
  return {
    head_sha: String(row.head_sha),
    reviewer: String(row.reviewer),
    bound_sha: typeof row.bound_sha === 'string' && hex40.test(row.bound_sha) ? row.bound_sha : null,
    outcome: OUTCOMES.has(row.outcome as string) ? (row.outcome as StickyOutcome) : 'invalidated',
    reason: typeof row.reason === 'string' ? (row.reason as StickyInvalidationReason) : null,
    login: typeof row.login === 'string' ? row.login : '',
    increment_files: stringList(row.increment_files),
    increment_lines: Number(row.increment_lines) || 0,
    submitted_at: row.submitted_at instanceof Date ? row.submitted_at.toISOString() : typeof row.submitted_at === 'string' ? row.submitted_at : null,
    expires_at: row.expires_at instanceof Date ? row.expires_at.toISOString() : typeof row.expires_at === 'string' ? row.expires_at : null,
    initiator: row.initiator as GateActionInitiator,
    policy_revision: Number(row.policy_revision) || 0,
    comment_posted: Number(row.comment_posted) === 1,
  };
}

/** The stored listings of the given heads; a head without one is absent from the map. */
export async function readStickySnapshots(sql: Queryable, repositoryId: string, prNumber: number, headShas: readonly string[]): Promise<Map<string, StickyHeadSnapshot>> {
  const out = new Map<string, StickyHeadSnapshot>();
  if (!headShas.length) return out;
  const rows = await sql`SELECT head_sha, complete, fingerprint, files FROM approval_head_snapshots
    WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} AND head_sha = ANY(${[...headShas]}::text[])`;
  for (const row of rows) out.set(String(row.head_sha), readSnapshot(row as Record<string, unknown>));
  return out;
}

/** Every decision stored for one head. */
export async function readStickyDecisions(sql: Queryable, repositoryId: string, prNumber: number, headSha: string): Promise<StickyDecisionRow[]> {
  const rows = await sql`SELECT head_sha, reviewer, bound_sha, outcome, reason, login, increment_files, increment_lines, submitted_at,
      expires_at, initiator, policy_revision, comment_posted FROM approval_sticky_decisions
    WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} AND head_sha = ${headSha}`;
  return rows.map(row => readDecision(row as Record<string, unknown>));
}

export interface StickyStateWrite {
  /** The listing of the head; it is stored when it is complete. */
  snapshot: StickyHeadSnapshot;
  decisions: readonly StickyApprovalDecision[];
  /** The heads whose listings stay stored because a kept approval is bound to them. */
  keepSnapshots: readonly string[];
  initiator: StickyInitiator;
  policyRevision: number;
}

/**
 * Stores one head's listing and decisions and drops what no later evaluation of the pull request needs: the
 * decisions of its earlier heads, and the listings of heads that are neither current nor bound to a kept approval.
 * A decision row that already exists for the head keeps its `comment_posted` mark.
 */
export async function writeStickyState(store: Pick<Store, 'pg'>, repositoryId: string, prNumber: number, state: StickyStateWrite): Promise<void> {
  await store.pg.transaction(async sql => {
    const scope = { repositoryId, prNumber, headSha: state.snapshot.head_sha };
    // Whether this head's invalidations were announced is kept before the head's rows are rewritten.
    const announced = (await sql`SELECT 1 FROM approval_sticky_decisions
      WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} AND head_sha = ${scope.headSha} AND comment_posted = 1 LIMIT 1`).length > 0;
    if (state.snapshot.complete && state.snapshot.fingerprint) {
      await sql`INSERT INTO approval_head_snapshots(repository_id, pr_number, head_sha, complete, fingerprint, file_count, changed_paths, files)
        VALUES(${repositoryId}, ${prNumber}, ${state.snapshot.head_sha}, 1, ${state.snapshot.fingerprint}, ${state.snapshot.files.length},
          ${JSON.stringify(state.snapshot.files.map(file => file.filename))}::text::jsonb,
          ${JSON.stringify(storedFiles(state.snapshot))}::text::jsonb)
        ON CONFLICT (repository_id, pr_number, head_sha) DO UPDATE SET
          complete = EXCLUDED.complete, fingerprint = EXCLUDED.fingerprint, file_count = EXCLUDED.file_count,
          changed_paths = EXCLUDED.changed_paths, files = EXCLUDED.files, updated_at = now()`;
    }
    for (const decision of state.decisions) {
      await sql`INSERT INTO approval_sticky_decisions(repository_id, pr_number, head_sha, reviewer, bound_sha, outcome, reason, login,
          increment_files, increment_lines, submitted_at, expires_at, initiator, policy_revision)
        VALUES(${repositoryId}, ${prNumber}, ${state.snapshot.head_sha}, ${decision.reviewer}, ${decision.bound_sha}, ${decision.outcome},
          ${decision.reason}, ${decision.login}, ${JSON.stringify(decision.increment_files)}::text::jsonb, ${decision.increment_lines},
          ${decision.submitted_at}, ${decision.expires_at}, ${state.initiator}, ${state.policyRevision})
        ON CONFLICT (repository_id, pr_number, head_sha, reviewer) DO UPDATE SET
          bound_sha = EXCLUDED.bound_sha, outcome = EXCLUDED.outcome, reason = EXCLUDED.reason, login = EXCLUDED.login,
          increment_files = EXCLUDED.increment_files, increment_lines = EXCLUDED.increment_lines, submitted_at = EXCLUDED.submitted_at,
          expires_at = EXCLUDED.expires_at, initiator = EXCLUDED.initiator, policy_revision = EXCLUDED.policy_revision,
          updated_at = now()`;
    }
    // A reviewer the head no longer decides on, because their approval was withdrawn or replaced by a request for
    // changes, loses the row kept for them: an approval that no longer exists must not refuse the head once it would
    // have expired. Whether the head was announced stays with the invalidated rows that remain.
    const reviewers = state.decisions.map(decision => decision.reviewer);
    await sql`DELETE FROM approval_sticky_decisions
      WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} AND head_sha = ${scope.headSha}
        AND (cardinality(${reviewers}::text[]) = 0 OR NOT (reviewer = ANY(${reviewers}::text[])))`;
    if (announced) {
      await sql`UPDATE approval_sticky_decisions SET comment_posted = 1
        WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} AND head_sha = ${scope.headSha} AND outcome = 'invalidated'`;
    }
    const keep = [...new Set([state.snapshot.head_sha, ...state.keepSnapshots])];
    await sql`DELETE FROM approval_sticky_decisions
      WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} AND head_sha <> ${state.snapshot.head_sha}`;
    await sql`DELETE FROM approval_head_snapshots
      WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} AND NOT (head_sha = ANY(${keep}::text[]))`;
  });
}

/**
 * Records that the sweep found the pull request closed or gone, so it is not a candidate again. A later evaluation
 * of the pull request by an event removes the record.
 */
export async function markSweepClosedPr(sql: Queryable, repositoryId: string, prNumber: number, reason: 'pull_request_closed' | 'pull_request_missing'): Promise<void> {
  await sql`INSERT INTO approval_sweep_closed_prs(repository_id, pr_number, reason)
    VALUES(${repositoryId}, ${prNumber}, ${reason})
    ON CONFLICT (repository_id, pr_number) DO UPDATE SET reason = EXCLUDED.reason, marked_at = now()`;
}

export async function unmarkSweepClosedPr(sql: Queryable, repositoryId: string, prNumber: number): Promise<void> {
  await sql`DELETE FROM approval_sweep_closed_prs WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber}`;
}

/** Records that the invalidation of this head's approvals was announced on the pull request. */
export async function markStickyCommentPosted(sql: Queryable, repositoryId: string, prNumber: number, headSha: string): Promise<void> {
  await sql`UPDATE approval_sticky_decisions SET comment_posted = 1, updated_at = now()
    WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} AND head_sha = ${headSha} AND outcome = 'invalidated'`;
}

/** Whether any approval that counts on this head has expired by `nowIso`. */
export async function stickyApprovalExpired(sql: Queryable, repositoryId: string, prNumber: number, headSha: string, nowIso: string): Promise<boolean> {
  const rows = await sql`SELECT 1 FROM approval_sticky_decisions
    WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} AND head_sha = ${headSha}
      AND outcome LIKE 'kept_%' AND expires_at IS NOT NULL AND expires_at <= ${nowIso} LIMIT 1`;
  return rows.length > 0;
}

/** A pull request the daily sweep evaluates again, with the trigger its latest evaluation was started by. */
export interface StickySweepCandidate {
  repository_id: string;
  pr_number: number;
  head_sha: string;
  trigger_source: string;
}

/** How many pull requests of each kind the daily sweep takes at most. */
export const STICKY_SWEEP_BATCH = 100;

/**
 * The pull requests the daily sweep evaluates again, at most `limit` of each kind, with the trigger their latest
 * evaluation was started by:
 *
 * - an approval that counted has expired since the head was evaluated;
 * - the head was last not evaluated because the second request could not be made;
 * - the policy was revised after the head was evaluated;
 * - the head was evaluated before approvals' expiry times were kept with the evaluation;
 * - the head was found satisfied under a break-glass window that is over.
 *
 * Only a pull request's latest evaluation is a candidate, and a pull request the sweep found closed or gone is never
 * one again (`approval_sweep_closed_prs`). A head that is no longer its pull request's current one is skipped by the
 * evaluation itself.
 */
export async function stickySweepCandidates(sql: Queryable, nowIso: string, limit: number = STICKY_SWEEP_BATCH): Promise<StickySweepCandidate[]> {
  const expired = await sql<StickySweepCandidate[]>`
    SELECT DISTINCT ON (d.repository_id, d.pr_number) d.repository_id, d.pr_number, d.head_sha, e.trigger_source
    FROM approval_sticky_decisions d
    JOIN approval_gate_evaluations e ON e.repository_id = d.repository_id AND e.pr_number = d.pr_number AND e.head_sha = d.head_sha
    WHERE d.outcome LIKE 'kept_%' AND d.expires_at IS NOT NULL AND d.expires_at <= ${nowIso}
      AND e.outcome <> 'evaluation_failed'
      AND NOT EXISTS (SELECT 1 FROM approval_sweep_closed_prs c WHERE c.repository_id = d.repository_id AND c.pr_number = d.pr_number)
    ORDER BY d.repository_id, d.pr_number, d.expires_at
    LIMIT ${limit}`;
  // Only a pull request's latest evaluation can stand for it: an earlier head was replaced, and evaluating the
  // pull request again evaluates whatever its head is now. Evaluations of one moment are told apart by their head.
  const latest = sql`NOT EXISTS (SELECT 1 FROM approval_gate_evaluations newer
    WHERE newer.repository_id = e.repository_id AND newer.pr_number = e.pr_number
      AND (newer.evaluated_at, newer.head_sha) > (e.evaluated_at, e.head_sha))
    AND NOT EXISTS (SELECT 1 FROM approval_sweep_closed_prs c WHERE c.repository_id = e.repository_id AND c.pr_number = e.pr_number)`;
  const unevaluated = await sql<StickySweepCandidate[]>`
    SELECT e.repository_id, e.pr_number, e.head_sha, e.trigger_source FROM approval_gate_evaluations e
    WHERE e.outcome = 'evaluation_failed' AND e.error_category = 'classifier_unavailable' AND ${latest}
    ORDER BY e.evaluated_at LIMIT ${limit}`;
  const revised = await sql<StickySweepCandidate[]>`
    SELECT e.repository_id, e.pr_number, e.head_sha, e.trigger_source FROM approval_gate_evaluations e
    JOIN approval_policy_heads p ON p.repository_id = e.repository_id
    WHERE e.outcome IN ('satisfied', 'pending') AND e.policy_revision <> p.active_revision AND ${latest}
    ORDER BY e.evaluated_at LIMIT ${limit}`;
  // A completed evaluation that kept neither a listing nor a decision was made before approvals' expiry times were
  // kept with the evaluation. (A head whose listing could not be read completely is among them and is evaluated again
  // daily, which changes nothing for it.)
  const unkept = await sql<StickySweepCandidate[]>`
    SELECT e.repository_id, e.pr_number, e.head_sha, e.trigger_source FROM approval_gate_evaluations e
    WHERE e.outcome IN ('satisfied', 'pending') AND e.error_category IS NULL AND ${latest}
      AND NOT EXISTS (SELECT 1 FROM approval_sticky_decisions d WHERE d.repository_id = e.repository_id AND d.pr_number = e.pr_number AND e.head_sha = d.head_sha)
      AND NOT EXISTS (SELECT 1 FROM approval_head_snapshots s WHERE s.repository_id = e.repository_id AND s.pr_number = e.pr_number AND e.head_sha = s.head_sha)
    ORDER BY e.evaluated_at LIMIT ${limit}`;
  // A head found satisfied under a break-glass window, and only because of it: once the window is over, its evaluation
  // no longer speaks for the head.
  const breakGlass = await sql<StickySweepCandidate[]>`
    SELECT e.repository_id, e.pr_number, e.head_sha, e.trigger_source FROM approval_gate_evaluations e
    JOIN approval_break_glass_heads h ON h.repository_id = e.repository_id AND h.pr_number = e.pr_number AND h.head_sha = e.head_sha AND h.purpose = 'evaluation'
    JOIN approval_break_glass_windows w ON w.repository_id = h.repository_id AND w.window_number = h.window_number
    WHERE e.outcome = 'satisfied' AND (w.ended_at IS NOT NULL OR w.expires_at <= ${nowIso}) AND ${latest}
    ORDER BY e.evaluated_at LIMIT ${limit}`;
  const seen = new Set<string>();
  const out: StickySweepCandidate[] = [];
  for (const candidate of [...expired, ...unevaluated, ...revised, ...unkept, ...breakGlass]) {
    const key = `${candidate.repository_id}:${candidate.pr_number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(candidate);
  }
  return out;
}
