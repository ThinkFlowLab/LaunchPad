import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../../../../dist/db/database.js';
import { Store } from '../../../../dist/storage/database.js';
import { ClusterStore } from '../../../../dist/cluster/storage.js';
import { ProjectService } from '../../../../dist/projects/service.js';
import { claimQueuedTask } from '../../../../dist/tasks/priority.js';
import { AssistantHomes } from '../../../../dist/service-roles/assistant-computers.js';
import { NODE_AGENT_PROTOCOL_VERSION, signNodeAssertion } from '../../../../runner/node-protocol.mjs';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { clusterSql } from '../../../../dist/cluster/repo.js';
import { sshTargetView } from '../../../../dist/projects/ssh-view.js';
import { serviceRoleDirectory } from '../../../../dist/service-roles/view.js';

// Two control-plane processes share compute nodes, placements, project computers and assistant homes in PostgreSQL
// (design/postgresql W9c): what each decides from the rows it read stays right when the other writes at the same time.

async function fixture(t) {
  const key = Buffer.alloc(32, 47);
  const store = await openStore(':memory:', key);
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc1','Bot','bot_account',NULL,'{}','2026-01-01T00:00:00Z')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','octo/hello','10','acc1')");
  // The peer opens on the same PostgreSQL database once the rows are there, as a second process loads its copies.
  const url = new URL(process.env.BOT_TEST_DATABASE_URL);
  url.pathname = '/' + store.pg.pool.options.database;
  const database = new Database({ url: url.toString(), applicationName: 'bot-test-cluster-peer', max: 4 });
  const peer = await Store.open(':memory:', key, { database });
  t.after(async () => { await peer.closeAsync(); await database.close(); await store.closeAsync(); });
  return { store, peer };
}

const outcome = promise => promise.then(value => ({ value }), error => ({ error: error?.code ?? error?.message }));

test('two control planes placing one assistant: one placement and one turn, the other sees it and waits', async t => {
  const { store, peer } = await fixture(t);
  const [a, b] = [new ClusterStore(store), new ClusterStore(peer)];
  // Different generations of one owner never share a computer: whichever places first, the other is busy.
  const results = await Promise.all([
    outcome(a.casReserveAssistantPlacement({ owner: 'group-1', generation: 1, turn: 'turn-a', targetNodeId: 'local' })),
    outcome(b.casReserveAssistantPlacement({ owner: 'group-1', generation: 2, turn: 'turn-b', targetNodeId: 'local' })),
  ]);
  assert.deepEqual(results.map(result => result.value?.action).sort(), ['acquire', 'busy'], JSON.stringify(results));
  assert.equal(results.find(result => result.value?.action === 'busy').value.reason, 'owner_incompatible');
  assert.deepEqual([...await store.pg.sql`SELECT owner, epoch, state FROM assistant_placements`], [{ owner: 'group-1', epoch: 1, state: 'acquiring' }]);
  const turns = await store.pg.sql`SELECT turn FROM assistant_placement_turns`;
  assert.equal(turns.length, 1);
  // Each process's copy follows its own commit; the winner's turn is the one both see in PostgreSQL.
  const winner = results.findIndex(result => result.value?.action === 'acquire');
  assert.deepEqual((await [a, b][winner].getAssistantPlacement('group-1')).turns, [turns[0].turn]);

  // Releasing and placing again at once: the release sees the placement as it is, never one the other replaced.
  const release = { owner: 'group-1', nodeId: 'local', turn: turns[0].turn, epoch: 1 };
  const [released, reserved] = await Promise.all([
    outcome(a.casReleaseAssistantTurn(release)),
    outcome(b.casReserveAssistantPlacement({ owner: 'group-1', generation: 3, turn: 'turn-c', targetNodeId: 'local' })),
  ]);
  const [placement] = await store.pg.sql`SELECT epoch, generation, state FROM assistant_placements WHERE owner='group-1'`;
  if (reserved.value?.action === 'acquire') {
    // The reservation came second: the release left the owner idle, and the new generation took it with the next epoch.
    assert.equal(released.value.released, true);
    assert.deepEqual(placement, { epoch: 2, generation: 3, state: 'acquiring' });
  } else {
    // The reservation came first and found the live turn of another generation; the release then freed it. The
    // placement keeps the generation that won the first round: 1 from a, 2 from b.
    assert.equal(reserved.value?.action, 'busy', JSON.stringify(reserved));
    assert.deepEqual(placement, { epoch: 1, generation: winner + 1, state: 'idle' });
  }
});

