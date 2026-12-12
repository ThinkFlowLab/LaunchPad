import { type Store, type Row } from '../storage/database.js';
import { type Manager } from './service.js';
import { randomId, type Json } from '../core/security.js';
import { FailureLog } from '../core/log.js';
import { retentionSettings } from '../storage/retention.js';
import { worktreesRemoved } from './worktrees.js';
import { oldRows } from '../tasks/repo/shape.js';

export { noteTaskUsage, taskUsageBytes } from '../storage/disk.js';

/*
 * Scheduled removal of task workspaces from the project computers.
 *
 * Every task directory (/workspace/tasks/<workspace id>) the control plane uses for a task is recorded in task_workspaces
 * (in PostgreSQL) with that task: the task's own checkout, evaluator and role checkouts, the workspace a retry restores from, and one a
 * later review reuses (each task that uses it adds its own row). A sweep lists a computer's task directories through the
 * runner (names and last activity only), decides from these records and the tasks' current state which ones go, and
 * removes them through the runner a few at a time. The directory a task no longer needs is kept:
 *
 * - for an unfinished task (running, queued, preparing, retry_wait, waiting_*, paused, needs_*…), only the directories it
 *   can still use stay: its current workspace_id, open worktree bindings, resumable role-instance / CLI-state workspaces,
 *   pending retry/recovery/integration restore sources, undecided candidate checkouts, and anything active in the last
 *   half hour; directories from earlier attempts or published review rounds go at the next sweep (#1268);
 * - for a finished task that is the parent of an unfinished follow-up task, its directory stays until the follow-up ends;
 * - while the pull request a development task opened or revises is open; once it is closed or merged, at the next sweep.
 *   A review of a pull request that is closed goes at the next sweep too;
 * - otherwise for a day after the task's last update (succeeded, cancelled, superseded), a week when it failed.
 * A directory no record names (made before records existed, or by a conversation) goes a day after its last activity.
 * The day and the week are the defaults of the storage settings (workspace_finished_days, workspace_failed_days, #671);
 * a directory no record names follows the first.
 * A directory active in the last half hour, or used by this process then, stays whatever its owner.
 */
const hour = 3600_000, day = 24 * hour;
export const workspaceRetention = { finishedMs: day, failedMs: 7 * day, unownedMs: day, quietMs: hour / 2 };
/** The retention now in force: the saved storage settings, else the defaults above. */
function retentionMs(store: Pick<Store, 'settings'>) {
  const saved = retentionSettings(store);
  return { finishedMs: saved.workspace_finished_days * day, failedMs: saved.workspace_failed_days * day, unownedMs: saved.workspace_finished_days * day };
}
// Directories per removal call, the pause between calls (other calls on the computer go first), and how long the
// records of removed directories stay.
export const sweepLimits = { batch: 10, pauseMs: 1000, releasedKeptMs: 30 * day };
const finished = ['succeeded', 'pr_opened', 'completed', 'cancelled', 'superseded'];
const ended = [...finished, 'failed'];
const workspaceId = /^[a-f0-9]{48}$/;

// In this process: when each workspace was last used, which (workspace, task) pairs are recorded, and the workspaces a
// removal call is deleting right now. Bounded; the oldest entries go first.
const lastUse = new Map<string, number>(), recorded = new Set<string>(), removing = new Set<string>();
const bounded = (collection: Map<string, number> | Set<string>) => { if (collection.size > 50_000) collection.delete(collection.keys().next().value!); };

/**
 * Records that a task uses a workspace, before a runner call for it. Workspace.call and deliver call it for the task
 * directory; binding a shared worktree (src/projects/worktrees.ts) calls it with the worktree's id and type 'worktree', and
 * an observer's or evaluator's directory that reads one is recorded with type 'checkout' (Workspace.observe).
 * In task_workspaces, task_id is '' on the row recording the removal of a directory no record named. kind: how the task
 * came to use it ('task', 'checkout' for an evaluator's or role's checkout of a fixed candidate; recovered records:
 * 'recovery', 'integration', 'parent'). freed_bytes is per directory and repeats on each of its rows.
 */
export async function useWorkspace(store: Store | null, task: Row, type: string, now = Date.now()): Promise<void> {
  if (!workspaceId.test(String(task.workspace_id || ''))) return;
  const key = `${task.repository_id}:${task.workspace_id}`, pair = `${key}:${task.id}`;
  lastUse.delete(key); lastUse.set(key, now); bounded(lastUse);
  // Conversations and service roles have no task row; their workspaces count as nobody's.
  if (!store || task.conversation_id || recorded.has(pair)) return;
  await store.pg.sql`INSERT INTO task_workspaces (repository_id,workspace_id,task_id,task_kind,object_number,kind,created_at)
    VALUES (${String(task.repository_id)},${String(task.workspace_id)},${String(task.id)},${task.kind ?? null},${task.object_number ?? null},
      ${type === 'checkout' ? 'checkout' : type === 'worktree' ? 'worktree' : 'task'},${new Date(now)})
    ON CONFLICT (repository_id,workspace_id,task_id) DO UPDATE SET released_at=NULL,release_reason=NULL,freed_bytes=NULL WHERE task_workspaces.released_at IS NOT NULL`;
  recorded.add(pair); bounded(recorded);
}
/** True while a removal call is deleting the workspace: a review must not reuse it. */
export function workspaceRemoving(repository: string, workspace: string): boolean { return removing.has(`${repository}:${workspace}`); }

