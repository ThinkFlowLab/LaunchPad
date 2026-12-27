import type { Queryable } from '../../db/database.js';
import type { ApprovalPolicyDocument } from '../types.js';
import type { GateActionInitiator } from './types.js';

/**
 * Break-glass windows of the approval gate (#46): the rules and the storage.
 *
 * A window is opened for one pull request by a console account that may save the repository's approval policy, and
 * lasts for a fixed time. While it is open, an evaluation of the pull request asks for no approval of the project's own
 * risk types. Everything the platform decides itself is unchanged: a maintainer approval is still needed for workflow,
 * trusted-instruction and policy files and for a failed classifier, required signals stay, and nothing is enqueued
 * automatically. A merge is still asked for by a person.
 *
 * No timer ends a window. Every evaluation, merge decision and sweep compares the clock with `expires_at`. A head that
 * was found satisfied under a window does not allow a merge once the window is over: the decision refuses it as stale
 * until the head is evaluated again, and the daily sweep evaluates such heads again.
 */

/** The limits of a window. Each value is a proposed default, pending Owner sign-off. */
export const BREAK_GLASS_LIMITS = {
  /** Minutes a window lasts when the opener names no duration. */
  defaultMinutes: 60,
  minMinutes: 10,
  maxMinutes: 240,
  /** The longest text the opener may write as the reason. */
  maxReasonChars: 500,
} as const;

/**
 * Whether a window also lifts the platform's fallback requirement, the one maintainer approval a pull request needs
 * when it matched none of the project's risk types (`platform:unclassified`).
 *
 * It does not, by Product's decision (issue #46, comment 8113338994): the fallback is the platform's, a project
 * administrator cannot remove it by editing the policy, so a window does not remove it either. Changing this needs a
 * new Owner decision, and an evaluation that applies it; the relaxed policy below then has to add a risk type of its
 * own for a pull request that matched none.
 */
export const BREAK_GLASS_RELAXES_PLATFORM_FALLBACK = false;

export type BreakGlassHeadPurpose = 'evaluation' | 'merge' | 'enqueue';

export interface BreakGlassWindow {
  /** Counts the repository's windows, from 1. */
  window_number: number;
  pr_number: number;
  /** The pull request's head when the window was opened. */
  head_sha: string;
  author_login: string;
  /** The console account that opened the window. */
  opened_by: string;
  /** The GitHub login the opening account is linked to; empty when none is. */
  opener_login: string;
  opener_is_pr_author: boolean;
  /** The opener's text. It goes to the audit and the API response, never to a check run or a comment. */
  reason: string;
  started_at: string;
  expires_at: string;
  ended_at: string | null;
  end_reason: 'expired' | 'ended_early' | null;
  ended_by: string | null;
  end_note: string | null;
  review_resolution: string | null;
  review_closed_at: string | null;
  review_closed_by: string | null;
}

/** What an API response says of a window: `open` while it lets heads through, then why it stopped. */
export type BreakGlassWindowStatus = 'open' | 'ended_early' | 'expired';

export interface BreakGlassHeadRecord {
  repositoryId: string;
  prNumber: number;
  windowNumber: number;
  headSha: string;
  purpose: BreakGlassHeadPurpose;
  initiator: GateActionInitiator;
  /** Required with an `evaluation` row: what the head needed without the window. */
  strict?: { required_approvals: number; matched_risk_type_ids: string[] };
}

interface WindowRow {
  window_number: number;
  pr_number: number;
  head_sha: string;
  author_login: string;
  opened_by: string;
  opener_login: string;
  opener_is_pr_author: number;
  reason: string;
  started_at: string | Date;
  expires_at: string | Date;
  ended_at: string | Date | null;
  end_reason: 'expired' | 'ended_early' | null;
  ended_by: string | null;
  end_note: string | null;
  review_resolution: string | null;
  review_closed_at: string | Date | null;
  review_closed_by: string | null;
}

const WINDOW_COLUMNS = 'window_number, pr_number, head_sha, author_login, opened_by, opener_login, opener_is_pr_author, reason, started_at, expires_at, ended_at, end_reason, ended_by, end_note, review_resolution, review_closed_at, review_closed_by';

