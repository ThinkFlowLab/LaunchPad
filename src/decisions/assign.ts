import type { Store } from '../storage/database.js';
import type { TransactionSql } from '../db/database.js';
import { fail, randomId, type Json } from '../core/security.js';
import type { Actor } from '../app/auth.js';
import { authorize } from '../identity/authorization.js';
import { loadIdentityView } from '../identity/directory.js';
import { eligibility } from '../projects/responsibilities.js';
import { decisionItemView, visibleDecisionItem } from './queries.js';
import { markDecisionDirty, routingForProject, syncAssignments } from './projection.js';

// Who answers for a decision when routing is not left to the rules (#55 §3.3, §4). One person may be assigned
// explicitly; the assignment replaces the automatic route, and clearing it restores the automatic route without
// touching the deadline. Both writes check `config.write` on the item's project inside their transaction, lock the item,
// and refuse a revision they did not read; both record an event and an audit row. Routing grants nothing: the person
// named must already be able to read the project.

const MAX_REASON = 200;
const MAX_DEADLINE_MS = 30 * 24 * 3_600_000;
const LIVE = ['active', 'overdue'];

function parseRevision(raw: unknown, field = 'revision'): string {
  if (typeof raw === 'string' && /^\d{1,19}$/.test(raw)) return raw;
  return fail(400, 'decision_invalid', field);
}

interface AssignInput { revision: string; principal_id: string; reason: string; due_at: Date | null }

const ASSIGN_FIELDS = ['revision', 'principal_id', 'due_at', 'reason'];

/** 1 to 200 characters once trimmed: the reason a person was named, kept with the event. */
function parseReason(value: unknown): string {
  if (typeof value === 'string' && !value.includes('\0')) {
    const trimmed = value.trim();
    if (trimmed.length >= 1 && trimmed.length <= MAX_REASON) return trimmed;
  }
  return fail(400, 'decision_invalid', 'reason');
}

/** An optional deadline, written exactly as an ISO instant; whether it lies in the future is decided by the transaction. */
function parseDueAt(value: unknown): Date | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    const parsed = new Date(value);
    if (Number.isFinite(parsed.getTime()) && parsed.toISOString() === value) return parsed;
  }
  return fail(400, 'decision_invalid', 'due_at');
}

function parseAssignInput(input: Json): AssignInput {
  for (const key of Object.keys(input)) {
    if (!ASSIGN_FIELDS.includes(key)) fail(400, 'decision_invalid', key);
  }
  const principal = input.principal_id;
  if (typeof principal !== 'string' || !/^[A-Za-z0-9:_-]{1,64}$/.test(principal)) fail(400, 'decision_invalid', 'principal_id');
  const reason = parseReason(input.reason);
  return {
    revision: parseRevision(input.revision),
    principal_id: typeof principal === 'string' ? principal : fail(400, 'decision_invalid', 'principal_id'),
    reason,
    due_at: parseDueAt(input.due_at),
  };
}

async function writableItem(store: Store, sql: TransactionSql, user: Actor, id: string, revision: string) {
  const context = user.context ?? fail(403, 'capability_forbidden');
  // A project the caller cannot read does not exist for them: a hidden item and an unknown one are the same 404.
  const item = await visibleDecisionItem(store, user, sql, id, true);
  authorize(context, 'config.write', { project_id: item.repository_id });
  if (!LIVE.includes(item.status)) fail(409, 'decision_settled');
  if (item.revision !== revision) fail(409, 'decision_revision_conflict');
  return { context, item };
}

async function tenantOf(sql: TransactionSql, project: string): Promise<string | null> {
  return (await sql`SELECT tenant_id FROM repositories WHERE id = ${project}`)[0]?.tenant_id ?? null;
}

/**
 * `POST /api/decisions/:id/assign` (`config.write`): one person answers for the item, in place of whoever the rules
 * routed it to. `due_at`, when given, must lie in the future and at most 30 days ahead; the reason is kept with the
 * event. The answer is the item as this transaction now holds it.
 */
