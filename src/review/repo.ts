import { interruptRoleAssignments } from '../roles/repo/runtime.js';
import { randomId } from '../core/security.js';
import { closeObjectDispatches } from '../dispatch/repo.js';
import { oldRows } from '../tasks/repo/shape.js';
import { updateTasks } from '../tasks/repo/tasks.js';
import type { Queryable } from '../db/database.js';
import type { Store, Row } from '../storage/database.js';

export async function reviewObject(store: Store, repository: string, kind: string, number: number) {
  const [row] = await store.pg.sql`SELECT closed_at,observed_at FROM review_objects WHERE repository_id=${repository} AND kind=${kind} AND object_number=${number}`;
  return row;
}

/** Retains the time of the first close, until an at least equally recent observation confirms the object is open. */
export async function saveReviewObject(store: Store, repository: string, kind: string, number: number, closed: boolean, observedAt = Date.now()) {
  const rows = await store.pg.sql`INSERT INTO review_objects (repository_id,kind,object_number,closed_at,observed_at)
    VALUES (${repository},${kind},${number},${closed ? observedAt : null},${observedAt})
    ON CONFLICT (repository_id,kind,object_number) DO UPDATE SET
      closed_at=CASE WHEN excluded.closed_at IS NULL THEN NULL ELSE coalesce(review_objects.closed_at,excluded.closed_at) END,
      observed_at=excluded.observed_at
    WHERE review_objects.observed_at<=excluded.observed_at RETURNING object_number`;
  return rows.length > 0;
}

export async function indexedReviewSummary(store: Store, repository: string, number: number): Promise<string | null> {
  const [row] = await store.pg.sql`SELECT comment_id FROM review_summaries WHERE repository_id=${repository} AND object_number=${number}`;
  return row ? String(row.comment_id) : null;
}

// updatedAt is the publication's own clock, which review pacing reads back as the last publish time.
export async function saveReviewSummary(store: Store, repository: string, number: number, comment: string, expected: string | null, updatedAt = new Date().toISOString()): Promise<void> {
  await store.pg.sql`INSERT INTO review_summaries (repository_id,object_number,comment_id,updated_at)
    VALUES (${repository},${number},${comment},${updatedAt})
    ON CONFLICT (repository_id,object_number) DO UPDATE SET comment_id=excluded.comment_id,updated_at=excluded.updated_at
    WHERE review_summaries.comment_id=${expected}`;
}