interface Listed { name: string; active_at: number }
interface Planned extends Listed { reason: string }
// Pull requests of the project: which are closed, the bot's by the task that opened them, and by the Issue developed.
interface PullRequests { closed: Set<number>; bySource: Map<string, number[]>; byIssue: Map<number, number[]> }
const push = <K>(map: Map<K, number[]>, key: K, value: number) => map.set(key, [...map.get(key) ?? [], value]);

async function pullRequests(store: Store, repo: string): Promise<PullRequests> {
  const sql = store.pg.sql;
  const closed = new Set((await sql`SELECT object_number AS number FROM review_objects
    WHERE repository_id=${repo} AND kind='review.pr' AND closed_at IS NOT NULL
    UNION SELECT number FROM bot_pr_states WHERE repository_id=${repo} AND lower(state)<>'open'`).map(row => Number(row.number)));
  const bot = await sql`SELECT number,source_task_id FROM bot_pull_requests WHERE repository_id=${repo}`;
  const bySource = new Map<string, number[]>(), byIssue = new Map<number, number[]>();
  for (const row of bot) push(bySource, String(row.source_task_id), Number(row.number));
  // Later developments of the same Issue continue the bot's pull request opened by the first one: the Issue of each source
  // task, a legacy development.issue or a task.request whose target is an Issue (by primary key).
  const sources = [...bySource.keys()];
  if (sources.length) {
    for (const row of await store.pg.sql`SELECT id,object_number FROM tasks WHERE id=ANY(${sources}) AND repository_id=${repo}
      AND (kind='development.issue' OR kind='task.request' AND object_number IS NOT NULL AND target_type='issue')`)
      for (const number of bySource.get(String(row.id)) ?? []) push(byIssue, Number(row.object_number), number);
  }
  return { closed, bySource, byIssue };
}

/** The listed directories that may go now, least recently active first, each with the rule that lets it go. */
export async function removableWorkspaces(store: Store, repo: string, entries: Listed[], now = Date.now(), prs?: PullRequests): Promise<Planned[]> {
  const until = await retention(store, repo, entries.map(entry => entry.name), prs ?? await pullRequests(store, repo)), planned: Planned[] = [], { unownedMs } = retentionMs(store);
  for (const entry of entries) {
    const key = `${repo}:${entry.name}`;
    if (removing.has(key) || now - (lastUse.get(key) ?? 0) < workspaceRetention.quietMs || now - entry.active_at < workspaceRetention.quietMs) continue;
    const [time, reason] = until(entry.name, entry.active_at);
    if (reason === 'unowned' ? now - entry.active_at > unownedMs : now >= time) planned.push({ ...entry, reason });
  }
  return planned;
}

/**
 * The storage page's view of a computer's task directories (#671), from its last volume scan: how many and how much
 * belong to tasks still running or waiting (active), are kept for a pull request that is open, or wait for their
 * removal under the rules above (expiring, including directories no record names).
 */
export async function workspaceClasses(store: Store, repo: string, entries: { name: string; bytes: number }[]): Promise<Record<'active' | 'pull_request' | 'expiring', { count: number; bytes: number }>> {
  const until = await retention(store, repo, entries.map(entry => entry.name), await pullRequests(store, repo));
  const classes = { active: { count: 0, bytes: 0 }, pull_request: { count: 0, bytes: 0 }, expiring: { count: 0, bytes: 0 } };
  for (const entry of entries) {
    const [, reason] = until(entry.name, 0), target = classes[reason === 'active' || reason === 'followup' ? 'active' : reason === 'pr_open' ? 'pull_request' : 'expiring'];
    target.count++; target.bytes += Math.max(0, Number(entry.bytes) || 0);
  }
  return classes;
}

// For each unfinished task in `unfinishedIds`, compute the exact set of workspace/worktree directories it can still use
// (#1268): current workspace_id, open worktree bindings, resumable role-instance / CLI-state workspaces, pending
// recovery/integration restore sources, development candidate source workspace, and undecided candidate checkouts.
interface UnfinishedState {
  keep: Map<string, Set<string>>;
  bindingTracked: Map<string, Set<string>>;
  roundCutoff: Map<string, string | null>;
}
const addId = (map: Map<string, Set<string>>, taskId: string, ws: unknown) => {
  const value = String(ws || '');
  if (!workspaceId.test(value)) return;
  let set = map.get(taskId);
  if (!set) map.set(taskId, set = new Set());
  set.add(value);
};

interface CachedTaskCandidate {
  fingerprint: string;
  valid: boolean;
  isObject: boolean;
  id: unknown;
  artifactsLoaded: boolean;
  artifactWorkspaces: string[];
}
const taskRecordCaches = new WeakMap<Store, Map<string, CachedTaskCandidate>>();
const taskRecordCache = (store: Store) => {
  let cache = taskRecordCaches.get(store);
  if (!cache) taskRecordCaches.set(store, cache = new Map());
  return cache;
};
// A JSON value PostgreSQL extracted, with its jsonb type: a container stands for itself only, so it never equals another.
const sqlJsonValue = (value: unknown, type: unknown): unknown => {
  if (type == null || type === 'null') return null;
  if (type === 'object' || type === 'array') return Symbol('json_container');
  return value;
};

