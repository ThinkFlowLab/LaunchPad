import type { Store, Row } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import type { Decision } from './store.js';

export interface ThreadTurn {
  event_id: string;
  event_type: string;
  object: { type: string; number: number | null };
  summary: string;
  decision: 'create' | 'continue' | 'ignore';
  role: string | null;
  writes: string[] | null;
  created: string[];
  continued: string[];
  reason: string;
  rule: string | null;
  at: string;
}

export interface DispatchThread {
  thread_key: string;
  repository_id: string;
  object_type: string;
  object_number: number | null;
  messages: ThreadTurn[];
  summary: string | null;
  active_task_id: string | null;
  updated_at: string | null;
}

// The Issue a task develops: its object, or the number of its input's target (a value or numeric text, as SQLite's
// json_extract compared it). `tasks.target_type` is the input's target type, kept by the repository.
const developedIssue = (sql: Queryable) => sql`coalesce(t.object_number,
  CASE WHEN t.input #>> '{target,number}' ~ '^[0-9]{1,15}$' THEN (t.input #>> '{target,number}')::bigint END)`;
const developsIssue = (sql: Queryable) => sql`(t.kind='development.issue' OR t.target_type='issue')`;

/** Resolves the root Issue number for a bot PR opened from an Issue development task, if any. */
export async function rootIssueOfBotPr(store: Store, repositoryId: string, prNumber: number): Promise<number | null> {
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) return null;
  const sql = store.pg.sql;
  const [root] = await sql`SELECT ${developedIssue(sql)} AS issue_number
    FROM bot_pull_requests p JOIN tasks t ON t.id=p.source_task_id
    WHERE p.repository_id=${repositoryId} AND p.number=${prNumber} AND ${developedIssue(sql)} IS NOT NULL AND ${developsIssue(sql)}
    LIMIT 1`;
  const num = root?.issue_number != null ? Number(root.issue_number) : NaN;
  return Number.isSafeInteger(num) && num >= 1 ? num : null;
}

/** The root Issue of each bot PR in `numbers` (null for one without), in one read. */
export async function rootIssuesOfBotPrs(store: Store, repositoryId: string, numbers: number[]): Promise<Map<number, number | null>> {
  const valid = [...new Set(numbers.filter(n => Number.isSafeInteger(n) && n >= 1))];
  const out = new Map<number, number | null>(valid.map(n => [n, null]));
  if (!valid.length) return out;
  const sql = store.pg.sql;
  for (const row of await sql`SELECT p.number, ${developedIssue(sql)} AS issue_number
    FROM bot_pull_requests p JOIN tasks t ON t.id=p.source_task_id
    WHERE p.repository_id=${repositoryId} AND p.number=ANY(${valid}::bigint[]) AND ${developedIssue(sql)} IS NOT NULL AND ${developsIssue(sql)}`) {
    const num = Number(row.issue_number);
    if (Number.isSafeInteger(num) && num >= 1) out.set(Number(row.number), num);
  }
  return out;
}

/** Resolves bot PR numbers opened from an Issue development task on `issueNumber`. */
export async function botPullRequestsOfIssue(store: Store, repositoryId: string, issueNumber: number): Promise<number[]> {
  if (!Number.isSafeInteger(issueNumber) || issueNumber < 1) return [];
  const sql = store.pg.sql;
  return (await sql`SELECT p.number FROM bot_pull_requests p JOIN tasks t ON t.id=p.source_task_id
    WHERE p.repository_id=${repositoryId} AND ${developedIssue(sql)}=${issueNumber} AND ${developsIssue(sql)}
    ORDER BY p.number DESC`).map(r => Number(r.number));
}

/**
 * Deterministic Object Manager thread key (#1122):
 * - Root Issue: `<repo>:issue:<number>`
 * - Bot PR opened from a root Issue: linked back to `<repo>:issue:<rootIssue>` so Issue + bot PR share one Manager thread!
 * - Standalone PR: `<repo>:pr:<number>`
 * - Domain events: `<repo>:release:<version>`, `<repo>:actions:<workflow>`, `<repo>:schedule:<id>`
 *
 * Every key starts with its repository id, so lookups of a thread's events filter by thread_key alone and reach the
 * dispatch_events_thread index (#1350).
 */
/** Dedicated repository-scoped thread key for coalesced `subscription.check` probes, isolated from PR/Issue threads (#300). */
export function subscriptionCheckThreadKey(repositoryId: string): string {
  return `${repositoryId}:subcheck`;
}

