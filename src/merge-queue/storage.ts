import type { Queryable } from '../db/database.js';
import type { Store } from '../storage/database.js';
import { randomId } from '../core/security.js';
import { schedulePrProgressCardRefreshSql } from '../review/progress-refresh.js';
import {
  DEFAULT_BUILD_CONCURRENCY,
  type CommitCheckCandidate,
  type MergeQueueConfigRow,
  type MergeQueueEnqueueSource,
  type MergeQueueEntryRow,
  type MergeQueueEntryState,
  type MergeQueueMethod,
  type PrMergeQueueStateRow,
  type PrMergeQueueStateValue,
  type RequiredCheckInput,
  type RequiredCheckRow,
  normalizeRequiredCheckInput,
} from './types.js';

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return value == null ? '' : String(value);
}

function toNullableIso(value: unknown): string | null {
  if (value == null) return null;
  return toIso(value);
}

function mapConfig(row: Record<string, unknown>): MergeQueueConfigRow {
  const rawConcurrency = Number(row.build_concurrency);
  return {
    repository_id: String(row.repository_id),
    base_branch: String(row.base_branch),
    enabled: Boolean(row.enabled),
    validation_mode: 'temp_branch',
    merge_method: String(row.merge_method) as MergeQueueMethod,
    build_concurrency: Number.isSafeInteger(rawConcurrency) && rawConcurrency >= 1 ? rawConcurrency : DEFAULT_BUILD_CONCURRENCY,
    timeout_minutes: Number(row.timeout_minutes),
    paused: Boolean(row.paused),
    paused_reason: row.paused_reason == null ? null : String(row.paused_reason),
    paused_at: toNullableIso(row.paused_at),
    updated_by: row.updated_by == null ? null : String(row.updated_by),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

function mapEntry(row: Record<string, unknown>): MergeQueueEntryRow {
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    base_branch: String(row.base_branch),
    pr_number: Number(row.pr_number),
    pr_node_id: row.pr_node_id == null ? null : String(row.pr_node_id),
    pr_title: row.pr_title == null ? null : String(row.pr_title),
    pr_url: row.pr_url == null ? null : String(row.pr_url),
    is_fork: Boolean(row.is_fork),
    fork_approved_by: row.fork_approved_by == null ? null : String(row.fork_approved_by),
    locked_head_sha: String(row.locked_head_sha),
    candidate_base_sha: row.candidate_base_sha == null ? null : String(row.candidate_base_sha),
    speculative_parent_entry_id: row.speculative_parent_entry_id == null ? null : String(row.speculative_parent_entry_id),
    base_tree_sha: row.base_tree_sha == null ? null : String(row.base_tree_sha),
    temp_branch: row.temp_branch == null ? null : String(row.temp_branch),
    temp_commit_sha: row.temp_commit_sha == null ? null : String(row.temp_commit_sha),
    verified_tree_sha: row.verified_tree_sha == null ? null : String(row.verified_tree_sha),
    checks_passed: Boolean(row.checks_passed),
    merge_method: String(row.merge_method) as MergeQueueMethod,
    validation_mode: 'temp_branch',
    state: String(row.state) as MergeQueueEntryState,
    position: Number(row.position),
    attempt: Number(row.attempt),
    enqueued_by: String(row.enqueued_by),
    enqueued_source: String(row.enqueued_source) as MergeQueueEnqueueSource,
    merge_request_ref: row.merge_request_ref == null ? null : String(row.merge_request_ref),
    merge_commit_sha: row.merge_commit_sha == null ? null : String(row.merge_commit_sha),
    verification_started_at: toNullableIso(row.verification_started_at),
    last_checked_at: toNullableIso(row.last_checked_at),
    next_poll_at: toIso(row.next_poll_at),
    failure_code: row.failure_code == null ? null : String(row.failure_code),
    failure_reason: row.failure_reason == null ? null : String(row.failure_reason),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
    finished_at: toNullableIso(row.finished_at),
  };
}

function mapRequiredCheck(row: Record<string, unknown>): RequiredCheckRow {
  return {
    repository_id: String(row.repository_id),
    base_branch: String(row.base_branch),
    check_key: String(row.check_key),
    display_name: String(row.display_name),
    source: String(row.source) as RequiredCheckRow['source'],
    updated_by: row.updated_by == null ? null : String(row.updated_by),
    updated_at: toIso(row.updated_at),
  };
}

function mapPrState(row: Record<string, unknown>): PrMergeQueueStateRow {
  return {
    repository_id: String(row.repository_id),
    pr_number: Number(row.pr_number),
    source: String(row.source) as 'github_native' | 'launchpad',
    state: String(row.state) as PrMergeQueueStateValue,
    base_branch: String(row.base_branch),
    position: row.position == null ? null : Number(row.position),
    locked_head_sha: row.locked_head_sha == null ? null : String(row.locked_head_sha),
    temp_branch: row.temp_branch == null ? null : String(row.temp_branch),
    reason: row.reason == null ? null : String(row.reason),
    updated_at: toIso(row.updated_at),
  };
}

export function queueLockKey(repositoryId: string, baseBranch: string): string {
  return `merge_queue:${repositoryId}:${baseBranch}`;
}

export async function readMergeQueueConfig(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  baseBranch: string,
  sql: Queryable = store.pg.sql,
): Promise<MergeQueueConfigRow | null> {
  const [row] = await sql`
    SELECT * FROM merge_queue_configs
    WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
    LIMIT 1
  `;
  return row ? mapConfig(row as Record<string, unknown>) : null;
}

export async function listMergeQueueConfigs(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
): Promise<MergeQueueConfigRow[]> {
  const rows = await store.pg.sql`
    SELECT * FROM merge_queue_configs
    WHERE repository_id = ${repositoryId}
    ORDER BY base_branch ASC
  `;
  return rows.map(row => mapConfig(row as Record<string, unknown>));
}

export async function listEnabledMergeQueueConfigs(
  store: Pick<Store, 'pg'>,
): Promise<MergeQueueConfigRow[]> {
  const rows = await store.pg.sql`
    SELECT c.* FROM merge_queue_configs c
    JOIN policies p ON p.repository_id = c.repository_id
    WHERE c.enabled = TRUE AND p.enabled = 1
    ORDER BY c.repository_id ASC, c.base_branch ASC
  `;
  return rows.map(row => mapConfig(row as Record<string, unknown>));
}

/**
 * Lists distinct repository IDs that may own `launchpad-queue/*` temporary branches — including disabled configs
 * or repositories that have ever created a temp branch — so disabling a queue never strands orphan branches.
 */
export async function listTempBranchSweepRepoIds(
  store: Pick<Store, 'pg'>,
): Promise<string[]> {
  const rows = await store.pg.sql`
    SELECT DISTINCT repository_id FROM (
      SELECT c.repository_id
      FROM merge_queue_configs c
      JOIN policies p ON p.repository_id = c.repository_id
      WHERE p.enabled = 1
      UNION
      SELECT e.repository_id
      FROM merge_queue_entries e
      JOIN policies p ON p.repository_id = e.repository_id
      WHERE e.temp_branch IS NOT NULL AND p.enabled = 1
    ) t
    ORDER BY repository_id ASC
  `;
  return rows.map(r => String(r.repository_id));
}

export async function upsertMergeQueueConfig(
  store: Pick<Store, 'pg'>,
  input: {
    repositoryId: string;
    baseBranch: string;
    enabled: boolean;
    mergeMethod: MergeQueueMethod;
    buildConcurrency?: number;
    timeoutMinutes: number;
    updatedBy: string;
  },
  sql: Queryable = store.pg.sql,
): Promise<MergeQueueConfigRow> {
  const concurrency = input.buildConcurrency ?? DEFAULT_BUILD_CONCURRENCY;
  const [row] = await sql`
    INSERT INTO merge_queue_configs (
      repository_id, base_branch, enabled, validation_mode, merge_method,
      build_concurrency, timeout_minutes, reverify_workflow, reverify_workflow_inputs,
      updated_by, created_at, updated_at
    ) VALUES (
      ${input.repositoryId}, ${input.baseBranch}, ${input.enabled},
      'temp_branch', ${input.mergeMethod}, ${concurrency}, ${input.timeoutMinutes},
      NULL, '{}'::jsonb,
      ${input.updatedBy}, now(), now()
    )
    ON CONFLICT (repository_id, base_branch) DO UPDATE SET
      enabled = excluded.enabled,
      validation_mode = 'temp_branch',
      merge_method = excluded.merge_method,
      build_concurrency = excluded.build_concurrency,
      timeout_minutes = excluded.timeout_minutes,
      reverify_workflow = NULL,
      reverify_workflow_inputs = '{}'::jsonb,
      updated_by = excluded.updated_by,
      updated_at = now()
    RETURNING *
  `;
  return mapConfig(row as Record<string, unknown>);
}

export async function pauseMergeQueue(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  baseBranch: string,
  reason: string,
  actor: string,
): Promise<MergeQueueConfigRow | null> {
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${queueLockKey(repositoryId, baseBranch)}, 0))`;
    const [row] = await sql`
      UPDATE merge_queue_configs
      SET paused = TRUE, paused_reason = ${reason.slice(0, 1000)}, paused_at = now(), updated_by = ${actor}, updated_at = now()
      WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
      RETURNING *
    `;
    if (!row) return null;
    // Reflect paused status onto currently queued PR projections so #608 displays why they wait.
    await sql`
      UPDATE pr_merge_queue_states
      SET state = 'paused', reason = ${reason.slice(0, 1000)}, updated_at = now()
      WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch} AND source = 'launchpad'
        AND state IN ('queued', 'preparing', 'verifying')
    `;
    return mapConfig(row as Record<string, unknown>);
  });
}

export async function resumeMergeQueue(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  baseBranch: string,
  actor: string,
): Promise<MergeQueueConfigRow | null> {
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${queueLockKey(repositoryId, baseBranch)}, 0))`;
    const [row] = await sql`
      UPDATE merge_queue_configs
      SET paused = FALSE, paused_reason = NULL, paused_at = NULL, updated_by = ${actor}, updated_at = now()
      WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
      RETURNING *
    `;
    if (!row) return null;
    const active = await sql`
      SELECT pr_number, state, position, locked_head_sha, temp_branch
      FROM merge_queue_entries
      WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
        AND state IN ('queued', 'preparing', 'verifying', 'merging')
      ORDER BY position ASC, created_at ASC
    `;
    let rank = 1;
    for (const entry of active) {
      await upsertPrMergeQueueState(sql, {
        repositoryId,
        prNumber: Number(entry.pr_number),
        source: 'launchpad',
        state: String(entry.state) as PrMergeQueueStateValue,
        baseBranch,
        position: rank++,
        lockedHeadSha: String(entry.locked_head_sha),
        tempBranch: entry.temp_branch == null ? null : String(entry.temp_branch),
        reason: null,
      });
    }
    await sql`
      UPDATE merge_queue_entries
      SET next_poll_at = '1970-01-01T00:00:00Z'::timestamptz, updated_at = now()
      WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
        AND state IN ('queued', 'preparing', 'verifying', 'merging')
    `;
    return mapConfig(row as Record<string, unknown>);
  });
}