export const lockBotPr = async (sql: Queryable, repository: string, number: number) => {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'bot-pr:' + repository + ':' + number},0))`;
};

export async function ownedBotPr(store: Store, repository: string, number: number): Promise<Row | undefined> {
  return (await store.pg.sql<Row[]>`SELECT * FROM bot_pull_requests WHERE repository_id=${repository} AND number=${number}`)[0];
}

export async function botBranchOwner(store: Store, repository: string, branch: string): Promise<string | undefined> {
  const [row] = await store.pg.sql`SELECT task_id FROM bot_branches WHERE repository_id=${repository} AND branch=${branch}`;
  return row?.task_id;
}

export async function saveBotBranch(store: Store, repository: string, branch: string, task: string, replace = false): Promise<void> {
  const sql = store.pg.sql;
  await sql`INSERT INTO bot_branches (repository_id,branch,task_id) VALUES (${repository},${branch},${task})
    ON CONFLICT (repository_id,branch) ${replace ? sql`DO UPDATE SET task_id=excluded.task_id` : sql`DO NOTHING`}`;
}

export async function removeBotBranch(store: Store, repository: string, branch: string): Promise<void> {
  await store.pg.sql`DELETE FROM bot_branches WHERE repository_id=${repository} AND branch=${branch}`;
  await store.pg.sql`DELETE FROM bot_branch_qa_passes WHERE repository_id=${repository} AND branch=${branch}`;
}

export interface BotBranchQaPass {
  repository_id: string;
  branch: string;
  head_sha: string;
  task_id: string;
  qa_outcome: 'pass' | 'pass_with_issues';
  verified_at: string;
}

export async function saveBotBranchQaPass(
  store: Store,
  pass: { repository_id: string; branch: string; head_sha: string; task_id: string; qa_outcome: 'pass' | 'pass_with_issues' },
): Promise<void> {
  const headSha = pass.head_sha.trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(headSha) || !pass.branch) return;
  await store.pg.sql`INSERT INTO bot_branch_qa_passes (repository_id, branch, head_sha, task_id, qa_outcome, verified_at)
    VALUES (${pass.repository_id}, ${pass.branch}, ${headSha}, ${pass.task_id}, ${pass.qa_outcome}, now())
    ON CONFLICT (repository_id, branch, head_sha) DO UPDATE
      SET task_id = excluded.task_id,
          qa_outcome = excluded.qa_outcome,
          verified_at = now()`;
}

export async function readBotBranchQaPass(
  store: Store,
  repository: string,
  branch: string,
  headSha: string,
): Promise<BotBranchQaPass | undefined> {
  const sha = headSha.trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(sha) || !branch) return undefined;
  const [row] = await store.pg.sql<Row[]>`SELECT repository_id, branch, head_sha, task_id, qa_outcome, verified_at
    FROM bot_branch_qa_passes
    WHERE repository_id=${repository} AND branch=${branch} AND head_sha=${sha}`;
  if (!row) return undefined;
  return {
    repository_id: String(row.repository_id),
    branch: String(row.branch),
    head_sha: String(row.head_sha),
    task_id: String(row.task_id ?? ''),
    qa_outcome: String(row.qa_outcome) === 'pass_with_issues' ? 'pass_with_issues' : 'pass',
    verified_at: row.verified_at instanceof Date ? row.verified_at.toISOString() : String(row.verified_at ?? ''),
  };
}

export async function removeBotBranchQaPass(
  store: Store,
  repository: string,
  branch: string,
  headSha?: string,
): Promise<void> {
  if (headSha) {
    const sha = headSha.trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(sha)) return;
    await store.pg.sql`DELETE FROM bot_branch_qa_passes WHERE repository_id=${repository} AND branch=${branch} AND head_sha=${sha}`;
    return;
  }
  await store.pg.sql`DELETE FROM bot_branch_qa_passes WHERE repository_id=${repository} AND branch=${branch}`;
}

interface BotPrRegistration {
  repository_id: string;
  number: number;
  pr_id: string;
  author_id: string;
  head_repository_id: string;
  branch: string;
  sha: string;
  source_task_id: string;
}

export async function registerBotPr(store: Store, pr: BotPrRegistration): Promise<void> {
  await store.pg.transaction(async sql => {
    await lockBotPr(sql, pr.repository_id, pr.number);
    const rows = await sql`INSERT INTO bot_pull_requests ${sql({ ...pr })} ON CONFLICT (repository_id,number) DO UPDATE
      SET source_task_id=excluded.source_task_id
      WHERE bot_pull_requests.source_task_id='' AND excluded.source_task_id<>'' AND bot_pull_requests.pr_id=excluded.pr_id
      RETURNING sha`;
    if (!rows.length) return;
    if (rows[0]!.sha) await sql`INSERT INTO bot_pr_revision_heads (repository_id,number,sha)
      VALUES (${pr.repository_id},${pr.number},${String(rows[0]!.sha).toLowerCase()}) ON CONFLICT DO NOTHING`;
  });
}

/** Records a confirmed publication's head. A later retry cannot count the same SHA again. */
export async function recordBotPrHead(store: Store, repository: string, number: number, sha: string, requested: boolean): Promise<void> {
  await store.pg.transaction(async sql => {
    await lockBotPr(sql, repository, number);
    const [owned] = await sql`SELECT p.sha,s.state FROM bot_pull_requests p
      LEFT JOIN bot_pr_states s ON s.repository_id=p.repository_id AND s.number=p.number
      WHERE p.repository_id=${repository} AND p.number=${number} FOR UPDATE OF p`;
    if (!owned || owned.state === 'closed') return;
    const head = sha.toLowerCase();
    const rows = await sql`INSERT INTO bot_pr_revision_heads (repository_id,number,sha)
      VALUES (${repository},${number},${head}) ON CONFLICT DO NOTHING RETURNING sha`;
    if (!rows.length) return;
    await sql`UPDATE bot_pull_requests SET sha=${head},revisions=revisions+${!requested && owned.sha!==head ? 1 : 0}
      WHERE repository_id=${repository} AND number=${number}`;
    const at = new Date().toISOString();
    await sql`UPDATE bot_pr_states SET head_sha=${head},updated_at=${at},head_updated_at=${at},
      observation_version=observation_version+1,conflict_suppressed_head_sha=NULL,conflict_suppressed_env=NULL,
      conflict_suppressed_at=NULL,conflict_suppressed_reason=NULL
      WHERE repository_id=${repository} AND number=${number} AND lower(state)<>'closed' AND head_sha IS DISTINCT FROM ${head}`;

  });
}

type RecordedRequests = { repositoryId: string; number: number; taskId: string; at: string; requests: any[]; updateDate: boolean };

export async function recordBotPrRequests(store: Store, action: RecordedRequests): Promise<void> {
  const { repositoryId, number, taskId, at, requests, updateDate } = action;
  if (!Number.isSafeInteger(number) || number < 1) return;
  const sql = store.pg.sql;
  for (const request of requests) {
    await sql`INSERT INTO bot_pr_requests (repository_id,number,source_type,source_id,author,author_id,author_type,url,state,task_id,created_at)
      VALUES (${repositoryId},${number},${request.type},${request.id},${request.author},${request.author_id},
        ${request.author_type},${request.url},'done',${taskId},${at})
      ON CONFLICT (repository_id,number,source_type,source_id) DO UPDATE SET state='done',task_id=excluded.task_id
        ${updateDate ? sql`,created_at=excluded.created_at` : sql``}
      WHERE bot_pr_requests.created_at<=excluded.created_at`;
  }
}

/** Shares the existing dispatcher gate: take it before event, projection and task rows. */
export async function lockReviewDispatch(sql: Queryable, repository: string, type: 'issue' | 'pr', number: number): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`dispatch:object:${repository}:${type}:${number}`},0))`;
}

