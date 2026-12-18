// The decision queue (#55, slice 2) in PostgreSQL: what the projection materializes, who each item is routed to, what a
// personal queue and a project backlog answer, what an answer resolves, what an explicit assignment changes, and what
// asks a project for a new snapshot. GitHub is the local identity fixture; the projection never calls it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { identityFixture } from '../../../fixtures/identity-fixture.mjs';
import { pgFault, pgStatements, storeDatabaseUrl } from '../../../fixtures/store.mjs';
import { createSession } from '../../../../dist/identity/users.js';
import { Database } from '../../../../dist/db/database.js';
import { DecisionSync, markDecisionDirty, pendingDecisionProjects, syncProjectDecisions } from '../../../../dist/decisions/projection.js';
import { collectDecisionSources } from '../../../../dist/decisions/sources.js';
import { currentDecisionSources } from '../../../../dist/decisions/queries.js';

// A console client of a session: JSON in and out, with the session's CSRF token on writes. A mutation always carries a
// JSON body, even when the route reads none: the server parses one for every write.
const client = (f, credentials) => async (path, method = 'GET', body) => {
  const response = await fetch(f.h.admin + path, { method, headers: { Cookie: 'bot_session=' + credentials.token, ...(method === 'GET' ? {} : { 'X-CSRF-Token': credentials.csrf, 'Content-Type': 'application/json' }) },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }) });
  return { status: response.status, value: await response.json() };
};
const base = '/api/repositories/101/responsibilities';
const stamp = '2026-12-18T10:00:00.000Z';
const keys = page => page.value.items.map(item => item.source_key).sort();
const HOUR = 3_600_000;
// Principal ids are random: a comparison of rows that hold them is made in a canonical order.
const compareRows = (left, right) => (JSON.stringify(left) < JSON.stringify(right) ? -1 : JSON.stringify(left) > JSON.stringify(right) ? 1 : 0);
const byKey = rows => [...rows].sort(compareRows);

/** A and E own the organization; B reads, C and F write, D has no access at all. */
async function people(f) {
  f.state.owners = [{ id: 42, login: 'owner-a' }, { id: 46, login: 'owner-e' }];
  f.state.collaborators = [{ id: 43, login: 'reader-b', role_name: 'read' }, { id: 44, login: 'member-c', role_name: 'write' },
    { id: 47, login: 'member-f', role_name: 'write' }, { id: 45, login: 'outsider-d', role_name: 'none' }];
  const as = async (id, login) => {
    Object.assign(f.state, { id, login });
    const signed = await f.login();
    return { principal: signed.result.principal_id, session: await createSession(f.h.store, signed.result.principal_id, signed.result.identity_id) };
  };
  const a = await as(42, 'owner-a'), e = await as(46, 'owner-e'), b = await as(43, 'reader-b'), c = await as(44, 'member-c'), g = await as(47, 'member-f'), d = await as(45, 'outsider-d');
  const by = person => client(f, person.session);
  return { A: a.principal, E: e.principal, B: b.principal, C: c.principal, F: g.principal, D: d.principal, byA: by(a), byE: by(e), byB: by(b), byC: by(c), byF: by(g), byD: by(d) };
}

/** Two components, the architects and component SEs the project is given, and an Owner the platform administrator appoints. */
async function configure(f, p, { architects = [], ses = () => [], owner = p.E } = {}) {
  const components = await p.byA(base + '/components', 'PUT', { revision: '0', components: [
    { name: 'API', github_labels: ['api'], path_prefixes: ['src/api/'] }, { name: 'Web', github_labels: ['web'], path_prefixes: ['web/'] },
  ] });
  assert.equal(components.status, 200, JSON.stringify(components.value));
  const [api, web] = components.value.components;
  const roles = await p.byA(base + '/roles', 'PUT', { revision: components.value.revision, architects, component_ses: ses(api, web) });
  assert.equal(roles.status, 200, JSON.stringify(roles.value));
  const appointed = await f.admin(base + '/owner', 'PUT', { revision: roles.value.revision, principal_id: owner });
  assert.equal(appointed.status, 200, JSON.stringify(appointed.value));
  return { api, web, revision: appointed.value.revision };
}

/** A task waiting for a person to decide, with the labels its Issue carried and the question its record asks. */
async function waiting(sql, id, repositoryId, { labels = [], question = null, priority = 'P2' } = {}) {
  // The values travel as text and PostgreSQL reads them as the jsonb the columns are: a `::jsonb` cast on a parameter
  // would store a JSON string instead of the object it names.
  await sql`INSERT INTO tasks (id, repository_id, kind, status, summary, input, priority, created_at, updated_at)
    VALUES (${id}, ${repositoryId}, 'task.request', 'needs_help', ${'Decide ' + id},
      ${JSON.stringify(labels.length ? { object: { labels: labels.map(name => ({ name })) } } : {})}, ${priority}, ${stamp}, ${stamp})`;
  if (question) await sql`INSERT INTO task_records (task_id, contract, acceptance, revision) VALUES (${id}, '{}', ${JSON.stringify({ reason: question })}, 1)`;
}

const itemOf = async (sql, key, project = '101') => {
  const [row] = await sql`SELECT id, revision::text AS revision, source_fingerprint, generation, status, first_seen_at, due_at, resolved_at, terminal_reason
    FROM decision_items WHERE repository_id = ${project} AND source_key = ${key} ORDER BY generation DESC LIMIT 1`;
  assert.ok(row, `no item for ${key}`);
  return row;
};
/** Every assignment an item ever had as `[principal, reason, ended_reason]`; `live` is the ones that are still open. */
const assignments = async (sql, id) => (await sql`SELECT principal_id, reason_code, ended_reason FROM decision_assignments WHERE item_id = ${id}`)
  .map(row => [String(row.principal_id), String(row.reason_code), row.ended_reason === null || row.ended_reason === undefined ? null : String(row.ended_reason)])
  .sort(compareRows);
const live = async (sql, id) => (await assignments(sql, id)).filter(row => row[2] === null);
const events = (sql, id) => sql`SELECT kind, actor_id, data FROM decision_events WHERE item_id = ${id} ORDER BY seq`;
const dirty = async (sql, project = '101') => Number((await sql`SELECT coalesce((SELECT dirty_revision FROM decision_sync_jobs WHERE repository_id = ${project}), 0) AS dirty`)[0].dirty);

