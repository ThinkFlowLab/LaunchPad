import type { Store } from '../storage/database.js';
import type { Queryable, TransactionSql } from '../db/database.js';
import { randomId } from '../core/security.js';
import { loadIdentityView } from '../identity/directory.js';
import { matchComponents } from '../projects/responsibility-rules.js';
import { collectDecisionSources, type DecisionSource } from './sources.js';
import { loadProjectRouting } from './routing.js';
import { loadSourceFacts } from './evidence.js';

// The durable projection of a project's decisions (#55 §3.2). A GET never materializes anything; this worker does, and
// only from what the control database already holds — it calls no GitHub and reads no browser request.
//
// One project at a time: a lease on its `decision_sync_jobs` row keeps two workers apart, and the transaction that
// writes the items takes a project lock, so an assignment cannot be recomputed while another worker recomputes it.
// The lease is taken in a short transaction of its own, so the snapshot read (the slow part) holds no row lock that a
// task's status change would have to wait for. A failed snapshot leaves every item untouched and only records why.
//
// Closing an item because its source is gone happens after a complete snapshot only. A source that is not in the
// snapshot any more is never revived: the next question about the same source is the next generation.
//
// The write transaction runs at `repeatable read`: its sources, their facts, the routing and the closing reasons all
// come from one snapshot. A source change committed while the snapshot is being read is therefore in none of it, and
// the transaction that then writes a row the change also wrote ends with a serialization failure, which
// `Database.transaction` retries from the start — a card of one moment is never stored with a fingerprint, a routing or
// a closing reason of another. The dirty mark of that change is committed with it, so the retry sees the new state.

/** The hours a decision may wait, by priority; an unknown priority is treated as P2. Continuous UTC hours. */
export const decisionSlaHours: Record<string, number> = { P0: 24, P1: 72, P2: 120, P3: 168 };

export function decisionDueAt(firstSeen: Date, priority: string): Date {
  const hours = decisionSlaHours[priority] ?? decisionSlaHours.P2!;
  return new Date(firstSeen.getTime() + hours * 3_600_000);
}

/** Being late never approves anything: an overdue item is still waiting for a person. */
export const isOverdue = (dueAt: Date, now: Date) => dueAt.getTime() <= now.getTime();

const LEASE_MS = 120_000;
const RETRY_MS = 60_000;
const SPACING_MS = 5_000;

interface LiveItem {
  id: string;
  source_key: string;
  generation: number;
  source_fingerprint: string;
  source_type: string;
  object_number: number | null;
  task_id: string | null;
  priority: string;
  first_seen_at: Date;
  due_at: Date;
  revision: string;
  route_epoch: string;
}

const liveItem = (row: Record<string, unknown>): LiveItem => ({
  id: String(row.id),
  source_key: String(row.source_key),
  generation: Number(row.generation),
  source_fingerprint: String(row.source_fingerprint),
  source_type: String(row.source_type),
  object_number: row.object_number === null || row.object_number === undefined ? null : Number(row.object_number),
  task_id: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
  priority: String(row.priority),
  first_seen_at: new Date(row.first_seen_at as string | Date),
  due_at: new Date(row.due_at as string | Date),
  revision: String(row.revision),
  route_epoch: String(row.route_epoch),
});

async function writeEvent(sql: Queryable, itemId: string, kind: string, actorId: string | null, data: Record<string, unknown>): Promise<void> {
  await sql`INSERT INTO decision_events (item_id, kind, actor_id, data) VALUES (${itemId}, ${kind}, ${actorId}, ${sql.json(data)})`;
}

async function nextGeneration(sql: Queryable, repositoryId: string, sourceKey: string): Promise<number> {
  const [row] = await sql`SELECT coalesce(max(generation), 0) + 1 AS next FROM decision_items WHERE repository_id = ${repositoryId} AND source_key = ${sourceKey}`;
  return Number(row?.next ?? 1);
}