const parseArtifactPairs = (pairs: unknown): string[] => {
  if (!Array.isArray(pairs)) return [];
  const out = new Set<string>();
  for (const pair of pairs) {
    if (!Array.isArray(pair)) continue;
    const src = String(pair[0] || '');
    if (workspaceId.test(src)) out.add(src);
    const m = /^workspace:([a-f0-9]{48})$/.exec(String(pair[1] || ''));
    if (m) out.add(m[1]!);
  }
  return [...out];
};

// The candidate's id of each task record and, with `artifacts`, the [source workspace, reference] pair of each artifact,
// extracted in PostgreSQL: a candidate of several megabytes is never parsed here. A candidate that is not JSON reads as none.
async function candidateSummaries(store: Store, ids: string[], artifacts: boolean): Promise<Row[]> {
  const sql = store.pg.sql;
  return sql`SELECT r.task_id, jsonb_typeof(c.value) AS candidate_type,
      CASE WHEN jsonb_typeof(c.value) = 'object' THEN c.value -> 'id' END AS candidate_id,
      CASE WHEN jsonb_typeof(c.value) = 'object' THEN jsonb_typeof(c.value -> 'id') END AS candidate_id_type,
      ${artifacts ? sql`CASE WHEN jsonb_typeof(c.value -> 'artifacts') = 'array' THEN (
        SELECT jsonb_agg(jsonb_build_array(
          CASE WHEN jsonb_typeof(a.value -> 'content') = 'object' THEN a.value #>> '{content,source_workspace_id}' END,
          CASE WHEN jsonb_typeof(a.value) = 'object' THEN a.value ->> 'reference' END))
        FROM jsonb_array_elements(c.value -> 'artifacts') a) END` : sql`NULL::jsonb`} AS artifact_pairs
    FROM task_records r CROSS JOIN LATERAL (SELECT CASE WHEN pg_input_is_valid(r.candidate, 'jsonb') THEN r.candidate::jsonb END AS value) c
    WHERE r.task_id = ANY(${ids})`;
}