export async function listRequiredChecks(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  baseBranch: string,
  sql: Queryable = store.pg.sql,
): Promise<RequiredCheckRow[]> {
  const rows = await sql`
    SELECT * FROM repository_required_checks
    WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
    ORDER BY check_key ASC
  `;
  return rows.map(row => mapRequiredCheck(row as Record<string, unknown>));
}

export async function saveRequiredChecks(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  baseBranch: string,
  checks: readonly RequiredCheckInput[],
  updatedBy: string,
  sql?: Queryable,
): Promise<RequiredCheckRow[]> {
  const normalized: { check_key: string; display_name: string; source: RequiredCheckRow['source'] }[] = [];
  const seen = new Set<string>();
  for (const item of checks) {
    const parsed = normalizeRequiredCheckInput(item);
    if (!parsed || seen.has(parsed.check_key)) continue;
    seen.add(parsed.check_key);
    normalized.push(parsed);
  }
  const run = async (db: Queryable) => {
    // Only replace manual rows; never wipe GitHub ruleset / branch protection synced snapshots.
    await db`
      DELETE FROM repository_required_checks
      WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch} AND source = 'manual'
    `;
    for (const item of normalized) {
      await db`
        INSERT INTO repository_required_checks (
          repository_id, base_branch, check_key, display_name, source, updated_by, updated_at
        ) VALUES (
          ${repositoryId}, ${baseBranch}, ${item.check_key}, ${item.display_name},
          ${item.source}, ${updatedBy}, now()
        )
        ON CONFLICT (repository_id, base_branch, check_key) DO UPDATE SET
          display_name = excluded.display_name,
          updated_by = excluded.updated_by,
          updated_at = now()
      `;
    }
    return listRequiredChecks(store, repositoryId, baseBranch, db);
  };
  if (sql) return run(sql);
  return store.pg.transaction(run);
}

/**
 * Lists distinct `status:*` and `check:*` checks observed recently in `commit_checks` for this repository
 * so administrators can pick required checks (including Commit Status gates like `status:Gate / Merge`) directly.
 */
export async function listRecentCommitCheckCandidates(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  limit = 100,
): Promise<CommitCheckCandidate[]> {
  const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
  const rows = await store.pg.sql`
    SELECT DISTINCT ON (check_key)
      check_key, name, status, conclusion, updated_at
    FROM commit_checks
    WHERE repository_id = ${repositoryId}
      AND (check_key LIKE 'status:%' OR check_key LIKE 'check:%')
    ORDER BY check_key ASC, updated_at DESC
  `;
  const list = rows
    .map(row => {
      const checkKey = String(row.check_key);
      const kind: 'status' | 'check' = checkKey.startsWith('status:') ? 'status' : 'check';
      return {
        check_key: checkKey,
        display_name: String(row.name || checkKey.slice(kind.length + 1)),
        kind,
        last_status: String(row.status || 'completed'),
        last_conclusion: row.conclusion == null ? null : String(row.conclusion),
        last_seen_at: toIso(row.updated_at),
      };
    })
    .sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at) || a.check_key.localeCompare(b.check_key));
  return list.slice(0, bounded);
}

export async function upsertPrMergeQueueState(
  sql: Queryable,
  input: {
    repositoryId: string;
    prNumber: number;
    source: 'github_native' | 'launchpad';
    state: PrMergeQueueStateValue;
    baseBranch: string;
    position?: number | null;
    lockedHeadSha?: string | null;
    tempBranch?: string | null;
    reason?: string | null;
  },
): Promise<void> {
  await sql`
    INSERT INTO pr_merge_queue_states (
      repository_id, pr_number, source, state, base_branch, position,
      locked_head_sha, temp_branch, reason, updated_at
    )
    SELECT
      ${input.repositoryId}, ${input.prNumber}, ${input.source}, ${input.state},
      ${input.baseBranch}, ${input.position ?? null}, ${input.lockedHeadSha ?? null},
      ${input.tempBranch ?? null}, ${input.reason ? input.reason.slice(0, 1000) : null}, now()
    WHERE EXISTS (SELECT 1 FROM repositories WHERE id = ${input.repositoryId})
    ON CONFLICT (repository_id, pr_number) DO UPDATE SET
      source = excluded.source,
      state = excluded.state,
      base_branch = excluded.base_branch,
      position = excluded.position,
      locked_head_sha = excluded.locked_head_sha,
      temp_branch = excluded.temp_branch,
      reason = excluded.reason,
      updated_at = now()
  `;
  await schedulePrProgressCardRefreshSql(sql, input.repositoryId, input.prNumber, {
    immediate: input.state === 'merged',
  });
}

