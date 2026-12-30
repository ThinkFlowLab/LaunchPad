import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { classifyManagerRoute, ClusterManager } from '../../../../dist/cluster/manager.js';
import { ClusterStore, isRepositoryNodeClaimable, LOCAL_NODE_ID } from '../../../../dist/cluster/storage.js';
import { clusterSql } from '../../../../dist/cluster/repo.js';
import { ProjectService } from '../../../../dist/projects/service.js';
import { removeProjectRecords } from '../../../../dist/projects/removal.js';
import { markRemoving } from '../../../../dist/projects/registry.js';
import { HttpError } from '../../../../dist/core/security.js';
import { configuredRedactor, publicText } from '../../../../dist/core/redaction.js';
import { checkProtocolCompatibility, NODE_AGENT_PROTOCOL_VERSION } from '../../../../runner/node-protocol.mjs';
import { createComputeDriver } from '../../../../manager/compute-driver.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

async function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cluster-ut-'));
  const store = await openStore(join(dir, 'control.sqlite'), randomBytes(32));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

test('classifyManagerRoute keeps notes/file-tree authoritative, separates notes/reclaim, and classifies global vs project vs assistant routes', () => {
  // Control-plane authoritative notes / file-tree routes must NEVER route to remote nodes
  for (const [method, path] of [
    ['GET', '/v1/projects/101/file-tree'],
    ['PUT', '/v1/projects/101/file-tree/note-1'],
    ['POST', '/v1/projects/101/file-tree/prune'],
    ['DELETE', '/v1/projects/101/file-tree/note-1'],
    ['GET', '/v1/projects/101/files'],
    ['PUT', '/v1/projects/101/files/readme.md'],
    ['GET', '/v1/projects/101/notes'],
    ['PUT', '/v1/projects/101/notes/architecture'],
  ]) {
    assert.deepEqual(classifyManagerRoute(method, path).kind, 'notes_authority', `${method} ${path}`);
  }

  assert.deepEqual(classifyManagerRoute('POST', '/v1/projects/101/notes/reclaim'), {
    kind: 'notes_reclaim',
    repositoryId: '101',
    action: 'notes_reclaim',
  });

  // Global aggregate endpoints
  for (const path of [
    '/v1/projects',
    '/v1/notes-volumes',
    '/v1/defaults',
    '/v1/storage',
    '/v1/metrics',
    '/v1/precompiled-images',
    '/v1/project-tools/mounts',
  ]) {
    assert.equal(classifyManagerRoute('GET', path).kind, 'global_aggregate', `GET ${path}`);
  }

  // Global fan-out write endpoints
  for (const [method, path] of [
    ['PUT', '/v1/defaults'],
    ['POST', '/v1/defaults/build/cancel'],
    ['PUT', '/v1/storage/retention'],
    ['POST', '/v1/storage/reclaim'],
    ['POST', '/v1/precompiled-images/prune'],
  ]) {
    assert.equal(classifyManagerRoute(method, path).kind, 'global_fanout', `${method} ${path}`);
  }

  assert.equal(classifyManagerRoute('POST', '/v1/agent-tools/install-acp').kind, 'local_only');

  // Project-bound routes
  for (const [method, path] of [
    ['GET', '/v1/projects/101'],
    ['PUT', '/v1/projects/101'],
    ['POST', '/v1/projects/101/start'],
    ['POST', '/v1/projects/101/stop'],
    ['POST', '/v1/projects/101/reset'],
    ['POST', '/v1/projects/101/delete'],
    ['POST', '/v1/projects/101/execute'],
    ['POST', '/v1/projects/101/configure'],
    ['POST', '/v1/projects/101/refresh'],
    ['POST', '/v1/projects/101/commands'],
    ['GET', '/v1/projects/101/output/' + 'a'.repeat(48)],
    ['GET', '/v1/projects/101/stats'],
    ['PUT', '/v1/projects/101/parallel'],
    ['PUT', '/v1/projects/101/tools'],
    ['GET', '/v1/projects/101/cli-config'],
    ['POST', '/v1/projects/101/build/cancel'],
  ]) {
    const res = classifyManagerRoute(method, path);
    assert.equal(res.kind, 'project_bound', `${method} ${path}`);
    assert.equal(res.repositoryId, '101');
  }

  // Assistant endpoints
  const owner = 'a'.repeat(32);
  assert.equal(classifyManagerRoute('GET', '/v1/assistant-computers').kind, 'assistant_aggregate');
  assert.equal(classifyManagerRoute('GET', '/v1/assistant-computers/settings').kind, 'assistant_aggregate');
  assert.equal(classifyManagerRoute('PUT', '/v1/assistant-computers/settings').kind, 'assistant_fanout');
  assert.equal(classifyManagerRoute('POST', '/v1/assistant-computers/reconcile').kind, 'assistant_fanout');
  for (const [method, path, expectedAction] of [
    ['PUT', `/v1/assistant-computers/${owner}`, 'acquire'],
    ['GET', `/v1/assistant-computers/${owner}`, 'inspect'],
    ['DELETE', `/v1/assistant-computers/${owner}`, 'remove'],
    ['POST', `/v1/assistant-computers/${owner}/execute`, 'execute'],
    ['POST', `/v1/assistant-computers/${owner}/output`, 'output'],
    ['POST', `/v1/assistant-computers/${owner}/renew`, 'renew'],
    ['POST', `/v1/assistant-computers/${owner}/release`, 'release'],
  ]) {
    assert.deepEqual(classifyManagerRoute(method, path), {
      kind: 'assistant_owner',
      owner,
      action: expectedAction,
    });
  }
});

