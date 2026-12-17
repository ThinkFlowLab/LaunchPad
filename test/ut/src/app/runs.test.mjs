import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { beginRun, endRun } from '../../../../dist/tasks/trace.js';
import { queries } from '../../../../dist/app/queries.js';

// The project-level run read model (#75): `GET /api/runs` lists every run the caller's projects can see, newest first,
// with the task summary attached; `GET /api/runs/:id` and `GET /api/runs/:id/events` answer one run under the task's own
// visibility rules. A project_admin sees only their repositories' runs; anyone else gets an empty list, never an error.
async function seedProject(s) {
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  await seed(s, "INSERT INTO repositories VALUES('r','a/OpenToday','o','a')");
  await seed(s, "INSERT INTO repositories VALUES('other','a/OtherRepo','o','a')");
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t','r','task.request','running','OpenToday release report','{}')");
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input) VALUES('t2','other','task.request','queued','model','Other task','{}')");
}
const superAdmin = { id: 'owner', role: 'super_admin', repositories: [] };
const scoped = { id: 'pa', role: 'project_admin', repositories: ['r'] };
const outsider = { id: 'out', role: 'project_admin', repositories: [] };
const list = (s, actor, query = '') => queries(s, actor, new URL('http://local/api/runs' + (query ? '?' + query : '')));

test('the run list is newest-first, carries each task summary, and stays inside the caller projects', async () => {
  const s = await openStore(':memory:', Buffer.alloc(32));
  try {
    await seedProject(s);
    const first = await beginRun(s, { id: 't' }, 'execution', {});
    await endRun(s, first, 'succeeded');
    const second = await beginRun(s, { id: 't' }, 'verification', {});
    await endRun(s, second, 'fault', 'model_unavailable');
    const other = await beginRun(s, { id: 't2' }, 'execution', {});
    await seed(s, "UPDATE task_runs SET role='dev', harness='pi' WHERE id=?", second.id);

    const all = await list(s, superAdmin);
    assert.deepEqual(all.runs.map(r => r.id), [other.id, second.id, first.id]);
    assert.equal(all.next_before, null);
    const run = all.runs.find(r => r.id === second.id);
    assert.equal(run.status, 'fault');
    assert.equal(run.stop_reason, 'model_unavailable');
    assert.equal(run.role, 'dev');
    assert.equal(run.harness, 'pi');
    assert.ok(Number.isFinite(run.duration_ms) && run.duration_ms >= 0);
    assert.equal(run.task.id, 't');
    assert.equal(run.task.repository_id, 'r');
    assert.equal(run.task.full_name, 'a/OpenToday');
    assert.equal(run.task.kind, 'task.request');
    assert.equal(run.task.status, 'running');
    assert.equal(run.task.summary, 'OpenToday release report');

    const mine = await list(s, scoped);
    assert.deepEqual(mine.runs.map(r => r.id), [second.id, first.id]);
    assert.deepEqual((await list(s, outsider)).runs, []);
    // A run with no model requests reports no usage, and its role name comes from the snapshot it pinned.
    assert.equal(all.runs.find(r => r.id === first.id).usage, null);
    await seed(s, "INSERT INTO role_snapshots(id,repository_id,role,config_revision,role_revision,snapshot,created_at) VALUES('s1','r','dev',1,1,?,'now')",
      JSON.stringify({ name: '开发工程师', responsibility: '负责实现、自测并回复评审意见' }));
    await seed(s, "UPDATE task_runs SET role_snapshot='s1' WHERE id=?", second.id);
    const named = (await list(s, superAdmin, 'role=dev')).runs.find(r => r.id === second.id);
    assert.equal(named.role_name, '开发工程师');
    assert.equal(named.role_responsibility, '负责实现、自测并回复评审意见');
    // The responsibility comes from the snapshot pinned by this run, never from the current role configuration.
    assert.equal(all.runs.find(r => r.id === first.id).role_responsibility, null);
  } finally { s.close(); }
});

test('runs filter by repository, task, role, harness and status (comma-separated), with a seq cursor', async () => {
  const s = await openStore(':memory:', Buffer.alloc(32));
  try {
    await seedProject(s);
    const a = await beginRun(s, { id: 't' }, 'execution', {});
    const b = await beginRun(s, { id: 't' }, 'verification', {});
    await endRun(s, b, 'fault', 'model_unavailable');
    const c = await beginRun(s, { id: 't2' }, 'execution', {});
    await seed(s, "UPDATE task_runs SET role='qa', harness='pi' WHERE id=?", b.id);
    await seed(s, "UPDATE task_runs SET role='dev', harness='claude_code' WHERE id=?", c.id);

    assert.deepEqual((await list(s, superAdmin, 'repository_id=r')).runs.map(r => r.id), [b.id, a.id]);
    assert.deepEqual((await list(s, superAdmin, 'task_id=t2')).runs.map(r => r.id), [c.id]);
    assert.deepEqual((await list(s, superAdmin, 'role=qa')).runs.map(r => r.id), [b.id]);
    assert.deepEqual((await list(s, superAdmin, 'harness=claude_code')).runs.map(r => r.id), [c.id]);
    assert.deepEqual((await list(s, superAdmin, 'status=fault')).runs.map(r => r.id), [b.id]);
    assert.deepEqual((await list(s, superAdmin, 'status=running,succeeded')).runs.map(r => r.id), [c.id, a.id]);
    assert.deepEqual((await list(s, superAdmin, 'role=dev&status=running')).runs.map(r => r.id), [c.id]);

    const page = await list(s, superAdmin, 'limit=2');
    assert.deepEqual(page.runs.map(r => r.id), [c.id, b.id]);
    assert.equal(page.next_before, (await s.pg.sql`SELECT seq FROM task_runs WHERE id=${b.id}`)[0].seq);
    const next = await list(s, superAdmin, 'limit=2&before=' + page.next_before);
    assert.deepEqual(next.runs.map(r => r.id), [a.id]);
    assert.equal(next.next_before, null);

    await assert.rejects(() => list(s, superAdmin, 'status=done'), /invalid_run_status/);
    await assert.rejects(() => list(s, superAdmin, 'limit=0'), /invalid_pagination/);
    await assert.rejects(() => list(s, superAdmin, 'limit=101'), /invalid_pagination/);
    await assert.rejects(() => list(s, superAdmin, 'before=abc'), /invalid_pagination/);
  } finally { s.close(); }
});

