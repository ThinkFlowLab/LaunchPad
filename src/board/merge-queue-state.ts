import type { Queryable } from '../db/database.js';
import type { Store } from '../storage/database.js';
import { parseMergeQueueBranch } from '../review/merge-queue.js';
import { schedulePrProgressCardRefreshSql } from '../review/progress-refresh.js';

export type MergeQueueStateSource = 'github_native' | 'launchpad';
export type MergeQueueProjectionState =
  | 'queued'
  | 'preparing'
  | 'verifying'
  | 'merging'
  | 'merged'
  | 'removed'
  | 'cancelled'
  | 'paused';

export interface PrMergeQueueStateRow {
  repository_id: string;
  pr_number: number;
  source: MergeQueueStateSource;
  state: MergeQueueProjectionState;
  base_branch: string;
  position: number | null;
  locked_head_sha: string | null;
  temp_branch: string | null;
  reason: string | null;
  updated_at: string;
}

export interface UpsertMergeQueueStateInput {
  repositoryId: string;
  prNumber: number;
  source: MergeQueueStateSource;
  state: MergeQueueProjectionState;
  baseBranch: string;
  position?: number | null;
  lockedHeadSha?: string | null;
  tempBranch?: string | null;
  reason?: string | null;
  updatedAt?: string;
}

const VALID_STATES = new Set<MergeQueueProjectionState>([
  'queued', 'preparing', 'verifying', 'merging', 'merged', 'removed', 'cancelled', 'paused',
]);
const HEX40 = /^[0-9a-f]{40}$/i;

function clip(value: unknown, limit: number): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, limit) : null;
}

function normalizeSha(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim().toLowerCase();
  return HEX40.test(clean) ? clean : null;
}

function iso(value: unknown): string {
  if (!value) return '';
  if (value instanceof Date) return value.toISOString();
  const s = String(value);
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : s;
}

/** Upserts one PR's latest merge queue projection row (`pr_merge_queue_states`, shared with #609). */
export async function upsertPrMergeQueueState(sql: Queryable, input: UpsertMergeQueueStateInput): Promise<void> {
  if (!input.repositoryId || !Number.isSafeInteger(input.prNumber) || input.prNumber < 1) return;
  if (!VALID_STATES.has(input.state)) return;
  const baseBranch = clip(input.baseBranch, 200) || 'main';
  const position = typeof input.position === 'number' && Number.isSafeInteger(input.position) && input.position >= 0
    ? input.position
    : null;
  const lockedHeadSha = normalizeSha(input.lockedHeadSha);
  const tempBranch = clip(input.tempBranch, 300);
  const reason = clip(input.reason, 400);
  const updatedAt = input.updatedAt || new Date().toISOString();

  await sql`INSERT INTO pr_merge_queue_states(
      repository_id, pr_number, source, state, base_branch, position, locked_head_sha, temp_branch, reason, updated_at
    )
    SELECT ${input.repositoryId}, ${input.prNumber}, ${input.source}, ${input.state}, ${baseBranch},
      ${position}, ${lockedHeadSha}, ${tempBranch}, ${reason}, ${updatedAt}
    WHERE EXISTS (SELECT 1 FROM repositories WHERE id=${input.repositoryId})
    ON CONFLICT (repository_id, pr_number) DO UPDATE SET
      source=excluded.source,
      state=excluded.state,
      base_branch=CASE WHEN excluded.base_branch<>'' THEN excluded.base_branch ELSE pr_merge_queue_states.base_branch END,
      position=excluded.position,
      locked_head_sha=coalesce(excluded.locked_head_sha, pr_merge_queue_states.locked_head_sha),
      temp_branch=coalesce(excluded.temp_branch, pr_merge_queue_states.temp_branch),
      reason=excluded.reason,
      updated_at=excluded.updated_at`;
  await schedulePrProgressCardRefreshSql(sql, input.repositoryId, input.prNumber, {
    immediate: input.state === 'merged',
  });
}

/** Batch-reads latest merge queue states for a set of `(repository_id, pr_number)` keys. */
export async function loadMergeQueueStates(
  sql: Queryable,
  keys: { repos: string[]; numbers: number[] },
): Promise<Map<string, PrMergeQueueStateRow>> {
  const out = new Map<string, PrMergeQueueStateRow>();
  if (!keys.repos.length) return out;
  const rows = await sql`SELECT q.repository_id, q.pr_number, q.source, q.state, q.base_branch, q.position,
      q.locked_head_sha, q.temp_branch, q.reason, q.updated_at
    FROM pr_merge_queue_states q
    JOIN unnest(${keys.repos}::text[], ${keys.numbers}::integer[]) AS k(r, n)
      ON q.repository_id=k.r AND q.pr_number=k.n`;
  for (const r of rows) {
    const key = `${r.repository_id}:${r.pr_number}`;
    const state = String(r.state) as MergeQueueProjectionState;
    if (!VALID_STATES.has(state)) continue;
    out.set(key, {
      repository_id: String(r.repository_id),
      pr_number: Number(r.pr_number),
      source: r.source === 'launchpad' ? 'launchpad' : 'github_native',
      state,
      base_branch: String(r.base_branch || ''),
      position: r.position === null || r.position === undefined ? null : Number(r.position),
      locked_head_sha: r.locked_head_sha ? String(r.locked_head_sha) : null,
      temp_branch: r.temp_branch ? String(r.temp_branch) : null,
      reason: r.reason ? String(r.reason) : null,
      updated_at: iso(r.updated_at),
    });
  }
  return out;
}

