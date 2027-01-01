import type { Queryable } from '../db/database.js';
import type { Actor } from '../app/auth.js';
import { pgScope } from '../app/auth.js';
import type { Row, Store } from '../storage/database.js';
import { explainFailure } from '../agent/failures.js';
import { readDispatchThread } from '../dispatch/threads.js';
import { oldRows } from '../tasks/repo/shape.js';
import type { Json } from '../core/security.js';
import { checkKeyKind, displayNameForCheckKey, type RequiredCheckConfigSource, type RequiredCheckEntry } from './required-checks.js';

// The PostgreSQL reads the Issue and PR progress boards share (design/postgresql W9a). The projections (board_objects,
// board_issue_tasks, board_pr_tasks) are kept by triggers in the transaction that writes a task, its grant or a delivery;
// each read below is one statement over the keys of the objects a page shows, never one statement per object. Rows come
// back in the old shape (ISO text for times), which the derivations compare as text.

export type BoardType = 'issue' | 'pr';
/** `failed_names` only when asked for (the PR board names the failed checks); sorted, at most 20. */
export type CheckSummary = { total: number; passed: number; failed: number; running: number; failed_names?: string[] };

export interface RawCommitCheck {
  check_key: string;
  name: string;
  kind: 'status' | 'check' | 'workflow' | 'other';
  status: string;
  conclusion: string | null;
  details_url: string | null;
  updated_at: string;
}

export type GateCheckOutcome = 'passed' | 'failed' | 'running' | 'skipped' | 'missing';

export interface GateCheckItem {
  check_key: string;
  name: string;
  kind: 'status' | 'check' | 'workflow' | 'other';
  required: boolean;
  outcome: GateCheckOutcome;
  status: string;
  conclusion: string | null;
  details_url: string | null;
  updated_at: string | null;
}

export interface GateChecksSummary {
  configured: boolean;
  config_source: RequiredCheckConfigSource;
  base_branch: string;
  required: {
    total: number;
    passed: number;
    failed: number;
    running: number;
    skipped: number;
    missing: number;
    items: GateCheckItem[];
  };
  other: {
    total: number;
    passed: number;
    failed: number;
    running: number;
    skipped: number;
    items: GateCheckItem[];
  };
  all_non_skipped_total: number;
  all_passed: number;
  all_failed: number;
  all_running: number;
  all_skipped: number;
  failed_names: string[];
}

/** The objects of a board a user may see: open ones unless `includeClosed`, matching `q` (`#123` or a title fragment). */
export async function boardObjects(store: Store, user: Actor, type: BoardType, options: { repoId: string; includeClosed: boolean; q: string }): Promise<Row[]> {
  const sql = store.pg.sql;
  const numMatch = options.q ? /^#?([1-9]\d*)$/.exec(options.q) : null;
  const pattern = '%' + options.q.replace(/[\\%_]/g, '\\$&') + '%';
  const search = !options.q ? sql`true`
    : numMatch && Number.isSafeInteger(Number(numMatch[1])) ? sql`(o.object_number=${Number(numMatch[1])} OR o.title ILIKE ${pattern})`
      : sql`o.title ILIKE ${pattern}`;
  return oldRows(await sql`SELECT o.repository_id, o.object_number, o.title, o.github_state, o.draft, o.last_seen, r.full_name
    FROM board_objects o JOIN repositories r ON r.id=o.repository_id
    WHERE ${pgScope(sql, user, 'o.repository_id')} AND o.object_type=${type}
      AND ${options.repoId ? sql`o.repository_id=${options.repoId}` : sql`true`}
      AND ${options.includeClosed ? sql`true` : sql`coalesce(o.github_state,'open')<>'closed'`} AND ${search}
    ORDER BY o.last_seen DESC, o.repository_id, o.object_number DESC`) as Row[];
}

export async function boardObject(store: Store, type: BoardType, repoId: string, number: number): Promise<Row | undefined> {
  return oldRows(await store.pg.sql`SELECT o.repository_id, o.object_number, o.title, o.github_state, o.draft, o.last_seen, r.full_name
    FROM board_objects o JOIN repositories r ON r.id=o.repository_id
    WHERE o.repository_id=${repoId} AND o.object_type=${type} AND o.object_number=${number}`)[0] as Row | undefined;
}