export async function readPrMergeQueueState(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  prNumber: number,
): Promise<PrMergeQueueStateRow | null> {
  const [row] = await store.pg.sql`
    SELECT * FROM pr_merge_queue_states
    WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber}
    LIMIT 1
  `;
  return row ? mapPrState(row as Record<string, unknown>) : null;
}

/** Recomputes contiguous 1-based rank positions in `pr_merge_queue_states` for remaining active entries of a branch. */
async function syncQueueRankProjections(sql: Queryable, repositoryId: string, baseBranch: string): Promise<void> {
  const [cfg] = await sql`
    SELECT paused, paused_reason FROM merge_queue_configs
    WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
  `;
  const paused = Boolean(cfg?.paused);
  const pausedReason = cfg?.paused_reason == null ? null : String(cfg.paused_reason);
  const active = await sql`
    SELECT id, pr_number, state, locked_head_sha, temp_branch
    FROM merge_queue_entries
    WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
      AND state IN ('queued', 'preparing', 'verifying', 'merging')
    ORDER BY
      CASE WHEN state = 'merging' THEN 0 WHEN state IN ('preparing', 'verifying') THEN 1 ELSE 2 END ASC,
      position ASC,
      created_at ASC
  `;
  let rank = 1;
  for (const row of active) {
    const state = paused && row.state !== 'merging' ? 'paused' : (String(row.state) as PrMergeQueueStateValue);
    await upsertPrMergeQueueState(sql, {
      repositoryId,
      prNumber: Number(row.pr_number),
      source: 'launchpad',
      state,
      baseBranch,
      position: rank++,
      lockedHeadSha: String(row.locked_head_sha),
      tempBranch: row.temp_branch == null ? null : String(row.temp_branch),
      reason: paused ? pausedReason : null,
    });
  }
}

export interface EnqueuePlatformPrInput {
  repositoryId: string;
  baseBranch: string;
  prNumber: number;
  prNodeId?: string | null;
  prTitle?: string | null;
  prUrl?: string | null;
  isFork: boolean;
  forkApprovedBy?: string | null;
  lockedHeadSha: string;
  enqueuedBy: string;
  enqueuedSource: MergeQueueEnqueueSource;
  mergeRequestRef?: string | null;
}

export type EnqueuePlatformPrResult =
  | { ok: true; entry: MergeQueueEntryRow; alreadyQueued: boolean; queueRank: number }
  | { ok: false; code: 'merge_queue_disabled' | 'merge_queue_paused' | 'required_checks_empty' | 'head_sha_mismatch'; detail: string };

export async function enqueuePlatformQueueEntry(
  store: Pick<Store, 'pg'>,
  input: EnqueuePlatformPrInput,
): Promise<EnqueuePlatformPrResult> {
  const headSha = input.lockedHeadSha.toLowerCase();
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${queueLockKey(input.repositoryId, input.baseBranch)}, 0))`;
    const cfg = await readMergeQueueConfig(store, input.repositoryId, input.baseBranch, sql);
    if (!cfg || !cfg.enabled) {
      return { ok: false, code: 'merge_queue_disabled', detail: `Branch ${input.baseBranch} does not have the LaunchPad merge queue enabled.` };
    }
    if (cfg.paused) {
      return {
        ok: false,
        code: 'merge_queue_paused',
        detail: `The LaunchPad merge queue for ${input.baseBranch} is paused${cfg.paused_reason ? `: ${cfg.paused_reason}` : ''}.`,
      };
    }
    const reqChecks = await listRequiredChecks(store, input.repositoryId, input.baseBranch, sql);
    if (!reqChecks.length) {
      return {
        ok: false,
        code: 'required_checks_empty',
        detail: `Branch ${input.baseBranch} has no required checks configured for the LaunchPad merge queue.`,
      };
    }

    const [existing] = await sql`
      SELECT * FROM merge_queue_entries
      WHERE repository_id = ${input.repositoryId} AND pr_number = ${input.prNumber}
        AND state IN ('queued', 'preparing', 'verifying', 'merging')
      LIMIT 1
    `;
    if (existing) {
      const mapped = mapEntry(existing as Record<string, unknown>);
      if (mapped.locked_head_sha !== headSha) {
        return {
          ok: false,
          code: 'head_sha_mismatch',
          detail: `Pull request #${input.prNumber} is already queued at commit ${mapped.locked_head_sha.slice(0, 12)}, not ${headSha.slice(0, 12)}.`,
        };
      }
      const rankRow = await sql`
        SELECT count(*)::int AS rank FROM merge_queue_entries
        WHERE repository_id = ${input.repositoryId} AND base_branch = ${mapped.base_branch}
          AND state IN ('queued', 'preparing', 'verifying', 'merging')
          AND (position < ${mapped.position} OR (position = ${mapped.position} AND created_at <= ${mapped.created_at}::timestamptz))
      `;
      return { ok: true, entry: mapped, alreadyQueued: true, queueRank: Math.max(1, Number(rankRow[0]?.rank ?? 1)) };
    }

    const [maxPos] = await sql`
      SELECT COALESCE(MAX(position), 0)::int AS max_pos
      FROM merge_queue_entries
      WHERE repository_id = ${input.repositoryId} AND base_branch = ${input.baseBranch}
    `;
    const nextPos = Number(maxPos?.max_pos ?? 0) + 1;
    const id = randomId();
    const [inserted] = await sql`
      INSERT INTO merge_queue_entries (
        id, repository_id, base_branch, pr_number, pr_node_id, pr_title, pr_url,
        is_fork, fork_approved_by, locked_head_sha, merge_method, validation_mode,
        state, position, attempt, enqueued_by, enqueued_source, merge_request_ref,
        next_poll_at, created_at, updated_at
      ) VALUES (
        ${id}, ${input.repositoryId}, ${input.baseBranch}, ${input.prNumber},
        ${input.prNodeId ?? null}, ${input.prTitle ?? null}, ${input.prUrl ?? null},
        ${input.isFork}, ${input.forkApprovedBy ?? null}, ${headSha},
        ${cfg.merge_method}, ${cfg.validation_mode},
        'queued', ${nextPos}, 0, ${input.enqueuedBy}, ${input.enqueuedSource},
        ${input.mergeRequestRef ?? null}, '1970-01-01T00:00:00Z'::timestamptz, now(), now()
      )
      RETURNING *
    `;
    await syncQueueRankProjections(sql, input.repositoryId, input.baseBranch);
    const activeCount = await sql`
      SELECT count(*)::int AS n FROM merge_queue_entries
      WHERE repository_id = ${input.repositoryId} AND base_branch = ${input.baseBranch}
        AND state IN ('queued', 'preparing', 'verifying', 'merging')
    `;
    return {
      ok: true,
      entry: mapEntry(inserted as Record<string, unknown>),
      alreadyQueued: false,
      queueRank: Math.max(1, Number(activeCount[0]?.n ?? 1)),
    };
  });
}