const iso = (value: string | Date | null): string | null => (value === null || value === undefined ? null : value instanceof Date ? value.toISOString() : String(value));

function toWindow(row: WindowRow): BreakGlassWindow {
  return {
    window_number: Number(row.window_number),
    pr_number: Number(row.pr_number),
    head_sha: row.head_sha,
    author_login: row.author_login ?? '',
    opened_by: row.opened_by,
    opener_login: row.opener_login ?? '',
    opener_is_pr_author: Number(row.opener_is_pr_author) === 1,
    reason: row.reason,
    started_at: iso(row.started_at)!,
    expires_at: iso(row.expires_at)!,
    ended_at: iso(row.ended_at),
    end_reason: row.end_reason ?? null,
    ended_by: row.ended_by ?? null,
    end_note: row.end_note ?? null,
    review_resolution: row.review_resolution ?? null,
    review_closed_at: iso(row.review_closed_at),
    review_closed_by: row.review_closed_by ?? null,
  };
}

/**
 * The policy an evaluation uses while a window is open: a copy that asks for no approval of the project's own risk
 * types and never allows an automatic enqueue. The platform's risk types are not in the document, so they keep their
 * approvals; see `BREAK_GLASS_RELAXES_PLATFORM_FALLBACK` for the fallback.
 */
export function breakGlassRelaxedPolicy(document: ApprovalPolicyDocument): ApprovalPolicyDocument {
  return {
    ...document,
    risk_types: document.risk_types.map(type => ({ ...type, required_approvals: 0, auto_enqueue_when_green: false })),
  };
}

/**
 * Whether a window changed the outcome of a head's evaluation: it did when the head needs fewer approvals with the
 * window than without it. Only then does the evaluation rest on the window.
 */
export const breakGlassRelaxationApplied = (
  strict: { required_approvals: number },
  relaxed: { required_approvals: number },
): boolean => strict.required_approvals > relaxed.required_approvals;

/** Whether a window lets heads through at the given moment. A window nobody marked as ended is open until it runs out of time. */
export const breakGlassWindowStatus = (window: Pick<BreakGlassWindow, 'ended_at' | 'expires_at' | 'end_reason'>, nowIso: string): BreakGlassWindowStatus => {
  if (window.ended_at !== null) return window.end_reason === 'ended_early' ? 'ended_early' : 'expired';
  return window.expires_at > nowIso ? 'open' : 'expired';
};

/**
 * The window that lets the pull request's heads through at the given moment, or null when there is none. The caller
 * decides what an unreadable table means to it: an evaluation then relaxes nothing, a merge decision refuses.
 */
export async function activeBreakGlassWindow(sql: Queryable, repositoryId: string, prNumber: number, nowIso: string): Promise<BreakGlassWindow | null> {
  const rows = await sql<WindowRow[]>`
    SELECT ${sql(WINDOW_COLUMNS)} FROM approval_break_glass_windows
    WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} AND ended_at IS NULL AND expires_at > ${nowIso}
    ORDER BY expires_at DESC LIMIT 1`;
  return rows[0] ? toWindow(rows[0]) : null;
}

/**
 * The window whose relaxation the head's latest evaluation rests on, when that window is over; null when the head's
 * evaluation rests on none, or on one that is still open.
 */
export async function endedBreakGlassReliance(sql: Queryable, repositoryId: string, prNumber: number, headSha: string, nowIso: string): Promise<{ window_number: number } | null> {
  const rows = await sql<{ window_number: number }[]>`
    SELECT w.window_number FROM approval_break_glass_heads h
    JOIN approval_break_glass_windows w ON w.repository_id = h.repository_id AND w.window_number = h.window_number
    WHERE h.repository_id = ${repositoryId} AND h.pr_number = ${prNumber} AND h.head_sha = ${headSha} AND h.purpose = 'evaluation'
      AND (w.ended_at IS NOT NULL OR w.expires_at <= ${nowIso})
    LIMIT 1`;
  return rows[0] ? { window_number: Number(rows[0].window_number) } : null;
}

