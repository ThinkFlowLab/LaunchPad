import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../../../../dist/db/database.js';
import { Store } from '../../../../dist/storage/database.js';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { claimWorktree, decidePlan, planWorktree, taskPlan } from '../../../../dist/projects/worktrees.js';
import { ProjectToolsService } from '../../../../dist/projects/tools.js';
import { createProjectSecretEnvironment, updateProjectSecretVariable } from '../../../../dist/projects/secrets.js';
import { configuredRedactor } from '../../../../dist/core/redaction.js';

// Two control-plane processes share a project's configuration rows in PostgreSQL (design/postgresql W9a): worktree
// claims, the tool state, secret environments and the board's projections stay right when both write at once.

async function fixture(t) {
  const key = Buffer.alloc(32, 41);
  const store = await openStore(':memory:', key);
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc1','Bot','bot_account',NULL,'{}','2026-01-01T00:00:00Z')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','octo/hello','10','acc1')");
  // The peer opens on the same PostgreSQL database once the rows are there, as a second process loads its copies.
  const peer = async () => {
    const url = new URL(process.env.BOT_TEST_DATABASE_URL);
    url.pathname = '/' + store.pg.pool.options.database;
    const database = new Database({ url: url.toString(), applicationName: 'bot-test-configuration-peer', max: 4 });
    const opened = await Store.open(':memory:', key, { database });
    t.after(async () => { await opened.closeAsync(); await database.close(); });
    return opened;
  };
  t.after(() => store.closeAsync());
  return { store, peer };
}