/** The objects' keys as two parallel arrays, for `unnest`. */
export function objectKeys(objects: Row[]): { repos: string[]; numbers: number[] } {
  const seen = new Set<string>(), repos: string[] = [], numbers: number[] = [];
  for (const obj of objects) {
    const repo = String(obj.repository_id ?? ''), number = Number(obj.object_number);
    if (!repo || !Number.isSafeInteger(number) || number < 1 || seen.has(repo + ':' + number)) continue;
    seen.add(repo + ':' + number); repos.push(repo); numbers.push(number);
  }
  return { repos, numbers };
}

/** Each object's newest review and development task in a board's task projection. */
export async function latestBoardTasks(sql: Queryable, table: 'board_issue_tasks' | 'board_pr_tasks', keys: { repos: string[]; numbers: number[] }) {
  const review = new Map<string, Row>(), development = new Map<string, Row>();
  if (!keys.repos.length) return { review, development };
  for (const row of oldRows(await sql`SELECT DISTINCT ON (t.repository_id, t.object_number, t.role_kind) t.*
      FROM ${sql(table)} t JOIN unnest(${keys.repos}::text[], ${keys.numbers}::bigint[]) AS k(r, n) ON t.repository_id=k.r AND t.object_number=k.n
      ORDER BY t.repository_id, t.object_number, t.role_kind, t.updated_at DESC, t.created_at DESC, t.task_id DESC`)) {
    (row.role_kind === 'review' ? review : development).set(`${row.repository_id}:${row.object_number}`, row as Row);
  }
  return { review, development };
}

/** The passed, failed and running checks of each `repository:sha`. */
export async function checkSummaries(sql: Queryable, pairs: { repoId: string; sha: string }[], options: { failedNames?: boolean } = {}): Promise<Map<string, CheckSummary>> {
  const summaries = new Map<string, CheckSummary>();
  if (!pairs.length) return summaries;
  for (const c of await sql`SELECT c.repository_id, c.head_sha, c.name, c.status, c.conclusion FROM commit_checks c
      JOIN unnest(${pairs.map(p => p.repoId)}::text[], ${pairs.map(p => p.sha)}::text[]) AS k(r, s) ON c.repository_id=k.r AND c.head_sha=k.s`) {
    const key = `${c.repository_id}:${c.head_sha}`;
    const acc: CheckSummary = summaries.get(key) ?? { total: 0, passed: 0, failed: 0, running: 0, ...(options.failedNames ? { failed_names: [] } : {}) };
    acc.total++;
    const status = String(c.status || '').toLowerCase(), conclusion = String(c.conclusion || '').toLowerCase();
    if (status !== 'completed') acc.running++;
    else if (['success', 'neutral', 'skipped'].includes(conclusion)) acc.passed++;
    else {
      acc.failed++;
      const name = clipName(c.name);
      if (acc.failed_names && name && acc.failed_names.length < 20 && !acc.failed_names.includes(name)) acc.failed_names.push(name);
    }
    summaries.set(key, acc);
  }
  for (const acc of summaries.values()) acc.failed_names?.sort((a, b) => a.localeCompare(b));
  return summaries;
}
const clipName = (value: unknown, limit = 80): string => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
};

/**
 * Batch-reads full `commit_checks` rows (preserving `status:`/`check:`/`workflow:` prefixes and `details_url`)
 * for each `(repository_id, head_sha)` pair. Case-insensitively normalizes `head_sha` so callers match reliably.
 */