async function unfinishedWorkspacesState(store: Store, repo: string, unfinishedIds: string[]): Promise<UnfinishedState> {
  const keep = new Map<string, Set<string>>(), bindingTracked = new Map<string, Set<string>>(), roundCutoff = new Map<string, string | null>();
  if (!unfinishedIds.length) return { keep, bindingTracked, roundCutoff };
  const envGen = (await store.pg.sql`SELECT generation FROM project_environments WHERE repository_id=${repo}`)[0]?.generation ?? null;
  const taskInfo = new Map<string, { generation: number | null; phase: string | null }>();
  for (const row of await store.pg.sql`SELECT id,workspace_id,generation,phase,
       input #>> '{recovery,source_workspace_id}' AS recovery_ws,
       input #>> '{integration,source_workspace_id}' AS integration_ws,
       input ->> 'round' AS round_num,
       coalesce(input #>> '{previous_result,finished_at}',input #>> '{previous_delivery,finished_at}') AS prev_finished_at
     FROM tasks WHERE id = ANY(${unfinishedIds})`) {
    const id = String(row.id);
    taskInfo.set(id, { generation: row.generation == null ? null : Number(row.generation), phase: row.phase ? String(row.phase) : null });
    addId(keep, id, row.workspace_id);
    addId(keep, id, row.recovery_ws);
    addId(keep, id, row.integration_ws);
    roundCutoff.set(id, Number(row.round_num) > 1 && typeof row.prev_finished_at === 'string' && row.prev_finished_at ? row.prev_finished_at : null);
  }
  {
    for (const row of await store.pg.sql`SELECT task_id,worktree_id,workspace_id,released_at FROM worktree_bindings WHERE task_id=ANY(${unfinishedIds}::text[])`) {
      const id = String(row.task_id);
      addId(bindingTracked, id, row.worktree_id);
      if (row.released_at == null) {
        addId(keep, id, row.worktree_id);
        addId(keep, id, row.workspace_id);
      }
    }
  }
  {
    for (const row of await store.pg.sql`SELECT task_id,runtime,harness_state FROM role_instances WHERE task_id=ANY(${unfinishedIds})`) {
      const id = String(row.task_id);
      const currentGen = taskInfo.get(id)?.generation ?? (envGen == null ? null : Number(envGen));
      try {
        const runtime = row.runtime ? JSON.parse(String(row.runtime)) : null;
        if (runtime && !runtime.guidance_retired && (currentGen == null || runtime.generation == null || Number(runtime.generation) === currentGen)) {
          addId(keep, id, runtime.workspace_id);
        }
      } catch {}
      try {
        const state = row.harness_state ? JSON.parse(String(row.harness_state)) : null;
        if (state?.stateWorkspaceId) addId(keep, id, state.stateWorkspaceId);
      } catch {}
    }
  }
  for (const row of await store.pg.sql`SELECT task_id,CASE WHEN pg_input_is_valid(data,'jsonb') THEN data::jsonb ->> 'source_workspace_id' END AS source_ws
    FROM development_candidates WHERE task_id=ANY(${unfinishedIds})`) addId(keep, String(row.task_id), row.source_ws);
  const decidedTasks = new Set<string>();
  {
    const cache = taskRecordCache(store);
    // Avoid reading/parsing multi-megabyte `candidate` JSON in V8: skip NULL/empty candidates at the record header,
    // reuse per-store cached summaries when `(revision, octet_length, head)` is unchanged, and extract only `$.id`
    // and (for undecided candidates only) `$.artifacts` workspace references in PostgreSQL.
    // Cache-key invariant: `TaskRecords.submit()` serializes the content-hash `id` (sha256 over revision, execution
    // revision, artifacts, evidence, and claims) as the first JSON field well within the leading 256 characters, while
    // compact hand-crafted test JSON payloads fit completely inside those 256 characters.
    const metaRows = await store.pg.sql`SELECT r.task_id, r.revision,
         octet_length(r.candidate) AS candidate_bytes,
         substr(r.candidate, 1, 256) AS candidate_head,
         coalesce(jsonb_typeof(j.pending), 'null') <> 'null' AS has_pending,
         CASE WHEN jsonb_typeof(j.acceptance) = 'object' THEN j.acceptance -> 'candidate_id' END AS acceptance_candidate_id,
         CASE WHEN jsonb_typeof(j.acceptance) = 'object' THEN jsonb_typeof(j.acceptance -> 'candidate_id') END AS acceptance_candidate_id_type
       FROM task_records r CROSS JOIN LATERAL (SELECT CASE WHEN pg_input_is_valid(r.acceptance, 'jsonb') THEN r.acceptance::jsonb END AS acceptance,
         CASE WHEN pg_input_is_valid(r.pending, 'jsonb') THEN r.pending::jsonb END AS pending) j
       WHERE r.task_id = ANY(${unfinishedIds})
         AND r.candidate IS NOT NULL
         AND octet_length(r.candidate) > 0`;
    const missMetaOnly: string[] = [];
    const missWithArtifacts: string[] = [];
    const fingerprints = new Map<string, string>();
    for (const row of metaRows) {
      const id = String(row.task_id), phase = taskInfo.get(id)?.phase;
      const fingerprint = `${Number(row.revision ?? 0)}:${Number(row.candidate_bytes ?? 0)}:${String(row.candidate_head ?? '')}`;
      fingerprints.set(id, fingerprint);
      const cached = cache.get(id);
      if (cached && cached.fingerprint === fingerprint) {
        cache.delete(id);
        cache.set(id, cached);
      } else {
        // Likely undecided on cold load: extract both $.id and $.artifacts in a single pass over `candidate`;
        // likely decided tasks (acceptance present, no pending, outside acceptance/publish phase) skip $.artifacts.
        const likelyUndecided = Boolean(row.has_pending || phase === 'acceptance' || phase === 'publish' || row.acceptance_candidate_id_type == null || row.acceptance_candidate_id_type === 'null');
        if (likelyUndecided) missWithArtifacts.push(id);
        else missMetaOnly.push(id);
      }
    }
    if (missMetaOnly.length) {
      for (const row of await candidateSummaries(store, missMetaOnly, false)) {
        const id = String(row.task_id);
        const type = row.candidate_type == null ? null : String(row.candidate_type);
        const entry: CachedTaskCandidate = {
          fingerprint: fingerprints.get(id) ?? '',
          valid: type != null && type !== 'null',
          isObject: type === 'object',
          id: type === 'object' ? sqlJsonValue(row.candidate_id, row.candidate_id_type) : undefined,
          artifactsLoaded: false,
          artifactWorkspaces: [],
        };
        cache.delete(id);
        cache.set(id, entry);
      }
    }
    if (missWithArtifacts.length) {
      for (const row of await candidateSummaries(store, missWithArtifacts, true)) {
        const id = String(row.task_id);
        const type = row.candidate_type == null ? null : String(row.candidate_type);
        const entry: CachedTaskCandidate = {
          fingerprint: fingerprints.get(id) ?? '',
          valid: type != null && type !== 'null',
          isObject: type === 'object',
          id: type === 'object' ? sqlJsonValue(row.candidate_id, row.candidate_id_type) : undefined,
          artifactsLoaded: type === 'object',
          artifactWorkspaces: type === 'object' ? parseArtifactPairs(row.artifact_pairs) : [],
        };
        cache.delete(id);
        cache.set(id, entry);
      }
    }
    const undecidedIds: string[] = [];
    const needArtifacts: string[] = [];
    for (const row of metaRows) {
      const id = String(row.task_id), phase = taskInfo.get(id)?.phase;
      const cached = cache.get(id);
      if (!cached) continue;
      const acceptanceCandidateId = sqlJsonValue(row.acceptance_candidate_id, row.acceptance_candidate_id_type);
      const undecided = Boolean(
        row.has_pending || phase === 'acceptance' || phase === 'publish'
        || (Boolean(cached.id) && acceptanceCandidateId !== cached.id),
      );
      if (undecided) {
        undecidedIds.push(id);
        if (cached.isObject && !cached.artifactsLoaded) needArtifacts.push(id);
      } else if (cached.valid) {
        decidedTasks.add(id);
      }
    }
    if (needArtifacts.length) {
      for (const row of await candidateSummaries(store, needArtifacts, true)) {
        const cached = cache.get(String(row.task_id));
        if (cached) {
          cached.artifactWorkspaces = parseArtifactPairs(row.artifact_pairs);
          cached.artifactsLoaded = true;
        }
      }
      for (const id of needArtifacts) {
        const cached = cache.get(id);
        if (cached) cached.artifactsLoaded = true;
      }
    }
    for (const id of undecidedIds) {
      const cached = cache.get(id);
      if (!cached) continue;
      for (const ws of cached.artifactWorkspaces) addId(keep, id, ws);
    }
    while (cache.size > 10_000) cache.delete(cache.keys().next().value!);
  }
  // The newest checkout of each role, unless it belongs to an earlier review round.
  for (const [id, roles] of await roleCandidates(store, unfinishedIds.filter(id => !decidedTasks.has(id)))) {
    const cutoff = roundCutoff.get(id);
    for (const row of roles.values()) {
      if (!cutoff || !row.created_at || String(row.created_at) > cutoff) {
        addId(keep, id, row.ws);
        addId(keep, id, row.wt);
      }
    }
  }
  return { keep, bindingTracked, roundCutoff };
}

