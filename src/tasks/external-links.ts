import type { Store, Row } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import { oldRows } from './repo/shape.js';
import { fail, type Json } from '../core/security.js';
import { pgScope, type Actor } from '../app/auth.js';
import { readRepository } from './repo/reads.js';
import { GitHub } from '../github/client.js';
import { Redactor, TaskError } from '../agent/common.js';

const hexSha = /^[a-f0-9]{40}$/i;
const repoPath = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const passingConclusions = new Set(['success', 'neutral', 'skipped']);
const checkRetentionMs = 30 * 24 * 3600_000;
const opportunisticPruneIntervalMs = 10 * 60_000;
const liveSyncCooldownMs = 15_000;
const DEFAULT_MAX_LIVE_SYNC_SEEN = 4096;
let maxLiveSyncSeen = DEFAULT_MAX_LIVE_SYNC_SEEN;
let lastOpportunisticPruneAt = 0;
const liveSyncSeen = new Map<string, number>();

function pruneLiveSyncSeen(now = Date.now()): void {
  for (const [k, at] of liveSyncSeen) {
    if (now - at >= liveSyncCooldownMs) liveSyncSeen.delete(k);
  }
  while (liveSyncSeen.size > maxLiveSyncSeen) {
    const oldest = liveSyncSeen.keys().next().value;
    if (oldest === undefined) break;
    liveSyncSeen.delete(oldest);
  }
}

function recordLiveSyncSeen(cacheKey: string, now = Date.now()): void {
  pruneLiveSyncSeen(now);
  liveSyncSeen.delete(cacheKey);
  liveSyncSeen.set(cacheKey, now);
  pruneLiveSyncSeen(now);
}

/** Diagnostic and test helpers for the bounded live check-sync cooldown map. */
export function getLiveSyncSeenSizeForTest(now = Date.now()): number {
  pruneLiveSyncSeen(now);
  return liveSyncSeen.size;
}

export function setLiveSyncSeenLimitForTest(limit: number | null): void {
  maxLiveSyncSeen = limit === null ? DEFAULT_MAX_LIVE_SYNC_SEEN : Math.max(1, Math.floor(limit));
  pruneLiveSyncSeen();
}

export function clearLiveSyncSeenForTest(): void {
  liveSyncSeen.clear();
}

// The commit checks live in PostgreSQL (design/postgresql W9a), as do the board's objects the links read their titles and
// states from: a write upserts one check at a time, and the readers below batch what a page of tasks needs.

/** Bounded retention cleanup for aged `commit_checks` rows so long-running deployments do not grow without bound. */
export async function pruneCommitChecks(
  store: Store,
  maxAgeMs = checkRetentionMs,
  now = Date.now(),
  sql: Queryable = store.pg.sql,
): Promise<number> {
  const cutoff = new Date(now - maxAgeMs);
  const removed = await sql`DELETE FROM commit_checks WHERE (repository_id,head_sha,check_key) IN
    (SELECT repository_id,head_sha,check_key FROM commit_checks WHERE updated_at < ${cutoff} LIMIT 500)`;
  return removed.count;
}

async function upsertCheck(
  sql: Queryable,
  repositoryId: string,
  headSha: string,
  key: string,
  name: string,
  status: string,
  conclusion: string | null,
  detailsUrl: string | null,
  updatedAt = new Date().toISOString(),
): Promise<void> {
  if (!repositoryId || !hexSha.test(headSha) || !key || !name) return;
  const normalizedSha = headSha.toLowerCase();
  const normalizedStatus = status === 'completed' ? 'completed' : status === 'queued' ? 'queued' : 'in_progress';
  const safeUrl = detailsUrl && /^https?:\/\//i.test(detailsUrl) ? detailsUrl.slice(0, 500) : null;
  // A check of a repository that is no longer registered has nowhere to go (the foreign key): nothing is recorded.
  await sql`INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at)
    SELECT ${repositoryId},${normalizedSha},${key.slice(0, 200)},${name.slice(0, 160)},${normalizedStatus},
      ${normalizedStatus === 'completed' ? (conclusion ? String(conclusion).toLowerCase().slice(0, 64) : 'unknown') : null},${safeUrl},${updatedAt}
    WHERE EXISTS (SELECT 1 FROM repositories WHERE id=${repositoryId})
    ON CONFLICT(repository_id,head_sha,check_key) DO UPDATE SET
      name=excluded.name,
      status=excluded.status,
      conclusion=excluded.conclusion,
      details_url=coalesce(excluded.details_url,commit_checks.details_url),
      updated_at=excluded.updated_at`;
}