export async function detailedCommitChecks(
  sql: Queryable,
  pairs: { repoId: string; sha: string }[],
): Promise<Map<string, RawCommitCheck[]>> {
  const out = new Map<string, RawCommitCheck[]>();
  const dedup = new Map<string, { repoId: string; sha: string }>();
  for (const p of pairs) {
    const sha = String(p.sha || '').trim().toLowerCase();
    if (!p.repoId || !sha) continue;
    dedup.set(`${p.repoId}:${sha}`, { repoId: p.repoId, sha });
  }
  if (!dedup.size) return out;
  const list = [...dedup.values()];
  const rows = await sql`SELECT c.repository_id, c.head_sha, c.check_key, c.name, c.status, c.conclusion, c.details_url, c.updated_at
    FROM commit_checks c
    JOIN unnest(${list.map(p => p.repoId)}::text[], ${list.map(p => p.sha)}::text[]) AS k(r, s)
      ON c.repository_id=k.r AND lower(c.head_sha)=k.s
    ORDER BY c.repository_id, c.head_sha, c.check_key`;
  for (const r of rows) {
    const key = `${r.repository_id}:${String(r.head_sha).toLowerCase()}`;
    let bucket = out.get(key);
    if (!bucket) out.set(key, bucket = []);
    const checkKey = String(r.check_key || '');
    bucket.push({
      check_key: checkKey,
      name: String(r.name || displayNameForCheckKey(checkKey)),
      kind: checkKeyKind(checkKey),
      status: String(r.status || '').toLowerCase(),
      conclusion: r.conclusion ? String(r.conclusion).toLowerCase() : null,
      details_url: typeof r.details_url === 'string' && r.details_url ? r.details_url : null,
      updated_at: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at || ''),
    });
  }
  return out;
}

function classifySingleOutcome(status: string, conclusion: string | null): Exclude<GateCheckOutcome, 'missing'> {
  if (status !== 'completed') return 'running';
  if (conclusion === 'success') return 'passed';
  if (conclusion === 'skipped' || conclusion === 'neutral') return 'skipped';
  return 'failed';
}

const outcomeRank: Record<GateCheckOutcome, number> = { failed: 0, running: 1, missing: 2, passed: 3, skipped: 4 };

function matchesRequiredEntry(check: RawCommitCheck, entry: RequiredCheckEntry): boolean {
  const reqKey = entry.check_key.trim();
  const reqKeyLower = reqKey.toLowerCase();
  const reqDisplayLower = entry.display_name.trim().toLowerCase();
  const checkKeyLower = check.check_key.toLowerCase();
  const checkNameLower = check.name.trim().toLowerCase();

  if (reqKey.startsWith('status:') || reqKey.startsWith('check:') || reqKey.startsWith('workflow:')) {
    return checkKeyLower === reqKeyLower;
  }
  return checkKeyLower === reqKeyLower || checkNameLower === reqKeyLower || checkNameLower === reqDisplayLower;
}

/**
 * Classifies one head commit's checks into Required vs Other, keeping `skipped`/`neutral` strictly separate from
 * `passed` and surfacing configured required checks that have not reported yet as `missing` (#608).
 */