/*
 * The newest role_candidate of each role of the tasks: the checkout its role runs were given (src/roles/workspace.ts).
 * The timeline's (task_id, type, id) index finds them without reading the tasks' other rows (#1398).
 */
interface RoleCandidate { ws: unknown; wt: unknown; created_at: unknown }
async function roleCandidates(store: Store, ids: string[]): Promise<Map<string, Map<string, RoleCandidate>>> {
  const result = new Map<string, Map<string, RoleCandidate>>(ids.map(id => [id, new Map()]));
  if (!ids.length) return result;
  for (const row of oldRows(await store.pg.sql`SELECT DISTINCT ON (task_id, role) task_id, role, ws, wt, created_at
    FROM (SELECT id, task_id, coalesce(task_history_field(data, 'role'), '') AS role, task_history_field(data, 'workspace_id') AS ws,
      task_history_field(data, 'worktree_id') AS wt, created_at FROM task_history WHERE task_id = ANY(${ids}) AND type = 'role_candidate') candidate
    ORDER BY task_id, role, id DESC`)) result.get(String(row.task_id))?.set(String(row.role), { ws: row.ws, wt: row.wt, created_at: row.created_at });
  return result;
}

/**
 * Unfinished tasks holding unreleased workspace directories in a project (#1268), sorted by directory count descending
 * so runaway tasks are immediately visible on the storage page.
 */
export async function unfinishedTaskWorkspaces(
  store: Store,
  repo: string,
  entries?: { name: string; bytes: number }[],
  limit = 50,
): Promise<{ task_id: string; kind: string; status: string; object_number: number | null; attempt: number; directories: number; active: number; releasable: number; bytes: number | null }[]> {
  const rows = await store.pg.sql`SELECT tw.task_id,tw.workspace_id,tw.kind AS ws_kind,t.kind,t.status,t.object_number,t.attempt
     FROM task_workspaces tw JOIN tasks t ON t.id=tw.task_id
     WHERE tw.repository_id=${repo} AND tw.released_at IS NULL AND tw.task_id<>'' AND t.status<>ALL(${ended})`;
  if (!rows.length) return [];
  const unfinishedIds = [...new Set(rows.map(row => String(row.task_id)))];
  const state = await unfinishedWorkspacesState(store, repo, unfinishedIds);
  const sizes = entries ? new Map(entries.map(entry => [entry.name, Math.max(0, Number(entry.bytes) || 0)])) : null;
  const byTask = new Map<string, { task_id: string; kind: string; status: string; object_number: number | null; attempt: number; seen: Set<string>; active: number; releasable: number; bytes: number | null }>();
  for (const row of rows) {
    const id = String(row.task_id), ws = String(row.workspace_id);
    let item = byTask.get(id);
    if (!item) {
      byTask.set(id, item = {
        task_id: id, kind: String(row.kind || ''), status: String(row.status || ''),
        object_number: row.object_number == null ? null : Number(row.object_number),
        attempt: Number(row.attempt || 1), seen: new Set(), active: 0, releasable: 0, bytes: sizes ? 0 : null,
      });
    }
    if (item.seen.has(ws)) continue;
    item.seen.add(ws);
    const kept = Boolean(state.keep.get(id)?.has(ws) || (row.ws_kind === 'worktree' && !state.bindingTracked.get(id)?.has(ws)));
    if (kept) item.active++; else item.releasable++;
    if (sizes && sizes.has(ws)) item.bytes = (item.bytes ?? 0) + sizes.get(ws)!;
  }
  return [...byTask.values()]
    .map(({ seen, ...item }) => ({ ...item, directories: seen.size }))
    .sort((a, b) => b.directories - a.directories || (b.bytes ?? 0) - (a.bytes ?? 0) || a.task_id.localeCompare(b.task_id))
    .slice(0, limit);
}