export async function recordCheckWebhook(
  store: Store,
  repositoryId: string,
  event: string,
  payload: any,
  options: { skipPrune?: boolean; nowMs?: number; sql?: Queryable } = {},
): Promise<void> {
  if (!repositoryId || !payload || typeof payload !== 'object') return;
  const db = options.sql ?? store.pg.sql;
  const nowMs = options.nowMs ?? Date.now();
  const now = new Date(nowMs).toISOString();
  if (!options.skipPrune && nowMs - lastOpportunisticPruneAt >= opportunisticPruneIntervalMs) {
    lastOpportunisticPruneAt = nowMs;
    await pruneCommitChecks(store, checkRetentionMs, nowMs, db);
  }
  if (event === 'check_run' && payload.check_run && typeof payload.check_run === 'object') {
    const run = payload.check_run;
    const sha = String(run.head_sha ?? '');
    const name = String(run.name ?? '').trim();
    const key = 'check:' + (name || String(run.id ?? ''));
    await upsertCheck(db, repositoryId, sha, key, name || key, String(run.status ?? 'in_progress'),
      run.conclusion ? String(run.conclusion) : null, String(run.html_url || run.details_url || ''), now);
  } else if (event === 'workflow_run' && payload.workflow_run && typeof payload.workflow_run === 'object') {
    const wf = payload.workflow_run;
    const sha = String(wf.head_sha ?? '');
    const name = String(wf.name ?? '').trim();
    const key = 'workflow:' + String(wf.workflow_id || name || wf.id || '');
    await upsertCheck(db, repositoryId, sha, key, name || 'Actions', String(wf.status ?? 'in_progress'),
      wf.conclusion ? String(wf.conclusion) : null, String(wf.html_url || ''), now);
  } else if (event === 'status' && typeof payload.sha === 'string' && typeof payload.context === 'string') {
    const state = String(payload.state ?? 'pending').toLowerCase();
    await upsertCheck(db, repositoryId, payload.sha, 'status:' + payload.context, payload.context.trim(),
      state === 'pending' ? 'in_progress' : 'completed',
      state === 'pending' ? null : state === 'success' ? 'success' : 'failure',
      String(payload.target_url || ''), now);
  }
}

export async function recordMergeChecks(store: Store, repositoryId: string, headSha: string, checkRuns: any[], statusContexts: any[]): Promise<void> {
  if (!repositoryId || !hexSha.test(headSha)) return;
  const now = new Date().toISOString();
  for (const run of checkRuns) {
    if (!run || typeof run !== 'object') continue;
    const name = String(run.name ?? '').trim();
    if (!name) continue;
    await upsertCheck(store.pg.sql, repositoryId, headSha, 'check:' + name, name, String(run.status ?? 'in_progress'),
      run.conclusion ? String(run.conclusion) : null, typeof run.html_url === 'string' ? run.html_url : typeof run.details_url === 'string' ? run.details_url : null, now);
  }
  for (const ctx of statusContexts) {
    if (!ctx || typeof ctx !== 'object' || typeof ctx.context !== 'string') continue;
    const state = String(ctx.state ?? 'pending').toLowerCase();
    await upsertCheck(store.pg.sql, repositoryId, headSha, 'status:' + ctx.context, ctx.context.trim(),
      state === 'pending' ? 'in_progress' : 'completed',
      state === 'pending' ? null : state === 'success' ? 'success' : 'failure',
      typeof ctx.target_url === 'string' ? ctx.target_url : null, now);
  }
}

function summarizeChecks(items: { name: string; status: string; conclusion: string | null; details_url: string | null }[], headSha: string | null, fallbackUrl: string | null, eventsUnsubscribed = false): Json {
  let passed = 0, running = 0, failed = 0;
  for (const item of items) {
    if (item.status !== 'completed') running++;
    else if (item.conclusion && passingConclusions.has(item.conclusion)) passed++;
    else failed++;
  }
  const total = items.length;
  const status = total === 0 ? 'none' : failed > 0 ? 'failing' : running > 0 ? 'running' : 'passing';
  const url = items.find(i => i.details_url)?.details_url ?? fallbackUrl;
  return { status, head_sha: headSha, total, passed, running, failed, checks: items.slice(0, 12), url, ...(total === 0 && Boolean(headSha) && eventsUnsubscribed ? { events_unsubscribed: true } : {}) };
}

export interface PublicTaskTarget {
  type: 'issue' | 'pr' | 'branch' | 'commit';
  number?: number;
  ref?: string;
}

/** A task's (`t`) target as JSON array text [type, number, ref], for parseTaskTargetMeta. */
export const taskTargetSelectPg = (sql: Queryable) => sql`jsonb_build_array(t.input#>'{target,type}',t.input#>'{target,number}',t.input#>'{target,ref}')::text`;