interface ClosedReviewWork {
  repository: string;
  type: 'issue' | 'pr';
  number: number;
  sourceTaskId?: string;
  exceptTask?: string;
  exceptEvent?: string;
  errorCode: string;
  reason: string;
}

export async function cancelClosedReviewWork(store: Store, work: ClosedReviewWork): Promise<string[]> {
  const {repository, type, number, sourceTaskId, exceptTask, exceptEvent, errorCode, reason} = work;
  const sql = store.pg.sql, now = new Date().toISOString();
  await closeObjectDispatches(store, repository, type, number, reason, exceptEvent);
  const tasks = await updateTasks(store, where => where`repository_id=${repository}
    AND status NOT IN ('succeeded','pr_opened','completed','cancelled','superseded')
    AND ((object_number=${number} AND (kind LIKE ${'%.' + type} OR (kind='task.request' AND target_type=${type})))
      ${sourceTaskId ? where`OR id=${sourceTaskId}` : where``}) ${exceptTask ? where`AND id<>${exceptTask}` : where``}`,
  { status: 'cancelled', claim_token: null, error_code: errorCode, retry_cycle_started_at: null, retry_error_code: null, retry_count: 0, updated_at: now });
  const ids = tasks.map(task => String(task.id));
  if (!ids.length) return ids;
  await sql`DELETE FROM task_claims WHERE task_id=ANY(${ids})`;
  await sql`UPDATE task_runs SET status='interrupted',ended_at=${now},stop_reason=${errorCode}
    WHERE task_id=ANY(${ids}) AND status='running'`;
  await interruptRoleAssignments(store,ids);
  return ids;
}

export async function botPrState(store: Store, repository: string, number: number): Promise<Row | undefined> {
  return (await store.pg.sql<Row[]>`SELECT * FROM bot_pr_states WHERE repository_id=${repository} AND number=${number}`)[0];
}

const workerFields = {
  reconcile: { token: 'reconcile_token', until: 'reconcile_lease_until' },
  branch_cleanup: { token: 'branch_cleanup_token', until: 'branch_cleanup_lease_until' },
};
type BotPrWork = keyof typeof workerFields;
export interface BotPrClaim {
  kind: BotPrWork;
  repository: string;
  number: number;
  token: string;
  version: number;
}
const botPrLeaseMs = 5 * 60_000;
const databaseClock = (sql: Queryable) => sql`(extract(epoch FROM clock_timestamp())*1000)::bigint`;

