import type { Queryable } from '../db/database.js';
import type { Store } from '../storage/database.js';

/** Minimum interval between routine in-place GitHub progress card edits. */
export const PROGRESS_CARD_MIN_INTERVAL_MS = 60_000;

/** Single source of truth for progress settlement max retry failures; exhausted rows (`failures >= 12`) are never re-armed. */
export const MAX_PROGRESS_FAILURES = 12;
const HEX40 = /^[0-9a-f]{40}$/i;

function normalizeSha(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim().toLowerCase();
  return HEX40.test(clean) ? clean : null;
}

function collectPositiveInts(values: unknown[]): number[] {
  const out = new Set<number>();
  for (const value of values) {
    const n = Number(value);
    if (Number.isSafeInteger(n) && n >= 1) out.add(n);
  }
  return [...out];
}

/**
 * Re-arms any handed-off GitHub PR progress card(s) for `prNumbers` so the background sweep refreshes
 * their canonical 5-stage Delivery Mainline section under the existing `PROGRESS_CARD_MIN_INTERVAL_MS`
 * throttle and `pr_card_sha` deduplication. Runs in a single indexed SQL statement and touches 0 rows
 * when the PR has no handed-off card.
 */
export async function schedulePrProgressCardRefreshSql(
  sql: Queryable,
  repositoryId: string,
  prNumbers: number | readonly number[],
  options: { now?: number; immediate?: boolean; headSha?: string | null } = {},
): Promise<number> {
  if (!repositoryId) return 0;
  const nums = collectPositiveInts(Array.isArray(prNumbers) ? [...prNumbers] : [prNumbers]);
  const sha = normalizeSha(options.headSha);
  if (!nums.length && !sha) return 0;

  const nowMs = options.now ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const immediate = options.immediate === true;

  if (nums.length && sha) {
    const rows = await sql`UPDATE issue_development_progress
      SET pending = 1,
          final = 0,
          refresh_seq = refresh_seq + 1,
          next_at = CASE
            WHEN ${immediate} AND failures = 0 THEN 0
            ELSE GREATEST(
              coalesce(next_at, 0),
              CASE
                WHEN NOT ${immediate} AND coalesce(card_written_at, 0) > 0 AND card_written_at + ${PROGRESS_CARD_MIN_INTERVAL_MS} > ${nowMs}
                  THEN card_written_at + ${PROGRESS_CARD_MIN_INTERVAL_MS}
                ELSE 0
              END
            )
          END,
          updated_at = ${nowIso}
      WHERE repository_id = ${repositoryId}
        AND failures < ${MAX_PROGRESS_FAILURES}
        AND handoff_pr IS NOT NULL
        AND (
          handoff_pr = ANY(${nums}::integer[])
          OR handoff_pr IN (
            SELECT number FROM bot_pr_states WHERE repository_id = ${repositoryId} AND lower(coalesce(head_sha, '')) = ${sha}
            UNION
            SELECT pr_number FROM pr_lifecycle_metrics WHERE repository_id = ${repositoryId} AND lower(coalesce(head_sha, '')) = ${sha}
            UNION
            SELECT number FROM bot_pull_requests WHERE repository_id = ${repositoryId} AND lower(coalesce(sha, '')) = ${sha}
          )
        )
      RETURNING task_id`;
    return rows.length;
  }

  if (nums.length) {
    const rows = await sql`UPDATE issue_development_progress
      SET pending = 1,
          final = 0,
          refresh_seq = refresh_seq + 1,
          next_at = CASE
            WHEN ${immediate} AND failures = 0 THEN 0
            ELSE GREATEST(
              coalesce(next_at, 0),
              CASE
                WHEN NOT ${immediate} AND coalesce(card_written_at, 0) > 0 AND card_written_at + ${PROGRESS_CARD_MIN_INTERVAL_MS} > ${nowMs}
                  THEN card_written_at + ${PROGRESS_CARD_MIN_INTERVAL_MS}
                ELSE 0
              END
            )
          END,
          updated_at = ${nowIso}
      WHERE repository_id = ${repositoryId}
        AND failures < ${MAX_PROGRESS_FAILURES}
        AND handoff_pr = ANY(${nums}::integer[])
      RETURNING task_id`;
    return rows.length;
  }

  const rows = await sql`UPDATE issue_development_progress
    SET pending = 1,
        final = 0,
        refresh_seq = refresh_seq + 1,
        next_at = CASE
          WHEN ${immediate} AND failures = 0 THEN 0
          ELSE GREATEST(
            coalesce(next_at, 0),
            CASE
              WHEN NOT ${immediate} AND coalesce(card_written_at, 0) > 0 AND card_written_at + ${PROGRESS_CARD_MIN_INTERVAL_MS} > ${nowMs}
                THEN card_written_at + ${PROGRESS_CARD_MIN_INTERVAL_MS}
              ELSE 0
            END
          )
        END,
        updated_at = ${nowIso}
    WHERE repository_id = ${repositoryId}
      AND failures < ${MAX_PROGRESS_FAILURES}
      AND handoff_pr IN (
        SELECT number FROM bot_pr_states WHERE repository_id = ${repositoryId} AND lower(coalesce(head_sha, '')) = ${sha!}
        UNION
        SELECT pr_number FROM pr_lifecycle_metrics WHERE repository_id = ${repositoryId} AND lower(coalesce(head_sha, '')) = ${sha!}
        UNION
        SELECT number FROM bot_pull_requests WHERE repository_id = ${repositoryId} AND lower(coalesce(sha, '')) = ${sha!}
      )
    RETURNING task_id`;
  return rows.length;
}