function positiveInt(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

function normalizeTargetType(value: unknown): PublicTaskTarget['type'] | null {
  if (value === 'pull_request' || value === 'pr') return 'pr';
  if (value === 'issue' || value === 'branch' || value === 'commit') return value;
  return null;
}

function nonEmptyString(value: unknown, max = 500): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function httpUrl(value: unknown): string | null {
  return typeof value === 'string' && /^https?:\/\//i.test(value) ? value : null;
}

function validSha(value: unknown): string | null {
  return typeof value === 'string' && hexSha.test(value) ? value : null;
}

export function parseTaskTargetMeta(raw: unknown): PublicTaskTarget | null {
  if (typeof raw !== 'string') return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(parsed)) return null;
  const type = normalizeTargetType(parsed[0]);
  if (!type) return null;
  const number = positiveInt(parsed[1]);
  const ref = nonEmptyString(parsed[2], 256);
  const target: PublicTaskTarget = { type };
  if (number !== null) target.number = number;
  if (ref !== null) target.ref = ref;
  return target;
}

interface TaskInputMeta {
  targetType: PublicTaskTarget['type'] | null;
  targetNumber: number | null;
  targetRef: string | null;
  botPrNumber: number | null;
  botPrBranch: string | null;
  botPrSha: string | null;
  botPrTitle: string | null;
  botPrState: string | null;
  botPrDraft: boolean;
  botPrMerged: boolean;
  botPrUrl: string | null;
  objectPrBranch: string | null;
  objectPrSha: string | null;
  objectPrTitle: string | null;
  objectPrState: string | null;
  objectPrDraft: boolean;
  objectPrMerged: boolean;
  objectPrUrl: string | null;
}

function parseTaskInputMeta(raw: unknown): TaskInputMeta | null {
  if (typeof raw !== 'string') return null;
  let arr: unknown;
  try { arr = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(arr)) return null;
  return {
    targetType: normalizeTargetType(arr[0]),
    targetNumber: positiveInt(arr[1]),
    targetRef: nonEmptyString(arr[2], 256),
    botPrNumber: positiveInt(arr[3]),
    botPrBranch: nonEmptyString(arr[4], 256),
    botPrSha: validSha(arr[5]),
    botPrTitle: nonEmptyString(arr[6], 300),
    botPrState: nonEmptyString(arr[7], 32),
    botPrDraft: arr[8] === true || arr[8] === 1,
    botPrMerged: arr[9] === true || arr[9] === 1,
    botPrUrl: httpUrl(arr[10]),
    objectPrBranch: nonEmptyString(arr[11], 256),
    objectPrSha: validSha(arr[12]),
    objectPrTitle: nonEmptyString(arr[13], 300),
    objectPrState: nonEmptyString(arr[14], 32),
    objectPrDraft: arr[15] === true || arr[15] === 1,
    objectPrMerged: arr[16] === true || arr[16] === 1,
    objectPrUrl: httpUrl(arr[17]),
  };
}

function issueNumberOfSourceTask(src: Row | undefined, expectedRepoId: string): number | null {
  if (!src) return null;
  if (expectedRepoId && String(src.repository_id ?? '') !== expectedRepoId) return null;
  const srcKind = String(src.kind ?? '');
  if (srcKind === 'development.issue' || srcKind === 'review.issue') {
    return positiveInt(src.object_number);
  }
  const target = parseTaskTargetMeta(src.target_meta);
  if (target?.type === 'issue') {
    return target.number ?? positiveInt(src.object_number);
  }
  return null;
}

/**
 * What attachExternalLinks takes from the task tables that only PostgreSQL has, read by `externalLinkFacts` where
 * PostgreSQL is reachable. Plain JSON, so it can travel to a read worker with the rows it belongs to.
 */
export interface ExternalLinkFacts {
  /** The response of each task's recorded pull request write. */
  pullRequests: Record<string, any>;
  /** Tasks whose change was merged: a merged merge request, or a `repository_evolved` row on the timeline. */
  merged: string[];
  /** Each task's latest readable `merge_checks` row. */
  mergeChecks: Record<string, any>;
}