export async function readLatestFinishedEntryForPrHead(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  prNumber: number,
  headSha: string,
): Promise<MergeQueueEntryRow | null> {
  const [row] = await store.pg.sql`
    SELECT * FROM merge_queue_entries
    WHERE repository_id = ${repositoryId}
      AND pr_number = ${prNumber}
      AND locked_head_sha = ${headSha.toLowerCase()}
      AND state IN ('merged', 'removed', 'cancelled')
    ORDER BY finished_at DESC NULLS LAST, updated_at DESC
    LIMIT 1
  `;
  return row ? mapEntry(row as Record<string, unknown>) : null;
}

export async function readLatestFinishedEntryForPr(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  prNumber: number,
): Promise<MergeQueueEntryRow | null> {
  const [row] = await store.pg.sql`
    SELECT * FROM merge_queue_entries
    WHERE repository_id = ${repositoryId}
      AND pr_number = ${prNumber}
      AND state IN ('merged', 'removed', 'cancelled')
    ORDER BY finished_at DESC NULLS LAST, updated_at DESC
    LIMIT 1
  `;
  return row ? mapEntry(row as Record<string, unknown>) : null;
}

export async function countBotRepairReenqueues(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  prNumber: number,
  sinceIso: string,
): Promise<number> {
  const [row] = await store.pg.sql`
    SELECT count(*)::int AS n FROM merge_queue_entries
    WHERE repository_id = ${repositoryId}
      AND pr_number = ${prNumber}
      AND merge_request_ref LIKE 'bot_repair_reenqueue:%'
      AND created_at >= ${sinceIso}::timestamptz
  `;
  return Number(row?.n ?? 0);
}

export type ReorderDirection = 'up' | 'down' | 'top';

export type ReorderQueueResult =
  | { ok: true; moved: boolean; baseBranch: string; newRank: number }
  | { ok: false; code: 'merge_queue_entry_not_found' | 'merge_queue_entry_in_flight' };

/**
 * Atomically reorders a waiting (`queued`) entry within its `(repository_id, base_branch)` serial queue
 * without disturbing the currently verifying or merging head entry. Permutes existing position integers
 * under the branch advisory lock so monotonic `MAX(position)` never regresses and syncs `#608` rank projections.
 */
export async function reorderQueueEntry(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  entryId: string,
  direction: ReorderDirection,
): Promise<ReorderQueueResult> {
  const initial = await readQueueEntryById(store, repositoryId, entryId);
  if (!initial) return { ok: false, code: 'merge_queue_entry_not_found' };
  const baseBranch = initial.base_branch;

  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${queueLockKey(repositoryId, baseBranch)}, 0))`;
    const [live] = await sql`
      SELECT * FROM merge_queue_entries
      WHERE repository_id = ${repositoryId} AND id = ${entryId}
      LIMIT 1
    `;
    if (!live) return { ok: false, code: 'merge_queue_entry_not_found' };
    if (String(live.state) !== 'queued') return { ok: false, code: 'merge_queue_entry_in_flight' };

    const queuedRows = await sql`
      SELECT id, position FROM merge_queue_entries
      WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch} AND state = 'queued'
      ORDER BY position ASC, created_at ASC
    `;
    const ids = queuedRows.map(r => String(r.id));
    const idx = ids.indexOf(entryId);
    if (idx < 0) return { ok: false, code: 'merge_queue_entry_in_flight' };

    const targetIdx = direction === 'top'
      ? 0
      : direction === 'up'
        ? Math.max(0, idx - 1)
        : Math.min(ids.length - 1, idx + 1);

    const [inflightCountRow] = await sql`
      SELECT count(*)::int AS n FROM merge_queue_entries
      WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
        AND state IN ('preparing', 'verifying', 'merging')
    `;
    const inflightCount = Number(inflightCountRow?.n ?? 0);

    if (targetIdx === idx) {
      await syncQueueRankProjections(sql, repositoryId, baseBranch);
      return { ok: true, moved: false, baseBranch, newRank: idx + 1 + inflightCount };
    }

    // Build strictly ascending position slots from existing positions so relative order is deterministic.
    const slots: number[] = [];
    for (const row of queuedRows) {
      const p = Number(row.position);
      const prev = slots.length ? slots[slots.length - 1]! : 0;
      slots.push(p > prev ? p : prev + 1);
    }

    const reordered = [...ids];
    const [picked] = reordered.splice(idx, 1);
    reordered.splice(targetIdx, 0, picked!);

    for (let i = 0; i < reordered.length; i++) {
      await sql`
        UPDATE merge_queue_entries
        SET position = ${slots[i]!}, updated_at = now()
        WHERE repository_id = ${repositoryId} AND id = ${reordered[i]!} AND state = 'queued'
      `;
    }

    await syncQueueRankProjections(sql, repositoryId, baseBranch);
    return { ok: true, moved: true, baseBranch, newRank: targetIdx + 1 + inflightCount };
  });
}

export async function readActiveEntryForPr(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  prNumber: number,
): Promise<MergeQueueEntryRow | null> {
  const [row] = await store.pg.sql`
    SELECT * FROM merge_queue_entries
    WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber}
      AND state IN ('queued', 'preparing', 'verifying', 'merging')
    LIMIT 1
  `;
  return row ? mapEntry(row as Record<string, unknown>) : null;
}

/** Computes the contiguous 1-based rank of an active entry among all active entries of the same branch. */
export async function readActiveEntryRank(
  store: Pick<Store, 'pg'>,
  entry: Pick<MergeQueueEntryRow, 'id' | 'repository_id' | 'base_branch'>,
): Promise<number> {
  const rows = await store.pg.sql`
    SELECT id FROM merge_queue_entries
    WHERE repository_id = ${entry.repository_id} AND base_branch = ${entry.base_branch}
      AND state IN ('queued', 'preparing', 'verifying', 'merging')
    ORDER BY
      CASE WHEN state = 'merging' THEN 0 WHEN state IN ('preparing', 'verifying') THEN 1 ELSE 2 END ASC,
      position ASC,
      created_at ASC
  `;
  const idx = rows.findIndex(r => String(r.id) === entry.id);
  return idx >= 0 ? idx + 1 : 1;
}

export async function readQueueEntryById(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  entryId: string,
): Promise<MergeQueueEntryRow | null> {
  const [row] = await store.pg.sql`
    SELECT * FROM merge_queue_entries
    WHERE repository_id = ${repositoryId} AND id = ${entryId}
    LIMIT 1
  `;
  return row ? mapEntry(row as Record<string, unknown>) : null;
}

export async function listQueueEntries(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  baseBranch?: string,
  options: { recentLimit?: number } = {},
): Promise<{ active: MergeQueueEntryRow[]; recent: MergeQueueEntryRow[] }> {
  const recentLimit = Math.max(1, Math.min(100, Math.floor(options.recentLimit ?? 25)));
  const activeRows = baseBranch
    ? await store.pg.sql`
        SELECT * FROM merge_queue_entries
        WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
          AND state IN ('queued', 'preparing', 'verifying', 'merging')
        ORDER BY
          CASE WHEN state = 'merging' THEN 0 WHEN state IN ('preparing', 'verifying') THEN 1 ELSE 2 END ASC,
          position ASC,
          created_at ASC
      `
    : await store.pg.sql`
        SELECT * FROM merge_queue_entries
        WHERE repository_id = ${repositoryId}
          AND state IN ('queued', 'preparing', 'verifying', 'merging')
        ORDER BY base_branch ASC,
          CASE WHEN state = 'merging' THEN 0 WHEN state IN ('preparing', 'verifying') THEN 1 ELSE 2 END ASC,
          position ASC,
          created_at ASC
      `;
  const recentRows = baseBranch
    ? await store.pg.sql`
        SELECT * FROM merge_queue_entries
        WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
          AND state IN ('merged', 'removed', 'cancelled')
        ORDER BY finished_at DESC NULLS LAST, updated_at DESC
        LIMIT ${recentLimit}
      `
    : await store.pg.sql`
        SELECT * FROM merge_queue_entries
        WHERE repository_id = ${repositoryId}
          AND state IN ('merged', 'removed', 'cancelled')
        ORDER BY finished_at DESC NULLS LAST, updated_at DESC
        LIMIT ${recentLimit}
      `;
  return {
    active: activeRows.map(r => mapEntry(r as Record<string, unknown>)),
    recent: recentRows.map(r => mapEntry(r as Record<string, unknown>)),
  };
}

/**
 * Lists distinct `(repository_id, base_branch)` queues that have at least one active entry due for processing
 * (or any in-flight entry when `includeAllActive = true`, used for startup recovery).
 */
export async function listPendingQueueBranches(
  store: Pick<Store, 'pg'>,
  options: { includeAllActive?: boolean; nowIso?: string } = {},
): Promise<{ repository_id: string; base_branch: string }[]> {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const rows = options.includeAllActive
    ? await store.pg.sql`
        SELECT DISTINCT e.repository_id, e.base_branch
        FROM merge_queue_entries e
        JOIN merge_queue_configs c ON c.repository_id = e.repository_id AND c.base_branch = e.base_branch
        JOIN policies p ON p.repository_id = e.repository_id
        WHERE e.state IN ('queued', 'preparing', 'verifying', 'merging')
          AND p.enabled = 1
          AND ((c.enabled = TRUE AND c.paused = FALSE) OR e.state = 'merging')
        ORDER BY e.repository_id ASC, e.base_branch ASC
      `
    : await store.pg.sql`
        WITH branch_inflight AS (
          SELECT repository_id, base_branch, count(*)::int AS inflight_count
          FROM merge_queue_entries
          WHERE state IN ('preparing', 'verifying', 'merging')
          GROUP BY repository_id, base_branch
        ),
        branch_head AS (
          SELECT DISTINCT ON (repository_id, base_branch)
            repository_id, base_branch, id AS head_id
          FROM merge_queue_entries
          WHERE state IN ('queued', 'preparing', 'verifying', 'merging')
          ORDER BY repository_id, base_branch,
            CASE WHEN state = 'merging' THEN 0 WHEN state IN ('preparing', 'verifying') THEN 1 ELSE 2 END ASC,
            position ASC,
            created_at ASC
        )
        SELECT DISTINCT e.repository_id, e.base_branch
        FROM merge_queue_entries e
        JOIN merge_queue_configs c ON c.repository_id = e.repository_id AND c.base_branch = e.base_branch
        JOIN policies p ON p.repository_id = e.repository_id
        LEFT JOIN branch_inflight bi ON bi.repository_id = e.repository_id AND bi.base_branch = e.base_branch
        LEFT JOIN branch_head bh ON bh.repository_id = e.repository_id AND bh.base_branch = e.base_branch
        WHERE e.state IN ('queued', 'preparing', 'verifying', 'merging')
          AND p.enabled = 1
          AND ((c.enabled = TRUE AND c.paused = FALSE) OR e.state = 'merging')
          AND (
            (e.state = 'merging' AND e.next_poll_at <= ${nowIso}::timestamptz)
            OR (e.state = 'preparing' AND e.next_poll_at <= ${nowIso}::timestamptz)
            OR (e.state = 'verifying' AND e.checks_passed = TRUE AND e.id = bh.head_id)
            OR (e.state = 'verifying' AND e.checks_passed = FALSE AND e.next_poll_at <= ${nowIso}::timestamptz)
            OR (e.state = 'queued' AND e.next_poll_at <= ${nowIso}::timestamptz AND COALESCE(bi.inflight_count, 0) < c.build_concurrency)
          )
        ORDER BY e.repository_id ASC, e.base_branch ASC
      `;
  return rows.map(r => ({ repository_id: String(r.repository_id), base_branch: String(r.base_branch) }));
}

/**
 * Reads a consistent snapshot of `(config, requiredChecks, activeEntries)` in queue order (`merging` head first,
 * then speculative `preparing`/`verifying` window, then waiting `queued` entries by `position ASC, created_at ASC`).
 */
export async function readBranchQueueSnapshot(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  baseBranch: string,
): Promise<{ config: MergeQueueConfigRow; requiredChecks: RequiredCheckRow[]; active: MergeQueueEntryRow[] } | null> {
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${queueLockKey(repositoryId, baseBranch)}, 0))`;
    const config = await readMergeQueueConfig(store, repositoryId, baseBranch, sql);
    if (!config) return null;
    const requiredChecks = await listRequiredChecks(store, repositoryId, baseBranch, sql);
    const activeRows = await sql`
      SELECT * FROM merge_queue_entries
      WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
        AND state IN ('queued', 'preparing', 'verifying', 'merging')
      ORDER BY
        CASE WHEN state = 'merging' THEN 0 WHEN state IN ('preparing', 'verifying') THEN 1 ELSE 2 END ASC,
        position ASC,
        created_at ASC
    `;
    return {
      config,
      requiredChecks,
      active: activeRows.map(r => mapEntry(r as Record<string, unknown>)),
    };
  });
}