export async function claimBotPrWork(store: Store, kind: BotPrWork, repository: string, number: number, version?: number): Promise<BotPrClaim | undefined> {
  return store.pg.transaction(async sql => {
    await lockBotPr(sql, repository, number);
    if (kind === 'reconcile') {
      await sql`INSERT INTO bot_pr_states (repository_id,number,head_sha,updated_at)
        SELECT repository_id,number,sha,${new Date().toISOString()} FROM bot_pull_requests
        WHERE repository_id=${repository} AND number=${number} ON CONFLICT DO NOTHING`;
    }
    const {token: tokenColumn, until} = workerFields[kind], token = randomId(), now = databaseClock(sql);
    const [row] = await sql`UPDATE bot_pr_states SET ${sql(tokenColumn)}=${token},${sql(until)}=${now}+${botPrLeaseMs}
      WHERE repository_id=${repository} AND number=${number} AND coalesce(${sql(until)},0)<=${now}
        ${version === undefined ? sql`` : sql`AND observation_version=${version}`}
        ${kind === 'reconcile' ? sql`AND state='open'` : sql`AND lower(state)='closed'`}
      RETURNING observation_version`;
    if (!row) return;
    return { kind, repository, number, token, version: Number(row.observation_version) };
  });
}

function claimedBotPr(sql: Queryable, claim?: BotPrClaim) {
  if (!claim) return sql``;
  const {token, until} = workerFields[claim.kind];
  return sql`AND ${sql(token)}=${claim.token} AND ${sql(until)}>${databaseClock(sql)} AND observation_version=${claim.version}`;
}

export async function renewBotPrClaim(store: Store, claim: BotPrClaim): Promise<boolean> {
  const sql = store.pg.sql, {until} = workerFields[claim.kind];
  const rows = await sql`UPDATE bot_pr_states SET ${sql(until)}=${databaseClock(sql)}+${botPrLeaseMs}
    WHERE repository_id=${claim.repository} AND number=${claim.number} ${claimedBotPr(sql, claim)} RETURNING number`;
  return rows.length > 0;
}

export async function releaseBotPrClaim(store: Store, claim: BotPrClaim): Promise<void> {
  const sql = store.pg.sql, {token, until} = workerFields[claim.kind];
  await sql`UPDATE bot_pr_states SET ${sql(token)}=NULL,${sql(until)}=NULL
    WHERE repository_id=${claim.repository} AND number=${claim.number} AND ${sql(token)}=${claim.token}`;
}

export async function changeBotPrState(store: Store, repository: string, number: number, fields: Record<string, unknown>, claim?: BotPrClaim): Promise<boolean> {
  const sql = store.pg.sql;
  const rows = await sql`UPDATE bot_pr_states SET ${sql(fields as never)}
    WHERE repository_id=${repository} AND number=${number} ${claimedBotPr(sql, claim)} RETURNING number`;
  return rows.length > 0;
}


// How often the bot's pull request was revised for requests so far, and how often for this author's (#1104, #1331):
// counts distinct (task_id, round) pairs so continuous multi-round PR tasks count each revision round accurately
// without double-counting comments merged into the same round.
export async function revisionFacts(store: Store, repositoryId: string, number: number, author: unknown) {
  const sql = store.pg.sql;
  const requests = await sql`SELECT task_id,created_at,author_id FROM bot_pr_requests
    WHERE repository_id=${repositoryId} AND number=${number} AND state='done'`;
  const ids = [...new Set(requests.map(r => String(r.task_id || '')).filter(Boolean))];
  const rounds = new Map<string, { round: number; at: string }[]>();
  if (ids.length) {
    const continuations = oldRows(await sql`SELECT task_id,task_history_field(data,'round') AS round,created_at
      FROM task_history WHERE task_id=ANY(${ids}) AND run_id IS NULL AND type='task_continued' ORDER BY id`);
    for (const c of continuations) {
      const task = String(c.task_id);
      if (!rounds.has(task)) rounds.set(task, []);
      rounds.get(task)!.push({ round: Number(c.round) || 2, at: String(c.created_at || '') });
    }
  }
  const all = new Set<string>(), byAuthor = new Set<string>();
  for (const request of requests) {
    const task = String(request.task_id || '');
    let round = 1;
    for (const c of rounds.get(task) ?? []) if (c.at <= String(request.created_at || '')) round = c.round;
    const key = `${task}:${round}`;
    all.add(key);
    if (author && request.author_id === String(author)) byAuthor.add(key);
  }
  return { for_requests: all.size, for_this_author: byAuthor.size };
}