test('a transport-only poll preserves metrics committed before its heartbeat write', async t => {
  const store = await tempStore(t);
  const cs = new ClusterStore(store);
  await cs.createRemoteNode({ id: 'node-a', name: 'Node A', actor: 'admin' });
  await cs.createRemoteNode({ id: 'node-b', name: 'Node B', actor: 'admin' });
  await cs.recordHeartbeat('node-a', { metrics: { memory_free_mb: 32000 } });
  await cs.recordHeartbeat('node-b', { metrics: { memory_free_mb: 64000 } });

  // A metrics heartbeat commits while the poll is waiting to start its write transaction.
  const transaction = store.pg.transaction.bind(store.pg);
  const beforeWrite = t.mock.method(store.pg, 'transaction', async (...args) => {
    beforeWrite.mock.restore();
    await cs.recordHeartbeat('node-b', { metrics: { memory_free_mb: 8000 } });
    return transaction(...args);
  });
  const node = await cs.recordHeartbeat('node-b', { transport: 'long_poll' });
  assert.equal(node.transport, 'long_poll');
  const placement = await cs.selectAssistantNode('1'.repeat(32), new Set(['node-a', 'node-b']));
  assert.deepEqual([node.metrics.memory_free_mb, placement?.nodeId], [8000, 'node-a']);
});

test('heartbeats preserve draining and reject revoked or unknown nodes', async t => {
  const cs = new ClusterStore(await tempStore(t));
  await assert.rejects(cs.recordHeartbeat('node-a', {}), { status: 404, code: 'node_not_found' });
  await cs.createRemoteNode({ id: 'node-a', name: 'Node A', actor: 'admin' });
  await cs.recordHeartbeat('node-a', { agentVersion: '1', metrics: { memory_free_mb: 8000 } });
  await cs.startDrain('node-a', { actor: 'admin' });
  const drained = await cs.recordHeartbeat('node-a', { metrics: {} });
  assert.equal(drained.status, 'draining');
  assert.equal(drained.agent_version, '1');
  assert.deepEqual(drained.metrics, {});
  await cs.revokeNode('node-a', { actor: 'admin' });
  await assert.rejects(cs.recordHeartbeat('node-a', {}), { status: 403, code: 'node_revoked' });
  assert.equal(cs.getNode('node-a').status, 'revoked');
});