export interface ExpectedSpeculativeParent {
  id: string;
  tempCommitSha: string;
  verifiedTreeSha: string;
}

/**
 * Atomically claims a `queued` (or crash-interrupted `preparing`) entry into `preparing` while verifying the queue is
 * enabled, unpaused, within `config.build_concurrency`, and — when `expectedParent` is specified — that the exact
 * speculative parent entry is still active at the immediately preceding slot with unchanged `temp_commit_sha` and
 * `verified_tree_sha` (preventing stacking onto an evicted or invalidated ancestor).
 */
export async function claimEntryForPrepare(
  store: Pick<Store, 'pg'>,
  entryId: string,
  repositoryId: string,
  baseBranch: string,
  expectedParent?: ExpectedSpeculativeParent | null,
): Promise<MergeQueueEntryRow | null> {
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${queueLockKey(repositoryId, baseBranch)}, 0))`;
    const config = await readMergeQueueConfig(store, repositoryId, baseBranch, sql);
    if (!config || !config.enabled || config.paused) return null;

    const activeRows = await sql`
      SELECT * FROM merge_queue_entries
      WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
        AND state IN ('queued', 'preparing', 'verifying', 'merging')
      ORDER BY
        CASE WHEN state = 'merging' THEN 0 WHEN state IN ('preparing', 'verifying') THEN 1 ELSE 2 END ASC,
        position ASC,
        created_at ASC
      FOR UPDATE
    `;
    const idx = activeRows.findIndex(r => String(r.id) === entryId);
    if (idx < 0) return null;
    const row = activeRows[idx]!;
    const st = String(row.state);

    // Verify exact predecessor lineage against the live locked queue order so a stale snapshot never stacks
    // onto an evicted/reordered/rebuilt ancestor (or claims slot > 0 as a head with null parent).
    if (expectedParent !== undefined) {
      if (expectedParent === null) {
        if (idx !== 0) return null;
      } else {
        if (idx === 0) return null;
        const livePrev = activeRows[idx - 1]!;
        const prevState = String(livePrev.state);
        if (
          String(livePrev.id) !== expectedParent.id
          || (prevState !== 'verifying' && prevState !== 'merging')
          || String(livePrev.temp_commit_sha || '') !== expectedParent.tempCommitSha
          || String(livePrev.verified_tree_sha || '') !== expectedParent.verifiedTreeSha
        ) {
          return null;
        }
      }
    }

    if (st === 'preparing') {
      if (expectedParent !== undefined) {
        const parentId = expectedParent ? expectedParent.id : null;
        const parentTree = expectedParent ? expectedParent.verifiedTreeSha : null;
        if (
          (row.speculative_parent_entry_id == null ? null : String(row.speculative_parent_entry_id)) !== parentId
          || (row.base_tree_sha == null ? null : String(row.base_tree_sha)) !== parentTree
        ) {
          const [realigned] = await sql`
            UPDATE merge_queue_entries
            SET speculative_parent_entry_id = ${parentId}, base_tree_sha = ${parentTree}, updated_at = now()
            WHERE id = ${entryId} AND state = 'preparing'
            RETURNING *
          `;
          return realigned ? mapEntry(realigned as Record<string, unknown>) : null;
        }
      }
      return mapEntry(row as Record<string, unknown>);
    }
    if (st !== 'queued') return null;

    const inflightCount = activeRows.filter(r => {
      const s = String(r.state);
      return s === 'preparing' || s === 'verifying' || s === 'merging';
    }).length;
    if (inflightCount >= config.build_concurrency) return null;

    const parentId = expectedParent ? expectedParent.id : null;
    const parentTree = expectedParent ? expectedParent.verifiedTreeSha : null;
    const [claimed] = await sql`
      UPDATE merge_queue_entries
      SET
        state = 'preparing',
        speculative_parent_entry_id = ${parentId},
        base_tree_sha = ${parentTree},
        attempt = attempt + 1,
        updated_at = now(),
        last_checked_at = now()
      WHERE id = ${entryId} AND state = 'queued'
      RETURNING *
    `;
    if (!claimed) return null;
    await syncQueueRankProjections(sql, repositoryId, baseBranch);
    return mapEntry(claimed as Record<string, unknown>);
  });
}

/**
 * Atomically promotes the #1 head entry from `verifying` (with `checks_passed = TRUE` and detached lineage
 * `speculative_parent_entry_id IS NULL`) into `merging`.
 * Enforces head-of-line FIFO order and at most one `merging` entry per branch.
 */
export async function promoteHeadToMerging(
  store: Pick<Store, 'pg'>,
  entryId: string,
  repositoryId: string,
  baseBranch: string,
): Promise<MergeQueueEntryRow | null> {
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${queueLockKey(repositoryId, baseBranch)}, 0))`;
    const config = await readMergeQueueConfig(store, repositoryId, baseBranch, sql);
    if (!config || !config.enabled || config.paused) return null;

    const [head] = await sql`
      SELECT * FROM merge_queue_entries
      WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
        AND state IN ('queued', 'preparing', 'verifying', 'merging')
      ORDER BY
        CASE WHEN state = 'merging' THEN 0 WHEN state IN ('preparing', 'verifying') THEN 1 ELSE 2 END ASC,
        position ASC,
        created_at ASC
      LIMIT 1
      FOR UPDATE
    `;
    if (!head || String(head.id) !== entryId) return null;
    if (String(head.state) !== 'verifying' || !head.checks_passed) return null;
    // Hard invariant: never promote an entry that still depends on an unmerged speculative parent.
    if (head.speculative_parent_entry_id != null) return null;

    const [promoted] = await sql`
      UPDATE merge_queue_entries
      SET state = 'merging', next_poll_at = '1970-01-01T00:00:00Z'::timestamptz, updated_at = now(), last_checked_at = now()
      WHERE id = ${entryId} AND state = 'verifying' AND speculative_parent_entry_id IS NULL
      RETURNING *
    `;
    if (!promoted) return null;
    await syncQueueRankProjections(sql, repositoryId, baseBranch);
    return mapEntry(promoted as Record<string, unknown>);
  });
}