async function createItem(sql: TransactionSql, repositoryId: string, source: DecisionSource, now: Date): Promise<LiveItem> {
  const id = randomId();
  const dueAt = decisionDueAt(now, source.priority);
  const [row] = await sql`INSERT INTO decision_items (id, repository_id, source_key, generation, source_fingerprint, source_type,
      object_number, task_id, status, priority, first_seen_at, due_at)
    VALUES (${id}, ${repositoryId}, ${source.id}, ${await nextGeneration(sql, repositoryId, source.id)}, ${source.fingerprint}, ${source.source_type},
      ${source.object_number}, ${source.task_id}, 'active', ${source.priority}, ${now}, ${dueAt})
    RETURNING id, source_key, generation, source_fingerprint, source_type, object_number, task_id, priority, first_seen_at, due_at, revision::text AS revision, route_epoch::text AS route_epoch`;
  const item = liveItem(row as Record<string, unknown>);
  await writeEvent(sql, item.id, 'created', null, { source_key: item.source_key, generation: item.generation, priority: item.priority, due_at: item.due_at.toISOString() });
  return item;
}

/** Ends an item for good: its assignments end with it, and the reason is enumerated, never a copy of the decision. */
async function endItem(sql: Queryable, item: LiveItem, status: 'resolved' | 'superseded' | 'closed' | 'expired', reason: string, actorId: string | null, data: Record<string, unknown> = {}): Promise<void> {
  await sql`UPDATE decision_items SET status = ${status}, resolved_at = now(), terminal_reason = ${reason}, revision = revision + 1 WHERE id = ${item.id}`;
  await sql`UPDATE decision_assignments SET ended_at = now(), ended_reason = ${reason} WHERE item_id = ${item.id} AND ended_at IS NULL`;
  await writeEvent(sql, item.id, status, actorId, { reason, ...data });
}

/**
 * Recomputes what an item belongs to and who answers for it. Returns whether anything changed; a change raises the
 * item's revision, so a writer that read the item before it is told to read it again.
 */
async function applyRouting(
  sql: TransactionSql,
  routing: Awaited<ReturnType<typeof loadProjectRouting>>,
  repositoryId: string,
  item: LiveItem,
  facts: { labels: string[]; paths: string[] },
  created: boolean,
): Promise<boolean> {
  const matched = matchComponents(routing.components, facts);
  const wanted = new Set(matched.map(component => component.id));
  const current = new Set((await sql`SELECT component_id FROM decision_item_components WHERE item_id = ${item.id}`).map(row => String(row.component_id)));
  let componentsChanged = false;
  for (const componentId of current) {
    if (wanted.has(componentId)) continue;
    await sql`DELETE FROM decision_item_components WHERE item_id = ${item.id} AND component_id = ${componentId}`;
    componentsChanged = true;
  }
  for (const componentId of wanted) {
    if (current.has(componentId)) continue;
    await sql`INSERT INTO decision_item_components (item_id, repository_id, component_id) VALUES (${item.id}, ${repositoryId}, ${componentId})`;
    componentsChanged = true;
  }
  // An item this snapshot created carries what it was created with: nothing changed, so nothing is recorded as a change.
  if (componentsChanged && !created) {
    await sql`UPDATE decision_items SET revision = revision + 1 WHERE id = ${item.id}`;
    await writeEvent(sql, item.id, 'components_changed', null, { component_ids: [...wanted].sort() });
  }
  const assignmentsChanged = await syncAssignments(sql, routing, item, matched.map(component => ({ id: component.id, name: component.name })));
  return (componentsChanged && !created) || assignmentsChanged;
}

/**
 * Makes the live assignments of an item the ones its route names now: the first layer with an eligible person, keeping
 * the rows that already say the same thing. An explicitly assigned person who may no longer be routed to leaves at
 * once and the route falls back by itself. Returns whether anything changed; a change raises the item's revision, so a
 * writer that read the item before it is told to read it again.
 */