export async function externalLinkFacts(store: Store, taskIds: string[]): Promise<ExternalLinkFacts> {
  const facts: ExternalLinkFacts = { pullRequests: {}, merged: [], mergeChecks: {} };
  if (!taskIds.length) return facts;
  const sql = store.pg.sql, ids = [...new Set(taskIds)];
  const [effects, merged, checks] = await Promise.all([
    sql`SELECT task_id,response FROM github_effects WHERE task_id=ANY(${ids}) AND kind='pull_request' AND response IS NOT NULL`,
    sql`SELECT task_id FROM task_merge_requests WHERE task_id=ANY(${ids}) AND state='merged'
      UNION SELECT task_id FROM task_history WHERE task_id=ANY(${ids}) AND type='repository_evolved'`,
    sql`SELECT task_id,CASE WHEN length(data)<=32768 THEN data END AS data FROM task_history WHERE task_id=ANY(${ids}) AND type='merge_checks' ORDER BY id ASC`,
  ]);
  for (const row of effects) {
    try { facts.pullRequests[String(row.task_id)] = JSON.parse(String(row.response)); } catch {}
  }
  facts.merged = merged.map(row => String(row.task_id));
  for (const row of checks) {
    if (typeof row.data === 'string') { try { facts.mergeChecks[String(row.task_id)] = JSON.parse(row.data); } catch {} }
  }
  return facts;
}

/**
 * The board objects and commit checks the links of a page of tasks read, from PostgreSQL in one statement per kind. A
 * rendering pass asks for rows (`board`, `checks`); what it asked for and was not read yet is read before the next pass.
 */
class LinkRows {
  private readonly boards = new Map<string, Row | null>();
  private readonly checkRows = new Map<string, Row[]>();
  private readonly wantedBoards = new Map<string, [string, string, number]>();
  private readonly wantedChecks = new Map<string, [string, string]>();
  get wanted(): boolean { return this.wantedBoards.size > 0 || this.wantedChecks.size > 0; }
  board(repositoryId: string, type: 'issue' | 'pr', number: number): Row | undefined {
    const key = `${repositoryId}\0${type}\0${number}`;
    if (!this.boards.has(key)) this.wantedBoards.set(key, [repositoryId, type, number]);
    return this.boards.get(key) ?? undefined;
  }
  checks(repositoryId: string, sha: string): Row[] {
    const key = `${repositoryId}\0${sha}`;
    if (!this.checkRows.has(key)) this.wantedChecks.set(key, [repositoryId, sha]);
    return this.checkRows.get(key) ?? [];
  }
  async read(sql: Queryable): Promise<void> {
    const boards = [...this.wantedBoards.entries()], checks = [...this.wantedChecks.entries()];
    this.wantedBoards.clear(); this.wantedChecks.clear();
    for (const [key] of boards) this.boards.set(key, null);
    for (const [key] of checks) this.checkRows.set(key, []);
    if (boards.length) {
      for (const row of oldRows(await sql`SELECT b.repository_id,b.object_type,b.object_number,b.title,b.github_state,b.draft FROM board_objects b
        JOIN unnest(${boards.map(([, k]) => k[0])}::text[],${boards.map(([, k]) => k[1])}::text[],${boards.map(([, k]) => k[2])}::bigint[]) AS k(r,t,n)
          ON b.repository_id=k.r AND b.object_type=k.t AND b.object_number=k.n`))
        this.boards.set(`${row.repository_id}\0${row.object_type}\0${Number(row.object_number)}`, row as Row);
    }
    if (checks.length) {
      for (const row of await sql`SELECT c.repository_id,c.head_sha,c.name,c.status,c.conclusion,c.details_url FROM commit_checks c
        JOIN unnest(${checks.map(([, k]) => k[0])}::text[],${checks.map(([, k]) => k[1])}::text[]) AS k(r,s) ON c.repository_id=k.r AND c.head_sha=k.s
        ORDER BY c.name ASC`)
        this.checkRows.get(`${row.repository_id}\0${row.head_sha}`)?.push(row as Row);
    }
  }
}