test('a node\'s pairing token and signed assertion each open one session across control planes; a revocation ends them on both', async t => {
  const { store, peer } = await fixture(t);
  const [a, b] = [new ClusterStore(store), new ClusterStore(peer)];
  const { pairing_token: token } = await a.createRemoteNode({ id: 'node-a', name: 'Node A', actor: 'admin' });
  const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const pair = owner => outcome(owner.pairNode({ authorization: 'Bearer ' + token, publicKey: keys.publicKey, protocolVersion: NODE_AGENT_PROTOCOL_VERSION }));
  // The one-time token goes to whichever pairing commits first; the other finds it spent.
  const paired = await Promise.all([pair(a), pair(b)]);
  assert.equal(paired.filter(result => result.value).length, 1, JSON.stringify(paired));
  assert.deepEqual(paired.filter(result => result.error).map(result => result.error), ['node_unauthorized']);

  // One signed assertion presented to both: one session; the replay is refused wherever it arrives.
  const assertion = signNodeAssertion('node-a', keys.privateKey);
  const exchange = owner => outcome(owner.exchangeSession({ nodeId: 'node-a', assertion, protocolVersion: NODE_AGENT_PROTOCOL_VERSION }));
  const exchanged = await Promise.all([exchange(a), exchange(b)]);
  assert.equal(exchanged.filter(result => result.value).length, 1, JSON.stringify(exchanged));
  assert.deepEqual(exchanged.filter(result => result.error).map(result => result.error), ['node_assertion_replayed']);
  const [{ n }] = await store.pg.sql`SELECT count(*)::int AS n FROM compute_node_sessions WHERE node_id='node-a'`;
  assert.equal(n, 2);

  // A session authenticates on either control plane until one revokes the node; the other refuses it at once.
  const session = `Bearer ${exchanged.find(result => result.value).value.session_token}`;
  assert.equal((await b.authenticateSession(session)).node_id, 'node-a');
  await a.revokeNode('node-a', { force: true, actor: 'admin' });
  assert.equal((await outcome(b.authenticateSession(session))).error, 'node_session_invalid');
});

test('a refresh of the project computer and a task claim from another control plane: never both', async t => {
  const { store, peer } = await fixture(t);
  const projects = new ProjectService(store, { call: async () => null });
  for (let round = 0; round < 6; round++) {
    const task = `q${round}`;
    await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,created_at,updated_at) VALUES(?,'101','task.request','queued',?,'{}','now','now')", task, task);
    const [refresh, claim] = await Promise.all([
      outcome(projects.queueRefresh('101', 1)),
      outcome(claimQueuedTask(peer, '101', ['task.request'], 2)),
    ]);
    assert.ok(!refresh.error && !claim.error, JSON.stringify({ refresh, claim }));
    // The claim committed first and the refresh saw it, or the refresh did and the claim saw the pending operation.
    assert.equal(Boolean(refresh.value) + Boolean(claim.value), 1, JSON.stringify({ round, refresh, claim }));
    // Clear the round: the refresh completes, the claimed task finishes.
    await store.pg.sql`UPDATE environment_operations SET state='completed' WHERE state='pending'`;
    await store.pg.sql`DELETE FROM task_claims`;
    await store.changes.changed('task_claims');
  }
  // A recorded refresh names the node it was meant for.
  const [{ n }] = await store.pg.sql`SELECT count(*)::int AS n FROM environment_operations o JOIN environment_operation_nodes n ON n.operation_id=o.id
    WHERE o.action='refresh'`;
  const [{ refreshes }] = await store.pg.sql`SELECT count(*)::int AS refreshes FROM environment_operations WHERE action='refresh'`;
  assert.equal(n, refreshes);
});