test('ClusterStore assistant single-writer CAS fence, warm affinity, and safe cross-node migration lock', async t => {
  let now = 1_700_000_000_000;
  const store = await tempStore(t);
  const cs = new ClusterStore(store, () => now);
  await cs.createRemoteNode({ id: 'node-a', name: 'Node A', actor: 'admin' });
  await cs.createRemoteNode({ id: 'node-b', name: 'Node B', actor: 'admin' });
  await cs.recordHeartbeat('node-a', { metrics: { memory_free_mb: 32000, busy_assistant_containers: 0 } });
  await cs.recordHeartbeat('node-b', { metrics: { memory_free_mb: 8000, busy_assistant_containers: 2 } });

  const owner = '1'.repeat(32);
  const online = new Set(['node-a', 'node-b']);

  // Cold placement picks node with better headroom (node-a)
  const first = (await cs.selectAssistantNode(owner, online));
  assert.equal(first?.nodeId, 'node-a');
  assert.equal(first?.existing, null);

  // CAS reserve -> activate busy
  const res1 = await cs.casReserveAssistantPlacement({
    owner,
    generation: 1,
    turn: 'turn-1',
    targetNodeId: 'node-a',
    leaseTtlMs: 60_000,
    now,
  });
  assert.equal(res1.action, 'acquire');
  assert.equal(res1.node_id, 'node-a');
  assert.equal(await cs.casActivateAssistantPlacement({ owner, nodeId: 'node-a', epoch: res1.epoch, turn: 'turn-1', leaseTtlMs: 60_000, now }), true);

  // Concurrent second turn for the same owner with matching generation routes to the same online node (no owner_busy, no migration)
  const concurrent = await cs.casReserveAssistantPlacement({
    owner,
    generation: 1,
    turn: 'turn-2',
    targetNodeId: 'node-b',
    leaseTtlMs: 60_000,
    now,
  });
  assert.equal(concurrent.action, 'acquire');
  assert.equal(concurrent.node_id, 'node-a');
  assert.equal(concurrent.epoch, res1.epoch);
  assert.equal(concurrent.reused_placement, true);
  assert.equal(await cs.casActivateAssistantPlacement({ owner, nodeId: 'node-a', epoch: concurrent.epoch, turn: 'turn-2', leaseTtlMs: 60_000, now }), true);
  assert.deepEqual((await cs.getAssistantPlacement(owner))?.turns, ['turn-1', 'turn-2']);

  // Generation mismatch while another turn holds an active lease stays fail-closed busy with owner_incompatible (no mixed-generation sharing)
  const genMismatch = await cs.casReserveAssistantPlacement({
    owner,
    generation: 2,
    turn: 'turn-gen2',
    targetNodeId: 'node-a',
    leaseTtlMs: 60_000,
    now,
  });
  assert.equal(genMismatch.action, 'busy');
  assert.equal(genMismatch.reason, 'owner_incompatible');

  // Same-turn idempotent retry reuses the lease
  const retry = await cs.casReserveAssistantPlacement({
    owner,
    generation: 1,
    turn: 'turn-1',
    targetNodeId: 'node-a',
    leaseTtlMs: 60_000,
    now,
  });
  assert.equal(retry.action, 'acquire');
  assert.equal(retry.reused_placement, true);

  // Renew enforces turn & node CAS independently for each active turn
  assert.equal((await cs.casRenewAssistantPlacement({ owner, nodeId: 'node-a', turn: 'wrong-turn', now })).renewed, false);
  assert.equal((await cs.casRenewAssistantPlacement({ owner, nodeId: 'node-b', turn: 'turn-1', now })).renewed, false);
  assert.equal((await cs.casRenewAssistantPlacement({ owner, nodeId: 'node-a', turn: 'turn-1', leaseTtlMs: 60_000, now })).renewed, true);
  assert.equal((await cs.casRenewAssistantPlacement({ owner, nodeId: 'node-a', turn: 'turn-2', leaseTtlMs: 60_000, now })).renewed, true);

  // Releasing turn-1 with remove=true (WITHOUT removeAll) while turn-2 is active removes ONLY turn-1 and preserves sibling turn-2
  const partialRemove = await cs.casReleaseAssistantTurn({ owner, nodeId: 'node-a', turn: 'turn-1', remove: true, affinityMs: 300_000, now });
  assert.deepEqual([partialRemove.released, partialRemove.remaining, partialRemove.state], [true, 1, 'busy']);
  assert.deepEqual((await cs.getAssistantPlacement(owner))?.turns, ['turn-2']);
  // A stale turn requesting remove=true never deletes another active turn's placement
  const staleRemove = await cs.casReleaseAssistantTurn({ owner, nodeId: 'node-a', turn: 'turn-1', remove: true, removeAll: true, now });
  assert.deepEqual([staleRemove.released, staleRemove.remaining, staleRemove.state], [false, 1, 'busy']);
  assert.deepEqual((await cs.getAssistantPlacement(owner))?.turns, ['turn-2']);
  // Explicit whole-container replacement (replacedTurns captured at reserve start) evicts ONLY prior turns,
  // preserving a brand-new sibling turn that joined after the snapshot before activation completed!
  const fenceTakeover = await cs.casReserveAssistantPlacement({ owner, generation: 1, turn: 'turn-fence', targetNodeId: 'node-a', leaseTtlMs: 60_000, now });
  assert.equal(fenceTakeover.action, 'acquire');
  assert.deepEqual(fenceTakeover.prior_turns, ['turn-2']);
  // Turn 'turn-new-sibling' joins AFTER turn-fence reserved (and before turn-fence activates).
  const lateSibling = await cs.casReserveAssistantPlacement({ owner, generation: 1, turn: 'turn-new-sibling', targetNodeId: 'node-a', leaseTtlMs: 60_000, now });
  assert.equal(lateSibling.action, 'acquire');
  assert.equal(await cs.casActivateAssistantPlacement({ owner, nodeId: 'node-a', epoch: lateSibling.epoch, turn: 'turn-new-sibling', leaseTtlMs: 60_000, now }), true);
  // turn-fence activates with replacedTurns=fenceTakeover.prior_turns -> removes stale 'turn-2' ONLY, preserving 'turn-new-sibling'!
  assert.equal(await cs.casActivateAssistantPlacement({ owner, nodeId: 'node-a', epoch: fenceTakeover.epoch, turn: 'turn-fence', replacedTurns: fenceTakeover.prior_turns, leaseTtlMs: 60_000, now }), true);
  assert.deepEqual((await cs.getAssistantPlacement(owner))?.turns.sort(), ['turn-fence', 'turn-new-sibling']);
  // Release both and re-seed turn-2 for subsequent drain/release checks
  assert.deepEqual((await cs.casReleaseAssistantTurn({ owner, nodeId: 'node-a', turn: 'turn-new-sibling', affinityMs: 300_000, now })).remaining, 1);
  const readd = await cs.casReserveAssistantPlacement({ owner, generation: 1, turn: 'turn-2', targetNodeId: 'node-a', leaseTtlMs: 60_000, now });
  assert.equal(readd.action, 'acquire');
  assert.equal(await cs.casActivateAssistantPlacement({ owner, nodeId: 'node-a', epoch: readd.epoch, turn: 'turn-2', leaseTtlMs: 60_000, now }), true);
  assert.deepEqual((await cs.casReleaseAssistantTurn({ owner, nodeId: 'node-a', turn: 'turn-fence', affinityMs: 300_000, now })).remaining, 1);

  // If node-a drains while turn-2 still holds an unexpired lease, new turns stay fail-closed busy (never split-brain migrate)
  await cs.startDrain('node-a', { actor: 'admin' });
  const blockedWhileDrainingBusy = await cs.casReserveAssistantPlacement({
    owner,
    generation: 1,
    turn: 'turn-while-draining',
    targetNodeId: 'node-b',
    leaseTtlMs: 60_000,
    now,
  });
  assert.equal(blockedWhileDrainingBusy.action, 'busy');
  // Restore node-a online briefly before final release to verify idle transition & warm affinity
  await cs.recordHeartbeat('node-a', { metrics: { memory_free_mb: 32000, busy_assistant_containers: 0 } });
  await seed(store, "UPDATE compute_nodes SET status='online', drain_requested_at=NULL WHERE id='node-a'");

  // Releasing the last active turn (turn-2) leaves idle placement with warm affinity window
  assert.equal(await cs.casReleaseAssistantPlacement({ owner, nodeId: 'node-a', turn: 'turn-2', affinityMs: 300_000, now }), true);
  assert.equal((await cs.getAssistantPlacement(owner))?.state, 'idle');
  assert.deepEqual((await cs.getAssistantPlacement(owner))?.turns, []);
  const idleEpoch = (await cs.getAssistantPlacement(owner))?.epoch;
  // Late turn-scoped release or removal on an already-idle placement must be a pure no-op
  const lateIdleRel = await cs.casReleaseAssistantTurn({ owner, nodeId: 'node-a', turn: 'turn-stale', holdReleasing: true, now });
  assert.deepEqual([lateIdleRel.released, lateIdleRel.state, lateIdleRel.epoch], [false, 'idle', idleEpoch]);
  const lateIdleBegin = await cs.casBeginAssistantRemoval({ owner, nodeId: 'node-a', turn: 'turn-stale', now });
  assert.deepEqual([lateIdleBegin.locked, lateIdleBegin.epoch], [false, idleEpoch]);
  assert.equal((await cs.getAssistantPlacement(owner))?.state, 'idle');
  now += 30_000;

  // Even if node-b now has higher free memory, warm affinity keeps owner on node-a within affinity window
  await cs.recordHeartbeat('node-a', { metrics: { memory_free_mb: 8000, busy_assistant_containers: 1 } });
  await cs.recordHeartbeat('node-b', { metrics: { memory_free_mb: 32000, busy_assistant_containers: 0 } });
  const warm = (await cs.selectAssistantNode(owner, online));
  assert.equal(warm?.nodeId, 'node-a');
  assert.equal(warm?.existing?.node_id, 'node-a');

  // When node-a drains and leaves online set, CAS starts an exclusive migration lock before moving to node-b
  await cs.startDrain('node-a', { actor: 'admin' });
  const chosenAfterDrain = (await cs.selectAssistantNode(owner, new Set(['node-b'])));
  assert.equal(chosenAfterDrain?.nodeId, 'node-b');
  const mig = await cs.casReserveAssistantPlacement({
    owner,
    generation: 1,
    turn: 'turn-3',
    targetNodeId: 'node-b',
    leaseTtlMs: 60_000,
    now,
  });
  assert.equal(mig.action, 'migrate');
  assert.equal(mig.from_node_id, 'node-a');
  assert.equal(mig.to_node_id, 'node-b');

  // While migration is in progress, another turn sees busy (cannot double-write) and normal release cannot clear migrating
  const blockedDuringMig = await cs.casReserveAssistantPlacement({
    owner,
    generation: 1,
    turn: 'turn-4',
    targetNodeId: 'node-b',
    leaseTtlMs: 60_000,
    now,
  });
  assert.equal(blockedDuringMig.action, 'busy');
  const relDuringMig = await cs.casReleaseAssistantTurn({ owner, nodeId: 'node-a', turn: 'turn-2', holdReleasing: false, now });
  assert.deepEqual([relDuringMig.released, relDuringMig.state, relDuringMig.epoch], [false, 'migrating', mig.epoch]);
  assert.equal((await cs.getAssistantPlacement(owner))?.state, 'migrating');

  // Commit migration switches placement atomically to node-b and bumps epoch; activate moves to busy
  const committedEpoch = await cs.casCommitAssistantMigration({
    owner,
    epoch: mig.epoch,
    toNodeId: 'node-b',
    generation: 1,
    turn: 'turn-3',
    leaseTtlMs: 60_000,
    now,
  });
  assert.equal(committedEpoch, mig.epoch + 1);
  assert.equal(await cs.casActivateAssistantPlacement({ owner, nodeId: 'node-b', epoch: committedEpoch, turn: 'turn-3', leaseTtlMs: 60_000, now }), true);
  assert.equal((await cs.getAssistantPlacement(owner))?.node_id, 'node-b');
  assert.equal((await cs.getAssistantPlacement(owner))?.state, 'busy');

  // While an exclusive `releasing` lock is held, normal casReleaseAssistantTurn (local OR remote holdReleasing)
  // must NEVER overwrite state to idle or re-epoch the lock.
  const remLock = await cs.casBeginAssistantRemoval({ owner, nodeId: 'node-b', turn: 'turn-3', now });
  assert.equal(remLock.locked, true);
  const relLocalDuringLock = await cs.casReleaseAssistantTurn({ owner, nodeId: 'node-b', turn: 'turn-sibling', remove: false, holdReleasing: false, now });
  assert.deepEqual([relLocalDuringLock.released, relLocalDuringLock.state, relLocalDuringLock.epoch], [false, 'releasing', remLock.epoch]);
  const relRemoteDuringLock = await cs.casReleaseAssistantTurn({ owner, nodeId: 'node-b', turn: 'turn-sibling', remove: false, holdReleasing: true, now });
  assert.deepEqual([relRemoteDuringLock.released, relRemoteDuringLock.state, relRemoteDuringLock.epoch], [false, 'releasing', remLock.epoch]);
  assert.equal((await cs.getAssistantPlacement(owner))?.state, 'releasing');
  assert.equal((await cs.getAssistantPlacement(owner))?.epoch, remLock.epoch);
  assert.equal(await cs.casFinishAssistantRelease({ owner, nodeId: 'node-b', epoch: remLock.epoch, remove: true, now }), true);
  assert.equal((await cs.getAssistantPlacement(owner)), null);
});