export async function attachExternalLinks<T extends Record<string, any>>(store: Store, tasks: T[], facts: ExternalLinkFacts): Promise<(T & { external: Json })[]> {
  if (!tasks.length) return [];
  const ids = tasks.map(t => String(t.id));
  const sql = store.pg.sql;
  const rows = new LinkRows();

  const candidates = new Map<string, any>();
  for (const row of await sql`SELECT task_id,data FROM development_candidates WHERE task_id=ANY(${ids}::text[])`) {
    try { candidates.set(String(row.task_id), JSON.parse(String(row.data))); } catch {}
  }

  // Extract only lightweight target / PR metadata in one JSON pass without loading full task `input` blobs.
  const inputMetaByTask = new Map<string, TaskInputMeta>();
  const at = (path: string) => sql`t.input#>${'{' + path + '}'}::text[]`;
  for (const row of await sql`SELECT t.id, jsonb_build_array(
       ${at('target,type')},${at('target,number')},${at('target,ref')},
       ${at('bot_pr,number')},${at('bot_pr,head,ref')},${at('bot_pr,head,sha')},
       ${at('bot_pr,title')},${at('bot_pr,state')},${at('bot_pr,draft')},${at('bot_pr,merged')},${at('bot_pr,html_url')},
       ${at('object,head,ref')},${at('object,head,sha')},
       ${at('object,title')},${at('object,state')},${at('object,draft')},${at('object,merged')},${at('object,html_url')}
     )::text AS meta
     FROM tasks t WHERE t.id=ANY(${ids}::text[])`) {
    const meta = parseTaskInputMeta(row.meta);
    if (meta) inputMetaByTask.set(String(row.id), meta);
  }

  const ownedPrsByTask = new Map<string, Row>();
  const ownedPrsByKey = new Map<string, Row>();
  for (const row of oldRows(await sql`SELECT * FROM bot_pull_requests WHERE source_task_id=ANY(${ids}::text[])`) as Row[]) {
    ownedPrsByTask.set(String(row.source_task_id), row);
    ownedPrsByKey.set(`${row.repository_id}:${row.number}`, row);
  }

  const effectsByTask = new Map<string, any>(Object.entries(facts.pullRequests));

  const resolvedPrByTask = new Map<string, number>();
  const prNumbersByRepo = new Map<string, Set<number>>();
  for (const task of tasks) {
    const id = String(task.id);
    const repoId = String(task.repository_id ?? '');
    const kind = String(task.kind ?? '');
    const meta = inputMetaByTask.get(id) ?? null;
    const targetType = meta?.targetType ?? normalizeTargetType(task.target?.type);
    const targetNumber = meta?.targetNumber ?? positiveInt(task.target?.number);
    const result = task.result && typeof task.result === 'object' ? task.result : null;
    const candidate = candidates.get(id) ?? null;
    const owned = ownedPrsByTask.get(id) ?? null;
    const effect = effectsByTask.get(id) ?? null;
    const directPrNo = (kind === 'review.pr' || kind === 'development.pr')
      ? positiveInt(task.object_number)
      : targetType === 'pr'
        ? (targetNumber ?? positiveInt(task.object_number))
        : null;
    const prNo = directPrNo
      ?? positiveInt(result?.pr_number)
      ?? positiveInt(candidate?.pr_number)
      ?? meta?.botPrNumber
      ?? positiveInt(owned?.number)
      ?? positiveInt(effect?.number)
      ?? null;
    if (prNo !== null) {
      resolvedPrByTask.set(id, prNo);
      if (repoId) {
        let set = prNumbersByRepo.get(repoId);
        if (!set) { set = new Set(); prNumbersByRepo.set(repoId, set); }
        set.add(prNo);
      }
    }
  }
  // The resolved PRs of every repository in one read; a row of another repository's number is not one of them.
  if (prNumbersByRepo.size) {
    const numbers = [...new Set([...prNumbersByRepo.values()].flatMap(nums => [...nums]))];
    for (const row of oldRows(await sql`SELECT * FROM bot_pull_requests WHERE repository_id=ANY(${[...prNumbersByRepo.keys()]}::text[])
      AND number=ANY(${numbers}::bigint[])`) as Row[]) {
      if (prNumbersByRepo.get(String(row.repository_id))?.has(Number(row.number))) ownedPrsByKey.set(`${row.repository_id}:${row.number}`, row);
    }
  }

  const mergedTasks = new Set<string>(facts.merged);
  const mergeChecksByTask = new Map<string, any>(Object.entries(facts.mergeChecks));

  const sourceIdSet = new Set<string>();
  for (const task of tasks) {
    if (typeof task.source_task_id === 'string' && task.source_task_id.length > 0) {
      sourceIdSet.add(task.source_task_id);
    }
    const id = String(task.id);
    const repoId = String(task.repository_id ?? '');
    const prNo = resolvedPrByTask.get(id) ?? null;
    const prOwned = prNo ? (ownedPrsByKey.get(`${repoId}:${prNo}`) ?? ownedPrsByTask.get(id) ?? null) : (ownedPrsByTask.get(id) ?? null);
    if (typeof prOwned?.source_task_id === 'string' && prOwned.source_task_id.length > 0) {
      sourceIdSet.add(prOwned.source_task_id);
    }
  }
  const sourceIds = [...sourceIdSet];
  const sourceTasks = new Map<string, Row>();
  if (sourceIds.length) {
    for (const row of oldRows(await sql`SELECT t.id,t.repository_id,t.kind,t.object_number,${taskTargetSelectPg(sql)} AS target_meta
      FROM tasks t WHERE t.id=ANY(${sourceIds}::text[])`) as Row[]) {
      sourceTasks.set(String(row.id), row);
    }
  }

  const repoIds = [...new Set(tasks.map(t => String(t.repository_id ?? '')).filter(Boolean))];
  const unsubscribedRepos = new Set<string>();
  if (repoIds.length) {
    for (const row of oldRows(await sql`SELECT r.id AS repository_id, a.type AS account_type, i.events AS events
       FROM repositories r
       JOIN accounts a ON a.id=r.account_id
       LEFT JOIN installed_repositories i ON i.account_id=r.account_id AND i.repository_id=r.id AND i.installed
       WHERE r.id=ANY(${repoIds}::text[])`) as Row[]) {
      if (row.account_type !== 'github_app' || typeof row.events !== 'string') continue;
      try {
        const parsed = JSON.parse(row.events);
        if (Array.isArray(parsed) && !parsed.includes('check_run') && !parsed.includes('status')) {
          unsubscribedRepos.add(String(row.repository_id));
        }
      } catch {}
    }
  }

  const render = () => tasks.map(task => {
    const id = String(task.id);
    const repoId = String(task.repository_id ?? '');
    const fullName = typeof task.full_name === 'string' && repoPath.test(task.full_name) ? task.full_name : null;
    const ghBase = fullName ? `https://github.com/${fullName}` : null;
    const kind = String(task.kind ?? '');
    const result = task.result && typeof task.result === 'object' ? task.result : null;
    const candidate = candidates.get(id) ?? null;
    const effect = effectsByTask.get(id) ?? null;
    const owned = ownedPrsByTask.get(id) ?? null;
    const meta = inputMetaByTask.get(id) ?? null;
    const targetType = meta?.targetType ?? normalizeTargetType(task.target?.type);
    const targetNumber = meta?.targetNumber ?? positiveInt(task.target?.number);
    const targetRef = meta?.targetRef ?? nonEmptyString(task.target?.ref, 256);
    const isPrTarget = kind === 'review.pr' || kind === 'development.pr' || targetType === 'pr';

    const prNumber = resolvedPrByTask.get(id) ?? null;
    const prOwned = prNumber ? (ownedPrsByKey.get(`${repoId}:${prNumber}`) ?? owned) : owned;

    // 1. Issue resolution (direct Issue target, source task, or bot PR root Issue)
    let issueNumber: number | null = null;
    if ((kind === 'review.issue' || kind === 'development.issue') && positiveInt(task.object_number)) {
      issueNumber = positiveInt(task.object_number);
    } else if (targetType === 'issue') {
      issueNumber = targetNumber ?? positiveInt(task.object_number);
    } else if (kind.startsWith('workflow.') && positiveInt(task.object_number)) {
      const isPr = !!rows.board(repoId, 'pr', positiveInt(task.object_number)!);
      if (!isPr) issueNumber = positiveInt(task.object_number);
    }
    if (!issueNumber && typeof task.source_task_id === 'string' && task.source_task_id) {
      issueNumber = issueNumberOfSourceTask(sourceTasks.get(task.source_task_id), repoId);
    }
    if (!issueNumber && typeof prOwned?.source_task_id === 'string' && prOwned.source_task_id) {
      issueNumber = issueNumberOfSourceTask(sourceTasks.get(prOwned.source_task_id), repoId);
    }
    const issueRow = issueNumber ? rows.board(repoId, 'issue', issueNumber) : undefined;
    const issue = issueNumber ? {
      number: issueNumber,
      title: issueRow?.title ? String(issueRow.title) : null,
      state: issueRow?.github_state ? String(issueRow.github_state) : null,
      url: ghBase ? `${ghBase}/issues/${issueNumber}` : null,
    } : null;

    // 2. Pull Request resolution
    const matchingBotPr = meta && meta.botPrNumber !== null && meta.botPrNumber === prNumber ? meta : null;
    const directPrNum = isPrTarget ? (targetType === 'pr' ? (targetNumber ?? positiveInt(task.object_number)) : positiveInt(task.object_number)) : null;
    const matchingObjPr = meta && isPrTarget && directPrNum !== null && directPrNum === prNumber ? meta : null;
    const prBoard = prNumber ? rows.board(repoId, 'pr', prNumber) : undefined;
    const isMerged = mergedTasks.has(id) || result?.merged === true || effect?.merged === true || matchingBotPr?.botPrMerged === true || matchingObjPr?.objectPrMerged === true;
    const prBranch = typeof result?.branch === 'string' && result.branch ? result.branch
      : typeof candidate?.branch === 'string' && candidate.branch ? candidate.branch
      : matchingBotPr?.botPrBranch
      ?? (typeof prOwned?.branch === 'string' && prOwned.branch ? prOwned.branch : null)
      ?? (typeof effect?.head?.ref === 'string' && effect.head.ref ? effect.head.ref : null)
      ?? matchingObjPr?.objectPrBranch
      ?? null;
    const prSha = [
      task.pushed_sha,
      result?.sha,
      candidate?.remote_sha,
      matchingBotPr?.botPrSha,
      prOwned?.sha,
      effect?.head?.sha,
      matchingObjPr?.objectPrSha,
      isPrTarget ? task.head_sha : null,
      isPrTarget ? validSha(targetRef) : null,
    ].find(v => typeof v === 'string' && hexSha.test(v)) ?? null;
    const prUrl = typeof result?.pr_url === 'string' && /^https?:\/\//i.test(result.pr_url) ? result.pr_url
      : typeof effect?.html_url === 'string' && /^https?:\/\//i.test(effect.html_url) ? effect.html_url
      : matchingBotPr?.botPrUrl
      ?? matchingObjPr?.objectPrUrl
      ?? (prNumber && ghBase ? `${ghBase}/pull/${prNumber}` : null);
    const pull_request = prNumber ? {
      number: prNumber,
      title: prBoard?.title ? String(prBoard.title) : matchingBotPr?.botPrTitle ?? matchingObjPr?.objectPrTitle ?? (typeof effect?.title === 'string' ? effect.title : null),
      state: isMerged ? 'merged' : prBoard?.github_state ? String(prBoard.github_state) : matchingBotPr?.botPrState ?? matchingObjPr?.objectPrState ?? (typeof effect?.state === 'string' ? effect.state : 'open'),
      draft: prBoard?.draft === 1 || (!prBoard && (matchingBotPr?.botPrDraft === true || matchingObjPr?.objectPrDraft === true)) || effect?.draft === true,
      branch: prBranch,
      head_sha: prSha ? String(prSha).toLowerCase() : null,
      url: prUrl,
    } : null;

    // 3. GitHub Actions / Check Runs resolution
    const checkSha = (pull_request?.head_sha
      ?? ([task.pushed_sha, result?.sha, (kind === 'actions.failures' || kind.startsWith('release.') ? task.head_sha : null)].find(v => typeof v === 'string' && hexSha.test(v)) ?? null));
    const normalizedCheckSha = checkSha ? String(checkSha).toLowerCase() : null;
    let checkItems: { name: string; status: string; conclusion: string | null; details_url: string | null }[] = [];
    if (normalizedCheckSha) {
      checkItems = rows.checks(repoId, normalizedCheckSha)
        .map(r => ({ name: String(r.name), status: String(r.status), conclusion: r.conclusion ? String(r.conclusion) : null, details_url: r.details_url ? String(r.details_url) : null }));
    }
    if (!checkItems.length && mergeChecksByTask.has(id)) {
      const mc = mergeChecksByTask.get(id);
      const runs = Array.isArray(mc?.check_runs) ? mc.check_runs : [];
      const contexts = Array.isArray(mc?.status_contexts) ? mc.status_contexts : [];
      checkItems = [
        ...runs.filter((c: any) => c?.name).map((c: any) => ({ name: String(c.name), status: String(c.status ?? 'completed'), conclusion: c.conclusion ? String(c.conclusion).toLowerCase() : null, details_url: null })),
        ...contexts.filter((c: any) => c?.context).map((c: any) => ({
          name: String(c.context),
          status: c.state === 'pending' ? 'in_progress' : 'completed',
          conclusion: c.state === 'pending' ? null : c.state === 'success' ? 'success' : 'failure',
          details_url: null,
        })),
      ];
    }
    const actionsFallbackUrl = pull_request?.url ? `${pull_request.url}/checks` : ghBase ? `${ghBase}/actions` : null;
    const resolvedSha = normalizedCheckSha ?? (typeof mcSha(mergeChecksByTask.get(id)) === 'string' ? mcSha(mergeChecksByTask.get(id)) : null);
    const actions = summarizeChecks(checkItems, resolvedSha, actionsFallbackUrl, unsubscribedRepos.has(repoId));

    return { ...task, external: { issue, pull_request, actions } };
  });
  // Which rows a task needs follows from rows read before (a workflow task's own object decides whether it is an Issue):
  // render until a pass asks for nothing new, which takes at most three passes.
  for (;;) {
    const rendered = render();
    if (!rows.wanted) return rendered;
    await rows.read(store.pg.sql);
  }
}