// For the named directories: until when the tasks that use them need them, and why (Infinity keeps it; 'unowned' for a
// directory no record names, whose time comes from its own activity).
async function retention(store: Store, repo: string, list: string[], prs: PullRequests): Promise<(name: string, activeAt: number) => [number, string]> {
  const sql = store.pg.sql, { finishedMs, failedMs, unownedMs } = retentionMs(store);
  const rows: Row[] = oldRows(await sql`SELECT workspace_id,task_id,task_kind,object_number,kind,created_at FROM task_workspaces WHERE repository_id=${repo} AND task_id<>''
    AND workspace_id=ANY(${list})`);
  const owners = [...new Set(rows.map(row => String(row.task_id)))];
  const tasks: Row[] = oldRows(await sql`SELECT id,status,updated_at,created_at FROM tasks WHERE id=ANY(${owners})`);
  const status = new Map(tasks.map(row => [row.id, String(row.status)]));
  const unfinishedIds = [...status.entries()].filter(([, s]) => !ended.includes(s)).map(([id]) => String(id));
  const unfinished = await unfinishedWorkspacesState(store, repo, unfinishedIds);
  const requestOwners = [...new Set(rows.filter(row => row.task_kind === 'task.request' && Number(row.object_number) > 0).map(row => String(row.task_id)))];
  const requestMeta = new Map(
    (await sql`SELECT t.id, t.input #>> '{target,type}' AS target_type,
        (t.input ->> 'delivery' = 'pull_request' OR EXISTS (
          SELECT 1 FROM task_write_grants g WHERE g.task_id=t.id AND jsonb_typeof(g.writes)='array' AND g.writes ? 'pull_request'
        )) AS has_pr_write
       FROM tasks t WHERE t.id=ANY(${requestOwners})`)
      .map(row => [String(row.id), { targetType: row.target_type ? String(row.target_type) : null, hasPrWrite: Boolean(row.has_pr_write) }]),
  );
  const parents = new Set((await sql`SELECT DISTINCT f.parent_id FROM task_followups f JOIN tasks t ON t.id=f.task_id
    WHERE f.parent_id=ANY(${owners}) AND t.status<>ALL(${ended})`).map(row => String(row.parent_id)));
  const updated = new Map(tasks.map(task => [task.id, Math.max(Date.parse(String(task.updated_at)) || 0, Date.parse(String(task.created_at)) || 0)]));
  const byName = new Map<string, Row[]>();
  for (const row of rows) if (status.has(row.task_id)) byName.set(row.workspace_id, [...byName.get(row.workspace_id) ?? [], row]);
  // When a task stops needing the directory, and why: Infinity keeps it.
  const until = (row: Row, activeAt: number): [number, string] => {
    const state = status.get(row.task_id)!, number = Number(row.object_number), req = requestMeta.get(String(row.task_id));
    if (!ended.includes(state)) {
      const taskId = String(row.task_id), ws = String(row.workspace_id);
      if (unfinished.keep.get(taskId)?.has(ws)) return [Infinity, 'active'];
      if (row.kind === 'worktree' && !unfinished.bindingTracked.get(taskId)?.has(ws)) return [Infinity, 'active'];
      const cutoff = unfinished.roundCutoff.get(taskId);
      if (cutoff && row.created_at && String(row.created_at) <= cutoff) return [0, 'superseded_round'];
      return [0, 'superseded_attempt'];
    }
    if (parents.has(row.task_id)) return [Infinity, 'followup'];
    const isPrDev = row.task_kind === 'development.pr' || (row.task_kind === 'task.request' && req?.targetType === 'pr' && req.hasPrWrite);
    const isIssueDev = row.task_kind === 'development.issue' || (row.task_kind === 'task.request' && req?.targetType === 'issue' && req.hasPrWrite);
    const pulls = [...prs.bySource.get(row.task_id) ?? [], ...(isPrDev ? [number] : []), ...(isIssueDev ? prs.byIssue.get(number) ?? [] : [])];
    if (pulls.length) return pulls.some(pr => !prs.closed.has(pr)) ? [Infinity, 'pr_open'] : [0, 'pr_closed'];
    if ((row.task_kind === 'review.pr' || (row.task_kind === 'task.request' && req?.targetType === 'pr')) && prs.closed.has(number)) return [0, 'pr_closed'];
    const last = Math.max(updated.get(row.task_id) ?? 0, activeAt);
    return state === 'failed' ? [last + failedMs, 'failed'] : [last + finishedMs, 'finished'];
  };
  return (name, activeAt) => {
    const owned = byName.get(name);
    if (!owned) return [activeAt + unownedMs, 'unowned'];
    // The task that needs it longest decides.
    return owned.map(row => until(row, activeAt)).reduce((a, b) => b[0] > a[0] ? b : a);
  };
}