/** Maps a GitHub `pull_request.dequeued` reason string into a normalized projection state. */
function dequeuedState(reason: unknown): MergeQueueProjectionState {
  const norm = String(reason ?? '').trim().toUpperCase();
  if (norm === 'MERGE' || norm === 'MERGED' || norm === 'ALREADY_MERGED') return 'merged';
  if (norm === 'MANUAL' || norm === 'PR_CLOSED' || norm === 'CLOSED' || norm === 'BRANCH_DELETED') return 'cancelled';
  return 'removed';
}

function stripRefPrefix(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim().replace(/^refs\/heads\//, '');
  return clip(clean, 200);
}

/**
 * Projects GitHub native merge queue webhook events (`pull_request` `enqueued`/`dequeued`/`closed`/`synchronize`
 * and `merge_group` `checks_requested`/`destroyed`) into `pr_merge_queue_states`. Never makes network calls.
 */
export async function recordMergeQueueWebhook(
  store: Store,
  repositoryId: string,
  event: string,
  payload: any,
  nowMs = Date.now(),
  sql: Queryable = store.pg.sql,
): Promise<void> {
  if (!repositoryId || !payload || typeof payload !== 'object') return;
  const nowIso = new Date(nowMs).toISOString();

  if (event === 'pull_request') {
    const pr = payload.pull_request;
    const prNumber = Number(pr?.number);
    if (!Number.isSafeInteger(prNumber) || prNumber < 1) return;
    const action = String(payload.action || '').toLowerCase();
    const baseBranch = stripRefPrefix(pr?.base?.ref) || 'main';
    const headSha = normalizeSha(pr?.head?.sha);

    if (action === 'enqueued') {
      const pos = typeof payload.merge_queue_entry?.position === 'number'
        ? payload.merge_queue_entry.position
        : (typeof pr?.merge_queue_entry?.position === 'number' ? pr.merge_queue_entry.position : null);
      await upsertPrMergeQueueState(sql, {
        repositoryId,
        prNumber,
        source: 'github_native',
        state: 'queued',
        baseBranch,
        position: pos,
        lockedHeadSha: headSha,
        reason: null,
        updatedAt: nowIso,
      });
      return;
    }

    if (action === 'dequeued') {
      const rawReason = clip(payload.reason, 400);
      await upsertPrMergeQueueState(sql, {
        repositoryId,
        prNumber,
        source: 'github_native',
        state: dequeuedState(rawReason),
        baseBranch,
        position: null,
        lockedHeadSha: headSha,
        reason: rawReason,
        updatedAt: nowIso,
      });
      return;
    }

    if (action === 'closed') {
      const merged = pr?.merged === true || (typeof pr?.merged_at === 'string' && Number.isFinite(Date.parse(pr.merged_at)));
      await sql`UPDATE pr_merge_queue_states
        SET state=${merged ? 'merged' : 'cancelled'}, position=NULL,
            reason=${merged ? null : 'pr_closed'}, updated_at=${nowIso}
        WHERE repository_id=${repositoryId} AND pr_number=${prNumber}
          AND state IN ('queued', 'preparing', 'verifying', 'merging', 'paused')`;
      return;
    }

    if (action === 'synchronize' && headSha) {
      await sql`UPDATE pr_merge_queue_states
        SET state='removed', position=NULL, reason='head_updated', updated_at=${nowIso}
        WHERE repository_id=${repositoryId} AND pr_number=${prNumber}
          AND source='github_native'
          AND state IN ('queued', 'preparing', 'verifying', 'merging')
          AND locked_head_sha IS NOT NULL AND lower(locked_head_sha) <> ${headSha}`;
      return;
    }
    return;
  }

  if (event === 'merge_group') {
    const mg = payload.merge_group;
    if (!mg || typeof mg !== 'object') return;
    const parsed = parseMergeQueueBranch(mg.head_ref);
    if (!parsed) return;
    const action = String(payload.action || '').toLowerCase();
    const baseBranch = stripRefPrefix(mg.base_ref) || parsed.baseRef;

    if (action === 'checks_requested') {
      await upsertPrMergeQueueState(sql, {
        repositoryId,
        prNumber: parsed.prNumber,
        source: 'github_native',
        state: 'verifying',
        baseBranch,
        tempBranch: parsed.branch,
        reason: null,
        updatedAt: nowIso,
      });
      return;
    }

    if (action === 'destroyed') {
      const rawReason = clip(payload.reason, 400);
      const reasonLower = String(rawReason || '').toLowerCase();
      if (reasonLower === 'invalidated') {
        // GitHub invalidates a merge group when an earlier entry in the queue changes; the PR remains queued for rebuild.
        await sql`UPDATE pr_merge_queue_states
          SET state='queued', temp_branch=NULL, reason=NULL, updated_at=${nowIso}
          WHERE repository_id=${repositoryId} AND pr_number=${parsed.prNumber}
            AND source='github_native'
            AND state IN ('queued', 'preparing', 'verifying', 'merging')
            AND (temp_branch IS NULL OR temp_branch=${parsed.branch})`;
        return;
      }
      const nextState: MergeQueueProjectionState = reasonLower === 'merged'
        ? 'merged'
        : 'removed';
      await sql`UPDATE pr_merge_queue_states
        SET state=${nextState}, position=NULL, temp_branch=coalesce(${parsed.branch}, temp_branch),
            reason=${nextState === 'merged' ? null : (rawReason || 'merge_group_destroyed')}, updated_at=${nowIso}
        WHERE repository_id=${repositoryId} AND pr_number=${parsed.prNumber}
          AND source='github_native'
          AND state IN ('queued', 'preparing', 'verifying', 'merging')
          AND (temp_branch IS NULL OR temp_branch=${parsed.branch})`;
    }
  }
}