export async function syncAssignments(
  sql: TransactionSql,
  routing: Awaited<ReturnType<typeof loadProjectRouting>>,
  item: { id: string; route_epoch: string },
  itemComponents: readonly { id: string; name: string }[],
): Promise<boolean> {
  const live = (await sql`SELECT id, principal_id, reason_code, assigned_by, assigned_at FROM decision_assignments
    WHERE item_id = ${item.id} AND ended_at IS NULL ORDER BY principal_id, id`).map(row => ({
    id: String(row.id), principal_id: String(row.principal_id), reason_code: String(row.reason_code),
  }));
  const explicitRow = live.find(row => row.reason_code === 'explicit_assignee') ?? null;
  const explicitEligible = explicitRow ? routing.eligible(explicitRow.principal_id) : false;
  const route = routing.route(itemComponents, explicitRow ? { principal_id: explicitRow.principal_id, eligible: explicitEligible } : null);

  const wantedAssignees = new Set(route.principal_ids);
  const kept = new Set<string>();
  let changed = false;
  for (const row of live) {
    if (wantedAssignees.has(row.principal_id) && row.reason_code === route.reason_code) { kept.add(row.principal_id); continue; }
    // A person who may no longer be routed to leaves the item at once; everyone else leaves because the route moved.
    const reason = row.reason_code === 'explicit_assignee' && !explicitEligible ? 'ineligible' : 'rerouted';
    await sql`UPDATE decision_assignments SET ended_at = now(), ended_reason = ${reason} WHERE id = ${row.id}`;
    changed = true;
  }
  for (const principal of [...wantedAssignees].sort()) {
    if (kept.has(principal)) continue;
    await sql`INSERT INTO decision_assignments (id, item_id, principal_id, route_epoch, reason_code)
      VALUES (${randomId()}, ${item.id}, ${principal}, ${item.route_epoch}, ${route.reason_code})`;
    changed = true;
  }
  if (changed) {
    await sql`UPDATE decision_items SET revision = revision + 1 WHERE id = ${item.id}`;
    await writeEvent(sql, item.id, 'routed', null, {
      reason_code: route.reason_code, principal_ids: route.principal_ids, component_ids: itemComponents.map(component => component.id).sort(),
    });
  }
  return changed;
}

/**
 * The routing of a project as `sql` sees it: its components and responsibilities, with the eligibility of every holder
 * and of every person an item is assigned to now, read in the caller's transaction.
 */
export async function routingForProject(sql: TransactionSql, repositoryId: string, tenant: string | null, extra: readonly string[] = []) {
  const principals = new Set(extra);
  for (const row of await sql`SELECT principal_id FROM project_responsibilities WHERE repository_id = ${repositoryId} AND revoked_at IS NULL`) principals.add(String(row.principal_id));
  for (const row of await sql`SELECT DISTINCT a.principal_id FROM decision_assignments a JOIN decision_items i ON i.id = a.item_id
    WHERE i.repository_id = ${repositoryId} AND a.ended_at IS NULL`) principals.add(String(row.principal_id));
  return loadProjectRouting(sql, await loadIdentityView(sql, [...principals]), repositoryId, tenant);
}

/** Why a source that is no longer in a complete snapshot stopped asking for a decision. */
async function closingReason(sql: Queryable, repositoryId: string, item: LiveItem): Promise<{ status: 'closed' | 'expired'; reason: string }> {
  const [row] = await sql`SELECT
    (SELECT github_state FROM board_objects o WHERE o.repository_id = ${repositoryId} AND o.object_type = ${item.source_type} AND o.object_number = ${item.object_number}) AS object_state,
    (SELECT status FROM tasks t WHERE t.id = ${item.task_id}) AS task_status`;
  if (item.source_type !== 'task' && String(row?.object_state ?? '') === 'closed') return { status: 'closed', reason: 'object_closed' };
  if (item.task_id === null) return { status: 'expired', reason: 'source_removed' };
  if (row?.task_status === null || row?.task_status === undefined) return { status: 'expired', reason: 'source_removed' };
  if (String(row.task_status) === 'cancelled') return { status: 'closed', reason: 'task_cancelled' };
  return { status: 'expired', reason: 'source_no_longer_requires_decision' };
}

export interface DecisionSyncResult { items: number; created: number; closed: number; rerouted: number }

/**
 * One project's snapshot: what it asks for now, which items that creates, supersedes, migrates or closes, and who each
 * live item is routed to. Returns null when the project had nothing to do (not dirty, not due, or leased elsewhere).
 */