const task = async (store, id, kind, number, workspace) => {
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,input,generation,workspace_id,created_at,updated_at)
    VALUES(?,'101',?,'running','fixture',?,'{}',1,?,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`, id, kind, number, workspace);
  return { id, repository_id: '101', kind, object_number: number, generation: 1, workspace_id: workspace };
};

test('two connections claiming one worktree: one writer at a time, readers share, and a plan is bound once', async t => {
  const { store, peer: openPeer } = await fixture(t), peer = await openPeer();
  const [w1, w2, r1, r2] = await Promise.all([
    task(store, 'w1', 'development.issue', 1, 'a'.repeat(48)), task(store, 'w2', 'development.issue', 2, 'b'.repeat(48)),
    task(store, 'r1', 'review.pr', 3, 'c'.repeat(48)), task(store, 'r2', 'review.pr', 4, 'd'.repeat(48)),
  ]);
  const head = '1'.repeat(40), tree = '2'.repeat(40);
  const worktree = async id => {
    await store.pg.sql`INSERT INTO worktrees(repository_id,id,generation,head_sha,tree_sha,mode,state,created_by,created_at,used_at)
      VALUES('101',${id},1,${head},${tree},'read','ready','fixture',now(),now())`;
    return { id, head_sha: head, tree_sha: tree };
  };
  const open = async id => (await store.pg.sql`SELECT task_id FROM worktree_bindings WHERE worktree_id=${id} AND released_at IS NULL ORDER BY task_id`).map(row => row.task_id);

  // Two writers: the worktree row is locked first, so the second sees the first one's binding and gets nothing.
  const shared = await worktree('e'.repeat(16));
  const writers = await Promise.all([claimWorktree(store, w1, shared, 'write'), claimWorktree(peer, w2, shared, 'write')]);
  assert.equal(writers.filter(binding => binding !== null).length, 1, JSON.stringify(writers));
  assert.equal((await open(shared.id)).length, 1);

  // A writer and a reader that would share: never both.
  const contested = await worktree('f'.repeat(16));
  const mixed = await Promise.all([claimWorktree(store, { ...w1, workspace_id: '1'.repeat(48) }, contested, 'write'), claimWorktree(peer, r1, contested, 'read', true)]);
  assert.equal(mixed.filter(binding => binding !== null).length, 1, JSON.stringify(mixed));

  // Two readers that share: both hold it.
  const reading = await worktree('9'.repeat(16));
  const readers = await Promise.all([claimWorktree(store, r1, reading, 'read', true), claimWorktree(peer, r2, reading, 'read', true)]);
  assert.ok(readers.every(binding => binding !== null), JSON.stringify(readers));
  assert.deepEqual(await open(reading.id), ['r1', 'r2']);

  // A plan made again while another process binds it ends as one of the two whole writes, never a mix.
  await planWorktree(store, r2, head, tree, 'read', null);
  await Promise.all([decidePlan(store, r2, 'bound', 'system'), planWorktree(peer, r2, '3'.repeat(40), '4'.repeat(40), 'read', null)]);
  const plan = await taskPlan(store, r2);
  assert.ok((plan.state === 'bound' && plan.decided_by === 'system') || (plan.state === 'planned' && plan.decided_by === null), JSON.stringify(plan));
  assert.equal(plan.head_sha, '3'.repeat(40));
});

test('two control planes publishing tools for one project at once record distinct revisions and keep every recorded directory', async t => {
  const { store, peer: openPeer } = await fixture(t), peer = await openPeer();
  const root = await mkdtemp(join(tmpdir(), 'project-tools-peers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { root, mountedRevisions: async () => new Set() };
  const services = [new ProjectToolsService(store, options), new ProjectToolsService(peer, options)];
  t.after(() => Promise.all(services.map(service => service.stop())));
  const publish = (service, name, mode = 'replace') => service.publish({ repositoryId: '101', actorId: 'u1', source: 'console', mode, kind: 'file',
    targetPath: `bin/${name}`, executable: true, buffer: Buffer.from(`#!/bin/sh\necho ${name}\n`) });

  // Replacing publishes take the project's lock in turn: each gets its own number, the later one is active.
  const replaced = await Promise.all([publish(services[0], 'a'), publish(services[1], 'b')]);
  assert.deepEqual(replaced.map(result => result.revision).sort(), [1, 2]);
  const state = async () => (await store.pg.sql`SELECT active_revision, next_revision FROM project_tool_state WHERE repository_id='101'`)[0];
  assert.deepEqual({ ...await state() }, { active_revision: 2, next_revision: 3 });

  // Merges staged on revision 2: one that finds another merge recorded since is refused rather than dropping its files.
  const merged = await Promise.allSettled([publish(services[0], 'c', 'merge'), publish(services[1], 'd', 'merge')]);
  const done = merged.filter(result => result.status === 'fulfilled').map(result => result.value.revision);
  for (const result of merged.filter(result => result.status === 'rejected')) assert.equal(result.reason.code, 'project_tools_busy');
  assert.ok(done.length >= 1, JSON.stringify(merged));
  const active = (await state()).active_revision;
  assert.equal(active, Math.max(...done));
  const rows = await store.pg.sql`SELECT revision, status FROM project_tool_revisions WHERE repository_id='101' ORDER BY revision`;
  assert.equal(rows.filter(row => row.status === 'active').length, 1);
  // Every recorded revision has its directory, and nothing else is left behind.
  const directories = (await readdir(join(root, '101'))).filter(name => name.startsWith('rev-')).sort();
  assert.deepEqual(directories, rows.map(row => `rev-${row.revision}`).sort());
});