test('isRepositoryNodeClaimable enforces all 5 binding states and node statuses', async t => {
  const store = await tempStore(t);
  const cs = new ClusterStore(store);
  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc-1','A','bot_account','{}',?)",
    new Date().toISOString(),
  );
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','o/r','10','acc-1')",
  );

  // Default unbound repo uses built-in local node (online) -> claimable
  assert.equal(await isRepositoryNodeClaimable(store, '101'), true);

  await cs.createRemoteNode({ id: 'node-a', name: 'Node A', actor: 'admin' });
  await cs.recordHeartbeat('node-a', {});
  const started = await cs.beginRepositoryRebind('101', 'node-a', { actor: 'admin' });
  // During rebinding -> NOT claimable
  assert.equal(await isRepositoryNodeClaimable(store, '101'), false);

  await cs.completeRepositoryRebind('101', started.rebind_epoch, 'node-a', 'admin');
  // bound + online -> claimable
  assert.equal(await isRepositoryNodeClaimable(store, '101'), true);

  await cs.markBindingActive('101', 'node-a');
  // active + online -> claimable
  assert.equal(await isRepositoryNodeClaimable(store, '101'), true);

  await cs.startDrain('node-a', { actor: 'admin' });
  // draining -> NOT claimable
  assert.equal(await isRepositoryNodeClaimable(store, '101'), false);

  await cs.undrainNode('node-a', { isOnline: true, actor: 'admin' });
  assert.equal(await isRepositoryNodeClaimable(store, '101'), true);

  await cs.markNodeOffline('node-a');
  // offline -> NOT claimable
  assert.equal(await isRepositoryNodeClaimable(store, '101'), false);

  // Also test local node draining blocks unbound repos
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('102','o/r2','10','acc-1')",
  );
  assert.equal(await isRepositoryNodeClaimable(store, '102'), true);
  await cs.startDrain(LOCAL_NODE_ID, { actor: 'admin' });
  assert.equal(await isRepositoryNodeClaimable(store, '102'), false);
});

test('protocol compatibility check, bnode_/bnsess_ redaction, and host compute driver 501 stub', async t => {
  const ok = checkProtocolCompatibility(NODE_AGENT_PROTOCOL_VERSION, 1);
  assert.equal(ok.compatible, true);
  assert.equal(ok.negotiated_version, NODE_AGENT_PROTOCOL_VERSION);

  const invalid = checkProtocolCompatibility(0, 0);
  assert.equal(invalid.compatible, false);
  assert.equal(invalid.code, 'node_protocol_incompatible');
  assert.match(invalid.detail, /protocol/i);

  const tooNew = checkProtocolCompatibility(NODE_AGENT_PROTOCOL_VERSION + 5, NODE_AGENT_PROTOCOL_VERSION + 2);
  assert.equal(tooNew.compatible, false);
  assert.equal(tooNew.code, 'node_protocol_incompatible');
  assert.match(tooNew.detail, /Upgrade the control plane/i);

  const store = await tempStore(t);
  const pairingTok = 'bnode_' + 'a'.repeat(12) + '.' + 'b'.repeat(48);
  const sessionTok = 'bnsess_' + 'c'.repeat(12) + '.' + 'd'.repeat(48);
  const redacted = publicText(`token=${pairingTok} session=${sessionTok}`, configuredRedactor(store));
  assert.ok(!redacted.includes(pairingTok), 'pairing token must be redacted');
  assert.ok(!redacted.includes(sessionTok), 'session token must be redacted');

  const hostDriver = createComputeDriver('host');
  await assert.rejects(() => hostDriver.recover(), err => err.status === 501 && err.message === 'host_driver_not_implemented');

  const cs = new ClusterStore(store);
  await assert.rejects(
    () => cs.createRemoteNode({ name: 'Mac Host', driver: 'host', actor: 'admin' }),
    err => err.status === 501 && err.code === 'host_driver_not_implemented',
  );
});