function mcSha(mc: any): string | null {
  return typeof mc?.sha === 'string' && hexSha.test(mc.sha) ? mc.sha.toLowerCase() : null;
}

/** Live read-only GitHub check-runs + commit-status backfill for a task (`GET /api/tasks/:id/checks?sync=1`). */
export async function taskChecksApi(store: Store, user: Actor, method: string, url: URL, githubUrl?: string): Promise<Json | undefined> {
  const match = /^\/api\/tasks\/([^/]+)\/checks$/.exec(url.pathname);
  if (!match) return undefined;
  if (method !== 'GET') return fail(405, 'method_not_allowed');
  const sql = store.pg.sql;
  const [row] = oldRows(await sql`SELECT t.*,
      (SELECT full_name FROM repositories WHERE id=t.repository_id) AS full_name,
      COALESCE(
        CASE WHEN jsonb_typeof(t.result) = 'object' THEN NULLIF(t.result->>'sha', '') END,
        (SELECT NULLIF(d.data::jsonb->>'remote_sha', '') FROM development_candidates d WHERE d.task_id=t.id)
      ) AS pushed_sha
     FROM tasks t WHERE t.id=${match[1]!} AND ${pgScope(sql, user, 't.repository_id')}`) as Row[];
  if (!row) return fail(404, 'task_not_found');

  const buildTask = () => ({
    ...row,
    pushed_sha: row.pushed_sha || null,
    result: row.result ? (() => { try { return JSON.parse(String(row.result)); } catch { return null; } })() : null,
  });

  // Only commit_checks change with a sync; what PostgreSQL holds for the task is read once.
  const facts = await externalLinkFacts(store, [String(row.id)]);
  const initial = (await attachExternalLinks(store, [buildTask()], facts))[0]!.external.actions as Record<string, any>;
  const syncRequested = url.searchParams.get('sync') === '1';
  if (!syncRequested) return { actions: initial, synced: false };

  const headSha = typeof initial.head_sha === 'string' && hexSha.test(initial.head_sha) ? initial.head_sha.toLowerCase() : null;
  if (!headSha) return { actions: initial, synced: false, reason: 'no_commit_sha' };

  const repoId = String(row.repository_id);
  const cacheKey = `${repoId}:${headSha}`;
  const now = Date.now();
  pruneLiveSyncSeen(now);
  if ((liveSyncSeen.get(cacheKey) ?? 0) > now - liveSyncCooldownMs) {
    return { actions: initial, synced: false, cached: true };
  }

  const repo = await readRepository(store, repoId);
  if (!repo) return fail(404, 'repository_not_found');
  const github = new GitHub(store, repo, new Redactor(), async () => store.checkAuthorization(), githubUrl);
  github.purpose = 'task_checks';
  let partialError: TaskError | null = null;
  try {
    await github.connect(false, undefined, { checks: 'read', statuses: 'read' }, false);
    const runs: any[] = [];
    let runsError: TaskError | null = null;
    let statusError: TaskError | null = null;
    try {
      for (let page = 1; page <= 5; page++) {
        const res = await github.request('GET', github.path(`/commits/${headSha}/check-runs?filter=latest&per_page=100&page=${page}`));
        if (!Array.isArray(res?.check_runs)) break;
        runs.push(...res.check_runs);
        if (res.check_runs.length < 100) break;
      }
    } catch (err) {
      if (!(err instanceof TaskError)) throw err;
      runsError = err;
    }
    let contexts: any[] = [];
    try {
      const st = await github.request('GET', github.path(`/commits/${headSha}/status`));
      if (Array.isArray(st?.statuses)) contexts = st.statuses;
    } catch (err) {
      if (!(err instanceof TaskError)) throw err;
      statusError = err;
    }
    if (runsError && statusError) {
      const primary = runsError.code === 'github_rate_limited' ? runsError : statusError.code === 'github_rate_limited' ? statusError : runsError;
      return fail(primary.code === 'github_rate_limited' ? 429 : 502, primary.code);
    }
    store.checkAuthorization();
    await recordMergeChecks(store, repoId, headSha, runs, contexts);
    partialError = runsError ?? statusError;
    if (!partialError) recordLiveSyncSeen(cacheKey, Date.now());
  } catch (err) {
    if (err instanceof TaskError) return fail(err.code === 'github_rate_limited' ? 429 : 502, err.code);
    throw err;
  } finally {
    await github.revokeTokens('task_checks');
  }

  const updated = (await attachExternalLinks(store, [buildTask()], facts))[0]!.external.actions;
  if (partialError) return { actions: updated, synced: true, partial: true, error: partialError.code };
  return { actions: updated, synced: true };
}