export async function syncProjectDecisions(store: Store, repositoryId: string): Promise<DecisionSyncResult | null> {
  const lease = randomId();
  const dirtyAtStart = await store.pg.transaction(async sql => {
    await sql`INSERT INTO decision_sync_jobs (repository_id) VALUES (${repositoryId}) ON CONFLICT (repository_id) DO NOTHING`;
    // Whether this project may be synced is decided on the database's own clock. The dirty marks wrote `next_attempt`
    // with `now()`, so a control plane whose clock runs a few milliseconds behind the database would read a mark made
    // a moment ago as still lying in the future and skip a project that is dirty right now.
    const [job] = await sql`SELECT dirty_revision::text AS dirty, clock_timestamp() AS clock
      FROM decision_sync_jobs
      WHERE repository_id = ${repositoryId}
        AND dirty_revision > processed_revision
        AND next_attempt <= clock_timestamp()
        AND (lease IS NULL OR lease_until IS NULL OR lease_until <= clock_timestamp())
      FOR UPDATE`;
    if (!job) return null;
    const now = new Date(job.clock as string | Date);
    await sql`UPDATE decision_sync_jobs SET lease = ${lease}, lease_until = ${new Date(now.getTime() + LEASE_MS)}, last_error = NULL
      WHERE repository_id = ${repositoryId}`;
    return String(job.dirty);
  });
  if (dirtyAtStart === null) return null;

  try {
    const result = await store.pg.transaction(async sql => {
      // One project's items at a time, whatever the lease says: a lease that expired mid-run must not let two
      // snapshots of the same project write over each other.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`decision-sync:${repositoryId}`}, 0))`;
      const sources = await collectDecisionSources([repositoryId], { sql });
      const byKey = new Map(sources.map(source => [source.id, source]));
      const sourceByTask = new Map<string, DecisionSource>();
      for (const source of sources) if (source.task_id && !sourceByTask.has(source.task_id)) sourceByTask.set(source.task_id, source);

      // Locked in id order: an answer (`resolveDecisionItemsForTask`) locks the items it resolves the same way, so two
      // transactions that want the same two items can never take them in opposite order.
      const live = (await sql`SELECT id, source_key, generation, source_fingerprint, source_type, object_number, task_id, priority,
          first_seen_at, due_at, revision::text AS revision, route_epoch::text AS route_epoch
        FROM decision_items WHERE repository_id = ${repositoryId} AND status IN ('active', 'overdue') ORDER BY id FOR UPDATE`)
        .map(row => liveItem(row as Record<string, unknown>));
      const byItemKey = new Map(live.map(item => [item.source_key, item]));
      // One clock for the whole snapshot, and it is the database's: the reads derive `overdue` from `due_at <= now()`
      // and the dirty marks are stamped with `now()`, so a deadline or a spacing computed from another clock would not
      // agree with either.
      const [project] = await sql`SELECT tenant_id, clock_timestamp() AS clock FROM repositories WHERE id = ${repositoryId}`;
      const tenant = project?.tenant_id ?? null;
      const now = project?.clock ? new Date(project.clock as string | Date) : new Date();

      const facts = await loadSourceFacts(store, [...new Set(sources.map(source => source.task_id).filter((id): id is string => Boolean(id)))]);
      const routing = await routingForProject(sql, repositoryId, tenant);

      const outcome: DecisionSyncResult = { items: 0, created: 0, closed: 0, rerouted: 0 };
      const liveAfter = new Map<string, LiveItem>();

      // A standalone task card that an open object now carries is the same decision under a new key: it moves, keeping
      // its assignments and its deadline. A different question ends the old item and starts the next generation.
      for (const item of live) {
        if (byKey.has(item.source_key)) continue;
        const moved = item.task_id ? sourceByTask.get(item.task_id) : undefined;
        if (!moved || byItemKey.has(moved.id)) continue;
        const target = byItemKey.get(moved.id);
        if (target && target.id !== item.id) continue;
        if (item.source_fingerprint !== moved.fingerprint) {
          // The old question is ended here and nowhere else: it leaves the live set, so the closing loop below, which
          // ends whatever a complete snapshot no longer contains, must not end it a second time.
          await endItem(sql, item, 'superseded', 'source_migrated', null, { to: moved.id });
          byItemKey.delete(item.source_key);
          outcome.closed++;
          continue;
        }
        const generation = await nextGeneration(sql, repositoryId, moved.id);
        const [row] = await sql`UPDATE decision_items SET source_key = ${moved.id}, generation = ${generation}, source_type = ${moved.source_type},
            object_number = ${moved.object_number}, task_id = ${moved.task_id}, revision = revision + 1
          WHERE id = ${item.id}
          RETURNING id, source_key, generation, source_fingerprint, source_type, object_number, task_id, priority, first_seen_at, due_at, revision::text AS revision, route_epoch::text AS route_epoch`;
        const migrated = liveItem(row as Record<string, unknown>);
        await writeEvent(sql, migrated.id, 'migrated', null, { from: item.source_key, to: migrated.source_key, generation });
        byItemKey.delete(item.source_key);
        byItemKey.set(migrated.source_key, migrated);
        liveAfter.set(migrated.source_key, migrated);
      }

      for (const source of sources) {
        const existing = byItemKey.get(source.id);
        if (existing && existing.source_fingerprint !== source.fingerprint) {
          // A new question about the same source: the old one is superseded, never revived.
          await endItem(sql, existing, 'superseded', 'new_generation', null, { fingerprint: source.fingerprint });
          byItemKey.delete(source.id);
          liveAfter.delete(source.id);
          outcome.closed++;
        }
        let item = byItemKey.get(source.id);
        let created = false;
        if (!item) {
          item = await createItem(sql, repositoryId, source, now);
          byItemKey.set(source.id, item);
          outcome.created++;
          created = true;
        } else if (!liveAfter.has(source.id)) {
          // Metadata only: the deadline, the first sighting and the revision stay as they are.
          await sql`UPDATE decision_items SET task_id = ${source.task_id}, object_number = ${source.object_number}, priority = ${source.priority}
            WHERE id = ${item.id}`;
        }
        // What this snapshot asked for stays live, whether it was created, migrated or only refreshed.
        liveAfter.set(source.id, item);
        if (await applyRouting(sql, routing, repositoryId, item, source.task_id ? facts.get(source.task_id) ?? { labels: [], paths: [] } : { labels: [], paths: [] }, created)) outcome.rerouted++;
        outcome.items++;
      }

      // What a complete snapshot no longer contains has stopped asking for a decision.
      for (const item of byItemKey.values()) {
        if (liveAfter.has(item.source_key)) continue;
        const closed = await closingReason(sql, repositoryId, item);
        await endItem(sql, item, closed.status, closed.reason, null);
        outcome.closed++;
      }

      await sql`UPDATE decision_sync_jobs SET processed_revision = ${dirtyAtStart}, lease = NULL, lease_until = NULL, last_error = NULL,
          next_attempt = ${new Date(now.getTime() + SPACING_MS)}
        WHERE repository_id = ${repositoryId} AND lease = ${lease}`;
      return outcome;
    }, { isolation: 'repeatable read' });
    return result;
  } catch (error) {
    // Nothing was written: the transaction rolled back. Record why, and let the next attempt start later — again on the
    // database's clock, which is the one the marks are stamped with.
    await store.pg.sql`UPDATE decision_sync_jobs SET lease = NULL, lease_until = NULL, last_error = ${String((error as Error)?.message ?? error).slice(0, 500)},
        next_attempt = clock_timestamp() + ${`${RETRY_MS} milliseconds`}::interval
      WHERE repository_id = ${repositoryId} AND lease = ${lease}`.catch(() => {});
    throw error;
  }
}