test('each run aggregates its model requests: tokens, per-currency cost and unpriced requests', async () => {
  const s = await openStore(':memory:', Buffer.alloc(32));
  try {
    await seedProject(s);
    const run = await beginRun(s, { id: 't' }, 'execution', {});
    await seed(s, "INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,state,input_tokens,output_tokens,cached_input_tokens,currency,cost,run_id) VALUES('m1','t','r','q1','m','model-x','now','succeeded',100,40,10,'USD',0.5,?)", run.id);
    await seed(s, "INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,state,input_tokens,output_tokens,currency,cost,run_id) VALUES('m2','t','r','q2','m','model-x','now','succeeded',7,3,'CNY',1.5,?)", run.id);
    await seed(s, "INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,state,input_tokens,output_tokens,run_id) VALUES('m3','t','r','q3','m','model-x','now','succeeded',5,5,?)", run.id);
    // A currency whose requests are all unpriced has no known cost: it must not appear as a zero-cost currency.
    await seed(s, "INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,state,input_tokens,output_tokens,currency,cost,run_id) VALUES('m5','t','r','q5','m','model-x','now','succeeded',10,10,'EUR',NULL,?)", run.id);
    const foreign = await beginRun(s, { id: 't' }, 'verification', {});
    await seed(s, "INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,state,input_tokens,output_tokens,currency,cost,run_id) VALUES('m4','t','r','q4','m','model-x','now','succeeded',999,999,'USD',9,?)", foreign.id);

    const all = await list(s, superAdmin, 'task_id=t');
    const withUsage = all.runs.find(r => r.id === run.id);
    assert.deepEqual(withUsage.usage, {
      requests: 4, input_tokens: 122, output_tokens: 58, cached_input_tokens: 10,
      unpriced_requests: 2, costs: [{ currency: 'CNY', cost: 1.5 }, { currency: 'USD', cost: 0.5 }],
    });
    // The aggregation is per run: the other run's request is its own, never folded into this one's.
    const other = all.runs.find(r => r.id === foreign.id);
    assert.deepEqual(other.usage, {
      requests: 1, input_tokens: 999, output_tokens: 999, cached_input_tokens: null,
      unpriced_requests: 0, costs: [{ currency: 'USD', cost: 9 }],
    });
  } finally { s.close(); }
});

test('the run detail answers one run with its snapshot sources, and 404s what the caller cannot see', async () => {
  const s = await openStore(':memory:', Buffer.alloc(32));
  try {
    await seedProject(s);
    const run = await beginRun(s, { id: 't' }, 'execution', {});
    await endRun(s, run, 'stopped', 'user_stop');
    const other = await beginRun(s, { id: 't2' }, 'execution', {});

    const read = (actor, id, query = '') => queries(s, actor, new URL('http://local/api/runs/' + id + (query ? '?' + query : '')));
    const detail = await read(scoped, run.id);
    assert.equal(detail.run.id, run.id);
    assert.equal(detail.run.status, 'stopped');
    assert.equal(detail.run.stop_reason, 'user_stop');
    assert.equal(detail.run.context_source, 'task_runs:' + run.id + ':context');
    assert.equal(detail.run.config_source, 'task_runs:' + run.id + ':config');
    assert.equal(detail.run.task.full_name, 'a/OpenToday');

    await assert.rejects(() => read(scoped, other.id), /run_not_found/);
    await assert.rejects(() => read(scoped, 'missing'), /run_not_found/);
    await assert.rejects(() => read(outsider, run.id), /run_not_found/);
    // Malformed percent-encoding is "not found", never a service-unavailable error.
    await assert.rejects(() => read(scoped, '%E0%A4%A'), /run_not_found/);
    await assert.rejects(() => queries(s, scoped, new URL('http://local/api/runs/%E0%A4%A/events')), /run_not_found/);
  } finally { s.close(); }
});

test('run events reuse the task event read, fixed to the one run', async () => {
  const s = await openStore(':memory:', Buffer.alloc(32));
  try {
    await seedProject(s);
    const first = await beginRun(s, { id: 't' }, 'execution', {});
    await endRun(s, first, 'succeeded');
    const second = await beginRun(s, { id: 't' }, 'verification', {});
    await endRun(s, second, 'stopped', 'user_stop');

    const read = (actor, id, query = '') => queries(s, actor, new URL('http://local/api/runs/' + id + '/events' + (query ? '?' + query : '')));
    const events = await read(scoped, second.id);
    assert.ok(events.events.length > 0);
    assert.ok(events.events.every(e => e.run_id === second.id));
    const other = await read(scoped, first.id);
    assert.ok(other.events.length > 0);
    assert.ok(other.events.every(e => e.run_id === first.id));
    assert.equal(events.events[0].event_id.startsWith('task_history:'), true);

    await assert.rejects(() => read(scoped, 'missing'), /run_not_found/);
    await assert.rejects(() => read(outsider, second.id), /run_not_found/);
    await assert.rejects(() => read(scoped, second.id, 'limit=0'), /invalid_pagination/);
  } finally { s.close(); }
});