test('two control planes preparing one assistant HOME after its binding changed: one new generation, sealed once', async t => {
  const { store, peer } = await fixture(t);
  const root = mkdtempSync(join(tmpdir(), 'assistant-homes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [a, b] = [new AssistantHomes(store, root), new AssistantHomes(peer, root)];
  const owner = { kind: 'group', subject: 'chat-1', tenant: 'tenant-1' };
  const first = await a.prepare(owner, { binding: 'b1', role: 'group-assistant', repositories: ['101'] });
  assert.equal(first.generation, 1);
  const prepared = await Promise.all([
    a.prepare(owner, { binding: 'b2', role: 'group-assistant', repositories: ['101'] }),
    b.prepare(owner, { binding: 'b2', role: 'group-assistant', repositories: ['101'] }),
  ]);
  // The first seals generation 1 and moves to 2; the second finds the binding already moved and keeps 2.
  assert.deepEqual(prepared.map(home => home.generation), [2, 2]);
  assert.deepEqual([...await store.pg.sql`SELECT owner, generation, binding_id FROM assistant_homes`], [{ owner: first.id, generation: 2, binding_id: 'b2' }]);
  assert.deepEqual([...await store.pg.sql`SELECT generation, reason FROM assistant_home_sealed`], [{ generation: 1, reason: 'binding_changed' }]);
});

test('the in-memory node, binding, SSH target and service role views follow what another control plane writes', async t => {
  const { store, peer } = await fixture(t);
  const [a, b] = [new ClusterStore(store), new ClusterStore(peer)];
  // The writer reads its own write as soon as it resolves; the other process once the notification reaches it.
  const eventually = async (check, what) => {
    for (let i = 0; i < 400 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(check(), what);
  };
  await a.createRemoteNode({ id: 'node-v', name: 'Node V', actor: 'admin' });
  assert.equal(a.getNode('node-v')?.status, 'pending');
  await eventually(() => b.getNode('node-v')?.status === 'pending', 'the peer sees the new node');
  assert.deepEqual(b.listNodes().map(node => node.id), ['local', 'node-v']);

  await a.ensureRepositoryBinding('101');
  assert.equal(a.getRepositoryBinding('101').state, 'active');
  await clusterSql.run(store, "UPDATE repository_node_bindings SET state='draining' WHERE repository_id='101'");
  assert.equal(a.getRepositoryBinding('101').state, 'draining');
  await eventually(() => b.getRepositoryBinding('101').state === 'draining', 'the peer sees the binding change');

  await a.revokeNode('node-v', { force: true, actor: 'admin' });
  await eventually(() => b.getNode('node-v')?.status === 'revoked', 'the peer sees the revocation');

  const target = 'f'.repeat(48);
  await clusterSql.run(store, `INSERT INTO ssh_targets(id,owner_project,alias,host,port,username,host_key_sha256,auth,sealed,route,public_key)
    VALUES(?,'101','box','10.0.0.9',22,'ops','SHA256:x','key','{}','tunnel','ssh-ed25519 AAAA')`, target);
  assert.equal(sshTargetView(store).projectTarget('101', target)?.alias, 'box');
  await eventually(() => sshTargetView(peer).projectTarget('101', target)?.alias === 'box', 'the peer sees the SSH target');
  await clusterSql.run(store, 'DELETE FROM ssh_targets WHERE id=?', target);
  await eventually(() => !sshTargetView(peer).target(target), 'the peer forgets the deleted SSH target');

  await store.pg.sql`UPDATE service_roles SET name='Renamed' WHERE id='management-assistant'`;
  await eventually(() => serviceRoleDirectory(peer).role('management-assistant')?.name === 'Renamed', 'the peer sees the service role change');
});