export function classifyCommitChecks(
  checks: readonly RawCommitCheck[],
  requiredConfig: { base_branch: string; configured: boolean; source: RequiredCheckConfigSource; items: readonly RequiredCheckEntry[] },
): GateChecksSummary {
  const requiredItems: GateCheckItem[] = [];
  const otherItems: GateCheckItem[] = [];
  const matchedCheckKeys = new Set<string>();

  if (requiredConfig.configured && requiredConfig.items.length > 0) {
    for (const req of requiredConfig.items) {
      const matches = checks.filter(c => matchesRequiredEntry(c, req));
      if (!matches.length) {
        requiredItems.push({
          check_key: req.check_key,
          name: req.display_name || displayNameForCheckKey(req.check_key),
          kind: checkKeyKind(req.check_key),
          required: true,
          outcome: 'missing',
          status: 'missing',
          conclusion: null,
          details_url: null,
          updated_at: null,
        });
        continue;
      }
      // Prefer Commit Status over Check Run when a bare context matches both; if multiple match, worst outcome wins.
      const sorted = [...matches].sort((a, b) => {
        const oa = outcomeRank[classifySingleOutcome(a.status, a.conclusion)];
        const ob = outcomeRank[classifySingleOutcome(b.status, b.conclusion)];
        if (oa !== ob) return oa - ob;
        if (a.kind !== b.kind) return a.kind === 'status' ? -1 : b.kind === 'status' ? 1 : 0;
        return b.updated_at.localeCompare(a.updated_at);
      });
      const chosen = sorted[0]!;
      for (const m of matches) matchedCheckKeys.add(m.check_key);
      requiredItems.push({
        check_key: chosen.check_key,
        name: req.display_name || chosen.name,
        kind: chosen.kind || checkKeyKind(chosen.check_key),
        required: true,
        outcome: classifySingleOutcome(chosen.status, chosen.conclusion),
        status: chosen.status,
        conclusion: chosen.conclusion,
        details_url: chosen.details_url,
        updated_at: chosen.updated_at || null,
      });
    }
  }

  for (const c of checks) {
    if (matchedCheckKeys.has(c.check_key)) continue;
    otherItems.push({
      check_key: c.check_key,
      name: c.name || displayNameForCheckKey(c.check_key),
      kind: c.kind || checkKeyKind(c.check_key),
      required: false,
      outcome: classifySingleOutcome(c.status, c.conclusion),
      status: c.status,
      conclusion: c.conclusion,
      details_url: c.details_url,
      updated_at: c.updated_at || null,
    });
  }

  requiredItems.sort((a, b) => outcomeRank[a.outcome] - outcomeRank[b.outcome] || a.name.localeCompare(b.name));
  otherItems.sort((a, b) => outcomeRank[a.outcome] - outcomeRank[b.outcome] || a.name.localeCompare(b.name));

  const countGroup = (items: GateCheckItem[]) => {
    let passed = 0, failed = 0, running = 0, skipped = 0, missing = 0;
    for (const item of items) {
      if (item.outcome === 'passed') passed++;
      else if (item.outcome === 'failed') failed++;
      else if (item.outcome === 'running') running++;
      else if (item.outcome === 'skipped') skipped++;
      else if (item.outcome === 'missing') missing++;
    }
    return { total: items.length, passed, failed, running, skipped, missing };
  };

  const reqCounts = countGroup(requiredItems);
  const otherCounts = countGroup(otherItems);
  const failedNames: string[] = [];
  for (const item of [...requiredItems, ...otherItems]) {
    if (item.outcome !== 'failed') continue;
    const name = clipName(item.name);
    if (name && failedNames.length < 20 && !failedNames.includes(name)) failedNames.push(name);
  }

  const allPassed = reqCounts.passed + otherCounts.passed;
  const allFailed = reqCounts.failed + otherCounts.failed;
  const allRunning = reqCounts.running + otherCounts.running;
  const allSkipped = reqCounts.skipped + otherCounts.skipped;

  return {
    configured: requiredConfig.configured,
    config_source: requiredConfig.source,
    base_branch: requiredConfig.base_branch,
    required: { ...reqCounts, items: requiredItems },
    other: {
      total: otherCounts.total,
      passed: otherCounts.passed,
      failed: otherCounts.failed,
      running: otherCounts.running,
      skipped: otherCounts.skipped,
      items: otherItems,
    },
    all_non_skipped_total: allPassed + allFailed + allRunning,
    all_passed: allPassed,
    all_failed: allFailed,
    all_running: allRunning,
    all_skipped: allSkipped,
    failed_names: failedNames,
  };
}

/** Each object's newest review publication and newest intake event of `types`, as the Manager decided them. */
export async function latestDispatch(sql: Queryable, type: BoardType, keys: { repos: string[]; numbers: number[] }, types: string[]) {
  const review = new Map<string, Row>(), intake = new Map<string, Row>();
  if (!keys.repos.length) return { review, intake };
  for (const row of await sql`SELECT DISTINCT ON (e.repository_id, e.object_number, bucket)
        e.id, e.repository_id, e.object_number, e.type, e.state, e.decision, e.reason, e.summary, e.created_at, e.decided_at,
        CASE WHEN e.type='review.published' THEN 'review' ELSE 'intake' END AS bucket
      FROM dispatch_events e JOIN unnest(${keys.repos}::text[], ${keys.numbers}::bigint[]) AS k(r, n) ON e.repository_id=k.r AND e.object_number=k.n
      WHERE e.object_type=${type} AND e.type=ANY(${['review.published', ...types]}::text[])
      ORDER BY e.repository_id, e.object_number, bucket, coalesce(nullif(e.decided_at,''), e.created_at) DESC, e.created_at DESC, e.seq DESC`) {
    (row.bucket === 'review' ? review : intake).set(`${row.repository_id}:${row.object_number}`, row as Row);
  }
  return { review, intake };
}