test('a probe that answers after its project was removed tracks no volume for it', async t => {
  const store = await tempStore(t);
  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc-1','A','bot_account','{}',?)", new Date().toISOString());
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','o/r','10','acc-1')");
  let answer;
  const cm = new ClusterManager({ store, clusterStore: new ClusterStore(store), localManager: { call: () => new Promise(resolve => { answer = resolve; }) } });
  t.after(() => cm.close());

  const probe = cm.call('GET', '/v1/projects/101');
  while (!answer) await new Promise(resolve => setImmediate(resolve));
  // The removal marks the project before it deletes anything (the removal fence, src/projects/registry.ts).
  await markRemoving(store, '101', 'engine-removing');
  await removeProjectRecords(store, '101');
  answer({ repository_id: '101', generation: 1, state: 'ready', desired: 'ready', error: null });
  await probe;
  assert.equal((await store.pg.sql`SELECT 1 FROM repository_node_volumes WHERE repository_id='101'`).length, 0);
});

test('read-only project probes and environment saves skip unchanged writes', async t => {
  let now = 1_700_000_000_000;
  const store = await tempStore(t);
  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc-1','A','bot_account','{}',?)", new Date(now).toISOString());
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','o/r','10','acc-1')");
  await seed(store, "INSERT INTO policies(repository_id) VALUES('101')");

  const cs = new ClusterStore(store, () => now);
  const liveState = { repository_id: '101', generation: 1, state: 'ready', desired: 'ready', error: null, started_at: '2026-11-28T00:00:00Z', revision: 3, computer: { toolchain_pending: false } };
  const cm = new ClusterManager({
    store,
    clusterStore: cs,
    localManager: { call: async () => liveState },
    clock: () => now,
  });
  t.after(() => cm.close());

  // Record writes issued by the cluster repository.
  const writes = [];
  const origClusterRun = clusterSql.run;
  clusterSql.run = (target, sql, ...args) => { if (target === store) writes.push(sql); return origClusterRun(target, sql, ...args); };
  t.after(() => { clusterSql.run = origClusterRun; });

  // First GET /v1/projects/101 initializes workspace + notes tracking rows once.
  await cm.call('GET', '/v1/projects/101');
  assert.equal(writes.filter(s => /repository_node_volumes/.test(s)).length, 2);
  writes.length = 0;

  // Subsequent read-only probes with unchanged state perform no writes.
  now += 5_000;
  await cm.call('GET', '/v1/projects/101');
  now += 5_000;
  await cm.call('GET', '/v1/projects/101');
  assert.deepEqual(writes, [], 'steady-state GET /v1/projects/:id must not write');

  // Real volume discovery updates volume_name + created_at once; repeated discovery and probes skip writes and preserve real name.
  await cs.recordNodeVolume('101', LOCAL_NODE_ID, 'notes', 'dbot-prod-101-notes', '2026-11-20T00:00:00Z');
  assert.equal(writes.length, 1);
  writes.length = 0;
  now += 5_000;
  await cs.recordNodeVolume('101', LOCAL_NODE_ID, 'notes', 'dbot-prod-101-notes', '2026-11-20T00:00:00Z');
  await cm.call('GET', '/v1/projects/101');
  assert.deepEqual(writes, [], 'unchanged recordNodeVolume and subsequent GET probe must skip writes');
  const notesRow = (await cs.listNodeVolumes({ repositoryId: '101', volumeKind: 'notes' }))[0];
  assert.equal(notesRow.volume_name, 'dbot-prod-101-notes', 'probe must not clobber discovered Docker volume name');
  assert.equal(notesRow.created_at, '2026-11-20T00:00:00Z');

  // markVolumeReclaimPending writes once, then skips repeated calls.
  await cs.markVolumeReclaimPending('101', LOCAL_NODE_ID, 'workspace');
  assert.equal(writes.length, 1);
  writes.length = 0;
  await cs.markVolumeReclaimPending('101', LOCAL_NODE_ID, 'workspace');
  assert.deepEqual(writes, []);

  // markBindingActive transitions bound -> active once, then skips when already active.
  await seed(store, "INSERT OR REPLACE INTO repository_node_bindings(repository_id,node_id,state,binding_epoch,notes_node_id,updated_at) VALUES('101','local','bound',1,'local',?)", new Date(now).toISOString());
  writes.length = 0;
  await cs.markBindingActive('101', LOCAL_NODE_ID);
  assert.equal(writes.length, 1);
  assert.equal(cs.getRepositoryBinding('101').state, 'active');
  writes.length = 0;
  await cs.markBindingActive('101', LOCAL_NODE_ID);
  assert.deepEqual(writes, []);

  // ProjectService.save writes once, then skips identical or older revisions, and writes when state changes.
  const projects = new ProjectService(store, cm);
  writes.length = 0;
  await projects.save(liveState);
  assert.equal(writes.length, 1);
  writes.length = 0;
  await projects.save(liveState);
  await projects.save({ ...liveState, revision: 2 });
  assert.deepEqual(writes, [], 'identical or stale ProjectService.save must skip writes');
  await projects.save({ ...liveState, state: 'busy', revision: 4 });
  assert.equal(writes.length, 1);
  assert.equal(copyGet(store, "SELECT state FROM project_environments WHERE repository_id='101'").state, 'busy');

  clusterSql.run = origClusterRun;
});