/** Writes one head of a window. Writing the same head and purpose again replaces the row. */
export async function recordBreakGlassHead(sql: Queryable, record: BreakGlassHeadRecord): Promise<void> {
  await sql`
    INSERT INTO approval_break_glass_heads(
      repository_id, pr_number, window_number, head_sha, purpose, initiator, strict_required_approvals, strict_matched_risk_types, recorded_at)
    VALUES(${record.repositoryId}, ${record.prNumber}, ${record.windowNumber}, ${record.headSha}, ${record.purpose}, ${record.initiator},
      ${record.strict ? record.strict.required_approvals : null}, ${record.strict ? JSON.stringify(record.strict.matched_risk_type_ids) : null}::text::jsonb, now())
    ON CONFLICT (repository_id, pr_number, head_sha, purpose) DO UPDATE SET
      window_number=EXCLUDED.window_number, initiator=EXCLUDED.initiator,
      strict_required_approvals=EXCLUDED.strict_required_approvals, strict_matched_risk_types=EXCLUDED.strict_matched_risk_types,
      recorded_at=now()`;
}

/** Forgets that the head's evaluation rested on a window: its latest evaluation does not. */
export async function clearBreakGlassEvaluation(sql: Queryable, repositoryId: string, prNumber: number, headSha: string): Promise<void> {
  await sql`DELETE FROM approval_break_glass_heads WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} AND head_sha = ${headSha} AND purpose = 'evaluation'`;
}

export interface OpenBreakGlassWindowInput {
  repositoryId: string;
  prNumber: number;
  headSha: string;
  authorLogin: string;
  openedBy: string;
  openerLogin: string;
  openerIsPrAuthor: boolean;
  reason: string;
  startedAt: string;
  expiresAt: string;
}

/**
 * Opens a pull request's next window in one statement. A window of the pull request that ran out of time is marked as
 * expired first. The pull request's windows are counted and inserted under the repository's own clock, so two windows
 * opened at once for one pull request cannot both be written: the second is refused by the table's constraints.
 *
 * Returns the window, or `open_window_exists` when the pull request has a window that is still open.
 */
export async function openBreakGlassWindow(sql: Queryable, input: OpenBreakGlassWindowInput): Promise<BreakGlassWindow | 'open_window_exists'> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const rows = await openOnce(sql, input);
      return rows[0] ? toWindow(rows[0]) : 'open_window_exists';
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== '23505') throw error;
      // Two windows were opened at once. The pull request's own window wins when it is open; otherwise another pull
      // request of the repository took the number, and the next attempt counts again.
      if (await activeBreakGlassWindow(sql, input.repositoryId, input.prNumber, input.startedAt)) return 'open_window_exists';
    }
  }
  return 'open_window_exists';
}

async function openOnce(sql: Queryable, input: OpenBreakGlassWindowInput): Promise<WindowRow[]> {
  return await sql<WindowRow[]>`
      WITH lapsed AS (
        UPDATE approval_break_glass_windows SET ended_at = expires_at, end_reason = 'expired', updated_at = now()
        WHERE repository_id = ${input.repositoryId} AND pr_number = ${input.prNumber} AND ended_at IS NULL AND expires_at <= ${input.startedAt}
      ), next AS (
        SELECT COALESCE(MAX(window_number), 0) + 1 AS window_number FROM approval_break_glass_windows WHERE repository_id = ${input.repositoryId}
      ), opened AS (
        INSERT INTO approval_break_glass_windows(
          repository_id, window_number, pr_number, head_sha, author_login, opened_by, opener_login, opener_is_pr_author, reason, started_at, expires_at)
        SELECT ${input.repositoryId}, next.window_number, ${input.prNumber}, ${input.headSha}, ${input.authorLogin}, ${input.openedBy}, ${input.openerLogin},
          ${input.openerIsPrAuthor ? 1 : 0}, ${input.reason}, ${input.startedAt}, ${input.expiresAt}
        FROM next
        WHERE NOT EXISTS (
          SELECT 1 FROM approval_break_glass_windows w
          WHERE w.repository_id = ${input.repositoryId} AND w.pr_number = ${input.prNumber} AND w.ended_at IS NULL AND w.expires_at > ${input.startedAt})
        RETURNING ${sql(WINDOW_COLUMNS)}
      )
      SELECT * FROM opened`;
}

