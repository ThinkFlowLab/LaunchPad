import test from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '../../../../dist/db/database.js';
import { Store } from '../../../../dist/storage/database.js';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { createEvalSet, createEvalTask } from '../../../../dist/eval/service.js';
import { executeSubmitFeedback } from '../../../../dist/feedback/tool.js';
import { defaultPermissions } from '../../../../dist/roles/permissions.js';
import { beginConsolidationRun } from '../../../../dist/memory/consolidation-storage.js';
import { bumpGoalsRevision, ensureRunForTask } from '../../../../dist/caretaking/storage.js';
import { SyncTokenService, reconcileScopeManifestDelta } from '../../../../dist/sync/storage.js';

// Two control-plane processes share a project's operations rows in PostgreSQL (design/postgresql W9b): evaluation
// tasks, feedback quotas, consolidation runs, caretaking runs and file sync state stay right when both write at once.

async function fixture(t) {
  const key = Buffer.alloc(32, 43);
  const store = await openStore(':memory:', key);
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc1','Bot','bot_account',NULL,'{}','2026-01-01T00:00:00Z')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','octo/hello','10','acc1')");
  // The peer opens on the same PostgreSQL database once the rows are there, as a second process loads its copies.
  const url = new URL(process.env.BOT_TEST_DATABASE_URL);
  url.pathname = '/' + store.pg.pool.options.database;
  const database = new Database({ url: url.toString(), applicationName: 'bot-test-operations-peer', max: 4 });
  const peer = await Store.open(':memory:', key, { database });
  t.after(async () => { await peer.closeAsync(); await database.close(); await store.closeAsync(); });
  return { store, peer };
}

const outcome = promise => promise.then(value => ({ value }), error => ({ error: error?.code ?? error?.message }));

test('two connections adding the same evaluation prompt to one set: one task, the other a conflict', async t => {
  const { store, peer } = await fixture(t);
  const set = await createEvalSet(store, { repository_id: '101', name: 'Bank' }, 'admin');
  const results = await Promise.all([
    outcome(createEvalTask(store, set.id, { split: 'validation', title: 'A', prompt: 'same prompt' }, 'admin')),
    outcome(createEvalTask(peer, set.id, { split: 'validation', title: 'B', prompt: 'same prompt' }, 'admin')),
  ]);
  assert.equal(results.filter(result => result.value).length, 1, JSON.stringify(results));
  assert.deepEqual(results.filter(result => result.error).map(result => result.error), ['eval_task_exists']);
  const [{ n }] = await store.pg.sql`SELECT count(*)::int AS n FROM eval_tasks WHERE set_id=${set.id}`;
  assert.equal(n, 1);
});

test('submissions of one run from two connections never pass the per-run cap, and one idempotency key is one entry', async t => {
  const { store, peer } = await fixture(t);
  const snapshot = () => ({
    source_kind: 'project_role',
    untrusted_context: false,
    repository_id: '101',
    repository_full_name: 'octo/hello',
    role: { role_id: 'dev', role_name: 'Developer', kind: 'writer', config_revision: 1, role_revision: 1, system_prompt: 'You are a developer role.', permissions: defaultPermissions('dev', 'writer'), offered_tools: ['submit_feedback'] },
    harness: { id: 'pi', version: '0.1.0', cli_version: '0.1.0', environment: 'project_computer' },
    execution: { task_id: 't1', run_id: 'r1', attempt: 1, elapsed_ms: 100, recent_tools: [] },
  });
  const args = (title, extra = {}) => ({
    title, category: 'skill', severity: 'low', context: 'Fixture context.', problem: 'Fixture problem.', suggestion: 'Fixture suggestion.', ...extra,
  });
  const submit = (owner, scope, title, extra) => executeSubmitFeedback({ store: owner, idempotencyScope: scope, snapshot, hourlyLimit: 100 }, args(title, extra));

  // The default cap is 3 a run: eight submissions split across two processes still record three.
  const capped = await Promise.all(Array.from({ length: 8 }, (_, i) => submit(i % 2 ? peer : store, 'run:capped', `Case ${i}`)));
  assert.equal(capped.filter(result => result.accepted).length, 3, JSON.stringify(capped));
  assert.ok(capped.filter(result => !result.accepted).every(result => result.error === 'feedback_run_limit_reached'), JSON.stringify(capped));
  const [{ n: cappedRows }] = await store.pg.sql`SELECT count(*)::int AS n FROM feedback_entries WHERE idempotency_scope='run:capped'`;
  assert.equal(cappedRows, 3);

  // One retry arriving at both processes: one entry, and both answers name it.
  const retried = await Promise.all([
    submit(store, 'run:retried', 'Retry', { idempotency_key: 'retry-1' }),
    submit(peer, 'run:retried', 'Retry', { idempotency_key: 'retry-1' }),
  ]);
  assert.ok(retried.every(result => result.accepted), JSON.stringify(retried));
  assert.equal(retried[0].feedback_id, retried[1].feedback_id);
  assert.equal(retried.filter(result => result.deduplicated).length, 1, JSON.stringify(retried));
  const [{ n: retriedRows }] = await store.pg.sql`SELECT count(*)::int AS n FROM feedback_entries WHERE idempotency_scope='run:retried'`;
  assert.equal(retriedRows, 1);
});