export interface InvalidatedSpeculativeEntry {
  id: string;
  pr_number: number;
  prev_temp_branch: string | null;
}

/**
 * Atomically resets speculative `preparing` / `verifying` entries back to `queued` (clearing their speculative
 * lineage, temp commit, and `checks_passed`) whenever an upstream entry is evicted/conflicts or `main` advances
 * externally. Returns each reset entry's previous `temp_branch` so the worker can clean up stale refs best-effort.
 */
export async function invalidateSpeculativeEntries(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  baseBranch: string,
  options: {
    afterPosition?: number;
    afterCreatedAt?: string;
    entryIds?: readonly string[];
  } = {},
): Promise<InvalidatedSpeculativeEntry[]> {
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${queueLockKey(repositoryId, baseBranch)}, 0))`;
    const targets = options.entryIds?.length
      ? await sql`
          SELECT id, pr_number, temp_branch FROM merge_queue_entries
          WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
            AND state IN ('preparing', 'verifying')
            AND id = ANY(${options.entryIds as string[]}::text[])
          ORDER BY position ASC, created_at ASC
          FOR UPDATE
        `
      : options.afterPosition !== undefined
        ? await sql`
            SELECT id, pr_number, temp_branch FROM merge_queue_entries
            WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
              AND state IN ('preparing', 'verifying')
              AND (
                position > ${options.afterPosition}
                OR (position = ${options.afterPosition} AND created_at > ${options.afterCreatedAt ?? '1970-01-01T00:00:00Z'}::timestamptz)
              )
            ORDER BY position ASC, created_at ASC
            FOR UPDATE
          `
        : await sql`
            SELECT id, pr_number, temp_branch FROM merge_queue_entries
            WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
              AND state IN ('preparing', 'verifying')
            ORDER BY position ASC, created_at ASC
            FOR UPDATE
          `;
    if (targets.length) {
      const ids = targets.map(r => String(r.id));
      await sql`
        UPDATE merge_queue_entries
        SET
          state = 'queued',
          candidate_base_sha = NULL,
          speculative_parent_entry_id = NULL,
          base_tree_sha = NULL,
          temp_branch = NULL,
          temp_commit_sha = NULL,
          verified_tree_sha = NULL,
          checks_passed = FALSE,
          verification_started_at = NULL,
          next_poll_at = '1970-01-01T00:00:00Z'::timestamptz,
          updated_at = now()
        WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
          AND id = ANY(${ids}::text[])
          AND state IN ('preparing', 'verifying')
      `;
    }
    // Also clear any deferred ancestor-conflict markers on queued entries so they re-evaluate against the new stack.
    if (!options.entryIds?.length) {
      if (options.afterPosition !== undefined) {
        await sql`
          UPDATE merge_queue_entries
          SET speculative_parent_entry_id = NULL, base_tree_sha = NULL, updated_at = now()
          WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
            AND state = 'queued'
            AND speculative_parent_entry_id IS NOT NULL
            AND (
              position > ${options.afterPosition}
              OR (position = ${options.afterPosition} AND created_at > ${options.afterCreatedAt ?? '1970-01-01T00:00:00Z'}::timestamptz)
            )
        `;
      } else {
        await sql`
          UPDATE merge_queue_entries
          SET speculative_parent_entry_id = NULL, base_tree_sha = NULL, updated_at = now()
          WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
            AND state = 'queued'
            AND speculative_parent_entry_id IS NOT NULL
        `;
      }
    }
    if (!targets.length) return [];
    await syncQueueRankProjections(sql, repositoryId, baseBranch);
    return targets.map(r => ({
      id: String(r.id),
      pr_number: Number(r.pr_number),
      prev_temp_branch: r.temp_branch == null ? null : String(r.temp_branch),
    }));
  });
}

/**
 * Atomically settles a merged queue entry and:
 * - On `treeMismatch`: pauses the branch queue inside the SAME PostgreSQL transaction BEFORE any GitHub cleanup.
 * - On clean merge (`!treeMismatch`): promotes the direct speculative child to head (`speculative_parent_entry_id = NULL`)
 *   and advances `candidate_base_sha` across remaining entries in the same speculative chain so already-verified
 *   downstream PRs merge immediately with zero re-runs!
 */
export async function settleMergedQueueEntry(
  store: Pick<Store, 'pg'>,
  entryId: string,
  repositoryId: string,
  baseBranch: string,
  params: {
    mergeCommitSha: string | null;
    treeMismatch: boolean;
    failureCode: string | null;
    failureReason: string | null;
  },
): Promise<MergeQueueEntryRow | null> {
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${queueLockKey(repositoryId, baseBranch)}, 0))`;
    const [current] = await sql`SELECT * FROM merge_queue_entries WHERE id = ${entryId} FOR UPDATE`;
    if (!current) return null;
    const mappedCur = mapEntry(current as Record<string, unknown>);
    if (mappedCur.state === 'merged' || mappedCur.state === 'removed' || mappedCur.state === 'cancelled') {
      return mappedCur;
    }

    const reasonText = params.failureReason ? params.failureReason.slice(0, 1500) : null;
    const [updated] = await sql`
      UPDATE merge_queue_entries
      SET
        state = 'merged',
        merge_commit_sha = ${params.mergeCommitSha},
        failure_code = ${params.treeMismatch ? params.failureCode : null},
        failure_reason = ${params.treeMismatch ? reasonText : null},
        last_checked_at = now(),
        updated_at = now(),
        finished_at = COALESCE(finished_at, now())
      WHERE id = ${entryId}
      RETURNING *
    `;
    const mappedNext = mapEntry(updated as Record<string, unknown>);

    if (params.treeMismatch && reasonText) {
      await sql`
        UPDATE merge_queue_configs
        SET paused = TRUE, paused_reason = ${reasonText.slice(0, 500)}, paused_at = now(), updated_by = 'system', updated_at = now()
        WHERE repository_id = ${repositoryId} AND base_branch = ${baseBranch}
      `;
    } else if (!params.treeMismatch && params.mergeCommitSha && /^[a-f0-9]{40}$/i.test(params.mergeCommitSha)) {
      const mergedSha = params.mergeCommitSha.toLowerCase();
      // Detach direct speculative child so it becomes the new head anchored on the real merged commit.
      await sql`
        UPDATE merge_queue_entries
        SET
          speculative_parent_entry_id = NULL,
          candidate_base_sha = ${mergedSha},
          next_poll_at = '1970-01-01T00:00:00Z'::timestamptz,
          updated_at = now()
        WHERE repository_id = ${repositoryId}
          AND base_branch = ${baseBranch}
          AND speculative_parent_entry_id = ${entryId}
          AND state IN ('preparing', 'verifying')
      `;
      // Advance `candidate_base_sha` on all remaining speculative entries sharing the same chain root base.
      if (mappedCur.candidate_base_sha) {
        await sql`
          UPDATE merge_queue_entries
          SET candidate_base_sha = ${mergedSha}, updated_at = now()
          WHERE repository_id = ${repositoryId}
            AND base_branch = ${baseBranch}
            AND id <> ${entryId}
            AND candidate_base_sha = ${mappedCur.candidate_base_sha}
            AND state IN ('preparing', 'verifying')
        `;
      }
    }

    await upsertPrMergeQueueState(sql, {
      repositoryId,
      prNumber: mappedNext.pr_number,
      source: 'launchpad',
      state: 'merged',
      baseBranch,
      position: null,
      lockedHeadSha: mappedNext.locked_head_sha,
      tempBranch: mappedNext.temp_branch,
      reason: mappedNext.failure_reason,
    });
    await syncQueueRankProjections(sql, repositoryId, baseBranch);
    return mappedNext;
  });
}