/** Marks one project as needing a new snapshot, in the caller's transaction. */
export async function markDecisionDirty(sql: Queryable, repositoryId: string): Promise<void> {
  await sql`INSERT INTO decision_sync_jobs (repository_id, dirty_revision, next_attempt) VALUES (${repositoryId}, 1, now())
    ON CONFLICT (repository_id) DO UPDATE SET dirty_revision = decision_sync_jobs.dirty_revision + 1, next_attempt = now()`;
}

/**
 * Asks for a snapshot of every project: the compensating sweep, and the first pass after a deployment. The rows are
 * written in id order, as the deferred marks write them, so two of these (two control planes starting, a sweep while a
 * grant is being committed) never take the `decision_sync_jobs` rows in opposite order.
 */
export async function enqueueAllDecisionProjects(sql: Queryable): Promise<number> {
  const rows = await sql`INSERT INTO decision_sync_jobs (repository_id, dirty_revision, next_attempt)
    SELECT id, 1, now() FROM repositories ORDER BY id
    ON CONFLICT (repository_id) DO UPDATE SET dirty_revision = decision_sync_jobs.dirty_revision + 1, next_attempt = now()
    RETURNING repository_id`;
  return rows.length;
}

/** The projects whose dirty signal is waiting, oldest attempt first. */
export async function pendingDecisionProjects(sql: Queryable, limit: number): Promise<string[]> {
  return (await sql`SELECT repository_id FROM decision_sync_jobs
    WHERE dirty_revision > processed_revision AND next_attempt <= now() AND (lease IS NULL OR lease_until <= now())
    ORDER BY next_attempt, repository_id LIMIT ${limit}`).map(row => String(row.repository_id));
}