test('ClusterManager assistant release(remove:true) and fence-replacement activation are monotonic under concurrent acquires (#1491)', async t => {
  const now = 1_700_000_000_000;
  const store = await tempStore(t);
  const cs = new ClusterStore(store, () => now);
  const owner = 'b'.repeat(32);

  // Register a fake remote node online (local disabled by omitting localManager) so flush-sync & releasing lock are exercised.
  const remoteNode = (await cs.createRemoteNode({ name: 'Remote Race Node', driver: 'docker', actor: 'admin' })).node;
  await cs.recordHeartbeat(remoteNode.id, { metrics: { memory_free_mb: 32000, busy_assistant_containers: 0 } });
  await seed(store, "UPDATE compute_nodes SET status='online' WHERE id=?", remoteNode.id);

  let holdReleaseResolve = null;
  let holdReleaseTurn = null;
  let releaseReached = null;
  let holdFlushResolve = null;
  let flushReached = null;
  let holdFenceActivateResolve = null;
  let fencePutReturned = null;
  let failNextRelease = false;
  let failNextDelete = false;
  let nodeCalls = [];
  let containerTurns = [];

  const cm = new ClusterManager({
    store,
    clusterStore: cs,
    clock: () => now,
  });
  t.after(() => cm.close());
  // Stub connected remote hub so we can deterministically interleave concurrent acquires during node RPCs & flush-sync.
  cm.hub.isNodeConnected = id => id === remoteNode.id;
  cm.hub.callNode = async (nodeId, method, path, body) => {
    assert.equal(nodeId, remoteNode.id);
    nodeCalls.push({ method, path, body });
    if (method === 'PUT' && path === `/v1/assistant-computers/${owner}`) {
      if (body.turn === 'turn-fence-new') {
        // Fence change replaces old container; wait before returning so caller can interleave or pause right after snapshot.
        containerTurns = ['turn-fence-new'];
        const snapshot = { state: 'ready', reused: false, computer: { owner, state: 'busy', turns: ['turn-fence-new'] } };
        fencePutReturned?.();
        if (holdFenceActivateResolve) await holdFenceActivateResolve;
        return snapshot;
      }
      if (!containerTurns.includes(body.turn)) containerTurns.push(body.turn);
      return { state: 'ready', reused: containerTurns.length > 1, computer: { owner, state: 'busy', turns: [...containerTurns] } };
    }
    if (method === 'POST' && path === `/v1/assistant-computers/${owner}/release`) {
      if (!holdReleaseTurn || body.turn === holdReleaseTurn) {
        releaseReached?.();
        if (holdReleaseResolve) await holdReleaseResolve;
      }
      if (failNextRelease && (!holdReleaseTurn || body.turn === holdReleaseTurn)) {
        failNextRelease = false;
        throw new Error('node_release_failed');
      }
      if (body.remove) {
        containerTurns = [];
        return { state: 'removed', released: true };
      }
      containerTurns = containerTurns.filter(x => x !== body.turn);
      if (body.turn === 'turn-tainted') {
        containerTurns = [];
        return { state: 'removed', released: true };
      }
      return { state: containerTurns.length ? 'busy' : 'idle', released: true };
    }
    if (method === 'DELETE' && path === `/v1/assistant-computers/${owner}`) {
      if (failNextDelete) {
        failNextDelete = false;
        throw new Error('node_delete_failed');
      }
      containerTurns = [];
      return { owner, state: 'removed' };
    }
    if (method === 'POST' && path === `/v1/node/assistant-computers/${owner}/flush-sync`) {
      flushReached?.();
      if (holdFlushResolve) await holdFlushResolve;
      return { ok: true };
    }
    if (method === 'POST' && path === `/v1/assistant-computers/${owner}/renew`) {
      return { state: 'busy' };
    }
    return { ok: true };
  };

  // Race 1: Concurrent acquire by turn-b during an in-flight release(remove: true) + remote flush-sync.
  const acqA = await cm.call('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-a', fence: '1'.repeat(64), home_generation: 1, home_mode: 'rw' });
  assert.equal(acqA.state, 'ready');
  let unblockRelease; holdReleaseResolve = new Promise(r => { unblockRelease = r; });
  const atRelease = new Promise(r => { releaseReached = r; });
  let unblockFlush; holdFlushResolve = new Promise(r => { unblockFlush = r; });
  const atFlush = new Promise(r => { flushReached = r; });

  const relPromise = cm.call('POST', `/v1/assistant-computers/${owner}/release`, { turn: 'turn-a', remove: true });
  await atRelease;
  // Because casBeginAssistantRemoval locked `releasing` BEFORE the node call with TTL covering node timeout + 60s flush-sync,
  // turn-b queues cleanly instead of joining and being wiped out.
  const releasingSnap = (await cs.getAssistantPlacement(owner));
  assert.equal(releasingSnap?.state, 'releasing');
  assert.ok(releasingSnap.lease_expires_at >= now + 180_000, `removal lock TTL must cover release + flush-sync (${releasingSnap.lease_expires_at - now}ms)`);
  const queuedDuringDestroy = await cm.call('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-b', fence: '2'.repeat(64), home_generation: 1, home_mode: 'rw' });
  assert.deepEqual(queuedDuringDestroy, { state: 'queued', reason: 'owner_busy', position: 1 });
  unblockRelease();
  await atFlush;
  // Still locked in `releasing` during up-to-60s remote flush-sync -> turn-b still cannot race flush-sync!
  const queuedDuringFlush = await cm.call('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-b', fence: '2'.repeat(64), home_generation: 1, home_mode: 'rw' });
  assert.deepEqual(queuedDuringFlush, { state: 'queued', reason: 'owner_busy', position: 1 });
  unblockFlush();
  holdReleaseResolve = null; holdFlushResolve = null; releaseReached = null; flushReached = null;
  await relPromise;
  assert.equal((await cs.getAssistantPlacement(owner)), null, 'placement cleanly removed once exclusive releasing + flush-sync finish');
  // Now turn-b acquires and activates cleanly without interruption.
  const acqB = await cm.call('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-b', fence: '2'.repeat(64), home_generation: 1, home_mode: 'rw' });
  assert.equal(acqB.state, 'ready');
  assert.deepEqual((await cs.getAssistantPlacement(owner))?.turns, ['turn-b']);

  // Race 2: Concurrent acquire by turn-c joins the newly created container AFTER turn-fence-new's PUT snapshot
  // but BEFORE turn-fence-new runs casActivateAssistantPlacement -> turn-fence-new evicts ONLY turn-b, preserving turn-c!
  let unblockFence; holdFenceActivateResolve = new Promise(r => { unblockFence = r; });
  const atFencePut = new Promise(r => { fencePutReturned = r; });
  const fencePromise = cm.call('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-fence-new', fence: '3'.repeat(64), home_generation: 1, home_mode: 'rw' });
  await atFencePut;
  // turn-c joins the same new container and activates BEFORE turn-fence-new's activation runs!
  const acqC = await cm.call('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-c', fence: '3'.repeat(64), home_generation: 1, home_mode: 'rw' });
  assert.equal(acqC.state, 'ready');
  unblockFence();
  holdFenceActivateResolve = null; fencePutReturned = null;
  const acqFence = await fencePromise;
  assert.equal(acqFence.state, 'ready');
  // Stale 'turn-b' was evicted monotonically, while BOTH 'turn-fence-new' and 'turn-c' survive and can renew!
  assert.deepEqual((await cs.getAssistantPlacement(owner))?.turns.sort(), ['turn-c', 'turn-fence-new']);
  assert.equal((await cm.call('POST', `/v1/assistant-computers/${owner}/renew`, { turn: 'turn-c' })).state, 'busy');
  assert.equal((await cm.call('POST', `/v1/assistant-computers/${owner}/renew`, { turn: 'turn-fence-new' })).state, 'busy');

  // Race 3: Non-remove release where node returns state='removed' (tainted container) while a new turn joins before finally runs.
  await cm.call('POST', `/v1/assistant-computers/${owner}/release`, { turn: 'turn-fence-new', remove: false });
  await cm.call('POST', `/v1/assistant-computers/${owner}/release`, { turn: 'turn-c', remove: false });
  await cm.call('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-tainted', fence: '3'.repeat(64), home_generation: 1, home_mode: 'rw' });
  let unblockTainted; holdReleaseResolve = new Promise(r => { unblockTainted = r; });
  const atTaintedRel = new Promise(r => { releaseReached = r; });
  const taintedRelPromise = cm.call('POST', `/v1/assistant-computers/${owner}/release`, { turn: 'turn-tainted', remove: false });
  await atTaintedRel;
  // New turn-survivor joins BEFORE turn-tainted's finally runs.
  const acqSurvivor = await cm.call('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-survivor', fence: '3'.repeat(64), home_generation: 1, home_mode: 'rw' });
  assert.equal(acqSurvivor.state, 'ready');
  unblockTainted();
  holdReleaseResolve = null; releaseReached = null;
  await taintedRelPromise;
  // turn-tainted removed ONLY itself; turn-survivor remains live in assistant_placement_turns and can renew!
  assert.deepEqual((await cs.getAssistantPlacement(owner))?.turns, ['turn-survivor']);
  assert.equal((await cm.call('POST', `/v1/assistant-computers/${owner}/renew`, { turn: 'turn-survivor' })).state, 'busy');

  // Race 4: A stale turn sending release(remove: true) while turn-survivor holds the placement MUST NOT send a destructive RPC to the node.
  const callsBeforeStale = nodeCalls.length;
  const staleRes = await cm.call('POST', `/v1/assistant-computers/${owner}/release`, { turn: 'turn-stale-gone', remove: true });
  assert.deepEqual(staleRes, { state: 'busy', released: false });
  assert.equal(nodeCalls.length, callsBeforeStale, 'stale remove=true must not invoke node RPC');
  assert.deepEqual((await cs.getAssistantPlacement(owner))?.turns, ['turn-survivor']);

  // Race 5: When release(remove: true) or DELETE fails on the node (removal NOT confirmed), placement stays tracked in `releasing`
  // (never deleted while container may still run) and blocks concurrent acquire until a retry DELETE confirms removal.
  failNextRelease = true;
  await assert.rejects(cm.call('POST', `/v1/assistant-computers/${owner}/release`, { turn: 'turn-survivor', remove: true }), /node_release_failed/);
  assert.equal((await cs.getAssistantPlacement(owner))?.state, 'releasing', 'unconfirmed release failure must keep placement tracked in releasing');
  assert.deepEqual(
    await cm.call('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-blocked', fence: '4'.repeat(64), home_generation: 1, home_mode: 'rw' }),
    { state: 'queued', reason: 'owner_busy', position: 1 },
  );
  // First DELETE retry fails -> still stays tracked in releasing, never deletes placement.
  failNextDelete = true;
  await assert.rejects(cm.call('DELETE', `/v1/assistant-computers/${owner}`), /node_delete_failed/);
  assert.equal((await cs.getAssistantPlacement(owner))?.state, 'releasing', 'unconfirmed DELETE failure must keep placement tracked in releasing');
  // Second DELETE retry succeeds -> confirms removal and cleanly deletes placement.
  const deleted = await cm.call('DELETE', `/v1/assistant-computers/${owner}`);
  assert.equal(deleted.state, 'removed');
  assert.equal((await cs.getAssistantPlacement(owner)), null, 'confirmed DELETE retry deletes the placement cleanly');

  // Race 6: Sibling turn B running normal release(remove: false) while turn A holds the exclusive `releasing` lock
  // for release(remove: true) MUST NOT clear or re-epoch A's lock, trigger flush-sync, or flip placement to idle —
  // both when A's node release fails (6a) and when A's node release succeeds (6b).
  const acq6a1 = await cm.call('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-6a-rem', fence: '5'.repeat(64), home_generation: 1, home_mode: 'rw' });
  const acq6a2 = await cm.call('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-6a-sib', fence: '5'.repeat(64), home_generation: 1, home_mode: 'rw' });
  assert.equal(acq6a1.state, 'ready');
  assert.equal(acq6a2.state, 'ready');
  assert.deepEqual((await cs.getAssistantPlacement(owner))?.turns.sort(), ['turn-6a-rem', 'turn-6a-sib']);

  let unblock6a;
  holdReleaseTurn = 'turn-6a-rem';
  holdReleaseResolve = new Promise(r => { unblock6a = r; });
  const at6aRelease = new Promise(r => { releaseReached = r; });
  failNextRelease = true;
  const rel6aPromise = cm.call('POST', `/v1/assistant-computers/${owner}/release`, { turn: 'turn-6a-rem', remove: true });
  await at6aRelease;
  const lock6a = (await cs.getAssistantPlacement(owner));
  assert.equal(lock6a?.state, 'releasing');

  const flushesBefore6aSib = nodeCalls.filter(c => c.path.endsWith('/flush-sync')).length;
  // Sibling finishes normally while A's remove=true RPC is in flight -> must NOT flush or clear A's releasing lock!
  await cm.call('POST', `/v1/assistant-computers/${owner}/release`, { turn: 'turn-6a-sib', remove: false });
  assert.equal(nodeCalls.filter(c => c.path.endsWith('/flush-sync')).length, flushesBefore6aSib, 'sibling release during releasing lock must skip flush-sync');
  const afterSib6a = (await cs.getAssistantPlacement(owner));
  assert.equal(afterSib6a?.state, 'releasing', 'sibling normal release must not flip releasing lock to idle');
  assert.equal(afterSib6a?.epoch, lock6a.epoch, 'sibling normal release must not re-epoch releasing lock');

  // Now A's node release FAILS -> placement MUST remain tracked in releasing and still block new acquires!
  unblock6a();
  holdReleaseResolve = null; holdReleaseTurn = null; releaseReached = null;
  await assert.rejects(rel6aPromise, /node_release_failed/);
  assert.equal((await cs.getAssistantPlacement(owner))?.state, 'releasing', 'failed removal keeps releasing tracking even after sibling normal release');
  assert.deepEqual(
    await cm.call('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-6a-blocked', fence: '6'.repeat(64), home_generation: 1, home_mode: 'rw' }),
    { state: 'queued', reason: 'owner_busy', position: 1 },
  );
  // Administrative DELETE clears the stuck removal cleanly.
  assert.equal((await cm.call('DELETE', `/v1/assistant-computers/${owner}`)).state, 'removed');
  assert.equal((await cs.getAssistantPlacement(owner)), null);

  // Race 6b: Same interleaving when A's node release(remove: true) SUCCEEDS -> B does not preempt A's lock or flush-sync,
  // and A completes its own flush-sync and deletes the placement cleanly.
  assert.equal((await cm.call('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-6b-rem', fence: '7'.repeat(64), home_generation: 1, home_mode: 'rw' })).state, 'ready');
  assert.equal((await cm.call('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-6b-sib', fence: '7'.repeat(64), home_generation: 1, home_mode: 'rw' })).state, 'ready');

  let unblock6b;
  holdReleaseTurn = 'turn-6b-rem';
  holdReleaseResolve = new Promise(r => { unblock6b = r; });
  const at6bRelease = new Promise(r => { releaseReached = r; });
  const rel6bPromise = cm.call('POST', `/v1/assistant-computers/${owner}/release`, { turn: 'turn-6b-rem', remove: true });
  await at6bRelease;
  const lock6b = (await cs.getAssistantPlacement(owner));
  assert.equal(lock6b?.state, 'releasing');

  const flushesBefore6bSib = nodeCalls.filter(c => c.path.endsWith('/flush-sync')).length;
  await cm.call('POST', `/v1/assistant-computers/${owner}/release`, { turn: 'turn-6b-sib', remove: false });
  assert.equal(nodeCalls.filter(c => c.path.endsWith('/flush-sync')).length, flushesBefore6bSib, 'sibling release must not trigger flush-sync while remove=true holds releasing lock');
  assert.equal((await cs.getAssistantPlacement(owner))?.state, 'releasing');
  assert.equal((await cs.getAssistantPlacement(owner))?.epoch, lock6b.epoch);

  unblock6b();
  holdReleaseResolve = null; holdReleaseTurn = null; releaseReached = null;
  const rel6bRes = await rel6bPromise;
  assert.equal(rel6bRes.state, 'removed');
  assert.equal(nodeCalls.filter(c => c.path.endsWith('/flush-sync')).length, flushesBefore6bSib + 1, 'removing turn performs exactly one flush-sync');
  assert.equal((await cs.getAssistantPlacement(owner)), null, 'removing turn deletes placement cleanly after sibling normal release');
});