test('two connections starting a consolidation of one scope: one running run, and one nightly run a day', async t => {
  const { store, peer } = await fixture(t);
  const start = (owner, trigger, status) => outcome(beginConsolidationRun(owner, {
    scope_kind: 'project', scope_id: '101', logical_day: '2026-12-01', trigger, model_id: null, initial_status: status,
  }));

  const manual = await Promise.all([start(store, 'manual', 'running'), start(peer, 'manual', 'running')]);
  assert.equal(manual.filter(result => result.value).length, 1, JSON.stringify(manual));
  assert.deepEqual(manual.filter(result => result.error).map(result => result.error), ['consolidation_already_running']);

  // Nightly runs of one day: the second start finds the day taken and gets nothing back.
  const nightly = await Promise.all([start(store, 'nightly', 'completed'), start(peer, 'nightly', 'completed')]);
  assert.equal(nightly.filter(result => result.value).length, 1, JSON.stringify(nightly));
  assert.equal(nightly.filter(result => result.value === null).length, 1, JSON.stringify(nightly));
  const rows = await store.pg.sql`SELECT trigger, status FROM memory_consolidation_runs WHERE scope_kind='project' AND scope_id='101' ORDER BY trigger`;
  assert.deepEqual(rows.map(row => `${row.trigger}:${row.status}`), ['manual:running', 'nightly:completed']);
});

test('two connections recording a caretaking task: one run for the task, and every goal edit takes its own revision', async t => {
  const { store, peer } = await fixture(t);
  const runs = await Promise.all([
    ensureRunForTask(store, '101', 'task-care', { triggerSource: 'manual' }),
    ensureRunForTask(peer, '101', 'task-care', { triggerSource: 'manual' }),
  ]);
  assert.equal(runs[0].id, runs[1].id);
  const [{ n }] = await store.pg.sql`SELECT count(*)::int AS n FROM project_caretaking_runs WHERE task_id='task-care'`;
  assert.equal(n, 1);

  // A project without settings yet: the first edit creates the row (revision 2) and the rest count on from there.
  const revisions = await Promise.all(Array.from({ length: 6 }, (_, i) => bumpGoalsRevision(i % 2 ? peer : store, '101', 'admin')));
  assert.deepEqual([...revisions].sort((a, b) => a - b), [2, 3, 4, 5, 6, 7]);
});

test('two connections revoking one sync token count it once, and two manifests of one scope take distinct revisions', async t => {
  const { store, peer } = await fixture(t);
  const issued = await new SyncTokenService(store).issue({
    actor: 'agent:task-1', grants: [{ namespace: 'project-notes', scope: '101', mode: 'rw' }], ttlMs: 60_000,
  });
  const revoked = await Promise.all([new SyncTokenService(store).revoke(issued.token_id), new SyncTokenService(peer).revoke(issued.token_id)]);
  assert.deepEqual([...revoked].sort(), [false, true]);
  await assert.rejects(() => new SyncTokenService(peer).authenticate(`Bearer ${issued.token}`, 'project-notes', '101', 'ro'), { code: 'sync_unauthorized' });

  const entry = (path, revision) => ({ path, revision, sha256: 'a'.repeat(64), size: 1, mode: 0o644, deleted: false });
  const reconciled = await Promise.all([
    reconcileScopeManifestDelta(store, 'project-notes', '101', [entry('a.md', 1)]),
    reconcileScopeManifestDelta(peer, 'project-notes', '101', [entry('a.md', 1), entry('b.md', 1)]),
  ]);
  assert.deepEqual(reconciled.map(result => result.revision).sort(), [1, 2]);
  const [scope] = await store.pg.sql`SELECT revision FROM sync_scope_revisions WHERE namespace='project-notes' AND scope='101'`;
  assert.equal(Number(scope.revision), 2);
  const entries = await store.pg.sql`SELECT path, fingerprint, scope_rev FROM sync_scope_entries WHERE namespace='project-notes' AND scope='101' ORDER BY path`;
  // Whichever manifest came second decides the entries; each change carries the revision of the manifest that made it.
  const last = reconciled.find(result => result.revision === 2);
  for (const row of entries) {
    if (last.changedPaths.has(row.path) || last.removedPaths.includes(row.path)) assert.equal(Number(row.scope_rev), 2, row.path);
    else assert.equal(Number(row.scope_rev), 1, row.path);
  }
});