// The credential redactor of every process reads project secret values from its in-memory credential view (W12d): another
// process's write reaches it through the `credential_view` notification, one row at a time.
test('a secret variable another process rotates is redacted here, one value of it at a time, in the order written', async t => {
  const { store, peer: openPeer } = await fixture(t);
  const env = await createProjectSecretEnvironment(store, '101', { name: 'staging', variables: [{ name: 'TOKEN', is_secret: true, value: 'rotated-value-1' }] }, 'u1');
  const peer = await openPeer();
  const variable = env.variables.find(item => item.name === 'TOKEN');
  // The redactor registers values of 8 characters or more.
  const values = Array.from({ length: 12 }, (_, i) => `rotated-value-${i + 1}`);
  const held = () => values.filter(value => configuredRedactor(peer, '101').values.has(value));
  const seen = [];
  let writing = true;
  // The peer's redactor reads the variable over and over while the value changes: it always holds exactly one value of
  // it (never none, when the secret would show; never the old one beside the new), and never an older one again.
  const reader = (async () => {
    while (writing) { seen.push(held()); await new Promise(resolve => setImmediate(resolve)); }
  })();
  try {
    for (let version = 1; version < 12; version++) {
      await updateProjectSecretVariable(store, '101', env.id, variable.id, { expected_version: version, value: `rotated-value-${version + 1}` }, 'u1');
      for (const end = Date.now() + 10_000; !held().includes(`rotated-value-${version + 1}`);) {
        if (Date.now() > end) throw new Error(`the peer never redacted rotated-value-${version + 1}`);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
  } finally {
    writing = false;
    await reader;
  }
  assert.ok(seen.length > 0);
  for (const current of seen) assert.equal(current.length, 1, JSON.stringify(seen));
  const order = seen.map(([value]) => values.indexOf(value));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.deepEqual(held(), ['rotated-value-12']);

  // Two writers of one version: one wins, the other is told the environment changed.
  const results = await Promise.allSettled([
    updateProjectSecretVariable(store, '101', env.id, variable.id, { expected_version: 12, value: 'left' }, 'u1'),
    updateProjectSecretVariable(peer, '101', env.id, variable.id, { expected_version: 12, value: 'right' }, 'u2'),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find(result => result.status === 'rejected').reason.status, 409);
});

test('the board projections stay whole while two connections write the tasks of one issue and its pull request', async t => {
  const { store, peer: openPeer } = await fixture(t), peer = await openPeer();
  const at = i => new Date(Date.parse('2026-02-01T00:00:00Z') + i * 1000);
  const insert = (pg, id, kind, number, i, result = {}) => pg.sql`INSERT INTO tasks ${pg.sql({ id, repository_id: '101', kind, status: 'running', summary: id,
    object_number: number, input: kind === 'development.issue' ? { issue: { title: `Issue ${number}`, state: 'open' } } : {}, result, created_at: at(i), updated_at: at(i) })}`;
  // Development tasks on issue 5 that opened PR 9 and reviews of PR 9 arrive on both connections at once; each insert
  // touches the issue's and the pull request's rows.
  await Promise.all(Array.from({ length: 16 }, (_, i) => {
    const pg = (i % 2 ? store : peer).pg;
    return i % 4 < 2 ? insert(pg, `dev-${i}`, 'development.issue', 5, i, { pr_number: 9 }) : insert(pg, `rev-${i}`, 'review.pr', 9, i);
  }));
  // Then every task finishes at once, in transactions of two tasks each, half of them in the opposite order.
  const ids = (await store.pg.sql`SELECT id FROM tasks WHERE repository_id='101' ORDER BY id`).map(row => row.id);
  await Promise.all(Array.from({ length: ids.length / 2 }, (_, i) => (i % 2 ? store : peer).pg.transaction(async sql => {
    const pair = i % 2 ? [ids[2 * i], ids[2 * i + 1]] : [ids[2 * i + 1], ids[2 * i]];
    for (const [j, id] of pair.entries()) await sql`UPDATE tasks SET status='succeeded', updated_at=${at(100 + 2 * i + j)} WHERE id=${id}`;
  })));
  const issue = await store.pg.sql`SELECT task_id, status FROM board_issue_tasks WHERE repository_id='101' AND object_number=5 ORDER BY task_id`;
  const pr = await store.pg.sql`SELECT task_id, status FROM board_pr_tasks WHERE repository_id='101' AND object_number=9 ORDER BY task_id`;
  assert.equal(issue.length, 8); assert.equal(pr.length, 8);
  assert.ok([...issue, ...pr].every(row => row.status === 'succeeded'), JSON.stringify([...issue, ...pr]));
  // Each object was last seen with its newest task.
  const objects = await store.pg.sql`SELECT object_type, object_number, title, last_seen FROM board_objects WHERE repository_id='101' ORDER BY object_type`;
  const newest = async kinds => (await store.pg.sql`SELECT max(updated_at) AS at FROM tasks WHERE kind = ANY(${kinds}::text[])`)[0].at.getTime();
  assert.deepEqual(objects.map(row => [row.object_type, Number(row.object_number), row.title]), [['issue', 5, 'Issue 5'], ['pr', 9, null]]);
  assert.equal(objects[0].last_seen.getTime(), await newest(['development.issue']));
  assert.equal(objects[1].last_seen.getTime(), await newest(['development.issue', 'review.pr']));
});