test('the resource reading lists every node of the cluster, one that is offline or fails with its error', async t => {
  const store = await tempStore(t), cs = new ClusterStore(store), ids = {};
  for (const name of ['up', 'old', 'away', 'revoked']) ids[name] = (await cs.createRemoteNode({ name, driver: 'docker', actor: 'admin' })).node.id;
  for (const [name, status] of [['up', 'online'], ['old', 'online'], ['away', 'offline'], ['revoked', 'revoked']]) await seed(store, 'UPDATE compute_nodes SET status=? WHERE id=?', status, ids[name]);
  let local = async () => ({ host: { cpus: 4 }, containers: [] });
  const cm = new ClusterManager({ store, clusterStore: new ClusterStore(store), localManager: { call: (...args) => local(...args) } }); t.after(() => cm.close());
  const call = cm.hub.callNode.bind(cm.hub);
  cm.hub.isNodeConnected = id => id === ids.up || id === ids.old;
  // A node agent from before this route answers 404.
  cm.hub.callNode = async (id, ...rest) => { if (id === ids.up) return { host: { cpus: 8 }, containers: null }; if (id === ids.old) throw new HttpError(404, 'not_found'); return call(id, ...rest); };
  const named = async () => Object.fromEntries((await cm.call('GET', '/v1/metrics')).nodes.map(({ node_id, node_name, ...rest }) => [node_id === LOCAL_NODE_ID ? 'local' : node_name, rest]));
  assert.deepEqual(await named(), { local: { host: { cpus: 4 }, containers: [] }, up: { host: { cpus: 8 }, containers: null }, old: { error: 'not_found' }, away: { error: 'node_offline' } });
  local = async () => { throw new Error('connect ECONNREFUSED'); };
  assert.deepEqual((await named()).local, { error: 'manager_unavailable' });
});