test('each person is shown what the rules route to them, a project backlog counts for nobody, and a read writes nothing (#55 §3.3, §4)', async t => {
  const f = await identityFixture(t), p = await people(f), sql = f.h.store.pg.sql;
  const { api } = await configure(f, p, { architects: [p.A], ses: (api, web) => [{ component_id: api.id, principal_ids: [p.C] }, { component_id: web.id, principal_ids: [p.F] }] });
  await waiting(sql, 't-api', '101', { labels: ['api'], question: 'Which backoff?' });
  await waiting(sql, 't-web', '101', { labels: ['web'], question: 'Which layout?' });
  await waiting(sql, 't-none', '101', { question: 'Which database?' });
  await waiting(sql, 't-other', '201', { question: 'Which tenant?' });

  // Neither the projection nor a read may call GitHub: the fixture records every request the control plane makes.
  const githubCalls = f.state.requests.length;
  assert.deepEqual(await syncProjectDecisions(f.h.store, '101'), { items: 3, created: 3, closed: 0, rerouted: 3 });
  assert.deepEqual(await syncProjectDecisions(f.h.store, '201'), { items: 1, created: 1, closed: 0, rerouted: 0 });
  const snapshot = async () => (await sql`SELECT (SELECT count(*)::int FROM decision_items) AS items, (SELECT count(*)::int FROM decision_item_components) AS components,
    (SELECT count(*)::int FROM decision_assignments) AS assignments, (SELECT count(*)::int FROM decision_events) AS events,
    (SELECT count(*)::int FROM audit) AS audit, (SELECT count(*)::int FROM decision_sync_jobs) AS jobs,
    (SELECT coalesce(sum(dirty_revision - processed_revision), 0)::int FROM decision_sync_jobs) AS pending`)[0];
  await f.h.store.auditWritten();
  const before = await snapshot();

  // Two SEs of different components: each sees the item of their own component and nothing else.
  const mineC = await p.byC('/api/decisions/mine');
  assert.equal(mineC.status, 200, JSON.stringify(mineC.value));
  assert.deepEqual(keys(mineC), ['task:t-api']);
  const [card] = mineC.value.items;
  assert.deepEqual([card.source_key, card.source_type, card.task_id, card.task_status, card.priority, card.status, card.can_respond, card.content_available, card.generation],
    ['task:t-api', 'task', 't-api', 'needs_help', 'P2', 'active', true, true, 1]);
  assert.match(card.id, /^[a-f0-9]{48}$/);
  assert.match(card.revision, /^\d+$/);
  assert.equal(card.decision.question, 'Which backoff?');
  assert.equal(card.badge_label, '需协助');
  assert.deepEqual([card.routing.reason_code, card.routing.assigned_by, card.routing.assigned_by_name], ['component_se', null, null]);
  assert.match(card.routing.assigned_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(card.routing.components, [{ id: api.id, name: 'API' }]);
  assert.deepEqual(card.routing.assignees, [{ principal_id: p.C, display_name: 'member-c' }]);
  assert.equal(new Date(card.due_at).getTime() - new Date(card.first_seen_at).getTime(), 120 * HOUR);
  assert.equal(card.routing.due_at, card.due_at);
  assert.deepEqual([mineC.value.total, mineC.value.counts, mineC.value.next_before], [1, { active: 1, overdue: 0 }, null]);
  assert.deepEqual(keys(await p.byF('/api/decisions/mine')), ['task:t-web']);
  // A person in no layer is shown nothing, the architect only what no component SE answers for, and the reader nothing at all.
  assert.deepEqual(keys(await p.byA('/api/decisions/mine')), ['task:t-none']);
  assert.equal((await p.byA('/api/decisions/mine')).value.items[0].routing.reason_code, 'architect');
  assert.deepEqual((await p.byE('/api/decisions/mine')).value.items, []);
  assert.deepEqual((await p.byB('/api/decisions/mine')).value.items, []);
  // No project to read: an empty queue, never an error that tells a stranger which projects exist.
  const none = await p.byD('/api/decisions/mine');
  assert.deepEqual([none.status, none.value], [200, { items: [], total: 0, counts: { active: 0, overdue: 0 }, next_before: null }]);

  // The backlog of the project: everything it waits for, newest first, paged by a cursor that never repeats an item.
  const backlog = await p.byB('/api/repositories/101/decisions');
  assert.equal(backlog.status, 200, JSON.stringify(backlog.value));
  assert.deepEqual(keys(backlog), ['task:t-api', 'task:t-none', 'task:t-web']);
  assert.deepEqual([backlog.value.total, backlog.value.counts], [3, { active: 3, overdue: 0 }]);
  const first = await p.byB('/api/repositories/101/decisions?limit=2');
  const second = await p.byB('/api/repositories/101/decisions?limit=2&before=' + first.value.next_before);
  assert.deepEqual([first.value.items.length, second.value.items.length, second.value.next_before], [2, 1, null]);
  const paged = [...first.value.items, ...second.value.items];
  assert.deepEqual(paged.map(item => item.source_key).sort(), keys(backlog));
  const order = paged.map(item => [item.first_seen_at, item.id]);
  assert.deepEqual(order, [...order].sort((left, right) => left[0] < right[0] ? 1 : left[0] > right[0] ? -1 : left[1] < right[1] ? 1 : -1));
  // `total` and the counts are the whole scope, not the page.
  assert.deepEqual([second.value.total, second.value.counts], [3, { active: 3, overdue: 0 }]);
  assert.deepEqual(keys(await p.byB('/api/repositories/101/decisions?component_id=' + api.id)), ['task:t-api']);
  assert.deepEqual(keys(await p.byB('/api/repositories/101/decisions?principal_id=' + p.C)), ['task:t-api']);
  assert.deepEqual(keys(await p.byB('/api/repositories/101/decisions?unassigned=1')), []);
  assert.deepEqual(keys(await p.byB('/api/repositories/101/decisions?status=overdue')), []);
  // Reading the backlog is not being asked to answer it: the personal queue and the badges are unchanged.
  const readBacklog = await p.byC('/api/repositories/101/decisions');
  assert.equal(readBacklog.status, 200);
  assert.deepEqual(keys(await p.byC('/api/decisions/mine')), ['task:t-api']);
  const workbench = await p.byC('/api/repositories/101/workbench');
  assert.equal(workbench.status, 200, JSON.stringify(workbench.value));
  assert.deepEqual([workbench.value.counts.decisions, workbench.value.counts.my_decisions, workbench.value.counts.all_decisions], [3, 1, 3]);
  const inbox = await p.byC('/api/workbench');
  assert.equal(inbox.status, 200, JSON.stringify(inbox.value));
  assert.deepEqual([inbox.value.counts.my_decisions, inbox.value.counts.all_decisions], [1, 3]);
  assert.equal(inbox.value.repositories.find(project => project.id === '101').my_decisions, 1);
  const shared = await p.byA('/api/repositories/101/workbench');
  assert.deepEqual([shared.value.counts.my_decisions, shared.value.counts.all_decisions], [1, 3]);

  // Another project is another project: its backlog is refused, its items are not there, and its items cannot be reached by id.
  const other = await itemOf(sql, 'task:t-other', '201');
  assert.equal((await p.byC('/api/repositories/201/decisions')).status, 403);
  assert.equal((await p.byA('/api/repositories/201/decisions')).status, 403);
  assert.equal((await p.byD('/api/repositories/101/decisions')).status, 403);
  assert.deepEqual(keys(await p.byC('/api/decisions/mine?repository_id=201')), []);
  assert.equal((await p.byC(`/api/decisions/${other.id}/events`)).status, 404);
  assert.equal((await p.byA(`/api/decisions/${other.id}/assign`, 'POST', { revision: '1', principal_id: p.C, reason: 'no' })).status, 404);
  const platform = await f.admin('/api/repositories/201/decisions?unassigned=1');
  assert.deepEqual([platform.status, keys(platform)], [200, ['task:t-other']]);

  // What happened to an item: enumerated reasons and ids, never a copy of the decision.
  const own = await itemOf(sql, 'task:t-api');
  const history = await p.byC(`/api/decisions/${own.id}/events`);
  assert.equal(history.status, 200);
  assert.deepEqual(history.value.items.map(event => event.kind), ['routed', 'created']);
  assert.equal(history.value.total, 2);
  assert.equal(JSON.stringify(history.value.items).includes('backoff'), false);
  assert.deepEqual(history.value.items[0].data, { reason_code: 'component_se', principal_ids: [p.C], component_ids: [api.id] });
  assert.equal(history.value.items[1].actor_name, null);

  // Parameters are validated, methods are not invented, and an unknown item is not told apart from a hidden one.
  for (const [search, field] of [['?limit=0', 'limit'], ['?limit=101', 'limit'], ['?status=all', 'status'], ['?before=zzz', 'before'], ['?before=v1.eyJhIjoxfQ', 'before'], ['?repository_id=a b', 'repository_id']]) {
    const refused = await p.byC('/api/decisions/mine' + search);
    assert.deepEqual([refused.status, refused.value.error, refused.value.field], [400, 'decision_invalid', field], search);
  }
  assert.equal((await p.byC('/api/repositories/101/decisions?component_id=' + encodeURIComponent('a'.repeat(65)))).status, 400);
  assert.equal((await p.byC('/api/decisions/mine', 'POST', {})).status, 405);
  assert.equal((await p.byC('/api/repositories/101/decisions', 'DELETE')).status, 405);
  assert.equal((await p.byC('/api/decisions/nope/events')).status, 404);
  assert.equal((await p.byC('/api/decisions/not%20an%20id/events')).status, 404);

  // No GET wrote anything: not an item, not an event, not a job row, not an audit row; and nothing called GitHub.
  await f.h.store.auditWritten();
  assert.deepEqual(await snapshot(), before);
  assert.equal(f.state.requests.length, githubCalls, 'the projection and the reads called GitHub');
});

test('a successful answer resolves the item and ends every assignment in the same transaction (#55 §3.2)', async t => {
  const f = await identityFixture(t), p = await people(f), sql = f.h.store.pg.sql;
  await configure(f, p, { architects: [p.A], ses: (api, web) => [{ component_id: api.id, principal_ids: [p.C, p.B] }, { component_id: web.id, principal_ids: [p.F] }] });
  await waiting(sql, 't-api', '101', { labels: ['api'], question: 'Which backoff?' });
  await waiting(sql, 't-web', '101', { labels: ['web'], question: 'Which layout?' });
  await waiting(sql, 't-other', '201', { question: 'Which tenant?' });
  await syncProjectDecisions(f.h.store, '101');
  await syncProjectDecisions(f.h.store, '201');
  const item = await itemOf(sql, 'task:t-api'), web = await itemOf(sql, 'task:t-web'), other = await itemOf(sql, 'task:t-other', '201');
  const answer = (fields = {}) => ({ option_id: 'A', option_title: 'Exponential', instruction: 'and add a metric', ...fields });

  // Everyone of the layer shares the item; a reader who may not write tasks is shown it without a way to answer.
  assert.deepEqual(await live(sql, item.id), byKey([[p.B, 'component_se', null], [p.C, 'component_se', null]]));
  const reader = await p.byB('/api/decisions/mine');
  assert.deepEqual([keys(reader), reader.value.items[0].can_respond, reader.value.items[0].can_respond_directly], [['task:t-api'], false, true]);
  assert.ok([403, 404].includes((await p.byB('/api/tasks/t-api/respond-decision', 'POST', answer())).status));

  // An answer that names an item must name this task's own, live item, at the revision and question the reader saw.
  const refused = async (fields, status, code, field) => {
    const result = await p.byC('/api/tasks/t-api/respond-decision', 'POST', answer(fields));
    assert.deepEqual([result.status, result.value.error, result.value.field], [status, code, field], JSON.stringify(fields));
    assert.equal((await sql`SELECT status FROM tasks WHERE id = 't-api'`)[0].status, 'needs_help');
    assert.equal((await sql`SELECT status FROM decision_items WHERE id = ${item.id}`)[0].status, 'active');
  };
  await refused({ decision_item_id: 'nope' }, 400, 'decision_invalid', 'decision_item_id');
  await refused({ decision_item_id: other.id }, 400, 'decision_invalid', 'decision_item_id');
  await refused({ decision_item_id: item.id, decision_revision: String(Number(item.revision) + 1) }, 409, 'decision_revision_conflict', undefined);
  await refused({ decision_item_id: item.id, source_fingerprint: '0'.repeat(64) }, 409, 'decision_revision_conflict', undefined);
  await refused({ decision_item_id: item.id, decision_revision: 'x' }, 400, 'decision_invalid', 'decision_revision');
  await refused({ decision_item_id: item.id, source_fingerprint: 'zz' }, 400, 'decision_invalid', 'source_fingerprint');
  await refused({ decision_item_id: 'not an id' }, 400, 'decision_invalid', 'decision_item_id');
  assert.equal((await p.byC('/api/tasks/t-api/respond-decision', 'POST', answer({ unknown: 1 }))).value.error, 'unknown_field');

  // Nothing is half done: when the item cannot be resolved, the task is not answered either.
  const heal = await pgFault(f.h.store, 'test_refuse_decision_items', 'UPDATE ON decision_items', 'refused by the test');
  const failed = await p.byC('/api/tasks/t-api/respond-decision', 'POST', answer({ decision_item_id: item.id, decision_revision: item.revision, source_fingerprint: item.source_fingerprint }));
  assert.equal(failed.status, 503);
  await heal();
  assert.equal((await sql`SELECT status FROM tasks WHERE id = 't-api'`)[0].status, 'needs_help');
  assert.equal((await sql`SELECT count(*)::int AS n FROM task_history WHERE task_id = 't-api'`)[0].n, 0);
  assert.equal((await sql`SELECT status FROM decision_items WHERE id = ${item.id}`)[0].status, 'active');
  assert.equal((await live(sql, item.id)).length, 2);

  const answered = await p.byC('/api/tasks/t-api/respond-decision', 'POST', answer({ decision_item_id: item.id, decision_revision: item.revision, source_fingerprint: item.source_fingerprint }));
  assert.deepEqual([answered.status, answered.value], [201, { ok: true, task_id: 't-api', status: 'queued', decisions_resolved: 1 }]);
  assert.equal((await sql`SELECT status FROM tasks WHERE id = 't-api'`)[0].status, 'queued');
  const [resolved] = await sql`SELECT status, terminal_reason, resolved_at IS NOT NULL AS at FROM decision_items WHERE id = ${item.id}`;
  assert.deepEqual([resolved.status, resolved.terminal_reason, resolved.at], ['resolved', 'responded', true]);
  assert.deepEqual(await assignments(sql, item.id), byKey([[p.B, 'component_se', 'responded'], [p.C, 'component_se', 'responded']]));
  assert.deepEqual((await events(sql, item.id)).map(row => [row.kind, row.actor_id]), [['created', null], ['routed', null], ['resolved', p.C]]);
  await f.h.store.auditWritten();
  assert.equal((await sql`SELECT count(*)::int AS n FROM audit WHERE action = 'task.respond_decision' AND resource_id = 't-api' AND user_id = ${p.C}`)[0].n, 1);
  // Nobody is left waiting for a decision that was made, and another project's item is not touched.
  assert.deepEqual((await p.byC('/api/decisions/mine')).value.items, []);
  assert.deepEqual((await p.byB('/api/decisions/mine')).value.items, []);
  assert.equal((await sql`SELECT status FROM decision_items WHERE id = ${other.id}`)[0].status, 'active');
  // What ended is history: it keeps no copy of the decision.
  const past = await p.byC('/api/decisions/mine?status=history');
  assert.deepEqual([keys(past), past.value.items[0].status, past.value.items[0].terminal_reason, past.value.items[0].content_available, past.value.items[0].decision],
    [['task:t-api'], 'resolved', 'responded', false, null]);
  assert.equal((await p.byC(`/api/decisions/${item.id}/events`)).value.items[0].kind, 'resolved');
  // Answering again is not possible: the task is no longer waiting.
  assert.equal((await p.byC('/api/tasks/t-api/respond-decision', 'POST', answer())).status, 409);

  // An item that is already settled cannot be answered for, and an answer that names no item still works.
  await sql`UPDATE decision_items SET status = 'resolved', resolved_at = now(), terminal_reason = 'responded' WHERE id = ${web.id}`;
  const settled = await p.byF('/api/tasks/t-web/respond-decision', 'POST', answer({ decision_item_id: web.id }));
  assert.deepEqual([settled.status, settled.value.error], [409, 'decision_settled']);
  const unnamed = await p.byF('/api/tasks/t-web/respond-decision', 'POST', { instruction: 'go on' });
  assert.deepEqual([unnamed.status, unnamed.value.decisions_resolved], [201, 0]);
});

test('an explicit assignment replaces the route and clearing it restores the rules (#55 §3.3, §4)', async t => {
  const f = await identityFixture(t), p = await people(f), sql = f.h.store.pg.sql;
  await configure(f, p, { architects: [p.A], ses: api => [{ component_id: api.id, principal_ids: [p.C] }] });
  await waiting(sql, 't-api', '101', { labels: ['api'], question: 'Which backoff?' });
  await waiting(sql, 't-none', '101', { question: 'Which database?' });
  await waiting(sql, 't-web', '101', { labels: ['web'], question: 'Which layout?' });
  await syncProjectDecisions(f.h.store, '101');
  const item = await itemOf(sql, 'task:t-none');
  const assign = (body, by = p.byA, id = item.id) => by(`/api/decisions/${id}/assign`, 'POST', body);
  const revision = async () => (await itemOf(sql, 'task:t-none')).revision;

  assert.deepEqual(keys(await p.byA('/api/decisions/mine')), ['task:t-none', 'task:t-web']);
  assert.deepEqual(keys(await p.byC('/api/decisions/mine')), ['task:t-api']);
  const dirtyBefore = await dirty(sql);

  // One person answers for the item, in place of whoever the rules routed it to.
  const named = await assign({ revision: item.revision, principal_id: p.C, reason: '  C owns this area  ' });
  assert.equal(named.status, 201, JSON.stringify(named.value));
  assert.deepEqual([named.value.routing.reason_code, named.value.routing.assigned_by, named.value.routing.assigned_by_name, named.value.routing.assignees.map(row => row.principal_id)],
    ['explicit_assignee', p.A, 'owner-a', [p.C]]);
  assert.equal(named.value.due_at, item.due_at.toISOString());
  assert.equal(named.value.revision, String(Number(item.revision) + 1));
  assert.deepEqual(await assignments(sql, item.id), byKey([[p.A, 'architect', 'reassigned'], [p.C, 'explicit_assignee', null]]));
  assert.deepEqual(keys(await p.byC('/api/decisions/mine')), ['task:t-api', 'task:t-none']);
  assert.deepEqual(keys(await p.byA('/api/decisions/mine')), ['task:t-web']);
  const assigned = (await events(sql, item.id)).at(-1);
  assert.deepEqual([assigned.kind, assigned.actor_id, assigned.data.principal_id, assigned.data.reason], ['assigned', p.A, p.C, 'C owns this area']);
  await f.h.store.auditWritten();
  assert.equal((await sql`SELECT count(*)::int AS n FROM audit WHERE action = 'decision.assigned' AND repository_id = '101' AND user_id = ${p.A} AND resource_id = ${item.id + '@' + named.value.revision}`)[0].n, 1);
  assert.ok(await dirty(sql) > dirtyBefore, 'an assignment asks the project for a new snapshot');

  // The rules of the write: a reason, a person who may read the project, a deadline in the future, the revision the writer read.
  const current = await revision();
  const invalid = async (body, field, reason) => {
    const result = await assign(body);
    assert.deepEqual([result.status, result.value.error, result.value.field], [400, 'decision_invalid', field], JSON.stringify(body));
    if (reason) assert.equal(result.value.detail.reason, reason);
  };
  await invalid({ revision: current, principal_id: p.C, reason: '' }, 'reason');
  await invalid({ revision: current, principal_id: p.C, reason: '   ' }, 'reason');
  await invalid({ revision: current, principal_id: p.C, reason: 'x'.repeat(201) }, 'reason');
  await invalid({ revision: current, principal_id: p.C, reason: 'ok', unknown: 1 }, 'unknown');
  await invalid({ revision: current, principal_id: p.C, reason: 'ok', due_at: 'tomorrow' }, 'due_at');
  await invalid({ revision: current, principal_id: p.C, reason: 'ok', due_at: new Date(Date.now() - HOUR).toISOString() }, 'due_at', 'deadline_out_of_range');
  await invalid({ revision: current, principal_id: p.C, reason: 'ok', due_at: new Date(Date.now() + 31 * 24 * HOUR).toISOString() }, 'due_at', 'deadline_out_of_range');
  await invalid({ revision: current, principal_id: p.D, reason: 'ok' }, 'principal_id', 'tasks_read_missing');
  await invalid({ revision: current, principal_id: 'nobody', reason: 'ok' }, 'principal_id');
  await invalid({ revision: current, principal_id: 7, reason: 'ok' }, 'principal_id');
  await invalid({ revision: 'x', principal_id: p.C, reason: 'ok' }, 'revision');
  const stale = await assign({ revision: item.revision, principal_id: p.F, reason: 'ok' });
  assert.deepEqual([stale.status, stale.value.error], [409, 'decision_revision_conflict']);
  // Routing grants nothing: the right to assign is the project's configuration right, and a project one cannot read does not exist.
  assert.equal((await assign({ revision: current, principal_id: p.C, reason: 'ok' }, p.byC)).status, 403);
  assert.equal((await assign({ revision: current, principal_id: p.C, reason: 'ok' }, p.byB)).status, 403);
  assert.equal((await assign({ revision: current, principal_id: p.C, reason: 'ok' }, p.byD)).status, 404);
  assert.equal((await assign({ revision: current, principal_id: p.C, reason: 'ok' }, p.byA, 'nope')).status, 404);
  assert.equal((await assign({ revision: current, principal_id: p.C, reason: 'ok' }, p.byA, 'not%20an%20id')).status, 404);
  assert.equal((await itemOf(sql, 'task:t-none')).revision, current, 'a refused write changes nothing');

  // A reassignment replaces the person and may move the deadline.
  const deadline = new Date(Date.now() + 2 * HOUR).toISOString();
  const moved = await assign({ revision: current, principal_id: p.F, reason: 'F is on call', due_at: deadline });
  assert.equal(moved.status, 201, JSON.stringify(moved.value));
  assert.deepEqual([moved.value.routing.reason_code, moved.value.due_at, moved.value.routing.assignees.map(row => row.principal_id)], ['explicit_assignee', deadline, [p.F]]);
  assert.deepEqual(await assignments(sql, item.id), byKey([[p.A, 'architect', 'reassigned'], [p.C, 'explicit_assignee', 'reassigned'], [p.F, 'explicit_assignee', null]]));
  assert.deepEqual(keys(await p.byC('/api/decisions/mine')), ['task:t-api']);
  assert.deepEqual(keys(await p.byF('/api/decisions/mine')), ['task:t-none']);
  // The projection leaves an explicit assignment alone while its person may still be routed to.
  await markDecisionDirty(sql, '101');
  await syncProjectDecisions(f.h.store, '101');
  assert.deepEqual(await live(sql, item.id), byKey([[p.F, 'explicit_assignee', null]]));

  // Clearing it routes the item again by the project's rules, in the same transaction, and keeps the deadline.
  const clear = (rev, by = p.byA) => by(`/api/decisions/${item.id}/assign?revision=${rev}`, 'DELETE');
  const cleared = await clear(moved.value.revision);
  assert.equal(cleared.status, 200, JSON.stringify(cleared.value));
  assert.deepEqual([cleared.value.routing.reason_code, cleared.value.routing.assigned_by, cleared.value.due_at, cleared.value.routing.assignees.map(row => row.principal_id)],
    ['architect', null, deadline, [p.A]]);
  assert.deepEqual(await assignments(sql, item.id), byKey([
    [p.A, 'architect', 'reassigned'], [p.A, 'architect', null], [p.C, 'explicit_assignee', 'reassigned'], [p.F, 'explicit_assignee', 'automatic_routing_restored'],
  ]));
  assert.deepEqual((await events(sql, item.id)).slice(-2).map(row => [row.kind, row.actor_id]), [['routed', null], ['assignment_cleared', p.A]]);
  await f.h.store.auditWritten();
  assert.equal((await sql`SELECT count(*)::int AS n FROM audit WHERE action = 'decision.assignment.cleared' AND user_id = ${p.A} AND resource_id = ${item.id + '@' + cleared.value.revision}`)[0].n, 1);
  assert.deepEqual(keys(await p.byA('/api/decisions/mine')), ['task:t-none', 'task:t-web']);
  assert.deepEqual((await p.byF('/api/decisions/mine')).value.items, []);
  // The same write again is the same answer: an item nobody was explicitly assigned to is left as it is.
  const again = await clear(cleared.value.revision);
  assert.deepEqual([again.status, again.value.revision, again.value.routing.reason_code], [200, cleared.value.revision, 'architect']);
  assert.equal((await clear('1')).status, 409);
  assert.equal((await clear(cleared.value.revision, p.byC)).status, 403);
  assert.equal((await p.byA(`/api/decisions/${item.id}/assign`, 'DELETE')).status, 400);
  assert.equal((await p.byA(`/api/decisions/${item.id}/assign?revision=${cleared.value.revision}`, 'PUT')).status, 405);
  // An item that has ended is not assigned to anyone.
  await sql`UPDATE decision_items SET status = 'resolved', resolved_at = now(), terminal_reason = 'responded' WHERE id = ${item.id}`;
  const settled = await assign({ revision: cleared.value.revision, principal_id: p.C, reason: 'ok' });
  assert.deepEqual([settled.status, settled.value.error], [409, 'decision_settled']);
  assert.equal((await itemOf(sql, 'task:t-api')).status, 'active', 'another item is untouched');
});

test('a new question is the next generation, refreshing a card keeps the deadline, and being late approves nothing (#55 §3.2, §3.4)', async t => {
  const f = await identityFixture(t), p = await people(f), sql = f.h.store.pg.sql;
  await configure(f, p, { architects: [p.A], ses: api => [{ component_id: api.id, principal_ids: [p.C] }] });
  await waiting(sql, 't-api', '101', { labels: ['api'], question: 'Which backoff?', priority: 'P0' });
  await waiting(sql, 't-web', '101', { labels: ['web'], question: 'Which layout?' });
  await syncProjectDecisions(f.h.store, '101');
  const first = await itemOf(sql, 'task:t-api');
  assert.equal(new Date(first.due_at).getTime() - new Date(first.first_seen_at).getTime(), 24 * HOUR);
  const web = await itemOf(sql, 'task:t-web');
  assert.equal(new Date(web.due_at).getTime() - new Date(web.first_seen_at).getTime(), 120 * HOUR);

  // Refreshing what a card says around the question changes nothing: same item, same generation, same deadline, no event.
  const countEvents = async () => Number((await sql`SELECT count(*)::int AS n FROM decision_events`)[0].n);
  const eventsBefore = await countEvents();
  await sql`UPDATE tasks SET summary = 'Decide t-api (renamed)', updated_at = now() WHERE id = 't-api'`;
  await markDecisionDirty(sql, '101');
  assert.deepEqual(await syncProjectDecisions(f.h.store, '101'), { items: 2, created: 0, closed: 0, rerouted: 0 });
  const same = await itemOf(sql, 'task:t-api');
  assert.deepEqual([same.id, same.generation, same.revision, same.first_seen_at.getTime(), same.due_at.getTime()],
    [first.id, 1, first.revision, first.first_seen_at.getTime(), first.due_at.getTime()]);
  assert.equal(await countEvents(), eventsBefore);
  // A snapshot of what is already projected is idempotent.
  await markDecisionDirty(sql, '101');
  await syncProjectDecisions(f.h.store, '101');
  assert.deepEqual([(await itemOf(sql, 'task:t-api')).id, await countEvents()], [first.id, eventsBefore]);

  // A new question about the same source: the old item is superseded, never revived, and the next generation starts its own deadline.
  // The record that carries the question marks the project itself: no caller has to remember to.
  await sql`UPDATE task_records SET acceptance = ${JSON.stringify({ reason: 'Which backoff now?' })} WHERE task_id = 't-api'`;
  assert.deepEqual(await syncProjectDecisions(f.h.store, '101'), { items: 2, created: 1, closed: 1, rerouted: 1 });
  const next = await itemOf(sql, 'task:t-api');
  assert.deepEqual([next.id === first.id, next.generation, next.source_fingerprint === first.source_fingerprint], [false, 2, false]);
  assert.ok(next.first_seen_at.getTime() >= first.first_seen_at.getTime());
  const [old] = await sql`SELECT status, terminal_reason, generation FROM decision_items WHERE id = ${first.id}`;
  assert.deepEqual([old.status, old.terminal_reason, old.generation], ['superseded', 'new_generation', 1]);
  assert.deepEqual(await assignments(sql, first.id), byKey([[p.C, 'component_se', 'new_generation']]));
  assert.deepEqual(keys(await p.byC('/api/decisions/mine')), ['task:t-api']);
  assert.equal((await p.byC('/api/decisions/mine')).value.items[0].generation, 2);
  assert.equal((await p.byC('/api/decisions/mine?status=history')).value.items[0].status, 'superseded');
  // One live item per source: the database refuses a second.
  await assert.rejects(() => sql`INSERT INTO decision_items (id, repository_id, source_key, source_fingerprint, source_type, task_id, due_at)
    VALUES ('second', '101', 'task:t-api', 'f', 'task', 't-api', now())`, error => error.code === '23505');

  // Being late is not an answer: the item is still waiting for a person, and only an answer ends it.
  await sql`UPDATE decision_items SET due_at = now() - interval '1 minute' WHERE id = ${next.id}`;
  const late = await p.byC('/api/decisions/mine');
  assert.deepEqual([late.value.items[0].status, late.value.items[0].can_respond, late.value.total, late.value.counts], ['overdue', true, 1, { active: 0, overdue: 1 }]);
  assert.deepEqual(keys(await p.byC('/api/decisions/mine?status=overdue')), ['task:t-api']);
  assert.deepEqual(keys(await p.byC('/api/decisions/mine?status=active')), []);
  assert.equal((await sql`SELECT status FROM decision_items WHERE id = ${next.id}`)[0].status, 'active', 'nothing writes a row to say an item is late');
  await markDecisionDirty(sql, '101');
  assert.deepEqual(await syncProjectDecisions(f.h.store, '101'), { items: 2, created: 0, closed: 0, rerouted: 0 });
  assert.equal((await itemOf(sql, 'task:t-api')).id, next.id);
  const answered = await p.byC('/api/tasks/t-api/respond-decision', 'POST', { instruction: 'use exponential backoff' });
  assert.deepEqual([answered.status, answered.value.decisions_resolved], [201, 1]);
  assert.deepEqual((await itemOf(sql, 'task:t-api')).status, 'resolved');

  // A source that stops asking ends its item; the same source asking again is the next generation.
  await sql`UPDATE tasks SET status = 'queued' WHERE id = 't-web'`;
  assert.deepEqual(await syncProjectDecisions(f.h.store, '101'), { items: 0, created: 0, closed: 1, rerouted: 0 });
  const ended = await itemOf(sql, 'task:t-web');
  assert.deepEqual([ended.status, ended.terminal_reason], ['expired', 'source_no_longer_requires_decision']);
  assert.deepEqual((await p.byA('/api/decisions/mine')).value.items, []);
  await sql`UPDATE tasks SET status = 'needs_help' WHERE id = 't-web'`;
  await syncProjectDecisions(f.h.store, '101');
  const reopened = await itemOf(sql, 'task:t-web');
  assert.deepEqual([reopened.id === web.id, reopened.generation, reopened.status], [false, 2, 'active']);
  assert.deepEqual(keys(await p.byA('/api/decisions/mine')), ['task:t-web']);

  // A snapshot that fails leaves every item as it was, and the reason is kept for the next attempt.
  const counts = async () => (await sql`SELECT (SELECT count(*)::int FROM decision_items) AS items, (SELECT count(*)::int FROM decision_assignments) AS assignments,
    (SELECT count(*)::int FROM decision_events) AS events`)[0];
  const before = await counts();
  await waiting(sql, 't-late', '101', { question: 'Which cache?' });
  await sql`UPDATE tasks SET status = 'queued' WHERE id = 't-web'`;
  const heal = await pgFault(f.h.store, 'test_refuse_decision_routes', 'INSERT ON decision_assignments', 'refused by the test');
  await assert.rejects(() => syncProjectDecisions(f.h.store, '101'), /refused by the test/);
  await heal();
  assert.deepEqual(await counts(), before);
  const [job] = await sql`SELECT lease, last_error, next_attempt > now() AS later FROM decision_sync_jobs WHERE repository_id = '101'`;
  assert.deepEqual([job.lease, job.later], [null, true]);
  assert.match(String(job.last_error), /refused by the test/);
  assert.equal((await itemOf(sql, 'task:t-web')).status, 'active', 'a source that is gone is not closed by a snapshot that failed');
  await sql`UPDATE decision_sync_jobs SET next_attempt = now() WHERE repository_id = '101'`;
  assert.deepEqual(await syncProjectDecisions(f.h.store, '101'), { items: 1, created: 1, closed: 1, rerouted: 1 });
  assert.deepEqual([(await itemOf(sql, 'task:t-late')).generation, (await itemOf(sql, 'task:t-web')).status], [1, 'expired']);
});

test('what changes a decision marks its project, losing access removes an item at once, and one project is synced by one worker (#55 §3.2)', async t => {
  const f = await identityFixture(t), p = await people(f), sql = f.h.store.pg.sql;
  const { api, web, revision } = await configure(f, p, { architects: [], ses: () => [] });
  await waiting(sql, 't-api', '101', { labels: ['api'], question: 'Which backoff?' });
  await waiting(sql, 't-web', '101', { labels: ['web'], question: 'Which layout?' });
  await waiting(sql, 't-other', '201', { question: 'Which tenant?' });
  // No architect and no SE: the Owner answers for what the rules cannot route.
  await syncProjectDecisions(f.h.store, '101');
  assert.deepEqual(keys(await p.byE('/api/decisions/mine')), ['task:t-api', 'task:t-web']);
  assert.equal((await p.byE('/api/decisions/mine')).value.items[0].routing.reason_code, 'owner_fallback');
  assert.deepEqual((await p.byA('/api/decisions/mine')).value.items, []);
  const marked = async (change) => { const before = await dirty(sql); await change(); const after = await dirty(sql); assert.ok(after > before, 'the project was not marked'); return after - before; };

  // Every change that can change a decision marks the project, at the commit of the change that made it.
  await marked(() => sql`UPDATE tasks SET status = 'queued' WHERE id = 't-api'`);
  await marked(() => sql`UPDATE tasks SET status = 'needs_help' WHERE id = 't-api'`);
  await marked(() => sql`INSERT INTO board_objects (repository_id, object_type, object_number, title, github_state, last_seen) VALUES ('101', 'issue', 7, 'Seven', 'open', now())`);
  await marked(() => sql`UPDATE board_objects SET github_state = 'closed' WHERE repository_id = '101' AND object_number = 7`);
  await marked(() => sql`UPDATE board_objects SET github_state = 'open' WHERE repository_id = '101' AND object_number = 7`);
  await marked(async () => { const done = await p.byA(base + '/roles', 'PUT', { revision, architects: [p.A], component_ses: [{ component_id: api.id, principal_ids: [p.C] }] }); assert.equal(done.status, 200, JSON.stringify(done.value)); });
  await marked(async () => { const done = await p.byA(base + '/components', 'PUT', { revision: String(Number(revision) + 1), components: [
    { id: api.id, name: 'API', github_labels: ['api', 'core'], path_prefixes: ['src/api/'] }, { id: web.id, name: 'Web', github_labels: ['web'], path_prefixes: ['web/'] },
  ] }); assert.equal(done.status, 200, JSON.stringify(done.value)); });
  await marked(() => p.byE('/api/tasks/t-api/respond-decision', 'POST', { instruction: 'use exponential backoff' }));
  // What cannot change a decision marks nothing.
  const still = await dirty(sql);
  await sql`UPDATE tasks SET summary = 'renamed' WHERE id = 't-web'`;
  await sql`UPDATE scoped_grants SET verified_at = now()`;
  await sql`UPDATE scoped_grants SET evidence = '{}'::jsonb`;
  assert.equal(await dirty(sql), still);

  // A person who loses the right to read the project loses the item at once, without waiting for a snapshot.
  await syncProjectDecisions(f.h.store, '101');
  const webItem = await itemOf(sql, 'task:t-web');
  await p.byA(`/api/decisions/${webItem.id}/assign`, 'POST', { revision: webItem.revision, principal_id: p.C, reason: 'C knows the layout' });
  assert.deepEqual(keys(await p.byC('/api/decisions/mine')), ['task:t-web']);
  await marked(async () => {
    f.state.collaborators = f.state.collaborators.filter(person => person.login !== 'member-c');
    Object.assign(f.state, { id: 44, login: 'member-c' });
    await f.identity.reverify(p.C);
  });
  const gone = await p.byC('/api/decisions/mine');
  assert.deepEqual([gone.status, gone.value.items, gone.value.total], [200, [], 0]);
  assert.equal((await p.byC('/api/repositories/101/decisions')).status, 403);
  assert.equal((await p.byC(`/api/decisions/${webItem.id}/events`)).status, 404);
  assert.equal((await p.byC(`/api/decisions/${webItem.id}/assign`, 'POST', { revision: '1', principal_id: p.C, reason: 'me' })).status, 404);
  assert.equal((await p.byC('/api/repositories/101/workbench')).status, 403);
  // The next snapshot routes the item again: the person who may no longer be routed to leaves at once.
  await syncProjectDecisions(f.h.store, '101');
  assert.deepEqual(await assignments(sql, webItem.id), byKey([
    [p.E, 'owner_fallback', 'rerouted'], [p.A, 'architect', 'reassigned'], [p.A, 'architect', null], [p.C, 'explicit_assignee', 'ineligible'],
  ]));
  assert.deepEqual(keys(await p.byA('/api/decisions/mine')), ['task:t-web']);
  assert.deepEqual((await p.byE('/api/decisions/mine')).value.items, []);

  // One project at a time: a leased project is left to the worker that holds it.
  const quiet = (await sql`SELECT (SELECT count(*)::int FROM decision_events) AS events, (SELECT count(*)::int FROM decision_items) AS items`)[0];
  await waiting(sql, 't-lease', '101', { question: 'Which queue?' });
  await sql`UPDATE decision_sync_jobs SET lease = 'held', lease_until = now() + interval '1 minute' WHERE repository_id = '101'`;
  assert.equal(await syncProjectDecisions(f.h.store, '101'), null);
  assert.deepEqual((await sql`SELECT (SELECT count(*)::int FROM decision_events) AS events, (SELECT count(*)::int FROM decision_items) AS items`)[0], quiet);
  await sql`UPDATE decision_sync_jobs SET lease = NULL, lease_until = NULL WHERE repository_id = '101'`;
  assert.deepEqual(await syncProjectDecisions(f.h.store, '101'), { items: 2, created: 1, closed: 0, rerouted: 1 });

  // The compensating sweep asks every project for a snapshot and works through them.
  await syncProjectDecisions(f.h.store, '201');
  const sync = new DecisionSync(f.h.store);
  assert.equal(await sync.tick(), 0);
  assert.equal(await sync.sweep(), 2);
  await sync.close();
  assert.deepEqual((await sql`SELECT (SELECT count(*)::int FROM decision_sync_jobs) AS jobs, (SELECT count(*)::int FROM repositories) AS projects`)[0], { jobs: 2, projects: 2 });
  assert.deepEqual(await pendingDecisionProjects(sql, 5), []);
  assert.equal((await itemOf(sql, 'task:t-other', '201')).status, 'active');
});

test('the projects in scope are read in one pass, whatever their number (#55 review: no per-project loop)', async t => {
  const f = await identityFixture(t), p = await people(f), sql = f.h.store.pg.sql;
  await configure(f, p, { architects: [p.A], ses: (api, web) => [{ component_id: api.id, principal_ids: [p.C] }, { component_id: web.id, principal_ids: [p.F] }] });
  // The same shape in both projects: two tasks that ask, and an open Issue and pull request for the context maps.
  for (const project of ['101', '201']) {
    await waiting(sql, `t-${project}-api`, project, { labels: ['api'], question: `Which backoff ${project}?` });
    await waiting(sql, `t-${project}-web`, project, { labels: ['web'], question: `Which layout ${project}?` });
    await sql`INSERT INTO board_objects (repository_id, object_type, object_number, title, github_state, last_seen)
      VALUES (${project}, 'issue', 1, 'An Issue', 'open', ${stamp}), (${project}, 'pr', 2, 'A pull request', 'open', ${stamp})`;
  }
  await f.h.store.auditWritten();

  // The two statements that make a pass over the projects: one for the open objects, one for the tasks waiting.
  const objects = seen => seen.filter(statement => /FROM board_objects o\s+JOIN repositories r ON r\.id=o\.repository_id\s+WHERE o\.repository_id IN \(/.test(statement)).length;
  const tasks = seen => seen.filter(statement => /FROM tasks t\s+JOIN repositories r ON r\.id=t\.repository_id\s+WHERE t\.repository_id IN \(/.test(statement)).length;
  // The reads run on a connection of their own, so the statements counted are the read's own and nothing else: the
  // control plane's background writes cannot make a count of one project differ from a count of two.
  const statements = [];
  const reader = new Database({ url: storeDatabaseUrl(f.h.database), applicationName: 'decision-source-read', max: 1, log: () => {}, onStatement: statement => statements.push(statement) });
  t.after(() => reader.close());
  const read = async run => { statements.length = 0; const result = await run(reader.sql); return { result, seen: [...statements] }; };
  const one = await read(sql_ => collectDecisionSources(['101'], { sql: sql_ }));
  const other = await read(sql_ => collectDecisionSources(['201'], { sql: sql_ }));
  const both = await read(sql_ => collectDecisionSources(['101', '201'], { sql: sql_ }));
  assert.deepEqual(one.result.map(source => source.id), ['task:t-101-api', 'task:t-101-web']);
  assert.deepEqual(other.result.map(source => source.id), ['task:t-201-api', 'task:t-201-web']);
  // A second project adds rows to the queries, never a query.
  assert.deepEqual([both.seen.length, other.seen.length], [one.seen.length, one.seen.length]);
  assert.deepEqual([objects(both.seen), tasks(both.seen)], [1, 1]);
  // What a read of both returns is what the two single reads returned, project after project, in the order asked for.
  assert.deepEqual(both.result.map(source => source.id), [...one.result.map(source => source.id), ...other.result.map(source => source.id)]);
  assert.deepEqual(both.result.map(source => source.fingerprint), [...one.result.map(source => source.fingerprint), ...other.result.map(source => source.fingerprint)]);

  // The read model collects the sources of every project of a scope the same way.
  const model = await read(sql_ => currentDecisionSources(sql_, ['101', '201']));
  assert.equal(model.seen.length, one.seen.length);
  assert.deepEqual([...model.result.get('101').keys()], ['task:t-101-api', 'task:t-101-web']);
  assert.deepEqual([...model.result.get('201').keys()], ['task:t-201-api', 'task:t-201-web']);

  // The same through the console: a personal queue and a global inbox that span both projects read the sources once.
  await syncProjectDecisions(f.h.store, '101');
  await syncProjectDecisions(f.h.store, '201');
  const [administrator] = await sql`SELECT id FROM users WHERE username = 'administrator'`;
  for (const [project, key] of [['101', 'task:t-101-api'], ['201', 'task:t-201-api']]) {
    const item = await itemOf(sql, key, project);
    const named = await f.admin(`/api/decisions/${item.id}/assign`, 'POST', { revision: item.revision, principal_id: String(administrator.id), reason: 'the administrator answers for this one' });
    assert.equal(named.status, 201, JSON.stringify(named.value));
  }
  await f.h.store.auditWritten();
  const mine = await pgStatements(f.h.store, () => f.admin('/api/decisions/mine'));
  assert.equal(mine.result.status, 200, JSON.stringify(mine.result.value));
  assert.deepEqual([objects(mine.seen), tasks(mine.seen)], [1, 1]);
  assert.deepEqual([...new Set(mine.result.value.items.map(item => item.repository_id))].sort(), ['101', '201']);
  const inbox = await pgStatements(f.h.store, () => f.admin('/api/workbench'));
  assert.equal(inbox.result.status, 200, JSON.stringify(inbox.result.value));
  assert.deepEqual([objects(inbox.seen), tasks(inbox.seen)], [1, 1]);
  assert.deepEqual([...new Set(inbox.result.value.decisions.map(item => item.repository_id))].sort(), ['101', '201']);
  assert.deepEqual([...new Set(inbox.result.value.decisions.map(item => item.projected))], [true]);
  assert.equal(inbox.result.value.counts.unrouted_decisions, 0);

  // A source the projection has not seen yet is told apart from the ones it has: the inbox shows it as not routed yet
  // instead of hiding it until the next sync.
  await waiting(sql, 't-101-late', '101', { question: 'Which cache?' });
  const lagging = await f.admin('/api/workbench');
  assert.equal(lagging.status, 200, JSON.stringify(lagging.value));
  assert.deepEqual(lagging.value.decisions.filter(item => item.projected === false).map(item => item.id), ['task:t-101-late']);
  assert.deepEqual([lagging.value.counts.decisions, lagging.value.counts.all_decisions, lagging.value.counts.unrouted_decisions], [5, 4, 1]);
});

test('an item whose source moved to an open object that asks something else is ended once (review F1)', async t => {
  const f = await identityFixture(t), p = await people(f), sql = f.h.store.pg.sql;
  await configure(f, p, { architects: [p.A], ses: api => [{ component_id: api.id, principal_ids: [p.C] }] });
  await waiting(sql, 't-move', '101', { question: 'Which backoff?' });
  assert.deepEqual(await syncProjectDecisions(f.h.store, '101'), { items: 1, created: 1, closed: 0, rerouted: 1 });
  const standalone = await itemOf(sql, 'task:t-move');

  // The task now answers for an open Issue that asks something else: the standalone card is gone and the object's card
  // is another question, so the old item ends and the new key starts an item of its own.
  await sql`INSERT INTO board_objects (repository_id, object_type, object_number, title, github_state, last_seen)
    VALUES ('101', 'issue', 9, 'Nine', 'open', ${stamp})`;
  await sql`INSERT INTO board_issue_tasks (task_id, repository_id, object_number, role_kind, status, human_action, summary, workflows_touched, created_at, updated_at)
    VALUES ('t-move', '101', 9, 'development', 'needs_help', 'Which backoff now?', 'Decide t-move', 0, ${stamp}, ${stamp})`;
  assert.deepEqual(await syncProjectDecisions(f.h.store, '101'), { items: 1, created: 1, closed: 1, rerouted: 1 });

  // The item that moved is ended here and nowhere else: one status, one reason, one event, one revision.
  const [old] = await sql`SELECT status, terminal_reason, generation, revision::text AS revision FROM decision_items WHERE id = ${standalone.id}`;
  assert.deepEqual([old.status, old.terminal_reason, old.generation], ['superseded', 'source_migrated', 1]);
  assert.equal(old.revision, String(Number(standalone.revision) + 1), 'the item was ended once, not twice');
  const ended = await events(sql, standalone.id);
  assert.deepEqual(ended.map(row => row.kind), ['created', 'routed', 'superseded']);
  assert.deepEqual(ended.at(-1).data, { reason: 'source_migrated', to: 'issue:101:9' });
  assert.deepEqual(await assignments(sql, standalone.id), byKey([[p.A, 'architect', 'source_migrated']]));
  const moved = await itemOf(sql, 'issue:101:9');
  assert.deepEqual([moved.generation, moved.status], [1, 'active']);
  assert.deepEqual(keys(await p.byA('/api/decisions/mine')), ['issue:101:9']);
});

test('an item that was taken away from a person is in that person\'s history although it is still live (review F2)', async t => {
  const f = await identityFixture(t), p = await people(f), sql = f.h.store.pg.sql;
  await configure(f, p, { architects: [p.A], ses: (api, web) => [{ component_id: api.id, principal_ids: [p.C] }, { component_id: web.id, principal_ids: [p.C] }] });
  await waiting(sql, 't-api', '101', { labels: ['api'], question: 'Which backoff?' });
  await waiting(sql, 't-web', '101', { labels: ['web'], question: 'Which layout?' });
  await syncProjectDecisions(f.h.store, '101');
  const api = await itemOf(sql, 'task:t-api');
  assert.deepEqual(keys(await p.byC('/api/decisions/mine')), ['task:t-api', 'task:t-web']);

  // One item is answered (it ends), the other is reassigned to somebody else (it stays live and leaves this person).
  const answered = await p.byC('/api/tasks/t-web/respond-decision', 'POST', { instruction: 'use the grid' });
  assert.deepEqual([answered.status, answered.value.decisions_resolved], [201, 1]);
  const reassigned = await p.byA(`/api/decisions/${api.id}/assign`, 'POST', { revision: api.revision, principal_id: p.F, reason: 'F is on call' });
  assert.equal(reassigned.status, 201, JSON.stringify(reassigned.value));
  assert.deepEqual(keys(await p.byC('/api/decisions/mine')), []);

  // History is what left this reader's queue: both, newest first by when each left it.
  const history = await p.byC('/api/decisions/mine?status=history');
  assert.equal(history.status, 200, JSON.stringify(history.value));
  assert.deepEqual([history.value.total, history.value.counts, history.value.next_before], [2, { active: 0, overdue: 0 }, null]);
  assert.deepEqual(history.value.items.map(item => [item.source_key, item.status, item.history.item_ended, item.history.reason, item.content_available]),
    [['task:t-api', 'active', false, 'reassigned', true], ['task:t-web', 'resolved', true, 'responded', false]]);
  const [taken, ended] = history.value.items;
  // The live item still shows what it asks and who answers for it now; the ended one keeps no copy of its decision.
  assert.equal(taken.decision.question, 'Which backoff?');
  assert.equal(taken.history.at, taken.history.assignment.ended_at);
  assert.deepEqual([taken.history.assignment.reason_code, taken.history.assignment.ended_reason, taken.routing.reason_code,
    taken.routing.assignees.map(row => row.principal_id)], ['component_se', 'reassigned', 'explicit_assignee', [p.F]]);
  assert.deepEqual([ended.decision, ended.history.assignment.ended_reason], [null, 'responded']);
  // Paged by one moment and one id: no item twice, the totals of the whole scope on every page.
  const first = await p.byC('/api/decisions/mine?status=history&limit=1');
  const second = await p.byC('/api/decisions/mine?status=history&limit=1&before=' + first.value.next_before);
  assert.deepEqual([first.value.items.map(item => item.source_key), second.value.items.map(item => item.source_key), second.value.next_before, first.value.total, second.value.total],
    [['task:t-api'], ['task:t-web'], null, 2, 2]);
  // A cursor of one kind is not a cursor of the other, and a person who was never asked has no history.
  assert.equal((await p.byC('/api/decisions/mine?before=' + first.value.next_before)).status, 400);
  assert.deepEqual(keys(await p.byF('/api/decisions/mine?status=history')), []);
  // A project's backlog history stays what ended: a live item that is somebody else's is not in it.
  assert.deepEqual(keys(await p.byA('/api/repositories/101/decisions?status=history')), ['task:t-web']);
});

test('a change committed while a snapshot is being read is in none of it (review F3)', async t => {
  const f = await identityFixture(t), p = await people(f), sql = f.h.store.pg.sql;
  await configure(f, p, { architects: [p.A], ses: api => [{ component_id: api.id, principal_ids: [p.C] }] });
  await waiting(sql, 't-api', '101', { labels: ['api'], question: 'Which backoff?' });
  await syncProjectDecisions(f.h.store, '101');
  const first = await itemOf(sql, 'task:t-api');
  await markDecisionDirty(sql, '101');

  // A writer takes the table of the task's record before the snapshot starts, so the snapshot reads the task and then
  // waits for its record: the commit lands between two reads of one snapshot.
  let locked, release;
  const lockHeld = new Promise(resolve => { locked = resolve; });
  const commit = new Promise(resolve => { release = resolve; });
  const writer = f.h.store.pg.transaction(async tx => {
    await tx`LOCK TABLE task_records IN ACCESS EXCLUSIVE MODE`;
    locked();
    await commit;
    await tx`UPDATE tasks SET status = 'running' WHERE id = 't-api'`;
    await tx`UPDATE task_records SET revision = revision + 1, acceptance = ${JSON.stringify({ reason: 'Which backoff now?' })} WHERE task_id = 't-api'`;
  }, { isolation: 'read committed' });
  // The lock is taken before the snapshot starts; a writer that fails says so here instead of leaving the test waiting.
  await Promise.race([lockHeld, writer.then(() => assert.fail('the writer committed before the snapshot started'), error => { throw error; })]);
  const sync = syncProjectDecisions(f.h.store, '101');
  sync.catch(() => {}); // awaited below; an early failure must not surface as an unhandled rejection first
  try {
    for (let attempt = 0; ; attempt++) {
      const [row] = await sql`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active' AND wait_event_type = 'Lock'
          AND query ILIKE '%FROM task_records%'`;
      if (Number(row.n) > 0) break;
      assert.ok(attempt < 500, 'the snapshot never waited for the record');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  } finally { release(); }
  await writer;

  // A snapshot that read the task before the commit and the record after it would supersede the item and start a second
  // generation for a task that no longer waits. One snapshot has the change in none of it: its last write collides with
  // the mark the change committed, the attempt is retried from the start, and the item is closed as what it now is.
  assert.deepEqual(await sync, { items: 0, created: 0, closed: 1, rerouted: 0 });
  const [after] = await sql`SELECT status, terminal_reason, generation FROM decision_items WHERE id = ${first.id}`;
  assert.deepEqual([after.status, after.terminal_reason, after.generation], ['expired', 'source_no_longer_requires_decision', 1]);
  assert.equal(Number((await sql`SELECT count(*)::int AS n FROM decision_items WHERE repository_id = '101' AND source_key = 'task:t-api'`)[0].n), 1);
  assert.deepEqual((await events(sql, first.id)).map(row => row.kind), ['created', 'routed', 'expired']);
  // The mark the change committed outlives the attempt that did not see it: the next pass runs and has nothing to do.
  assert.ok(Number((await sql`SELECT (dirty_revision - processed_revision)::int AS n FROM decision_sync_jobs WHERE repository_id = '101'`)[0].n) > 0);
  await sql`UPDATE decision_sync_jobs SET next_attempt = now() WHERE repository_id = '101'`;
  assert.deepEqual(await syncProjectDecisions(f.h.store, '101'), { items: 0, created: 0, closed: 0, rerouted: 0 });
});