// Records for tasks that were not finished when records began: their workspace, the one a retry restores from or
// integrates, and a follow-up's parent's. Once, before the first removal.
async function recoverRecords(store: Store): Promise<void> {
  if (store.settings.get('workspace_records_recovered') !== undefined) return;
  const sql = store.pg.sql, created = new Date(), records: Row[] = [];
  const add = (task: Row, workspace: unknown, kind: string) => {
    if (workspaceId.test(String(workspace || ''))) records.push({ repository_id: String(task.repository_id), workspace_id: String(workspace), task_id: String(task.id),
      task_kind: task.kind ?? null, object_number: task.object_number ?? null, kind, created_at: created });
  };
  for (const task of await sql`SELECT t.id,t.repository_id,t.kind,t.object_number,t.workspace_id,
      t.input #>> '{recovery,source_workspace_id}' AS recovery,t.input #>> '{integration,source_workspace_id}' AS integration,
      p.id AS parent_id,p.repository_id AS parent_repository_id,p.kind AS parent_kind,p.object_number AS parent_object_number,p.workspace_id AS parent_workspace_id
    FROM tasks t LEFT JOIN task_followups f ON f.task_id=t.id AND f.parent_id=t.source_task_id LEFT JOIN tasks p ON p.id=f.parent_id
    WHERE t.status<>ALL(${ended})`) {
    add(task, task.workspace_id, 'task'); add(task, task.recovery, 'recovery'); add(task, task.integration, 'integration');
    if (task.parent_id) add({ id: task.parent_id, repository_id: task.parent_repository_id, kind: task.parent_kind, object_number: task.parent_object_number }, task.parent_workspace_id, 'parent');
  }
  for (let index = 0; index < records.length; index += 500) await sql`INSERT INTO task_workspaces ${sql(records.slice(index, index + 500))} ON CONFLICT DO NOTHING`;
  await store.settings.setIfAbsent('workspace_records_recovered', created.toISOString());
}

