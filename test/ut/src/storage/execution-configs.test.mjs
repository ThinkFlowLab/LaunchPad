import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { configuredCommandTimeout } from '../../../../dist/agent/command.js';
import { captureTaskConfiguration, executionModel, executionRuleFiles, taskConfiguration, trustedTaskRuleFiles } from '../../../../dist/tasks/configuration.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

const sha = 'a'.repeat(40);
const rules = { 'AGENTS.md': 'Repository rules.\n'.repeat(4096) };
const overrides = JSON.stringify({ '.bot/guide.md': 'Pinned project guidance.' });
const snapshotRow = (store, id) => copyGet(store, 'SELECT * FROM task_execution_configs WHERE task_id=?', id);
async function fixture(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 7));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('101','owner/repo','owner','a')");
  await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','101','http://localhost/v1','fixture',?,'now')",
    store.secrets.seal({ value: 'fixture-key' }, 'model:m'));
  await seed(store, "INSERT INTO policies(repository_id,model_id,enabled,rule_overrides) VALUES('101','m',1,?)", overrides);
  return store;
}
async function task(store, id, revision = 1) {
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES(?,'101','task.request','queued','Fixture',?)",
    id, JSON.stringify({ configuration_revision: revision }));
  return copyGet(store, 'SELECT * FROM tasks WHERE id=?', id);
}

test('normal task captures share rule and role blobs across independent frozen revisions', async t => {
  const store = await fixture(t), first = await task(store, 'first'), second = await task(store, 'second', 2);
  await captureTaskConfiguration(store, first.id);
  await captureTaskConfiguration(store, second.id);
  assert.deepEqual(await executionRuleFiles(store, first, rules, sha), rules);
  assert.deepEqual(await executionRuleFiles(store, second, { ...rules }, sha), rules);
  const rows = [first, second].map(row => snapshotRow(store, row.id));
  const [one, two] = rows.map(row => JSON.parse(row.snapshot));
  for (const key of ['roles', 'rule_files']) {
    assert.equal(one[key], undefined);
    assert.equal(two[key], undefined);
    assert.match(one[key + '_ref'], /^[0-9a-f]{64}$/);
    assert.equal(one[key + '_ref'], two[key + '_ref']);
    assert.equal(await store.trajectories.blobIndexed('101', one[key + '_ref']), true);
  }
  assert.equal(one.policy.rule_overrides_ref, two.policy.rule_overrides_ref);
  assert.doesNotMatch(rows[0].snapshot, /Repository rules|Pinned project guidance/);
  assert.deepEqual(rows.map(row => row.revision), [1, 2]);
  assert.deepEqual((await taskConfiguration(store, first)).roles, (await taskConfiguration(store, second)).roles);
  assert.deepEqual(await trustedTaskRuleFiles(store, first), { sha, files: rules });
  assert.equal((await executionModel(store, first)).model, 'fixture');
  assert.equal((await taskConfiguration(store, first)).policy.rule_overrides, overrides);

  const withClaude = { ...rules, 'CLAUDE.md': 'Additional guidance.' };
  assert.deepEqual(await executionRuleFiles(store, second, withClaude, 'b'.repeat(40)), withClaude);
  const revised = JSON.parse(snapshotRow(store, second.id).snapshot);
  assert.equal(revised.roles_ref, two.roles_ref);
  assert.notEqual(revised.rule_files_ref, two.rule_files_ref);
  assert.deepEqual(await trustedTaskRuleFiles(store, first), { sha, files: rules });
  assert.deepEqual(await trustedTaskRuleFiles(store, second), { sha, files: withClaude });
});

// The background migration that moved inline snapshots into blobs walked SQLite; the configurations live in PostgreSQL now,
// and one the import brings over in its inline form is read as it was.
test('an inline frozen configuration keeps its roles, command limits and rules', async t => {
  const store = await fixture(t);
  const old = await task(store, 'old', 3), second = await task(store, 'old-again', 4), current = await task(store, 'current');
  await captureTaskConfiguration(store, current.id);
  const saved = {
    roles: { schema: 2, roles: [{ role_id: 'dev', budget_policy_ref: { id: 'bounded', command_timeout_seconds: 45 } }] },
    rule_files: rules, rule_trusted: true, rule_sha: sha,
    policy: { repository_id: '101', base_branch: 'main', rule_overrides: overrides },
    model: { id: 'm' }, permissions: { writes: ['comment'] }, credentials: 'sealed value',
  };
  for (const [row, revision] of [[old, 3], [second, 4]])
    await seed(store, "INSERT INTO task_execution_configs VALUES(?,?,?,'then')", row.id, revision, JSON.stringify(saved));
  const [first, again] = await Promise.all([old, second].map(row => taskConfiguration(store, row)));
  assert.deepEqual(first, again);
  assert.equal(first.policy.rule_overrides, overrides);
  assert.equal(await configuredCommandTimeout(store, old, 'dev'), 45);
  assert.deepEqual(await trustedTaskRuleFiles(store, old), { sha, files: rules });
});
