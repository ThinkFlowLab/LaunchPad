// Project responsibilities (#55, slice 1) in PostgreSQL: what a project may configure, who may configure it, who may
// hold a responsibility, and what the tables themselves refuse. GitHub is a local protocol fixture.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { identityFixture } from '../../../fixtures/identity-fixture.mjs';
import { createSession } from '../../../../dist/identity/users.js';
import { authorize, resolveActor } from '../../../../dist/identity/authorization.js';

// A console client of a session: JSON in and out, with the session's CSRF token on writes.
const client = (f, credentials) => async (path, method = 'GET', body) => {
  const response = await fetch(f.h.admin + path, { method, headers: { Cookie: 'bot_session=' + credentials.token, ...(method === 'GET' ? {} : { 'X-CSRF-Token': credentials.csrf, 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, value: await response.json() };
};
const holds = (f, credentials, capability, project = '101') => { try { authorize(resolveActor(f.h.store, credentials.token), capability, { project_id: project }); return true; } catch { return false; } };
const base = '/api/repositories/101/responsibilities';
const rows = (f, statement) => f.h.store.pg.sql.unsafe(statement);

test('components, roles and the Owner are configured, validated and versioned (#55)', async t => {
  const f = await identityFixture(t), { h } = f;
  // A and E own the organization (project administrators of 101); B reads, C writes, D has no access at all.
  f.state.owners = [{ id: 42, login: 'owner-a' }, { id: 46, login: 'owner-e' }];
  f.state.collaborators = [{ id: 43, login: 'reader-b', role_name: 'read' }, { id: 44, login: 'member-c', role_name: 'write' }, { id: 45, login: 'outsider-d', role_name: 'none' }];
  const as = async (id, login) => { Object.assign(f.state, { id, login }); return f.login(); };
  const a = await as(42, 'owner-a'), A = a.result.principal_id, e = await as(46, 'owner-e'), E = e.result.principal_id;
  const b = await as(43, 'reader-b'), B = b.result.principal_id, c = await as(44, 'member-c'), C = c.result.principal_id, d = await as(45, 'outsider-d'), D = d.result.principal_id;
  const sessionA = await createSession(h.store, A, a.result.identity_id), sessionE = await createSession(h.store, E, e.result.identity_id);
  const sessionB = await createSession(h.store, B, b.result.identity_id), sessionC = await createSession(h.store, C, c.result.identity_id);
  const sessionD = await createSession(h.store, D, d.result.identity_id);
  const byA = client(f, sessionA), byE = client(f, sessionE), byB = client(f, sessionB), byD = client(f, sessionD);
  const platform = async (path, method, body) => { const value = await f.admin(path, method, body); return { status: value.status, value: value.value }; };

  // A read needs tasks.read and nothing else; it answers with the configuration, never with a capability.
  const empty = await byB(base);
  assert.equal(empty.status, 200, JSON.stringify(empty.value));
  assert.equal(empty.value.revision, '0');
  assert.deepEqual([empty.value.components, empty.value.responsibilities, empty.value.owner], [[], [], null]);
  const listed = empty.value.members.map(m => m.principal_id);
  for (const principal of [A, B, C, E]) assert.ok(listed.includes(principal), `member ${principal} is listed`);
  assert.equal(listed.includes(D), false, 'someone without tasks.read is not offered');
  assert.deepEqual(Object.keys(empty.value.members[0]).sort(), ['display_name', 'principal_id']);
  assert.equal(empty.value.can_configure, false);
  // Without tasks.read on the project there is no configuration to see, and no write for anyone who cannot read.
  assert.equal((await byD(base)).status, 403);
  assert.equal((await byB(base + '/components', 'PUT', { revision: '0', components: [] })).status, 403);
  assert.equal((await byD(base + '/owner', 'PUT', { revision: '0', principal_id: A })).status, 403);

  // Components: the whole active set is replaced, at the revision the writer read.
  const invalid = await byA(base + '/components', 'PUT', { revision: '0', components: [{ name: 'API', path_prefixes: ['/etc'] }] });
  assert.equal(invalid.status, 400); assert.equal(invalid.value.error, 'responsibility_invalid');
  const created = await byA(base + '/components', 'PUT', { revision: '0', components: [
    { name: ' API ', description: 'the API', github_labels: ['api', 'API'], path_prefixes: ['src/api/'] },
    { name: 'Web', github_labels: ['web'], path_prefixes: ['web'] },
  ] });
  assert.equal(created.status, 200, JSON.stringify(created.value));
  assert.equal(created.value.revision, '1');
  const [api, web] = created.value.components;
  assert.deepEqual([api.name, api.description, api.github_labels, api.path_prefixes], ['API', 'the API', ['api'], ['src/api']]);
  assert.equal(created.value.can_configure, true);
  const stale = await byA(base + '/components', 'PUT', { revision: '0', components: [] });
  assert.equal(stale.status, 409); assert.equal(stale.value.error, 'responsibility_revision_conflict');
  // An unknown component is not silently created again.
  assert.equal((await byA(base + '/components', 'PUT', { revision: '1', components: [{ id: 'nope', name: 'Other' }] })).status, 400);

  // Roles: a person who may not be routed to is not newly assigned; the Owner is not among them.
  assert.equal((await byA(base + '/roles', 'PUT', { revision: '1', architects: [D], component_ses: [] })).value.detail.reason, 'tasks_read_missing');
  assert.equal((await byA(base + '/roles', 'PUT', { revision: '1', architects: [], component_ses: [{ component_id: api.id, principal_ids: [D] }] })).status, 400);
  assert.equal((await byA(base + '/roles', 'PUT', { revision: '1', architects: [], component_ses: [{ component_id: 'nope', principal_ids: [C] }] })).value.detail.reason, 'unknown_component_id');
  const roles = await byA(base + '/roles', 'PUT', { revision: '1', architects: [A], component_ses: [{ component_id: api.id, principal_ids: [C] }] });
  assert.equal(roles.status, 200, JSON.stringify(roles.value));
  assert.equal(roles.value.revision, '2');
  assert.deepEqual(roles.value.responsibilities.map(r => [r.role, r.principal_id, r.component_id, r.eligible, r.ineligible_reason]),
    [['architect', A, null, true, null], ['component_se', C, api.id, true, null]]);
  // A responsibility is routing and explanation, never authorization: holding one grants nothing.
  assert.equal(holds(f, sessionC, 'config.write'), false);
  assert.equal(holds(f, sessionC, 'tasks.read'), true);

  // The Owner: appointed first by the platform administrator only, then handed over by the Owner in office.
  assert.equal((await byA(base + '/owner', 'PUT', { revision: '2', principal_id: A })).status, 403, 'a project administrator does not appoint themselves');
  assert.equal((await byA(base + '/owner', 'PUT', { revision: '2', principal_id: E })).status, 403);
  const appointed = await platform(base + '/owner', 'PUT', { revision: '2', principal_id: A });
  assert.equal(appointed.status, 200, JSON.stringify(appointed.value));
  assert.equal(appointed.value.revision, '3');
  assert.deepEqual([appointed.value.owner.principal_id, appointed.value.owner.eligible], [A, true]);
  assert.equal((await byE(base + '/owner', 'PUT', { revision: '3', principal_id: E })).status, 403, 'only the Owner in office hands the role over');
  assert.equal((await byA(base + '/owner', 'PUT', { revision: '3', principal_id: A })).value.detail.reason, 'owner_unchanged');
  assert.equal((await byA(base + '/owner', 'PUT', { revision: '3', principal_id: B })).value.detail.reason, 'release_manage_missing');
  assert.equal((await byA(base + '/owner', 'PUT', { revision: '3', principal_id: D })).value.detail.reason, 'tasks_read_missing');
  assert.equal((await byA(base + '/owner', 'PUT', { revision: '2', principal_id: E })).status, 409);
  const handed = await byA(base + '/owner', 'PUT', { revision: '3', principal_id: E });
  assert.equal(handed.status, 200, JSON.stringify(handed.value));
  assert.equal(handed.value.revision, '4');
  assert.equal(handed.value.owner.principal_id, E);
  // The office left A: A can neither hand it on nor take it back.
  assert.equal((await byA(base + '/owner', 'PUT', { revision: '4', principal_id: A })).status, 403);
  assert.equal((await byE(base + '/owner', 'PUT', { revision: '4', principal_id: E })).value.detail.reason, 'owner_unchanged');
  // One Owner at a time: the previous holder keeps a revoked row, never a second active one.
  assert.deepEqual((await rows(f, `SELECT count(*) FILTER (WHERE revoked_at IS NULL)::int AS active, count(*) FILTER (WHERE revoked_at IS NOT NULL)::int AS ended FROM project_responsibilities WHERE repository_id='101' AND role='project_owner'`))[0], { active: 1, ended: 1 });

  // A holder who loses authority keeps the record and stops being routable; the console is told why.
  const withB = await byA(base + '/roles', 'PUT', { revision: '4', architects: [A, B], component_ses: [{ component_id: api.id, principal_ids: [C] }] });
  assert.equal(withB.status, 200, JSON.stringify(withB.value));
  f.state.collaborators = [{ id: 44, login: 'member-c', role_name: 'write' }]; Object.assign(f.state, { id: 43, login: 'reader-b' }); await f.identity.reverify(B);
  const lost = await byA(base);
  const heldB = lost.value.responsibilities.find(r => r.principal_id === B);
  assert.deepEqual([heldB.role, heldB.eligible, heldB.ineligible_reason], ['architect', false, 'tasks_read_missing']);
  assert.equal(lost.value.members.some(m => m.principal_id === B), false);
  // Keeping a holder who is no longer routable is allowed; newly assigning one is not.
  const kept = await byA(base + '/roles', 'PUT', { revision: '5', architects: [A, B], component_ses: [{ component_id: api.id, principal_ids: [C] }] });
  assert.equal(kept.status, 200, JSON.stringify(kept.value));
  assert.equal(kept.value.responsibilities.find(r => r.principal_id === B).eligible, false);
  assert.equal(kept.value.revision, '6');
  const dropped = await byA(base + '/roles', 'PUT', { revision: '6', architects: [A], component_ses: [{ component_id: api.id, principal_ids: [C] }] });
  assert.equal(dropped.value.responsibilities.some(r => r.principal_id === B), false);
  assert.equal(dropped.value.revision, '7');

  // Archiving a component ends the SEs it had and keeps what they were.
  const archived = await byA(base + '/components', 'PUT', { revision: '7', components: [{ id: web.id, name: 'Web', github_labels: ['web'], path_prefixes: ['web'] }] });
  assert.equal(archived.status, 200, JSON.stringify(archived.value));
  assert.deepEqual(archived.value.components.map(component => component.id), [web.id]);
  assert.equal(archived.value.responsibilities.some(r => r.role === 'component_se'), false);
  assert.deepEqual((await rows(f, `SELECT count(*)::int AS ended FROM project_responsibilities WHERE repository_id='101' AND component_id='${api.id}' AND revoked_at IS NOT NULL`))[0], { ended: 1 });
  // Nothing reaches another project: a component of 101 is not a component of 201.
  const other = await platform('/api/repositories/201/responsibilities/roles', 'PUT', { revision: '0', architects: [], component_ses: [{ component_id: api.id, principal_ids: [C] }] });
  assert.equal(other.status, 400); assert.equal(other.value.detail.reason, 'unknown_component_id');

  // Every write is audited with who did it, on which project, at which revision.
  const audited = await rows(f, `SELECT action, repository_id, resource_id, user_id FROM audit WHERE action LIKE 'responsibility.%' ORDER BY action`);
  assert.deepEqual([...new Set(audited.map(row => row.action))].sort(), ['responsibility.components.updated', 'responsibility.owner.assigned', 'responsibility.owner.transferred', 'responsibility.roles.updated']);
  assert.ok(audited.every(row => row.repository_id === '101' && row.user_id && /^\d+$/.test(row.resource_id)));
});

test('the tables refuse two Owners, a component of another project and an SE without a component (#55)', async t => {
  const f = await identityFixture(t), sql = f.h.store.pg.sql;
  const [person] = await sql`SELECT id FROM principals WHERE kind = 'human' ORDER BY id LIMIT 1`;
  const id = () => randomBytes(24).toString('hex');
  const refuses = async (run, sqlstate) => {
    let error = null;
    try { await run(); } catch (caught) { error = caught; }
    assert.ok(error, 'the database accepted what the rules refuse');
    assert.equal(error.code ?? error.cause?.code, sqlstate, String(error.message));
  };
  const mine = id(), theirs = id();
  await sql`INSERT INTO project_components (id, repository_id, name, name_key) VALUES (${mine}, '101', 'API', 'api'), (${theirs}, '201', 'API', 'api')`;
  await sql`INSERT INTO project_responsibilities (id, repository_id, principal_id, role, assigned_by) VALUES (${id()}, '101', ${person.id}, 'project_owner', ${person.id})`;
  // One Owner per project; the revoked row of an earlier Owner is history, not a second office.
  await refuses(() => sql`INSERT INTO project_responsibilities (id, repository_id, principal_id, role, assigned_by) VALUES (${id()}, '101', ${person.id}, 'project_owner', ${person.id})`, '23505');
  await sql`UPDATE project_responsibilities SET revoked_at = now() WHERE repository_id = '101' AND role = 'project_owner'`;
  await sql`INSERT INTO project_responsibilities (id, repository_id, principal_id, role, assigned_by) VALUES (${id()}, '101', ${person.id}, 'project_owner', ${person.id})`;
  // A component belongs to one project, and only a component SE names one.
  await refuses(() => sql`INSERT INTO project_responsibilities (id, repository_id, principal_id, role, component_id, assigned_by) VALUES (${id()}, '101', ${person.id}, 'component_se', ${theirs}, ${person.id})`, '23503');
  await refuses(() => sql`INSERT INTO project_responsibilities (id, repository_id, principal_id, role, component_id, assigned_by) VALUES (${id()}, '101', ${person.id}, 'architect', ${mine}, ${person.id})`, '23514');
  await refuses(() => sql`INSERT INTO project_responsibilities (id, repository_id, principal_id, role, assigned_by) VALUES (${id()}, '101', ${person.id}, 'component_se', ${person.id})`, '23514');
  // One architect row and one SE row per person; one active component per name.
  await sql`INSERT INTO project_responsibilities (id, repository_id, principal_id, role, assigned_by) VALUES (${id()}, '101', ${person.id}, 'architect', ${person.id})`;
  await refuses(() => sql`INSERT INTO project_responsibilities (id, repository_id, principal_id, role, assigned_by) VALUES (${id()}, '101', ${person.id}, 'architect', ${person.id})`, '23505');
  await sql`INSERT INTO project_responsibilities (id, repository_id, principal_id, role, component_id, assigned_by) VALUES (${id()}, '101', ${person.id}, 'component_se', ${mine}, ${person.id})`;
  await refuses(() => sql`INSERT INTO project_responsibilities (id, repository_id, principal_id, role, component_id, assigned_by) VALUES (${id()}, '101', ${person.id}, 'component_se', ${mine}, ${person.id})`, '23505');
  await refuses(() => sql`INSERT INTO project_components (id, repository_id, name, name_key) VALUES (${id()}, '101', 'api', 'api')`, '23505');
  await sql`UPDATE project_components SET archived_at = now() WHERE id = ${mine}`;
  await sql`INSERT INTO project_components (id, repository_id, name, name_key) VALUES (${id()}, '101', 'API', 'api')`;
});

test('one save may rename kept components into each other\'s old names (#55)', async t => {
  const f = await identityFixture(t);
  f.state.owners = [{ id: 42, login: 'owner-a' }];
  Object.assign(f.state, { id: 42, login: 'owner-a' });
  const a = await f.login();
  const byA = client(f, await createSession(f.h.store, a.result.principal_id, a.result.identity_id));
  const names = value => Object.fromEntries(value.components.map(component => [component.id, component.name]));
  const created = await byA(base + '/components', 'PUT', { revision: '0', components: [{ name: 'API' }, { name: 'Web' }] });
  assert.equal(created.status, 200, JSON.stringify(created.value));
  const [api, web] = created.value.components;
  // A swap: the final name of each row is the old name of the other one.
  const swapped = await byA(base + '/components', 'PUT', { revision: '1', components: [{ id: api.id, name: 'Web' }, { id: web.id, name: 'API' }] });
  assert.equal(swapped.status, 200, JSON.stringify(swapped.value));
  assert.deepEqual(names(swapped.value), { [api.id]: 'Web', [web.id]: 'API' });
  // A chain: a kept row takes the name another one gives up, that one takes a new name, and a new component takes the first.
  const chained = await byA(base + '/components', 'PUT', { revision: '2', components: [{ id: api.id, name: 'API' }, { id: web.id, name: 'Core' }, { name: 'Web' }] });
  assert.equal(chained.status, 200, JSON.stringify(chained.value));
  assert.deepEqual(names(chained.value), { [api.id]: 'API', [web.id]: 'Core', [chained.value.components.find(component => component.id !== api.id && component.id !== web.id).id]: 'Web' });
  // What is stored is what was asked for: no name is left on a key that was only a step of the save.
  const stored = await rows(f, `SELECT name, name_key FROM project_components WHERE repository_id='101' AND archived_at IS NULL ORDER BY name_key`);
  assert.deepEqual(stored.map(row => [row.name, row.name_key]), [['API', 'api'], ['Core', 'core'], ['Web', 'web']]);
});