/** Ends an open window early. Returns null when the window is unknown or is not open at the given moment. */
export async function endBreakGlassWindow(
  sql: Queryable,
  input: { repositoryId: string; windowNumber: number; endedBy: string; note: string; nowIso: string },
): Promise<BreakGlassWindow | null> {
  const rows = await sql<WindowRow[]>`
    UPDATE approval_break_glass_windows
    SET ended_at = ${input.nowIso}, end_reason = 'ended_early', ended_by = ${input.endedBy}, end_note = ${input.note}, updated_at = now()
    WHERE repository_id = ${input.repositoryId} AND window_number = ${input.windowNumber} AND ended_at IS NULL AND expires_at > ${input.nowIso}
    RETURNING ${sql(WINDOW_COLUMNS)}`;
  return rows[0] ? toWindow(rows[0]) : null;
}

/** Reads one window of a repository. */
export async function readBreakGlassWindow(sql: Queryable, repositoryId: string, windowNumber: number): Promise<BreakGlassWindow | null> {
  const rows = await sql<WindowRow[]>`
    SELECT ${sql(WINDOW_COLUMNS)} FROM approval_break_glass_windows WHERE repository_id = ${repositoryId} AND window_number = ${windowNumber}`;
  return rows[0] ? toWindow(rows[0]) : null;
}

/** Lists a repository's windows, newest first; a window whose review is not closed comes before the others. */
export async function listBreakGlassWindows(sql: Queryable, repositoryId: string, prNumber: number | null, limit: number): Promise<BreakGlassWindow[]> {
  const rows = await sql<WindowRow[]>`
    SELECT ${sql(WINDOW_COLUMNS)} FROM approval_break_glass_windows
    WHERE repository_id = ${repositoryId} AND (${prNumber}::int IS NULL OR pr_number = ${prNumber})
    ORDER BY (review_closed_at IS NULL) DESC, window_number DESC LIMIT ${limit}`;
  return rows.map(toWindow);
}

/**
 * Closes the review of a window that is over, with its conclusion. The conclusion of a closed review may be replaced.
 * Returns null when the window is unknown or is still open.
 */
export async function closeBreakGlassReview(
  sql: Queryable,
  input: { repositoryId: string; windowNumber: number; resolution: string; closedBy: string; nowIso: string },
): Promise<BreakGlassWindow | null> {
  const rows = await sql<WindowRow[]>`
    UPDATE approval_break_glass_windows
    SET review_resolution = ${input.resolution}, review_closed_at = ${input.nowIso}, review_closed_by = ${input.closedBy}, updated_at = now()
    WHERE repository_id = ${input.repositoryId} AND window_number = ${input.windowNumber}
      AND (ended_at IS NOT NULL OR expires_at <= ${input.nowIso})
    RETURNING ${sql(WINDOW_COLUMNS)}`;
  return rows[0] ? toWindow(rows[0]) : null;
}

/** The heads a window let through: its evaluations that rested on it, and the merges and enqueues made while it was open. */
export async function listBreakGlassHeads(sql: Queryable, repositoryId: string, windowNumber: number): Promise<
  { head_sha: string; purpose: BreakGlassHeadPurpose; initiator: GateActionInitiator; recorded_at: string; strict_required_approvals: number | null }[]
> {
  const rows = await sql<{ head_sha: string; purpose: BreakGlassHeadPurpose; initiator: GateActionInitiator; recorded_at: string | Date; strict_required_approvals: number | null }[]>`
    SELECT head_sha, purpose, initiator, recorded_at, strict_required_approvals FROM approval_break_glass_heads
    WHERE repository_id = ${repositoryId} AND window_number = ${windowNumber}
    ORDER BY recorded_at, head_sha, purpose`;
  return rows.map(row => ({
    head_sha: row.head_sha,
    purpose: row.purpose,
    initiator: row.initiator,
    recorded_at: iso(row.recorded_at)!,
    strict_required_approvals: row.strict_required_approvals === null || row.strict_required_approvals === undefined ? null : Number(row.strict_required_approvals),
  }));
}
