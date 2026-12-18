import type { Store } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import { fail, HttpError, type Json } from '../core/security.js';
import { repository, type Actor } from '../app/auth.js';
import { effectiveRepositories, principalHolds } from '../identity/authorization.js';
import { displayName } from '../projects/responsibilities.js';
import { taskOriginsForDisplay } from '../tasks/origin-display.js';
import { collectDecisionSources, type DecisionSource } from './sources.js';

// The decision read model (#55 §4). A GET answers from the durable items and from the current sources of the projects it
// touches; it writes no row, materializes no item and calls no GitHub, and it runs in a read-only repeatable-read
// transaction so that the items and the sources it compares come from one snapshot.
//
// An item is shown only while what it was projected from still asks for a decision (its source is in the project's
// current sources) and only to a caller who may read the project now: neither a closed object, nor a task that stopped
// waiting, nor a revoked grant waits for the projection to catch up. Items that ended are history: they are listed by
// the sequence of the event that ended them, keep no copy of the decision, and say so when the source is gone.

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const LIVE_STATUSES = ['active', 'overdue'];
const TERMINAL_STATUSES = ['resolved', 'superseded', 'closed', 'expired'];

export type DecisionCursor =
  | { kind: 'item'; first_seen_at: Date; id: string }
  | { kind: 'event'; seq: string };