export async function schedulePrProgressCardRefresh(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  prNumbers: number | readonly number[],
  options: { now?: number; immediate?: boolean; headSha?: string | null; sql?: Queryable } = {},
): Promise<number> {
  return schedulePrProgressCardRefreshSql(options.sql ?? store.pg.sql, repositoryId, prNumbers, options);
}

/**
 * Resolves affected PR number(s) / commit SHA from a GitHub webhook payload and schedules a throttled
 * refresh for any handed-off PR progress card(s). Terminal `pull_request` closed/merged events schedule
 * immediately (`immediate: true`) so merged/closed PRs never stay stale waiting for the 60 s throttle.
 */
export async function schedulePrProgressCardRefreshForWebhook(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  event: string,
  payload: Record<string, any> | null | undefined,
  options: { now?: number; sql?: Queryable } = {},
): Promise<number> {
  if (!repositoryId || !payload || typeof payload !== 'object') return 0;
  const prNums: number[] = [];
  let headSha: string | null = null;
  let immediate = false;

  const pushPr = (n: unknown) => {
    const parsed = Number(n);
    if (Number.isSafeInteger(parsed) && parsed >= 1) prNums.push(parsed);
  };
  const pushPrList = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const item of list) pushPr((item as any)?.number);
  };

  if (event === 'pull_request') {
    pushPr(payload.pull_request?.number ?? payload.number);
    headSha = normalizeSha(payload.pull_request?.head?.sha);
    const action = String(payload.action || '');
    if (action === 'closed' || action === 'reopened') immediate = true;
  } else if (event === 'pull_request_review') {
    pushPr(payload.pull_request?.number);
    headSha = normalizeSha(payload.pull_request?.head?.sha);
  } else if (event === 'check_run') {
    pushPrList(payload.check_run?.pull_requests);
    headSha = normalizeSha(payload.check_run?.head_sha);
  } else if (event === 'check_suite') {
    pushPrList(payload.check_suite?.pull_requests);
    headSha = normalizeSha(payload.check_suite?.head_sha);
  } else if (event === 'workflow_run') {
    pushPrList(payload.workflow_run?.pull_requests);
    headSha = normalizeSha(payload.workflow_run?.head_sha);
  } else if (event === 'status') {
    headSha = normalizeSha(payload.sha ?? payload.commit?.sha);
  } else if (event === 'merge_group') {
    headSha = normalizeSha(payload.merge_group?.head_sha);
  } else {
    return 0;
  }

  if (!prNums.length && !headSha) return 0;
  return schedulePrProgressCardRefreshSql(options.sql ?? store.pg.sql, repositoryId, prNums, {
    now: options.now,
    immediate,
    headSha,
  });
}

/**
 * Records the freshly written `pr_card_sha` & `card_written_at` for progress card section(s) that were
 * already embedded inside a review summary comment write, avoiding a redundant follow-up PATCH.
 */
export async function recordEmbeddedPrProgressCards(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  prNumber: number,
  digests: ReadonlyArray<{ taskId: string; digest: string }>,
  nowMs = Date.now(),
): Promise<void> {
  if (!repositoryId || !Number.isSafeInteger(prNumber) || prNumber < 1 || !digests.length) return;
  const nowIso = new Date(nowMs).toISOString();
  for (const item of digests) {
    if (!item.taskId || !item.digest) continue;
    await store.pg.sql`UPDATE issue_development_progress
      SET pr_card_sha = ${item.digest},
          card_written_at = ${nowMs},
          updated_at = ${nowIso}
      WHERE task_id = ${item.taskId}
        AND repository_id = ${repositoryId}
        AND handoff_pr = ${prNumber}`;
  }
}