export async function assignDecision(store: Store, user: Actor, id: string, input: Json): Promise<Json> {
  const body = parseAssignInput(input);
  return store.pg.transaction(async sql => {
    const { context, item } = await writableItem(store, sql, user, id, body.revision);
    const [clock] = await sql`SELECT now() AS now`;
    const now = new Date(clock!.now as string | Date);
    if (body.due_at && (body.due_at.getTime() <= now.getTime() || body.due_at.getTime() > now.getTime() + MAX_DEADLINE_MS)) {
      fail(400, 'decision_invalid', 'due_at', { reason: 'deadline_out_of_range' });
    }
    const state = eligibility(await loadIdentityView(sql, [body.principal_id, context.principal_id]), body.principal_id,
      await tenantOf(sql, item.repository_id), item.repository_id, 'architect');
    if (!state.eligible) fail(400, 'decision_invalid', 'principal_id', { reason: state.reason });

    await sql`UPDATE decision_assignments SET ended_at = now(), ended_reason = 'reassigned' WHERE item_id = ${id} AND ended_at IS NULL`;
    await sql`INSERT INTO decision_assignments (id, item_id, principal_id, route_epoch, reason_code, assigned_by)
      VALUES (${randomId()}, ${id}, ${body.principal_id}, ${item.route_epoch}, 'explicit_assignee', ${context.principal_id})`;
    const [next] = await sql`UPDATE decision_items SET revision = revision + 1, escalation_level = 0, due_at = ${body.due_at ?? item.due_at}
      WHERE id = ${id} RETURNING revision::text AS revision, due_at`;
    const revision = String(next!.revision);
    await sql`INSERT INTO decision_events (item_id, kind, actor_id, data) VALUES (${id}, 'assigned', ${context.principal_id}, ${sql.json({
      principal_id: body.principal_id, reason: body.reason, revision, due_at: new Date(next!.due_at as string | Date).toISOString(),
    })})`;
    await markDecisionDirty(sql, item.repository_id);
    store.audit(user.id, 'decision.assigned', `${id}@${revision}`, item.repository_id);
    return decisionItemView(store, user, sql, id);
  });
}

/**
 * `DELETE /api/decisions/:id/assign?revision=…` (`config.write`): ends the explicit assignment and routes the item
 * again by the project's rules, in the same transaction, so the answer already shows who the rules name. The deadline
 * stays as it is. An item nobody was explicitly assigned to is left as it is.
 */
export async function clearDecisionAssignment(store: Store, user: Actor, id: string, revisionRaw: string | null): Promise<Json> {
  const revision = parseRevision(revisionRaw);
  return store.pg.transaction(async sql => {
    const { context, item } = await writableItem(store, sql, user, id, revision);
    const explicit = await sql`SELECT id FROM decision_assignments WHERE item_id = ${id} AND ended_at IS NULL AND reason_code = 'explicit_assignee'`;
    if (!explicit.length) return decisionItemView(store, user, sql, id);
    await sql`UPDATE decision_assignments SET ended_at = now(), ended_reason = 'automatic_routing_restored'
      WHERE item_id = ${id} AND ended_at IS NULL AND reason_code = 'explicit_assignee'`;
    const components = (await sql`SELECT c.component_id AS id, p.name FROM decision_item_components c
      JOIN project_components p ON p.id = c.component_id AND p.repository_id = c.repository_id
      WHERE c.item_id = ${id} ORDER BY p.name_key, c.component_id`).map(row => ({ id: String(row.id), name: String(row.name) }));
    await syncAssignments(sql, await routingForProject(sql, item.repository_id, await tenantOf(sql, item.repository_id), [context.principal_id]),
      { id, route_epoch: item.route_epoch }, components);
    // The write's own revision is the last one: the event and the audit row name what the item carries afterwards.
    const [next] = await sql`UPDATE decision_items SET revision = revision + 1, escalation_level = 0 WHERE id = ${id} RETURNING revision::text AS revision`;
    const nextRevision = String(next!.revision);
    await sql`INSERT INTO decision_events (item_id, kind, actor_id, data) VALUES (${id}, 'assignment_cleared', ${context.principal_id}, ${sql.json({ revision: nextRevision })})`;
    await markDecisionDirty(sql, item.repository_id);
    store.audit(user.id, 'decision.assignment.cleared', `${id}@${nextRevision}`, item.repository_id);
    return decisionItemView(store, user, sql, id);
  });
}