/**
 * An object's detail beyond its row: its newest tasks (with the role each played, from the task projection), its
 * Manager events and its thread summary. `tasks` are what counts as the object's tasks of a kind (see the callers).
 */
export async function boardDetailHistory(store: Store, type: BoardType, repoId: string, number: number): Promise<Json> {
  const sql = store.pg.sql;
  const table = type === 'issue' ? 'board_issue_tasks' : 'board_pr_tasks';
  // An Issue's tasks include a request without a target type (it was asked about the Issue); a PR's only those aimed at it.
  const ofObject = type === 'issue'
    ? sql`(t.kind IN ('review.issue','development.issue','workflow.issue') OR (t.kind='task.request' AND (t.target_type IS NULL OR t.target_type='issue')))`
    : sql`(t.kind IN ('review.pr','development.pr','workflow.pr') OR (t.kind='task.request' AND t.target_type='pr'))`;
  const tasksTotal = (await sql`SELECT count(*)::integer AS n FROM tasks t WHERE t.repository_id=${repoId} AND t.object_number=${number} AND ${ofObject}`)[0]!.n;
  const tasks = oldRows(await sql`SELECT t.id, t.kind, t.status, t.summary, t.error_code, t.head_sha, t.object_number, t.target_type, t.created_at, t.updated_at, b.role_kind
      FROM tasks t LEFT JOIN ${sql(table)} b ON b.task_id=t.id
      WHERE t.repository_id=${repoId} AND t.object_number=${number} AND ${ofObject}
      ORDER BY t.created_at DESC, t.id DESC LIMIT 20`).map(t => ({
    id: String(t.id),
    kind: String(t.kind),
    role_kind: t.role_kind ? String(t.role_kind) : String(t.kind).startsWith('development.') ? 'development' : String(t.kind).startsWith('review.') ? 'review' : null,
    target_type: t.target_type ? String(t.target_type) : type,
    status: String(t.status),
    summary: t.summary ? String(t.summary) : null,
    head_sha: t.head_sha ? String(t.head_sha) : null,
    object_number: t.object_number == null ? null : Number(t.object_number),
    error_code: t.error_code ? String(t.error_code) : null,
    error_cause: explainFailure(t.error_code as string | null, String(t.status)),
    created_at: String(t.created_at),
    updated_at: String(t.updated_at || t.created_at),
  }));
  const threadKey = `${repoId}:${type}:${number}`;
  const ofThread = sql`e.repository_id=${repoId} AND (e.thread_key=${threadKey} OR (e.object_type=${type} AND e.object_number=${number}))`;
  const dispatchEventsTotal = (await sql`SELECT count(*)::integer AS n FROM dispatch_events e WHERE ${ofThread}`)[0]!.n;
  const dispatchEvents = (await sql`SELECT e.id, e.type, e.source, e.state, e.decision, e.reason, e.summary, e.created_at, e.decided_at
      FROM dispatch_events e WHERE ${ofThread} ORDER BY e.created_at DESC, e.seq DESC LIMIT 20`).map(e => ({
    id: String(e.id),
    type: String(e.type),
    source: String(e.source),
    state: String(e.state),
    decision: e.decision ? String(e.decision) : null,
    reason: e.reason ? String(e.reason) : null,
    summary: String(e.summary || ''),
    created_at: String(e.created_at),
    decided_at: e.decided_at ? String(e.decided_at) : null,
  }));
  return {
    tasks,
    tasks_total: Number(tasksTotal),
    tasks_truncated: Number(tasksTotal) > tasks.length,
    dispatch_events: dispatchEvents,
    dispatch_events_total: Number(dispatchEventsTotal),
    dispatch_events_truncated: Number(dispatchEventsTotal) > dispatchEvents.length,
    thread_summary: (await readDispatchThread(store, threadKey, repoId)).summary,
  };
}