/** The cursor a client sends back as `before`: versioned base64url of `(first_seen_at,id)`, or of `(seq)` for history. */
export function encodeDecisionCursor(cursor: DecisionCursor): string {
  const payload = cursor.kind === 'item' ? ['i', cursor.first_seen_at.toISOString(), cursor.id] : ['e', cursor.seq];
  return `v1.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
}

/** Strictly validated: anything that is not exactly what `encodeDecisionCursor` writes is refused, never ignored. */
export function decodeDecisionCursor(raw: unknown, kind: 'item' | 'event'): DecisionCursor {
  const invalid = (): never => fail(400, 'decision_invalid', 'before');
  if (typeof raw !== 'string' || raw.length > 512 || !/^v1\.[A-Za-z0-9_-]+$/.test(raw)) return invalid();
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(raw.slice(3), 'base64url').toString('utf8')); } catch { return invalid(); }
  if (!Array.isArray(parsed) || parsed[0] !== (kind === 'item' ? 'i' : 'e')) return invalid();
  if (kind === 'item') {
    if (parsed.length !== 3 || typeof parsed[1] !== 'string' || typeof parsed[2] !== 'string') return invalid();
    const at = new Date(parsed[1]);
    if (!Number.isFinite(at.getTime()) || at.toISOString() !== parsed[1]) return invalid();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(parsed[2])) return invalid();
    return { kind: 'item', first_seen_at: at, id: parsed[2] };
  }
  if (parsed.length !== 2 || typeof parsed[1] !== 'string' || !/^[1-9]\d{0,18}$/.test(parsed[1])) return invalid();
  return { kind: 'event', seq: parsed[1] };
}

export type DecisionStatus = 'live' | 'active' | 'overdue' | 'history';

export interface DecisionScope {
  /** The projects the caller may read now. */
  projects: readonly string[];
  /** The caller's own live assignments (`mine`), or null for a project's backlog. */
  principal: string | null;
  repositoryId: string | null;
  componentId: string | null;
  assignedTo: string | null;
  unassigned: boolean;
  status: DecisionStatus;
  limit: number;
  before: DecisionCursor | null;
}

export interface DecisionQueryInput {
  status: DecisionStatus;
  limit: number;
  before: DecisionCursor | null;
  repositoryId?: string | null;
  componentId?: string | null;
  assignedTo?: string | null;
  unassigned?: boolean;
}

function parseStatus(raw: string | null): DecisionStatus {
  if (raw === null || raw === '') return 'live';
  if (raw === 'active' || raw === 'overdue' || raw === 'history') return raw;
  return fail(400, 'decision_invalid', 'status');
}

function parseLimit(raw: string | null): number {
  if (raw === null || raw === '') return DEFAULT_LIMIT;
  // Digits only: `1e1` and `20.0` are not a page size a client was given.
  if (!/^[1-9]\d{0,2}$/.test(raw) || Number(raw) > MAX_LIMIT) fail(400, 'decision_invalid', 'limit');
  return Number(raw);
}

const parseId = (raw: string | null, field: string): string | null => {
  if (raw === null || raw === '') return null;
  if (raw.length > 64 || !/^[A-Za-z0-9:_-]+$/.test(raw)) fail(400, 'decision_invalid', field);
  return raw;
};

/** The list parameters of `mine` and of a project's backlog, each strictly validated. */
export function parseDecisionQuery(url: URL, input: { backlog: boolean }): DecisionQueryInput {
  const status = parseStatus(url.searchParams.get('status'));
  const before = url.searchParams.get('before');
  return {
    status,
    limit: parseLimit(url.searchParams.get('limit')),
    before: before === null || before === '' ? null : decodeDecisionCursor(before, status === 'history' ? 'event' : 'item'),
    repositoryId: input.backlog ? null : parseId(url.searchParams.get('repository_id'), 'repository_id'),
    componentId: input.backlog ? parseId(url.searchParams.get('component_id'), 'component_id') : null,
    assignedTo: input.backlog ? parseId(url.searchParams.get('principal_id'), 'principal_id') : null,
    unassigned: input.backlog && url.searchParams.get('unassigned') === '1',
  };
}

interface ItemRow {
  id: string; repository_id: string; source_key: string; generation: number; source_fingerprint: string; source_type: string;
  object_number: number | null; task_id: string | null; status: string; priority: string;
  first_seen_at: Date; due_at: Date; revision: string; route_epoch: string; resolved_at: Date | null; terminal_reason: string | null;
  terminal_seq: string | null;
}

const itemRow = (row: Record<string, unknown>): ItemRow => ({
  id: String(row.id),
  repository_id: String(row.repository_id),
  source_key: String(row.source_key),
  generation: Number(row.generation),
  source_fingerprint: String(row.source_fingerprint),
  source_type: String(row.source_type),
  object_number: row.object_number === null || row.object_number === undefined ? null : Number(row.object_number),
  task_id: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
  status: String(row.status),
  priority: String(row.priority),
  first_seen_at: new Date(row.first_seen_at as string | Date),
  due_at: new Date(row.due_at as string | Date),
  revision: String(row.revision),
  route_epoch: String(row.route_epoch),
  resolved_at: row.resolved_at === null || row.resolved_at === undefined ? null : new Date(row.resolved_at as string | Date),
  terminal_reason: row.terminal_reason === null || row.terminal_reason === undefined ? null : String(row.terminal_reason),
  terminal_seq: row.terminal_seq === null || row.terminal_seq === undefined ? null : String(row.terminal_seq),
});

const iso = (value: Date | null): string | null => value ? value.toISOString() : null;

/** The current sources of each project, keyed by repository and then by source id: one pass over every project asked for. */
export async function currentDecisionSources(sql: Queryable, repositories: readonly string[]): Promise<Map<string, Map<string, DecisionSource>>> {
  const ids = [...new Set(repositories)];
  const map = new Map<string, Map<string, DecisionSource>>(ids.map(id => [id, new Map<string, DecisionSource>()]));
  for (const source of await collectDecisionSources(ids, { sql })) {
    const byKey = map.get(source.repository_id) ?? new Map<string, DecisionSource>();
    byKey.set(source.id, source);
    map.set(source.repository_id, byKey);
  }
  return map;
}

interface AssignmentRow { item_id: string; principal_id: string; reason_code: string; assigned_by: string | null; assigned_at: Date }

/**
 * The items a page shows, each with the card its source shows now, the routing explanation and whether the caller may
 * answer. `now` is the clock of the read's snapshot, so a page and its counts agree on what is overdue.
 */
async function buildItems(store: Store, user: Actor, sql: Queryable, rows: ItemRow[],
  sources: Map<string, Map<string, DecisionSource>>, now: Date): Promise<Json[]> {
  if (!rows.length) return [];
  const ids = rows.map(row => row.id);
  const assignments = (await sql`SELECT item_id, principal_id, reason_code, assigned_by, assigned_at FROM decision_assignments
    WHERE item_id = ANY(${ids}::text[]) AND ended_at IS NULL ORDER BY principal_id, id`)
    .map(row => ({
      item_id: String(row.item_id), principal_id: String(row.principal_id), reason_code: String(row.reason_code),
      assigned_by: row.assigned_by === null || row.assigned_by === undefined ? null : String(row.assigned_by),
      assigned_at: new Date(row.assigned_at as string | Date),
    } satisfies AssignmentRow));
  const components = new Map<string, { id: string; name: string }[]>();
  for (const row of await sql`SELECT c.item_id, c.component_id, p.name FROM decision_item_components c
    JOIN project_components p ON p.id = c.component_id AND p.repository_id = c.repository_id
    WHERE c.item_id = ANY(${ids}::text[]) ORDER BY p.name_key, c.component_id`) {
    const list = components.get(String(row.item_id)) ?? [];
    list.push({ id: String(row.component_id), name: String(row.name) });
    components.set(String(row.item_id), list);
  }
  const origins = await taskOriginsForDisplay(store, [...new Set(rows.map(row => row.task_id).filter((id): id is string => !!id))], true);

  return rows.map(row => {
    const source = sources.get(row.repository_id)?.get(row.source_key);
    const live = assignments.filter(assignment => assignment.item_id === row.id);
    // The caller's own row explains their own queue; a backlog page explains the item with its first row.
    const mine = live.find(assignment => assignment.principal_id === user.id) ?? live[0] ?? null;
    const tenant = store.directory.project(row.repository_id)?.tenant_id ?? null;
    const terminal = row.status !== 'active' && row.status !== 'overdue';
    const routing = {
      reason_code: mine?.reason_code ?? 'unassigned',
      components: components.get(row.id) ?? [],
      assigned_by: mine?.assigned_by ?? null,
      assigned_by_name: mine?.assigned_by ? displayName(store, mine.assigned_by) : null,
      assigned_at: iso(mine?.assigned_at ?? null),
      due_at: row.due_at.toISOString(),
      assignees: live.map(assignment => ({ principal_id: assignment.principal_id, display_name: displayName(store, assignment.principal_id) })),
    };
    const durable: Json = {
      id: row.id,
      source_key: row.source_key,
      source_fingerprint: row.source_fingerprint,
      generation: row.generation,
      repository_id: row.repository_id,
      source_type: row.source_type,
      object_number: row.object_number,
      task_id: row.task_id,
      priority: row.priority,
      revision: row.revision,
      status: terminal ? row.status : (row.due_at.getTime() <= now.getTime() ? 'overdue' : 'active'),
      first_seen_at: row.first_seen_at.toISOString(),
      due_at: row.due_at.toISOString(),
      resolved_at: iso(row.resolved_at),
      terminal_reason: row.terminal_reason,
      routing,
      can_respond: !!source?.can_respond_directly && principalHolds(store.directory, user.id, 'tasks.write', tenant, row.repository_id),
      content_available: !!source,
    };
    if (!source) return { ...durable, decision: null, origin: null };
    // The card as the workbench shows it; its `id` is the source id, which the item carries as `source_key`.
    const { fingerprint: _fingerprint, task_revision: _taskRevision, ...card } = source;
    return { ...card, ...durable, origin: row.task_id ? origins.get(row.task_id) ?? null : null };
  });
}

const emptyPage = (): Json => ({ items: [], total: 0, counts: { active: 0, overdue: 0 }, next_before: null });

/**
 * One page of the read model. The candidates are the items of the scope; the validity predicate (the source still asks
 * for a decision) and the caller's current read access are applied before anything is counted, so `total` and `counts`
 * are independent of the page and of the cursor, and a personal count is a count of items, never of rows.
 */
export async function readDecisionPage(store: Store, user: Actor, scope: DecisionScope): Promise<Json> {
  const projects = [...new Set(scope.projects)];
  if (!projects.length) return emptyPage();
  const history = scope.status === 'history';
  return store.pg.transaction(async () => {
    const sql = store.pg.sql;
    if (scope.before && scope.before.kind !== (history ? 'event' : 'item')) fail(400, 'decision_invalid', 'before');
    const candidates = await sql`
      SELECT DISTINCT i.id, i.repository_id, i.source_key
      FROM decision_items i
      WHERE i.repository_id = ANY(${projects}::text[])
        AND i.status = ANY(${(history ? TERMINAL_STATUSES : LIVE_STATUSES)}::text[])
        ${scope.repositoryId ? sql`AND i.repository_id = ${scope.repositoryId}` : sql``}
        ${scope.principal ? sql`AND EXISTS (SELECT 1 FROM decision_assignments a WHERE a.item_id = i.id AND a.principal_id = ${scope.principal}
          ${history ? sql`` : sql`AND a.ended_at IS NULL`})` : sql``}
        ${scope.componentId ? sql`AND EXISTS (SELECT 1 FROM decision_item_components c WHERE c.item_id = i.id AND c.component_id = ${scope.componentId})` : sql``}
        ${scope.assignedTo ? sql`AND EXISTS (SELECT 1 FROM decision_assignments a WHERE a.item_id = i.id AND a.principal_id = ${scope.assignedTo}
          ${history ? sql`` : sql`AND a.ended_at IS NULL`})` : sql``}
        ${scope.unassigned ? sql`AND NOT EXISTS (SELECT 1 FROM decision_assignments a WHERE a.item_id = i.id
          ${history ? sql`` : sql`AND a.ended_at IS NULL`})` : sql``}`;
    if (!candidates.length) return emptyPage();

    const sources = history ? new Map<string, Map<string, DecisionSource>>() : await currentDecisionSources(sql, candidates.map(row => String(row.repository_id)));
    const valid = candidates.filter(row => history || sources.get(String(row.repository_id))?.has(String(row.source_key)));
    const ids = valid.map(row => String(row.id));
    if (!ids.length) return emptyPage();

    const [clock] = await sql`SELECT now() AS now`;
    const now = new Date(clock!.now as string | Date);
    const counts = { active: 0, overdue: 0 };
    if (!history) {
      const [row] = await sql`SELECT count(*) FILTER (WHERE due_at > now())::int AS active, count(*) FILTER (WHERE due_at <= now())::int AS overdue
        FROM decision_items WHERE id = ANY(${ids}::text[])`;
      counts.active = Number(row?.active ?? 0);
      counts.overdue = Number(row?.overdue ?? 0);
    }
    const total = scope.status === 'active' ? counts.active : scope.status === 'overdue' ? counts.overdue : ids.length;

    const page = history
      ? await sql`
        SELECT i.id, i.repository_id, i.source_key, i.generation, i.source_fingerprint, i.source_type, i.object_number, i.task_id,
          i.status, i.priority, i.first_seen_at, i.due_at, i.revision::text AS revision, i.route_epoch::text AS route_epoch,
          i.resolved_at, i.terminal_reason, e.seq::text AS terminal_seq
        FROM decision_items i
        JOIN (SELECT item_id, max(seq) AS seq FROM decision_events WHERE item_id = ANY(${ids}::text[]) AND kind = ANY(${TERMINAL_STATUSES}::text[]) GROUP BY item_id) e ON e.item_id = i.id
        WHERE i.id = ANY(${ids}::text[])
          ${scope.before?.kind === 'event' ? sql`AND e.seq < ${scope.before.seq}::bigint` : sql``}
        ORDER BY e.seq DESC
        LIMIT ${scope.limit + 1}`
      : await sql`
        SELECT id, repository_id, source_key, generation, source_fingerprint, source_type, object_number, task_id,
          status, priority, first_seen_at, due_at, revision::text AS revision, route_epoch::text AS route_epoch,
          resolved_at, terminal_reason, NULL::text AS terminal_seq
        FROM decision_items
        WHERE id = ANY(${ids}::text[])
          ${scope.status === 'active' ? sql`AND due_at > now()` : scope.status === 'overdue' ? sql`AND due_at <= now()` : sql``}
          ${scope.before?.kind === 'item' ? sql`AND (first_seen_at, id) < (${scope.before.first_seen_at}::timestamptz, ${scope.before.id})` : sql``}
        ORDER BY first_seen_at DESC, id DESC
        LIMIT ${scope.limit + 1}`;
    const rows = page.map(row => itemRow(row as Record<string, unknown>));
    const shown = rows.slice(0, scope.limit);
    const last = shown.at(-1);
    const nextBefore = rows.length > scope.limit && last
      ? encodeDecisionCursor(history ? { kind: 'event', seq: last.terminal_seq! } : { kind: 'item', first_seen_at: last.first_seen_at, id: last.id })
      : null;
    return { items: await buildItems(store, user, sql, shown, sources, now), total, counts, next_before: nextBefore };
  }, { isolation: 'repeatable read', readOnly: true });
}

/** `GET /api/decisions/mine`: the caller's live assignments, or the ones that ended (`status=history`). */
export async function myDecisions(store: Store, user: Actor, url: URL): Promise<Json> {
  const query = parseDecisionQuery(url, { backlog: false });
  return readDecisionPage(store, user, {
    projects: user.context ? effectiveRepositories(store, user.context) : [],
    principal: user.id,
    repositoryId: query.repositoryId ?? null,
    componentId: null,
    assignedTo: null,
    unassigned: false,
    status: query.status,
    limit: query.limit,
    before: query.before,
  });
}

/** `GET /api/repositories/:id/decisions`: the project's whole backlog. It never counts toward anyone's personal badge. */
export async function projectDecisions(store: Store, user: Actor, project: string, url: URL): Promise<Json> {
  repository(store, user, project);
  const query = parseDecisionQuery(url, { backlog: true });
  return readDecisionPage(store, user, {
    projects: [project],
    principal: null,
    repositoryId: null,
    componentId: query.componentId ?? null,
    assignedTo: query.assignedTo ?? null,
    unassigned: query.unassigned === true,
    status: query.status,
    limit: query.limit,
    before: query.before,
  });
}

/** An item the caller may not see is not there: a hidden id and an unknown one are the same 404. */
export async function visibleDecisionItem(store: Store, user: Actor, sql: Queryable, id: string, lock = false): Promise<ItemRow> {
  const [row] = await sql`SELECT id, repository_id, source_key, generation, source_fingerprint, source_type, object_number, task_id,
    status, priority, first_seen_at, due_at, revision::text AS revision, route_epoch::text AS route_epoch, resolved_at, terminal_reason
    FROM decision_items WHERE id = ${id} ${lock ? sql`FOR UPDATE` : sql``}`;
  if (!row) return fail(404, 'decision_not_found');
  try { repository(store, user, String(row.repository_id)); }
  catch (error) { if (error instanceof HttpError) fail(404, 'decision_not_found'); throw error; }
  return itemRow(row as Record<string, unknown>);
}

/** One item as the list shows it, read through `sql` (a write answers with what its own transaction holds). */
export async function decisionItemView(store: Store, user: Actor, sql: Queryable, id: string): Promise<Json> {
  const item = await visibleDecisionItem(store, user, sql, id);
  const sources = await currentDecisionSources(sql, [item.repository_id]);
  const [clock] = await sql`SELECT now() AS now`;
  const [view] = await buildItems(store, user, sql, [item], sources, new Date(clock!.now as string | Date));
  return view!;
}

/** `GET /api/decisions/:id/events`: what happened to an item, newest first, read-only. */
export async function decisionEvents(store: Store, user: Actor, id: string, url: URL): Promise<Json> {
  const before = url.searchParams.get('before');
  const cursor = before === null || before === '' ? null : decodeDecisionCursor(before, 'event');
  const limit = parseLimit(url.searchParams.get('limit'));
  return store.pg.transaction(async () => {
    const sql = store.pg.sql;
    await visibleDecisionItem(store, user, sql, id);
    const rows = await sql`SELECT seq::text AS seq, kind, actor_id, at, data FROM decision_events
      WHERE item_id = ${id} ${cursor?.kind === 'event' ? sql`AND seq < ${cursor.seq}::bigint` : sql``}
      ORDER BY seq DESC LIMIT ${limit + 1}`;
    const [total] = await sql`SELECT count(*)::int AS n FROM decision_events WHERE item_id = ${id}`;
    const shown = rows.slice(0, limit);
    const last = shown.at(-1);
    return {
      items: shown.map(row => ({
        seq: String(row.seq), kind: String(row.kind),
        actor_id: row.actor_id === null || row.actor_id === undefined ? null : String(row.actor_id),
        actor_name: row.actor_id === null || row.actor_id === undefined ? null : displayName(store, String(row.actor_id)),
        at: new Date(row.at as string | Date).toISOString(), data: row.data ?? {},
      })),
      total: Number(total?.n ?? 0),
      next_before: rows.length > limit && last ? encodeDecisionCursor({ kind: 'event', seq: String(last.seq) }) : null,
    };
  }, { isolation: 'repeatable read', readOnly: true });
}

/**
 * The two counts a workbench shows beside its cards: every live item of the projects in scope, and the ones routed to
 * one person, per project and in all. Both are counted by item after the validity predicate, so a person who shares an
 * item with another is counted once and a badge is never the length of a page.
 */
export async function decisionCounts(store: Store, input: {
  projects: readonly string[];
  principal: string;
  sources: Map<string, readonly DecisionSource[]>;
}): Promise<{ my: number; all: number; byProject: Map<string, { my: number; all: number }> }> {
  const projects = [...new Set(input.projects)];
  const byProject = new Map<string, { my: number; all: number }>();
  const empty = { my: 0, all: 0, byProject };
  if (!projects.length) return empty;
  const sql = store.pg.sql;
  const items = await sql`SELECT id, repository_id, source_key FROM decision_items
    WHERE repository_id = ANY(${projects}::text[]) AND status = ANY(${LIVE_STATUSES}::text[])`;
  const valid = items.filter(row => input.sources.get(String(row.repository_id))?.some(source => source.id === String(row.source_key)));
  if (!valid.length) return empty;
  const ids = valid.map(row => String(row.id));
  const mine = new Set((await sql`SELECT item_id FROM decision_assignments
    WHERE item_id = ANY(${ids}::text[]) AND principal_id = ${input.principal} AND ended_at IS NULL`).map(row => String(row.item_id)));
  let my = 0;
  for (const row of valid) {
    const project = byProject.get(String(row.repository_id)) ?? { my: 0, all: 0 };
    project.all++;
    if (mine.has(String(row.id))) { project.my++; my++; }
    byProject.set(String(row.repository_id), project);
  }
  return { my, all: ids.length, byProject };
}