export interface QueueEntryMutationGuard {
  expectedState?: MergeQueueEntryState;
  expectedAttempt?: number;
  expectedTempBranch?: string | null;
  expectedTempCommitSha?: string | null;
  requireParentActiveId?: string | null;
  requireParentTempCommitSha?: string | null;
  requireParentTreeSha?: string | null;
}

async function matchesMutationGuard(
  sql: Queryable,
  repositoryId: string,
  baseBranch: string,
  current: MergeQueueEntryRow,
  guard: QueueEntryMutationGuard,
): Promise<boolean> {
  if (guard.expectedState !== undefined && current.state !== guard.expectedState) return false;
  if (guard.expectedAttempt !== undefined && current.attempt !== guard.expectedAttempt) return false;
  if (guard.expectedTempBranch !== undefined && current.temp_branch !== guard.expectedTempBranch) return false;
  if (guard.expectedTempCommitSha !== undefined && current.temp_commit_sha !== guard.expectedTempCommitSha) return false;
  if (guard.requireParentActiveId !== undefined) {
    if (guard.requireParentActiveId === null) {
      if (current.speculative_parent_entry_id !== null) return false;
    } else {
      if (current.speculative_parent_entry_id !== guard.requireParentActiveId) return false;
      const [parent] = await sql`
        SELECT state, temp_commit_sha, verified_tree_sha FROM merge_queue_entries
        WHERE repository_id = ${repositoryId}
          AND base_branch = ${baseBranch}
          AND id = ${guard.requireParentActiveId}
        LIMIT 1
      `;
      if (!parent) return false;
      const parentState = String(parent.state);
      if (parentState !== 'verifying' && parentState !== 'merging') return false;
      if (guard.requireParentTempCommitSha) {
        const parentCommit = parent.temp_commit_sha == null ? null : String(parent.temp_commit_sha);
        if (parentCommit !== guard.requireParentTempCommitSha) return false;
      }
      if (guard.requireParentTreeSha) {
        const parentTree = parent.verified_tree_sha == null ? null : String(parent.verified_tree_sha);
        if (parentTree !== guard.requireParentTreeSha) return false;
      }
    }
  }
  return true;
}