/**
 * The items a successful answer to `taskId` resolves, in the business transaction of that answer: the item of the task
 * itself, and the item of the object it answers for when no task carries that object. Every live assignment of such an
 * item ends with it, so one answer never leaves a second person waiting for the same decision.
 */
export async function resolveDecisionItemsForTask(
  sql: TransactionSql,
  input: { repositoryId: string; taskId: string; actorId: string | null },
): Promise<number> {
  // The object this task answers for: what the board links it to, else the object its own row names.
  const [board] = await sql`SELECT 'issue' AS object_type, object_number FROM board_issue_tasks WHERE task_id = ${input.taskId}
    UNION ALL SELECT 'pr', object_number FROM board_pr_tasks WHERE task_id = ${input.taskId} LIMIT 1`;
  const [task] = await sql`SELECT kind, object_number FROM tasks WHERE id = ${input.taskId}`;
  const own = Number(task?.object_number);
  const objectType = board
    ? String(board.object_type)
    : (Number.isSafeInteger(own) && own >= 1 ? (String(task?.kind).endsWith('.pr') ? 'pr' : 'issue') : null);
  const objectNumber = board ? Number(board.object_number) : (objectType ? own : null);
  // The object item only exists when this task answers for an object; a parameter compared with IS NOT NULL would
  // have no type, so the predicate is built as a whole or not at all.
  const objectItem = objectType === null
    ? sql`FALSE`
    : sql`(task_id IS NULL AND source_type = ${objectType} AND object_number = ${objectNumber})`;
  // Locked in id order, as the projection locks the items of a project: the same two items are never taken in opposite
  // order by a snapshot and by the answer that resolves them.
  const rows = await sql`SELECT id, source_key, generation, source_fingerprint, source_type, object_number, task_id, priority,
      first_seen_at, due_at, revision::text AS revision, route_epoch::text AS route_epoch
    FROM decision_items
    WHERE repository_id = ${input.repositoryId} AND status IN ('active', 'overdue')
      AND (task_id = ${input.taskId} OR ${objectItem})
    ORDER BY id
    FOR UPDATE`;
  for (const row of rows) {
    const item = liveItem(row as Record<string, unknown>);
    await endItem(sql, item, 'resolved', 'responded', input.actorId, { task_id: input.taskId });
  }
  return rows.length;
}

/** The background worker: the dirty projects every few seconds, and every project every five minutes. */
export class DecisionSync {
  private timer: ReturnType<typeof setInterval> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  constructor(private readonly store: Store, private readonly batch = 5) {}

  start(): void {
    void this.sweep().catch(error => console.error('[decisions] first sweep failed:', error));
    this.timer = setInterval(() => void this.tick().catch(error => console.error('[decisions] sync failed:', error)), 5_000);
    this.sweepTimer = setInterval(() => void this.sweep().catch(error => console.error('[decisions] sweep failed:', error)), 5 * 60_000);
  }

  /** One pass over the projects whose dirty signal is waiting. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const projects = await pendingDecisionProjects(this.store.pg.sql, this.batch);
      let done = 0;
      for (const project of projects) {
        try { if (await syncProjectDecisions(this.store, project)) done++; }
        catch (error) { console.error(`[decisions] sync of project ${project} failed:`, error); }
      }
      return done;
    } finally { this.running = false; }
  }

  /** The compensating sweep: every project is asked for a snapshot, then the waiting ones are processed in batches. */
  async sweep(): Promise<number> {
    await enqueueAllDecisionProjects(this.store.pg.sql);
    let done = 0;
    for (;;) {
      const projects = await pendingDecisionProjects(this.store.pg.sql, this.batch);
      if (!projects.length) return done;
      for (const project of projects) {
        try { if (await syncProjectDecisions(this.store, project)) done++; }
        catch (error) { console.error(`[decisions] sync of project ${project} failed:`, error); }
      }
    }
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.timer = null; this.sweepTimer = null;
  }
}