/** The scheduled sweep: shortly after start, then every hour, one project computer after another. */
export class WorkspaceCleanup {
  private first: ReturnType<typeof setTimeout> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<{ count: number; bytes: number; failed: number }> | null = null;
  private closing = false;
  private readonly failures = new FailureLog('workspaces');
  constructor(readonly store: Store, readonly manager: Manager, readonly options: { firstDelayMs?: number; intervalMs?: number; pauseMs?: number; skip?: (repo: string) => boolean } = {}) {}
  start(): void {
    this.first = setTimeout(() => void this.run(), this.options.firstDelayMs ?? 5 * 60_000); this.first.unref();
    this.timer = setInterval(() => void this.run(), this.options.intervalMs ?? hour); this.timer.unref();
  }
  /** One sweep of every project; a sweep still running is returned instead of starting another. */
  run() {
    if (this.closing) return Promise.resolve({ count: 0, bytes: 0, failed: 1 });
    this.running ??= this.sweep().catch(error => { this.failures.report('sweep', error); return { count: 0, bytes: 0, failed: 1 }; }).finally(() => { this.running = null; });
    return this.running;
  }
  // Stops scheduling; a removal call already sent finishes on the computer, and the next start lists what is left.
  close(): void { this.closing = true; clearTimeout(this.first); clearInterval(this.timer); }
  private async sweep() {
    const total = { count: 0, bytes: 0, failed: 0 };
    await recoverRecords(this.store);
    for (const { id } of await this.store.pg.sql`SELECT r.id FROM repositories r JOIN policies p ON p.repository_id=r.id ORDER BY r.id`) {
      if (this.closing) { total.failed++; break; }
      if (this.options.skip?.(id)) continue;
      try { const result = await this.project(id); if (result) { total.count += result.removed; total.bytes += result.bytes; } this.failures.clear('project ' + id); } catch (error) { total.failed++; this.failures.report('project ' + id, error); }
      // Records of directories removed a month ago have served their purpose.
      await this.store.pg.sql`DELETE FROM task_workspaces WHERE (repository_id,workspace_id,task_id) IN (SELECT repository_id,workspace_id,task_id FROM task_workspaces
        WHERE repository_id=${id} AND released_at<${new Date(Date.now() - sweepLimits.releasedKeptMs)} LIMIT 5000)`;
    }
    return total;
  }
  private async runner(repo: string, generation: number, request: Json, timeoutMs: number): Promise<any> {
    const response = await this.manager.call('POST', `/v1/projects/${repo}/execute`, { operation_id: randomId(), generation, request }, timeoutMs);
    if (!response?.ok) throw new Error(`${request.type}: ${response?.error || 'no answer'}${response?.detail ? ` (${response.detail})` : ''}`);
    return response.result;
  }
  private async release(repo: string, items: { name: string; bytes: number | null; reason: string; active_at?: number }[], worktrees = false): Promise<void> {
    const now = new Date();
    await this.store.pg.transaction(async sql => {
      for (const item of items) {
        const changed = await sql`UPDATE task_workspaces SET released_at=${now},release_reason=${item.reason},freed_bytes=${item.bytes} WHERE repository_id=${repo} AND workspace_id=${item.name}`;
        if (!changed.count) await sql`INSERT INTO task_workspaces (repository_id,workspace_id,task_id,kind,created_at,released_at,release_reason,freed_bytes)
          VALUES (${repo},${item.name},'','unrecorded',${new Date(item.active_at ?? Date.now())},${now},${item.reason},${item.bytes}) ON CONFLICT DO NOTHING`;
      }
      for (const item of items) {
        if (worktrees) await worktreesRemoved(sql, repo, [item.name], item.reason);
        // A task directory's plan of the worktree it was to get (#769) goes with the directory.
        else await sql`DELETE FROM worktree_plans WHERE repository_id=${repo} AND workspace_id=${item.name}`;
      }
    });
  }
  private async project(repo: string) {
    const environment = await this.manager.call('GET', '/v1/projects/' + repo);
    if (!environment || !['ready', 'busy'].includes(environment.state)) return;
    const prs = await pullRequests(this.store, repo);
    const tasks = await this.pass(repo, environment.generation, prs, false), worktrees = await this.pass(repo, environment.generation, prs, true);
    const removed = tasks.removed + worktrees.removed, bytes = tasks.bytes + worktrees.bytes, skipped = tasks.skipped + worktrees.skipped;
    const reasons: Record<string, number> = {};
    for (const map of [tasks.reasons, worktrees.reasons]) for (const [reason, n] of Object.entries(map)) reasons[reason] = (reasons[reason] ?? 0) + n;
    const reasonSummary = Object.entries(reasons).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([r, n]) => `${r}=${n}`).join(', ');
    if (removed || skipped || reasonSummary) console.log(`[workspaces] project ${repo}: removed ${tasks.removed} task directories and ${worktrees.removed} worktrees (${Math.round(bytes / 1024 / 1024)} MiB), ${skipped} skipped${reasonSummary ? ` (${reasonSummary})` : ''}; ${tasks.total} and ${worktrees.total} were there`);
    // What this sweep freed, for the storage page (#671).
    // Only this project's entry changes: another process's sweep of another project keeps its own.
    await this.store.settings.merge('workspace_cleanup', { [repo]: { at: new Date().toISOString(), removed, bytes, skipped, reasons } });
    return { removed, bytes };
  }
  // One kind of directory on the computer: the task directories, or the shared worktrees (#769), each listed and removed
  // through its own runner calls. A worktree's rows (kind 'worktree') come from its bindings; the same retention applies.
  private async pass(repo: string, generation: number, prs: PullRequests, worktrees: boolean): Promise<{ removed: number; bytes: number; skipped: number; total: number; reasons: Record<string, number> }> {
    const listing = await this.runner(repo, generation, { type: worktrees ? 'worktrees_list' : 'tasks_list' }, 10 * 60_000);
    const entries: Listed[] = (Array.isArray(listing?.entries) ? listing.entries : [])
      .filter((entry: any) => workspaceId.test(String(entry?.name)) && Number.isSafeInteger(entry.active_at));
    const reasonCounts: Record<string, number> = {};
    const countReason = (reason: string) => { reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1; };
    const now = Date.now(), before = new Date(now - hour);
    // With the whole directory listed, recorded workspaces it lacks are gone (removed by hand, or a reset started a new
    // work volume). A record younger than an hour may be one whose directory the runner is creating right now.
    if (listing?.total === entries.length) {
      const present = new Set(entries.map(entry => entry.name)), sql = this.store.pg.sql;
      const gone = (await sql`SELECT DISTINCT workspace_id FROM task_workspaces WHERE repository_id=${repo} AND released_at IS NULL AND created_at<${before}
        AND ${worktrees ? sql`kind='worktree'` : sql`kind<>'worktree'`}`)
        .filter(row => !present.has(String(row.workspace_id))).map(row => ({ name: String(row.workspace_id), bytes: null, reason: 'missing' }));
      if (gone.length) { await this.release(repo, gone, worktrees); for (const item of gone) countReason(item.reason); }
    }
    const planned = await removableWorkspaces(this.store, repo, entries, now, prs);
    let removed = 0, bytes = 0, skipped = 0;
    for (let index = 0; index < planned.length && !this.closing; index += sweepLimits.batch) {
      if (index) await new Promise(resolve => setTimeout(resolve, this.options.pauseMs ?? sweepLimits.pauseMs));
      const slice = planned.slice(index, index + sweepLimits.batch);
      // Decided again right before sending: since the listing a task may have started using one of them, also while the
      // records were read.
      const batch = (await removableWorkspaces(this.store, repo, slice, Date.now(), prs))
        .filter(entry => Date.now() - (lastUse.get(`${repo}:${entry.name}`) ?? 0) >= workspaceRetention.quietMs);
      if (!batch.length) continue;
      const keys = batch.map(entry => `${repo}:${entry.name}`); for (const key of keys) removing.add(key);
      let result: any;
      try { result = await this.runner(repo, generation, { type: worktrees ? 'worktrees_remove' : 'tasks_remove', entries: batch.map(({ name, active_at }) => ({ name, active_at })) }, 60 * 60_000); }
      finally { for (const key of keys) removing.delete(key); }
      const reasons = new Map(batch.map(entry => [entry.name, entry])), done: { name: string; bytes: number | null; reason: string; active_at?: number }[] = [];
      for (const item of Array.isArray(result?.removed) ? result.removed : []) if (reasons.has(item.name)) {
        const reason = reasons.get(item.name)!.reason;
        done.push({ name: item.name, bytes: Number.isSafeInteger(item.bytes) ? item.bytes : null, reason, active_at: reasons.get(item.name)!.active_at });
        removed++; bytes += Number.isSafeInteger(item.bytes) ? item.bytes : 0; countReason(reason);
      }
      for (const item of Array.isArray(result?.skipped) ? result.skipped : []) {
        if (item?.reason === 'missing' && reasons.has(item.name)) { done.push({ name: item.name, bytes: null, reason: 'missing', active_at: reasons.get(item.name)!.active_at }); countReason('missing'); }
        else skipped++;
      }
      if (done.length) await this.release(repo, done, worktrees);
    }
    return { removed, bytes, skipped, total: Number(listing?.total ?? entries.length), reasons: reasonCounts };
  }
}