export async function updateQueueEntry(
  store: Pick<Store, 'pg'>,
  entryId: string,
  repositoryId: string,
  baseBranch: string,
  patch: {
    state?: MergeQueueEntryState;
    candidateBaseSha?: string | null;
    speculativeParentEntryId?: string | null;
    baseTreeSha?: string | null;
    tempBranch?: string | null;
    tempCommitSha?: string | null;
    verifiedTreeSha?: string | null;
    checksPassed?: boolean;
    mergeCommitSha?: string | null;
    verificationStartedAt?: string | null;
    nextPollAt?: string;
    incrementAttempt?: boolean;
    failureCode?: string | null;
    failureReason?: string | null;
    finished?: boolean;
    guard?: QueueEntryMutationGuard;
  },
): Promise<MergeQueueEntryRow | null> {
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${queueLockKey(repositoryId, baseBranch)}, 0))`;
    const [current] = await sql`
      SELECT * FROM merge_queue_entries WHERE id = ${entryId} FOR UPDATE
    `;
    if (!current) return null;
    const mappedCur = mapEntry(current as Record<string, unknown>);
    // Terminal rows are immutable so an external cancel/remove never gets overwritten by a slow poll.
    if (mappedCur.state === 'merged' || mappedCur.state === 'removed' || mappedCur.state === 'cancelled') {
      return patch.guard ? null : mappedCur;
    }
    if (patch.guard && !(await matchesMutationGuard(sql, repositoryId, baseBranch, mappedCur, patch.guard))) {
      return null;
    }

    const nextState = patch.state ?? mappedCur.state;
    const nextBaseSha = patch.candidateBaseSha !== undefined ? patch.candidateBaseSha : mappedCur.candidate_base_sha;
    const nextParentId = patch.speculativeParentEntryId !== undefined ? patch.speculativeParentEntryId : mappedCur.speculative_parent_entry_id;
    const nextBaseTreeSha = patch.baseTreeSha !== undefined ? patch.baseTreeSha : mappedCur.base_tree_sha;
    const nextTempBranch = patch.tempBranch !== undefined ? patch.tempBranch : mappedCur.temp_branch;
    const nextTempCommitSha = patch.tempCommitSha !== undefined ? patch.tempCommitSha : mappedCur.temp_commit_sha;
    const nextTreeSha = patch.verifiedTreeSha !== undefined ? patch.verifiedTreeSha : mappedCur.verified_tree_sha;
    const nextChecksPassed = patch.checksPassed !== undefined ? patch.checksPassed : mappedCur.checks_passed;
    const nextMergeCommitSha = patch.mergeCommitSha !== undefined ? patch.mergeCommitSha : mappedCur.merge_commit_sha;
    const nextVerifyStart = patch.verificationStartedAt !== undefined ? patch.verificationStartedAt : mappedCur.verification_started_at;
    const nextPollAt = patch.nextPollAt ?? mappedCur.next_poll_at;
    const nextAttempt = patch.incrementAttempt ? mappedCur.attempt + 1 : mappedCur.attempt;
    const nextFailureCode = patch.failureCode !== undefined ? patch.failureCode : mappedCur.failure_code;
    const nextFailureReason = patch.failureReason !== undefined
      ? (patch.failureReason ? patch.failureReason.slice(0, 1500) : null)
      : mappedCur.failure_reason;
    const isTerminal = patch.finished || nextState === 'merged' || nextState === 'removed' || nextState === 'cancelled';

    const [updated] = await sql`
      UPDATE merge_queue_entries
      SET
        state = ${nextState},
        candidate_base_sha = ${nextBaseSha},
        speculative_parent_entry_id = ${nextParentId},
        base_tree_sha = ${nextBaseTreeSha},
        temp_branch = ${nextTempBranch},
        temp_commit_sha = ${nextTempCommitSha},
        verified_tree_sha = ${nextTreeSha},
        checks_passed = ${nextChecksPassed},
        merge_commit_sha = ${nextMergeCommitSha},
        verification_started_at = ${nextVerifyStart ? sql`${nextVerifyStart}::timestamptz` : null},
        last_checked_at = now(),
        next_poll_at = ${nextPollAt}::timestamptz,
        attempt = ${nextAttempt},
        failure_code = ${nextFailureCode},
        failure_reason = ${nextFailureReason},
        updated_at = now(),
        finished_at = ${isTerminal ? sql`COALESCE(finished_at, now())` : null}
      WHERE id = ${entryId}
      RETURNING *
    `;
    const mappedNext = mapEntry(updated as Record<string, unknown>);
    if (isTerminal) {
      await upsertPrMergeQueueState(sql, {
        repositoryId,
        prNumber: mappedNext.pr_number,
        source: 'launchpad',
        state: nextState as PrMergeQueueStateValue,
        baseBranch,
        position: null,
        lockedHeadSha: mappedNext.locked_head_sha,
        tempBranch: mappedNext.temp_branch,
        reason: mappedNext.failure_reason,
      });
    }
    await syncQueueRankProjections(sql, repositoryId, baseBranch);
    return mappedNext;
  });
}

/**
 * Removes or cancels an active queue entry (either by entryId or by prNumber), returning the updated row
 * so the caller can clean up any associated `launchpad-queue/*` branch and wake the next entry.
 * Entries currently in `merging` are protected against concurrent cancel/remove so `PUT /merge` cannot race
 * with an already-cancelled DB row (`allowMerging` defaults to false).
 */
export async function removeActiveQueueEntry(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  selector: { entryId?: string; prNumber?: number },
  outcome: 'removed' | 'cancelled',
  failureCode: string,
  failureReason: string,
  options: { allowMerging?: boolean; guard?: QueueEntryMutationGuard } = {},
): Promise<MergeQueueEntryRow | null> {
  const initial = selector.entryId
    ? await readQueueEntryById(store, repositoryId, selector.entryId)
    : selector.prNumber
      ? await readActiveEntryForPr(store, repositoryId, selector.prNumber)
      : null;
  if (!initial) return null;
  if (initial.state === 'merged' || initial.state === 'removed' || initial.state === 'cancelled') {
    return null;
  }
  if (initial.state === 'merging' && !options.allowMerging) {
    return null;
  }
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${queueLockKey(repositoryId, initial.base_branch)}, 0))`;
    const [current] = await sql`
      SELECT * FROM merge_queue_entries
      WHERE repository_id = ${repositoryId} AND id = ${initial.id}
      FOR UPDATE
    `;
    if (!current) return null;
    const mappedCur = mapEntry(current as Record<string, unknown>);
    if (mappedCur.state === 'merged' || mappedCur.state === 'removed' || mappedCur.state === 'cancelled') {
      return null;
    }
    if (mappedCur.state === 'merging' && !options.allowMerging) {
      return null;
    }
    if (options.guard && !(await matchesMutationGuard(sql, repositoryId, mappedCur.base_branch, mappedCur, options.guard))) {
      return null;
    }
    const reasonText = failureReason ? failureReason.slice(0, 1500) : null;
    const [updated] = await sql`
      UPDATE merge_queue_entries
      SET
        state = ${outcome},
        failure_code = ${failureCode},
        failure_reason = ${reasonText},
        last_checked_at = now(),
        updated_at = now(),
        finished_at = COALESCE(finished_at, now())
      WHERE id = ${initial.id}
      RETURNING *
    `;
    const mappedNext = mapEntry(updated as Record<string, unknown>);
    await upsertPrMergeQueueState(sql, {
      repositoryId,
      prNumber: mappedNext.pr_number,
      source: 'launchpad',
      state: outcome,
      baseBranch: mappedNext.base_branch,
      position: null,
      lockedHeadSha: mappedNext.locked_head_sha,
      tempBranch: mappedNext.temp_branch,
      reason: mappedNext.failure_reason,
    });
    await syncQueueRankProjections(sql, repositoryId, mappedNext.base_branch);
    return mappedNext;
  });
}

/** Cancels all non-merging active entries (`queued` / `preparing` / `verifying`) when a branch queue is disabled. */
export async function cancelNonMergingBranchEntries(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  baseBranch: string,
  failureCode: string,
  failureReason: string,
): Promise<MergeQueueEntryRow[]> {
  const { active } = await listQueueEntries(store, repositoryId, baseBranch);
  const cancelled: MergeQueueEntryRow[] = [];
  for (const entry of active) {
    if (entry.state === 'merging') continue;
    const updated = await removeActiveQueueEntry(
      store,
      repositoryId,
      { entryId: entry.id },
      'cancelled',
      failureCode,
      failureReason,
    );
    if (updated) cancelled.push(updated);
  }
  return cancelled;
}

/** Lists all active `temp_branch` names currently owned by in-flight entries of a repository. */
export async function listActiveTempBranches(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
): Promise<Set<string>> {
  const rows = await store.pg.sql`
    SELECT temp_branch FROM merge_queue_entries
    WHERE repository_id = ${repositoryId}
      AND temp_branch IS NOT NULL
      AND state IN ('queued', 'preparing', 'verifying', 'merging')
  `;
  return new Set(rows.map(r => String(r.temp_branch)));
}