export async function threadKey(store: Store, event: Record<string, any>): Promise<string> {
  if (typeof event.thread_key === 'string' && event.thread_key) return event.thread_key;
  const repo = String(event.repository_id);
  if (event.type === 'subscription.check') return subscriptionCheckThreadKey(repo);
  const objectType = event.object_type ? String(event.object_type) : null;
  const objectNumber = event.object_number != null ? Number(event.object_number) : null;
  if (objectType === 'issue' && objectNumber) return `${repo}:issue:${objectNumber}`;
  if (objectType === 'pr' && objectNumber) {
    const rootIssue = await rootIssueOfBotPr(store, repo, objectNumber);
    if (rootIssue) return `${repo}:issue:${rootIssue}`;
    return `${repo}:pr:${objectNumber}`;
  }
  let facts: any = {};
  try { facts = typeof event.facts === 'string' ? JSON.parse(event.facts) : event.facts ?? {}; } catch { facts = {}; }
  if (event.source === 'release' || event.type === 'release.manual') {
    return `${repo}:release:${String(facts?.release?.version ?? event.event_key ?? event.id)}`;
  }
  if (event.source === 'actions' || event.type === 'actions.run_failed') {
    return `${repo}:actions:${String(facts?.run?.workflow ?? facts?.run?.id ?? event.event_key ?? event.id)}`;
  }
  if (event.source === 'schedule' || event.type === 'schedule.due') {
    return `${repo}:schedule:${String(facts?.schedule_id ?? facts?.occurrence_id ?? event.event_key ?? event.id)}`;
  }
  if (event.type === 'caretaking.manual') {
    return `${repo}:caretaking`;
  }
  return `${repo}:event:${String(event.event_key ?? event.id)}`;
}

export async function readDispatchThread(store: Store, key: string, repositoryId = ''): Promise<DispatchThread> {
  const [row] = await store.pg.sql`SELECT * FROM dispatch_threads WHERE thread_key=${key}`;
  return decodeThread(row, key, repositoryId);
}

function decodeThread(row: Row | undefined, key: string, repositoryId: string): DispatchThread {
  if (!row) {
    const parts = key.split(':');
    return {
      thread_key: key,
      repository_id: repositoryId || parts[0] || '',
      object_type: parts[1] || 'event',
      object_number: parts[2] && /^\d+$/.test(parts[2]) ? Number(parts[2]) : null,
      messages: [],
      summary: null,
      active_task_id: null,
      updated_at: null,
    };
  }
  let messages: ThreadTurn[] = [];
  try { messages = JSON.parse(String(row.messages || '[]')); } catch { messages = []; }
  return {
    thread_key: String(row.thread_key),
    repository_id: String(row.repository_id),
    object_type: String(row.object_type),
    object_number: row.object_number != null ? Number(row.object_number) : null,
    messages,
    summary: row.summary ? String(row.summary) : null,
    active_task_id: row.active_task_id ? String(row.active_task_id) : null,
    updated_at: row.updated_at ? String(row.updated_at) : null,
  };
}

export async function appendDispatchThread(
  store: Store,
  event: Row,
  checked: Decision,
  created: string[],
  continued: string[],
  now: string,
  trackContinuedAsActive = true,
) {
  const key = await threadKey(store, event);
  const current = await readDispatchThread(store, key, String(event.repository_id));
  const turn: ThreadTurn = {
    event_id: String(event.id),
    event_type: String(event.type),
    object: { type: String(event.object_type ?? current.object_type), number: event.object_number != null ? Number(event.object_number) : null },
    summary: String(event.summary).slice(0, 240),
    decision: checked.decision,
    role: checked.role ?? null,
    writes: checked.writes ?? null,
    created,
    continued,
    reason: checked.reason.slice(0, 400),
    rule: checked.rule?.id ?? null,
    at: now,
  };
  const all = [...current.messages.filter(m => m.event_id !== turn.event_id), turn];
  let summary = current.summary;
  let kept = all;
  if (all.length > 20) {
    const folded = all.slice(0, all.length - 14);
    kept = all.slice(all.length - 14);
    const lines = folded.map(item => `[${item.at.slice(0, 19)}] ${item.event_type} -> ${item.decision}${item.role ? `(${item.role})` : ''}: ${item.reason.slice(0, 120)}`);
    summary = [summary, ...lines].filter(Boolean).join('\n').slice(-4000);
  }
  const activeTaskId = created[0] ?? (trackContinuedAsActive ? continued[0] : null) ?? current.active_task_id;
  await store.pg.sql`INSERT INTO dispatch_threads(thread_key,repository_id,object_type,object_number,messages,summary,active_task_id,updated_at)
    VALUES (${key},${String(event.repository_id)},${current.object_type},${current.object_number},${JSON.stringify(kept)},${summary},${activeTaskId},${now})
    ON CONFLICT(thread_key) DO UPDATE SET messages=excluded.messages,summary=excluded.summary,active_task_id=excluded.active_task_id,updated_at=excluded.updated_at`;
}
