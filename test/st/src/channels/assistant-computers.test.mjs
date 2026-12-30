import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { AssistantComputers, abandonAfterMs, assistantDefaults, maxHoldersPerOwner } from '../../../../manager/assistant-computers.mjs';
import { Projects } from '../../../../manager/projects.mjs';
import { createManagerServer } from '../../../../manager/server.mjs';
import { FakeDocker } from '../../../fixtures/fake-docker.mjs';
import { ManagerError } from '../../../../manager/docker.mjs';
import { ManagerClient } from '../../../../dist/projects/service.js';
import { managerDatabase } from '../../../fixtures/manager-database.mjs';

const hex = n => randomBytes(n).toString('hex'), opId = () => hex(24);
const fence = 'f'.repeat(64);
async function fixture(t, extra = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'assistant-computers-')), homes = join(directory, 'homes'); mkdirSync(homes);
  const docker = new FakeDocker(); docker.homesMount = homes; docker.info = { NCPU: 8, MemTotal: 32 * 1024 ** 3 };
  const db = await managerDatabase(t), computers = new AssistantComputers({ docker, db, deployment: 'fixture', image: 'approved', homes, ...extra });
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // The control plane creates an owner's generation directory before it asks for the computer.
  const home = (owner, generation = 1) => mkdirSync(join(homes, owner, 'home-' + generation), { recursive: true });
  const owner = (generation = 1) => { const id = hex(16); home(id, generation); return id; };
  const acquire = (id, turn, input = {}) => computers.acquire(id, { turn, fence, home_generation: 1, home_mode: 'rw', ...input });
  return { directory, homes, docker, db, computers, home, owner, acquire };
}

test('an assistant computer is a hardened container with isolated egress by default whose only persistent mount is its owner HOME generation', async t => {
  const f = await fixture(t), id = f.owner(), turn = opId();
  const ready = await f.acquire(id, turn);
  assert.deepEqual([ready.state, ready.reused, ready.computer.state, ready.computer.turn, ready.computer.egress], ['ready', false, 'busy', turn, true]);
  const created = f.docker.containers.get(f.computers.name(id)), host = created.HostConfig;
  const networkName = f.computers.networkName();
  assert.deepEqual([created.Config.User, host.ReadonlyRootfs, host.CapDrop, host.SecurityOpt, host.Privileged, host.NetworkMode, host.IpcMode, host.Init],
    ['10001:10001', true, ['ALL'], ['no-new-privileges:true'], false, networkName, 'private', true]);
  const net = f.docker.networks.get(networkName);
  assert.deepEqual(net, {
    Labels: { 'department.bot.deployment': 'fixture', 'department.bot.kind': 'assistant' },
    Internal: false,
    Options: { 'com.docker.network.bridge.enable_icc': 'false' },
  });
  assert.ok(!('Runtime' in host), 'Docker\'s default runtime, never one named by a setting');
  assert.equal(host.Memory, host.MemorySwap, 'no swap beyond the memory limit');
  // The default resources: unified global baseline (2 CPUs, 16384 MiB RAM, 1024 processes) + 20480 MiB each for /tmp and /workspace ephemeral disk volumes.
  assert.deepEqual([host.NanoCpus, host.Memory, host.PidsLimit], [2e9, 16384 * 1024 ** 2, 1024]);
  assert.deepEqual(host.Mounts, [
    { Type: 'volume', Source: 'fixture-assistant-homes', Target: '/home/assistant', ReadOnly: false, VolumeOptions: { NoCopy: true, Subpath: `${id}/home-1` } },
    { Type: 'volume', Source: f.computers.workspaceVolumeName(id), Target: '/workspace', ReadOnly: false },
    { Type: 'volume', Source: f.computers.tmpVolumeName(id), Target: '/tmp', ReadOnly: false },
  ]);
  assert.equal(host.Tmpfs, undefined, 'assistant /workspace and /tmp use ephemeral disk-backed volumes, not RAM-consuming tmpfs');
  assert.ok(f.docker.volumes.has(f.computers.workspaceVolumeName(id)));
  assert.ok(f.docker.volumes.has(f.computers.tmpVolumeName(id)));
  assert.deepEqual(created.Config.Env, ['HOME=/home/assistant', 'LANG=C.UTF-8', 'BOT_COMPUTER_KIND=assistant', 'BOT_WORKSPACE_LIMIT_MB=20480', 'BOT_TMP_LIMIT_MB=20480']);
  assert.equal(created.Image, 'approved');
  assert.deepEqual(created.Config.Labels, { 'department.bot.deployment': 'fixture', 'department.bot.kind': 'assistant', 'department.bot.owner': id });
  assert.ok(!JSON.stringify(created).includes('docker.sock') && !host.Binds);
  assert.equal(f.docker.runs.at(-1).type, 'health');
  // The inspected facts the control plane may check against its own policy.
  const facts = f.computers.facts(await f.computers.inspect(id));
  assert.deepEqual([facts.network_mode, facts.network_policy, facts.readonly_rootfs, facts.mounts], [networkName, 'internet egress', true, [
    { type: 'volume', source: 'fixture-assistant-homes', target: '/home/assistant', read_only: false, subpath: `${id}/home-1` },
    { type: 'volume', source: f.computers.workspaceVolumeName(id), target: '/workspace', read_only: false, subpath: null },
    { type: 'volume', source: f.computers.tmpVolumeName(id), target: '/tmp', read_only: false, subpath: null },
  ]]);
  // Unexpected network modes never report internet egress.
  assert.equal(f.computers.facts({ HostConfig: { NetworkMode: 'bridge' } }).network_policy, null);
  assert.equal(f.computers.facts({ HostConfig: { NetworkMode: 'none' } }).network_policy, 'none');
});

test('ensureNetwork validates Internal and enable_icc on reuse and recreates misconfigured assistant networks', async t => {
  const f = await fixture(t), id = f.owner(), networkName = f.computers.networkName();
  // A misconfigured network (ICC not disabled) with our deployment labels is recreated with ICC disabled.
  f.docker.networks.set(networkName, { Labels: f.computers.networkLabels(), Internal: false, Options: { 'com.docker.network.bridge.enable_icc': 'true' } });
  await f.acquire(id, 'turn-recreate');
  assert.deepEqual(f.docker.networks.get(networkName), {
    Labels: f.computers.networkLabels(),
    Internal: false,
    Options: { 'com.docker.network.bridge.enable_icc': 'false' },
  });
  await f.computers.release(id, { turn: 'turn-recreate' });
  await f.computers.remove(id);
  // A network with wrong ownership labels is refused.
  f.docker.networks.set(networkName, { Labels: { 'department.bot.deployment': 'other', 'department.bot.kind': 'assistant' }, Internal: false, Options: { 'com.docker.network.bridge.enable_icc': 'false' } });
  await assert.rejects(f.acquire(id, 'turn-wrong-owner'), /resource_ownership_mismatch/);
  // A misconfigured network that cannot be deleted fails clearly.
  f.docker.networks.set(networkName, { Labels: f.computers.networkLabels(), Internal: true, Options: {} });
  const request = f.docker.request.bind(f.docker);
  f.docker.request = async (method, path, body) => method === 'DELETE' && path === `/networks/${networkName}` ? Promise.reject(new Error('in use')) : request(method, path, body);
  await assert.rejects(f.acquire(id, 'turn-locked'), /assistant_network_misconfigured/);
});

test('a later turn reuses the idle container; a changed fence, HOME generation or mode replaces it', async t => {
  const f = await fixture(t), id = f.owner();
  await f.acquire(id, 'turn-1');
  assert.deepEqual(await f.computers.release(id, { turn: 'turn-1' }), { state: 'idle', released: true });
  assert.deepEqual(f.docker.runs.slice(-2).map(r => r.type), ['reap', 'journal_clear'], 'the turn\'s processes end and its journal is cleared');
  const created = f.docker.created;
  const reused = await f.acquire(id, 'turn-2');
  assert.deepEqual([reused.reused, f.docker.created], [true, created]);
  // The same turn asking again keeps it (a retried request).
  assert.equal((await f.acquire(id, 'turn-2')).computer.turn, 'turn-2');
  await f.computers.release(id, { turn: 'turn-2' });
  // Another authorization fence: the container is removed and created again.
  const replaced = await f.acquire(id, 'turn-3', { fence: 'e'.repeat(64) });
  assert.deepEqual([replaced.reused, f.docker.created], [false, created + 1]);
  assert.ok(f.docker.calls.includes(`DELETE /containers/${f.computers.name(id)}?force=true`));
  await f.computers.release(id, { turn: 'turn-3' });
  // Over its HOME limit the next turn gets the same HOME read-only.
  await f.acquire(id, 'turn-4', { fence: 'e'.repeat(64), home_mode: 'ro' });
  assert.equal(f.docker.containers.get(f.computers.name(id)).HostConfig.Mounts[0].ReadOnly, true);
  await f.computers.release(id, { turn: 'turn-4' });
  // A new HOME generation mounts only the new directory.
  f.home(id, 2);
  await f.acquire(id, 'turn-5', { fence: 'e'.repeat(64), home_generation: 2 });
  assert.equal(f.docker.containers.get(f.computers.name(id)).HostConfig.Mounts[0].VolumeOptions.Subpath, `${id}/home-2`);
  assert.equal(f.docker.containers.size, 1);
});

test('operations need the turn holding the computer and an allowlisted runner type', async t => {
  const f = await fixture(t), id = f.owner();
  await f.acquire(id, 'turn-1');
  const ran = await f.computers.execute(id, { turn: 'turn-1', operation_id: opId(), request: { type: 'command', command: 'true', timeout_ms: 5000 } });
  assert.equal(ran.ok, true);
  assert.deepEqual([f.docker.runs.at(-1).type, f.docker.runs.at(-1).wait], ['command', 35000]);
  const bg = await f.computers.execute(id, { turn: 'turn-1', operation_id: opId(), request: { type: 'command', command: 'bot-desktop start', timeout_ms: 5000, keep_background: true } });
  assert.equal(bg.ok, true);
  assert.equal(f.docker.runs.at(-1).keep_background, true);
  await assert.rejects(f.computers.execute(id, { turn: 'turn-1', operation_id: opId(), request: { type: 'command', command: 'true', keep_background: 'yes' } }), /invalid_runner_request/);
  await assert.rejects(f.computers.execute(id, { turn: 'other', operation_id: opId(), request: { type: 'command', command: 'true' } }), /assistant_computer_not_acquired/);
  for (const type of ['workspace_command', 'workspace_read', 'reap', 'journal_clear', 'health', 'tasks_remove'])
    await assert.rejects(f.computers.execute(id, { turn: 'turn-1', operation_id: opId(), request: { type, command: 'true' } }), /invalid_runner_request/, type);
  await assert.rejects(f.computers.execute(id, { turn: 'turn-1', operation_id: opId(), request: { type: 'assistant_read', path: '/tmp/a', workspace_id: opId() } }), /invalid_runner_request/);
  await assert.rejects(f.computers.execute(id, { turn: 'turn-1', operation_id: 'short', request: { type: 'command', command: 'true' } }), /invalid_operation/);
  assert.equal((await f.computers.execute(id, { turn: 'turn-1', operation_id: opId(), request: { type: 'assistant_write', path: 'a.txt', base64: '', offset: 0 } })).ok, true);
  assert.equal((await f.computers.execute(id, { turn: 'turn-1', operation_id: opId(), request: { type: 'assistant_list', path: '/workspace', recursive: true } })).ok, true);
  await assert.rejects(f.computers.execute(id, { turn: 'turn-1', operation_id: opId(), request: { type: 'assistant_list', path: '/workspace', recursive: 'yes' } }), /invalid_runner_request/);
  await assert.rejects(f.computers.execute(id, { turn: 'turn-1', operation_id: opId(), request: { type: 'assistant_list', path: '/workspace', extra: 1 } }), /invalid_runner_request/);
  await f.computers.release(id, { turn: 'turn-1' });
  await assert.rejects(f.computers.execute(id, { turn: 'turn-1', operation_id: opId(), request: { type: 'command', command: 'true' } }), /assistant_computer_not_acquired/);
  await assert.rejects(f.computers.execute(hex(16), { turn: 'turn-1', operation_id: opId(), request: { type: 'command', command: 'true' } }), /assistant_computer_released/);
  for (const bad of ['../x', 'A'.repeat(32), hex(15)]) await assert.rejects(f.acquire(bad, 'turn'), /invalid_assistant_owner/);
  await assert.rejects(f.computers.acquire(id, { turn: 'turn', fence, home_generation: 1, home_mode: 'rw', volume: 'other' }), /invalid_assistant_request/);
});

test('idle, lifetime and abandoned computers are removed; a busy one is never cut short', async t => {
  const f = await fixture(t), idle = f.owner(), busy = f.owner(), running = f.owner();
  for (const [id, turn] of [[idle, 'a'], [busy, 'b'], [running, 'c']]) await f.acquire(id, turn);
  await f.computers.release(idle, { turn: 'a' });
  assert.equal(await f.computers.check(), 0);
  // The idle time ends it; a turn that keeps renewing (model thinking) keeps it for as long as it runs.
  f.computers.leases.get(idle).used -= assistantDefaults.idle_minutes * 60_000;
  f.computers.leases.get(busy).created -= 24 * 3600_000;
  f.computers.renew(busy, { turn: 'b' });
  assert.equal(await f.computers.check(), 1);
  assert.ok(!f.docker.containers.has(f.computers.name(idle)) && f.docker.containers.has(f.computers.name(busy)));
  // Past its lifetime it is replaced at the next turn, never during this one.
  await f.computers.release(busy, { turn: 'b' });
  const created = f.docker.created;
  assert.equal((await f.acquire(busy, 'b2')).reused, false); assert.equal(f.docker.created, created + 1);
  // A turn whose control plane stopped renewing it is abandoned, unless one of its commands still runs.
  const runningHolder = f.computers.leases.get(running).holders.get('c');
  runningHolder.renewed -= abandonAfterMs;
  runningHolder.inflight = 1;
  assert.equal(await f.computers.check(), 0);
  runningHolder.inflight = 0;
  assert.equal(await f.computers.check(), 1);
  assert.ok(!f.docker.containers.has(f.computers.name(running)));
  await assert.rejects(Promise.resolve().then(() => f.computers.renew(running, { turn: 'c' })), /assistant_computer_released/);
});

test('same-owner concurrent turns share one container with scoped reap, per-holder timeout/reconcile, and concurrency cap (#1491)', async t => {
  const globalBaseline = { cpus: 2, memory_mb: 16384, pids: 1024, egress: true };
  const f = await fixture(t, { maxHoldersPerOwner: 3, globalEnvironment: () => ({ image: 'approved', env: {}, defaults: { ...globalBaseline } }) }), id = f.owner();
  const wsConsole = opId(), wsFeishu = opId(), wsTimer = opId();
  assert.equal(maxHoldersPerOwner, 8);

  // 1. Concurrent turns for the same owner join lease.holders on the same container without owner_busy.
  const first = await f.acquire(id, 'console-turn', { workspace_id: wsConsole });
  const createdAfterFirst = f.docker.created;
  const second = await f.acquire(id, 'feishu-turn', { workspace_id: wsFeishu });
  const third = await f.acquire(id, 'timer-turn', { workspace_id: wsTimer });
  assert.deepEqual([first.state, first.reused, second.state, second.reused, third.state, third.reused], ['ready', false, 'ready', true, 'ready', true]);
  assert.equal(f.docker.created, createdAfterFirst, 'concurrent turns reuse the existing container');
  assert.deepEqual(third.computer.turns, ['console-turn', 'feishu-turn', 'timer-turn']);
  assert.equal(third.computer.holder_count, 3);

  // Exceeding per-owner concurrency cap queues with owner_busy without disturbing active holders.
  assert.deepEqual(await f.acquire(id, 'fourth-turn'), { state: 'queued', reason: 'owner_busy', position: 1 });
  // Non-harness container queues concurrent harness=true turn with owner_incompatible rather than killing active holders.
  await f.computers.release(id, { turn: 'timer-turn' });
  assert.deepEqual(await f.acquire(id, 'harness-turn', { harness: true }), { state: 'queued', reason: 'owner_incompatible', position: 1 });
  // Existing holder retrying with harness=true while a sibling is live also queues with owner_incompatible (never discards).
  assert.deepEqual(await f.acquire(id, 'console-turn', { harness: true }), { state: 'queued', reason: 'owner_incompatible', position: 1 });
  // Incompatible home_mode (ro vs rw) or home_generation (2 vs 1) while holders are active queues cleanly without killing live siblings.
  assert.deepEqual(await f.acquire(id, 'ro-turn', { home_mode: 'ro' }), { state: 'queued', reason: 'owner_incompatible', position: 1 });
  f.home(id, 2);
  assert.deepEqual(await f.acquire(id, 'gen2-turn', { home_generation: 2 }), { state: 'queued', reason: 'owner_incompatible', position: 1 });
  // Exclusive request (e.g. memory consolidation) queues with owner_exclusive while interactive holders are active.
  assert.deepEqual(await f.acquire(id, 'consolidation-turn', { exclusive: true }), { state: 'queued', reason: 'owner_exclusive', position: 1 });
  assert.equal(f.docker.created, createdAfterFirst, 'incompatible or exclusive newcomers must never discard active sibling container');
  assert.deepEqual([...f.computers.leases.get(id).holders.keys()], ['console-turn', 'feishu-turn']);

  // Command execution tags holder workspace_id and validates cwd under /workspace.
  const cmd1 = await f.computers.execute(id, { turn: 'console-turn', operation_id: opId(), request: { type: 'command', command: 'pwd', cwd: '/workspace/sessions/aaaaaaaaaaaaaaaa' } });
  assert.equal(cmd1.ok, true);
  assert.equal(f.docker.runs.at(-1).workspace_id, wsConsole);
  assert.equal(f.docker.runs.at(-1).cwd, '/workspace/sessions/aaaaaaaaaaaaaaaa');
  await assert.rejects(f.computers.execute(id, { turn: 'console-turn', operation_id: opId(), request: { type: 'command', command: 'pwd', cwd: '/workspace/../etc' } }), /invalid_runner_request/);
  await assert.rejects(f.computers.execute(id, { turn: 'console-turn', operation_id: opId(), request: { type: 'command', command: 'pwd', cwd: '/workspace/.runner-journal' } }), /invalid_runner_request/);
  await assert.rejects(f.computers.execute(id, { turn: 'console-turn', operation_id: opId(), request: { type: 'command', command: 'pwd', cwd: '/home/assistant' } }), /invalid_runner_request/);

  // 2. Releasing one concurrent holder performs ONLY scoped reap (no unscoped reap, no journal_clear) and keeps container busy.
  const runsBeforePartial = f.docker.runs.length;
  assert.deepEqual(await f.computers.release(id, { turn: 'console-turn' }), { state: 'busy', released: true });
  const partialRuns = f.docker.runs.slice(runsBeforePartial);
  assert.deepEqual(partialRuns.map(r => [r.type, r.workspace_id ?? null]), [['reap', wsConsole]]);
  await assert.rejects(f.computers.execute(id, { turn: 'console-turn', operation_id: opId(), request: { type: 'command', command: 'true' } }), /assistant_computer_not_acquired/);
  assert.deepEqual(await f.computers.release(id, { turn: 'console-turn' }), { state: 'busy', released: false });
  // Surviving holder continues executing and renewing normally.
  assert.equal(f.computers.renew(id, { turn: 'feishu-turn' }).state, 'busy');
  assert.equal((await f.computers.execute(id, { turn: 'feishu-turn', operation_id: opId(), request: { type: 'command', command: 'true' } })).ok, true);

  // 3. Ordinary config changes (unified global resources/egress) while busy are deferred; new concurrent holder still joins safely.
  globalBaseline.cpus = 4;
  globalBaseline.egress = false;
  const joinedWhileSettingsChanged = await f.acquire(id, 'cron-turn', { workspace_id: opId() });
  assert.deepEqual([joinedWhileSettingsChanged.state, joinedWhileSettingsChanged.reused, joinedWhileSettingsChanged.computer.egress], ['ready', true, true]);
  assert.equal(f.docker.created, createdAfterFirst);

  // 4. Individual abandoned holder eviction in check() reaps only the dead holder, preserving live sibling.
  const cronWs = f.computers.leases.get(id).holders.get('cron-turn').workspace_id;
  f.computers.leases.get(id).holders.get('cron-turn').renewed -= abandonAfterMs;
  const runsBeforeCheck = f.docker.runs.length;
  assert.equal(await f.computers.check(), 0, 'container stays alive when another holder is active');
  assert.deepEqual(f.docker.runs.slice(runsBeforeCheck).map(r => [r.type, r.workspace_id ?? null]), [['reap', cronWs]]);
  assert.deepEqual([...f.computers.leases.get(id).holders.keys()], ['feishu-turn']);

  // 5. Partial dead-holder eviction in reconcile({ turns }) removes only dead holders and keeps live ones.
  const wsLive = opId();
  await f.acquire(id, 'live-turn', { workspace_id: wsLive });
  const runsBeforeReconcile = f.docker.runs.length;
  assert.deepEqual(await f.computers.reconcile({ turns: ['live-turn'] }), { removed: 0 });
  assert.deepEqual(f.docker.runs.slice(runsBeforeReconcile).map(r => [r.type, r.workspace_id ?? null]), [['reap', wsFeishu]]);
  assert.deepEqual([...f.computers.leases.get(id).holders.keys()], ['live-turn']);

  // 6. Releasing the LAST active holder runs unscoped catch-all reap + journal_clear and transitions to idle.
  const runsBeforeFinal = f.docker.runs.length;
  assert.deepEqual(await f.computers.release(id, { turn: 'live-turn' }), { state: 'idle', released: true });
  assert.deepEqual(f.docker.runs.slice(runsBeforeFinal).map(r => [r.type, r.workspace_id ?? null]), [['reap', null], ['journal_clear', null]]);

  // Now that container is idle, the deferred global baseline change (cpus=4, egress=false) takes effect on next acquire.
  const afterIdle = await f.acquire(id, 'next-turn', { exclusive: true });
  assert.deepEqual([afterIdle.reused, afterIdle.computer.egress, afterIdle.computer.resources.cpus], [false, false, 4]);
  assert.equal(f.docker.created, createdAfterFirst + 1);
  // While an exclusive holder owns the container, an incoming interactive turn queues with owner_exclusive (never discards).
  assert.deepEqual(await f.acquire(id, 'interactive-waiter'), { state: 'queued', reason: 'owner_exclusive', position: 1 });
  assert.equal(f.docker.created, createdAfterFirst + 1);

  // 7. Security exception: a changed authorization fence while busy immediately replaces the container (never shared across fences).
  const fenceReplaced = await f.acquire(id, 'new-fence-turn', { fence: 'e'.repeat(64) });
  assert.deepEqual([fenceReplaced.state, fenceReplaced.reused, fenceReplaced.computer.turns], ['ready', false, ['new-fence-turn']]);
  assert.equal(f.docker.created, createdAfterFirst + 2);

  // 8. Scoped cleanup failure on a departing holder must NOT kill live sibling holders; container taints and discards once last holder releases.
  const wsSiblingA = opId(), wsSiblingB = opId();
  const baseFence = 'e'.repeat(64);
  await f.computers.release(id, { turn: 'new-fence-turn' });
  await f.acquire(id, 'sib-a', { fence: baseFence, workspace_id: wsSiblingA });
  await f.acquire(id, 'sib-b', { fence: baseFence, workspace_id: wsSiblingB });
  const origRunner = f.docker.runner.bind(f.docker);
  f.docker.runner = async (cname, req) => {
    if (req.type === 'reap' && req.workspace_id === wsSiblingA) return { ok: false, error: 'reap_incomplete' };
    return origRunner(cname, req);
  };
  assert.deepEqual(await f.computers.release(id, { turn: 'sib-a' }), { state: 'busy', released: true });
  assert.deepEqual([...f.computers.leases.get(id).holders.keys()], ['sib-b'], 'live sibling survives scoped reap failure');
  assert.equal(f.computers.leases.get(id).needsDiscardOnIdle, true);
  assert.equal((await f.computers.execute(id, { turn: 'sib-b', operation_id: opId(), request: { type: 'command', command: 'true' } })).ok, true);
  // Tainted container refuses new holders with owner_incompatible so it drains cleanly once live siblings end.
  assert.deepEqual(await f.acquire(id, 'late-joiner', { fence: baseFence }), { state: 'queued', reason: 'owner_incompatible', position: 1 });
  f.docker.runner = origRunner;
  // Once the last active sibling releases, the tainted container is immediately discarded fail-closed instead of going idle.
  assert.deepEqual(await f.computers.release(id, { turn: 'sib-b' }), { state: 'removed', released: true });
  assert.ok(!f.computers.leases.has(id));

  // 9. When ALL holders are abandoned, acquire replaces the container cleanly.
  await f.acquire(id, 'stale-only', { fence: baseFence });
  f.computers.leases.get(id).holders.get('stale-only').renewed -= abandonAfterMs;
  const takenAfterAbandon = await f.acquire(id, 'fresh-turn', { fence: baseFence });
  assert.deepEqual([takenAfterAbandon.state, takenAfterAbandon.reused, takenAfterAbandon.computer.turn], ['ready', false, 'fresh-turn']);
});

test('at capacity the idle computer used longest ago gives way; otherwise owners wait in arrival order', async t => {
  const f = await fixture(t), [a, b, c, d] = [f.owner(), f.owner(), f.owner(), f.owner()];
  await f.computers.setSettings({ max_containers: 2 });
  await f.acquire(a, 'ta'); await f.acquire(b, 'tb');
  assert.deepEqual(await f.acquire(c, 'tc'), { state: 'queued', reason: 'capacity', position: 1 });
  assert.deepEqual(await f.acquire(d, 'td'), { state: 'queued', reason: 'capacity', position: 2 });
  await f.computers.release(b, { turn: 'tb' });
  // d asked first after the slot freed up but c is ahead of it.
  assert.equal((await f.acquire(d, 'td')).position, 2);
  const taken = await f.acquire(c, 'tc');
  assert.equal(taken.state, 'ready');
  assert.ok(!f.computers.leases.has(b) && !f.docker.containers.has(f.computers.name(b)), 'the idle computer was removed');
  assert.deepEqual(await f.acquire(d, 'td'), { state: 'queued', reason: 'capacity', position: 1 });
  // An owner that already has a computer is not queued behind new owners.
  await f.computers.release(a, { turn: 'ta' });
  assert.equal((await f.acquire(a, 'ta2')).reused, true);
  assert.deepEqual((await f.computers.settingsView()).usage, { computers: 2, busy: 2, waiting: 1 });
});

test('reconcile keeps only the computers of turns the control plane still runs; a restart removes leftovers', async t => {
  const f = await fixture(t), [a, b, c] = [f.owner(), f.owner(), f.owner()];
  await f.acquire(a, 'ta'); await f.acquire(b, 'tb'); await f.acquire(c, 'tc'); await f.computers.release(c, { turn: 'tc' });
  assert.deepEqual(await f.computers.reconcile({ turns: ['ta'] }), { removed: 2 });
  assert.deepEqual([...f.computers.leases.keys()], [a]);
  assert.ok(f.docker.containers.has(f.computers.name(a)) && !f.docker.containers.has(f.computers.name(b)));
  // Another deployment's containers are not touched.
  f.docker.containers.set('other-deployment', { Config: { Labels: { 'department.bot.deployment': 'other', 'department.bot.kind': 'assistant' } }, HostConfig: {}, State: { Running: true } });
  const restarted = new AssistantComputers({ docker: f.docker, db: f.db, deployment: 'fixture', image: 'approved', homes: f.homes });
  assert.equal(await restarted.recover(), 1);
  assert.deepEqual([...f.docker.containers.keys()], ['other-deployment']);
  assert.equal(f.docker.volumes.has(f.computers.workspaceVolumeName(a)), false, 'recover removes leftover assistant workspace volumes');
  assert.equal(f.docker.volumes.has(f.computers.tmpVolumeName(a)), false, 'recover removes leftover assistant tmp volumes');
  assert.equal(f.docker.networks.has(f.computers.networkName()), false, 'recover cleans up leftover assistant egress network');
});

test('removing a computer that is still going away waits for that removal instead of failing', async t => {
  const f = await fixture(t), id = f.owner();
  await f.acquire(id, 'turn'); await f.computers.release(id, { turn: 'turn' });
  // Docker answers a second DELETE of a container whose removal is still in progress with HTTP 409.
  const request = f.docker.request.bind(f.docker); let open, deleting = false; const gate = new Promise(resolve => { open = resolve; });
  f.docker.request = async (method, path, body) => {
    if (method !== 'DELETE' || !path.startsWith('/containers/')) return request(method, path, body);
    if (deleting) throw Object.assign(new ManagerError('docker_operation_failed', 503), { detail: 'HTTP 409: removal already in progress' });
    deleting = true; await gate; try { return await request(method, path, body); } finally { deleting = false; }
  };
  // The control plane's sweep removes the computer (its fence changed) while a console clear removes it too.
  const sweep = f.computers.remove(id, 'fence'), clear = f.computers.remove(id);
  await new Promise(resolve => setImmediate(resolve)); open();
  assert.deepEqual(await Promise.all([sweep, clear]), [{ owner: id, state: 'removed' }, { owner: id, state: 'removed' }]);
  assert.ok(!f.docker.containers.has(f.computers.name(id)));
  assert.equal(f.docker.calls.filter(call => call.startsWith('DELETE /containers/')).length, 1, 'the container is deleted once');
});

test('creation fails clearly and leaves nothing behind', async t => {
  const f = await fixture(t), id = f.owner(), missing = hex(16);
  await assert.rejects(f.acquire(missing, 't'), /assistant_home_missing/);
  // An owner directory replaced by a symlink is refused, not followed.
  const linked = hex(16); mkdirSync(join(f.homes, 'target', 'home-1'), { recursive: true }); symlinkSync(join(f.homes, 'target'), join(f.homes, linked));
  await assert.rejects(f.acquire(linked, 't'), /assistant_home_missing/);
  f.docker.failCreate = true;
  await assert.rejects(f.acquire(id, 't'), /docker_operation_failed/);
  assert.equal(f.computers.leases.size, 0);
  f.docker.failCreate = false;
  // Docker answers a missing image with 404, which reads as nothing: a clear creation failure, not container_missing later.
  const request = f.docker.request.bind(f.docker);
  f.docker.request = async (method, path, body) => method === 'POST' && path.startsWith('/containers/create') ? null : request(method, path, body);
  await assert.rejects(f.acquire(id, 't'), error => error.message === 'assistant_computer_create_failed' && /approved not found/.test(error.detail));
  assert.equal(f.computers.leases.size, 0);
  f.docker.request = request; f.docker.runner = async () => ({ ok: false });
  await assert.rejects(f.acquire(id, 't'), /runner_not_ready/);
  await new Promise(resolve => setImmediate(resolve)); await Promise.all([...f.computers.removing.values()]);
  assert.deepEqual([f.computers.leases.size, f.docker.containers.size], [0, 0]);
  const noVolume = await fixture(t); noVolume.docker.homesMount = '/elsewhere';
  await assert.rejects(noVolume.acquire(noVolume.owner(), 't'), /assistant_homes_unavailable/);
});

test('an idle computer stays half an hour; a stored old default follows the new one, a chosen value stays (#1254)', async t => {
  const f = await fixture(t), id = f.owner();
  assert.equal(assistantDefaults.idle_minutes, 30);
  await f.acquire(id, 'a'); await f.computers.release(id, { turn: 'a' });
  // Twenty idle minutes, past the old five-minute default: the next turn still reuses the container.
  f.computers.leases.get(id).used -= 20 * 60_000;
  assert.equal(await f.computers.check(), 0);
  const created = f.docker.created;
  assert.deepEqual([(await f.acquire(id, 'b')).reused, f.docker.created], [true, created]);
  await f.computers.release(id, { turn: 'b' });
  f.computers.leases.get(id).used -= 30 * 60_000;
  assert.equal(await f.computers.check(), 1);
  // A value saved is kept across restarts, five minutes included; only the keys saved are stored. (The settings of an
  // earlier SQLite manager are converted once by its import: test/st/src/db/import-manager.test.mjs.)
  const start = () => new AssistantComputers({ docker: f.docker, db: f.db, deployment: 'fixture', image: 'approved', homes: f.homes });
  await start().setSettings({ idle_minutes: 5 });
  assert.equal((await start().settings()).idle_minutes, 5);
  await start().setSettings({ max_containers: 30 });
  assert.deepEqual((await f.db.sql`SELECT value FROM settings WHERE key = 'assistant_computers'`)[0].value, { idle_minutes: 5, max_containers: 30 });
  // The settings view tells whether this manager has the HOME volume, without which no computer can be created.
  assert.equal((await f.computers.settingsView()).homes, true);
  const noVolume = await fixture(t); noVolume.docker.homesMount = '/elsewhere';
  assert.equal((await noVolume.computers.settingsView()).homes, false);
});

test('settings are bounded and unified global defaults + scratch limits apply from the next turn; removal during creation removes the new container', async t => {
  const globalBaseline = { cpus: 2, memory_mb: 16384, pids: 1024, egress: true };
  const f = await fixture(t, { globalEnvironment: () => ({ image: 'approved', env: {}, defaults: { ...globalBaseline } }) });
  const view = await f.computers.settingsView();
  assert.deepEqual([view.settings, view.host, view.inherited_from_global], [assistantDefaults, { cpus: 8, memory_mb: 32768 }, ['cpus', 'memory_mb', 'pids', 'egress']]);
  for (const bad of [{}, { idle_minutes: 0 }, { max_containers: 1.5 }, { max_lifetime_minutes: 5 }, { cpus: 2 }, { memory_mb: 4096 }, { pids: 512 }, { egress: false },
    { tmp_mb: 1.5 }, { workspace_mb: 70000 }, { runtime: 'runc' }, { other: 1 }])
    await assert.rejects(f.computers.setSettings(bad), /invalid_assistant_settings/, JSON.stringify(bad));
  // A runtime or legacy baseline key saved by an earlier version is dropped: every computer runs on Docker's default runtime and unified baseline.
  await f.db.sql`INSERT INTO settings VALUES ('assistant_computers', ${JSON.stringify({ idle_minutes: 7, runtime: 'io.containerd.runc.v2', cpus: 1 })}::text::jsonb)`;
  assert.deepEqual(await f.computers.settings(), { ...assistantDefaults, idle_minutes: 7 });
  assert.equal((await f.computers.setSettings({ idle_minutes: 10 })).settings.idle_minutes, 10);
  const storedAfterSave = (await f.db.sql`SELECT value FROM settings WHERE key = 'assistant_computers'`)[0].value;
  assert.equal(storedAfterSave.runtime, undefined);
  assert.equal(storedAfterSave.cpus, undefined);
  // New global baseline resources/egress + assistant scratch limits: the running turn keeps its computer; the owner's next turn replaces the idle one with the new limits.
  const id = f.owner(), host = () => f.docker.containers.get(f.computers.name(id)).HostConfig;
  await f.acquire(id, 't1');
  Object.assign(globalBaseline, { cpus: 4, memory_mb: 1024, pids: 256, egress: false });
  await f.computers.setSettings({ tmp_mb: 256, workspace_mb: 1024 });
  assert.deepEqual((await f.acquire(id, 't1')).computer.resources, { cpus: 2, memory_mb: 16384, pids: 1024, tmp_mb: 20480, workspace_mb: 20480 });
  assert.equal((await f.acquire(id, 't1')).computer.egress, true);
  await f.computers.release(id, { turn: 't1' });
  const next = await f.acquire(id, 't2');
  await Promise.all([...f.computers.removing.values()]);
  await f.computers.cleanupEgressNetworkIfUnused();
  assert.deepEqual([next.reused, next.computer.egress, next.computer.resources], [false, false, { cpus: 4, memory_mb: 1024, pids: 256, tmp_mb: 256, workspace_mb: 1024 }]);
  assert.deepEqual([host().NanoCpus, host().Memory, host().MemorySwap, host().PidsLimit, host().NetworkMode], [4e9, 1024 * 1024 ** 2, 1024 * 1024 ** 2, 256, 'none']);
  assert.equal(f.docker.networks.has(f.computers.networkName()), false, 'idle egress network is removed once no egress containers remain');
  const nextEnv = f.docker.containers.get(f.computers.name(id)).Config.Env;
  assert.ok(nextEnv.includes('BOT_TMP_LIMIT_MB=256') && nextEnv.includes('BOT_WORKSPACE_LIMIT_MB=1024'));
  await f.computers.release(id, { turn: 't2' });
  assert.equal((await f.acquire(id, 't3')).reused, true, 'unchanged resources and egress keep the idle computer');
  await f.computers.release(id, { turn: 't3' });
  globalBaseline.egress = true;
  const backOnline = await f.acquire(id, 't4');
  assert.deepEqual([backOnline.reused, backOnline.computer.egress, host().NetworkMode], [false, true, f.computers.networkName()]);
  // A reconcile while the container is being created.
  const other = f.owner(), health = f.docker.runner.bind(f.docker);
  f.docker.runner = async (...args) => { await f.computers.reconcile({ turns: [] }); return health(...args); };
  await assert.rejects(f.acquire(other, 'late'), /assistant_computer_released/);
  await Promise.all([...f.computers.removing.values()]);
  assert.ok(!f.docker.containers.has(f.computers.name(other)));
  // #1463: the reconcile kills the starting container, so its runner never becomes ready. That is still the release
  // the control plane takes again once, not an unavailable computer.
  const killed = f.owner();
  f.docker.runner = async () => { await f.computers.reconcile({ turns: [] }); throw new ManagerError('runner_not_ready', 503); };
  await assert.rejects(f.acquire(killed, 'resumed'), error => error.message === 'assistant_computer_released' && error.status === 410);
  await Promise.all([...f.computers.removing.values()]);
  assert.ok(!f.docker.containers.has(f.computers.name(killed)));
  f.docker.runner = health;
  assert.equal((await f.acquire(killed, 'resumed')).state, 'ready', 'taken again after the reconcile');
});

test('the manager API serves assistant computers to the control plane', async t => {
  const f = await fixture(t), directory = mkdtempSync(join(tmpdir(), 'assistant-api-'));
  const projects = new Projects({ db: f.db, data: directory, docker: f.docker, deployment: 'fixture', image: 'approved' });
  f.db.beforeClose(() => projects.trajectories.settle());
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const token = randomBytes(32), created = createManagerServer({ projects, token, assistants: f.computers });
  created.server.listen(0, '127.0.0.1'); await new Promise(r => created.server.once('listening', r)); await created.recovered;
  t.after(() => created.server.close());
  const manager = new ManagerClient('http://127.0.0.1:' + created.server.address().port, token), id = f.owner();
  const ready = await manager.call('PUT', '/v1/assistant-computers/' + id, { turn: 'turn-1', fence, home_generation: 1, home_mode: 'rw' });
  assert.equal(ready.state, 'ready');
  assert.equal((await manager.call('POST', `/v1/assistant-computers/${id}/execute`, { turn: 'turn-1', operation_id: opId(), request: { type: 'command', command: 'true' } })).ok, true);
  assert.equal((await manager.call('POST', `/v1/assistant-computers/${id}/renew`, { turn: 'turn-1' })).state, 'busy');
  assert.equal((await manager.call('GET', '/v1/assistant-computers')).computers[0].owner, id);
  assert.equal((await manager.call('GET', '/v1/assistant-computers/' + id)).container.network_mode, f.computers.networkName());
  assert.equal((await manager.call('GET', '/v1/assistant-computers/' + id)).container.network_policy, 'internet egress');
  assert.equal((await manager.call('POST', `/v1/assistant-computers/${id}/release`, { turn: 'turn-1' })).state, 'idle');
  assert.equal((await manager.call('PUT', '/v1/assistant-computers/settings', { max_containers: 3 })).settings.max_containers, 3);
  assert.equal((await manager.call('POST', '/v1/assistant-computers/reconcile', { turns: [] })).removed, 1);
  await assert.rejects(manager.call('PUT', '/v1/assistant-computers/not-an-owner', {}), /not_found/);
  await assert.rejects(manager.call('POST', `/v1/assistant-computers/${id}/execute`, { turn: 'turn-1', operation_id: opId(), request: { type: 'command', command: 'true' } }), /assistant_computer_released/);
});

test('in an assistant computer, HOME is the persistent mount and package caches go to /tmp', () => {
  const read = env => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', "const m = await import('./runner/command.mjs'); process.stdout.write(JSON.stringify(m.environment));"], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' }));
  const assistant = read({ BOT_COMPUTER_KIND: 'assistant', BOT_BROWSER_EXECUTABLE: '/usr/local/bin/bot-chromium' }), project = read({ BOT_BROWSER_EXECUTABLE: '/usr/local/bin/bot-chromium' });
  assert.deepEqual([assistant.HOME, assistant.XDG_CACHE_HOME, assistant.PIP_CACHE_DIR, assistant.UV_CACHE_DIR, assistant.npm_config_cache, assistant.TMPDIR, assistant.BOT_BROWSER_EXECUTABLE],
    ['/home/assistant', '/tmp/.cache', '/tmp/.cache/pip', '/tmp/.cache/uv', '/tmp/.npm', '/tmp', '/usr/local/bin/bot-chromium']);
  assert.match(assistant.PATH, /^\/home\/assistant\/\.local\/bin:/);
  assert.equal(project.HOME, '/workspace/home'); assert.equal(project.XDG_CACHE_HOME, undefined);
  assert.equal(project.BOT_BROWSER_EXECUTABLE, '/usr/local/bin/bot-chromium');
  // #1463: the Pi agent the runner starts with this environment knows it is on an assistant computer, so its sessions live
  // in the persistent HOME (runner/session-store.mjs) and survive the computer's removal on a control-plane start.
  assert.equal(assistant.BOT_COMPUTER_KIND, 'assistant'); assert.equal(project.BOT_COMPUTER_KIND, undefined);
  const paths = env => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', "const p = await import('./runner/paths.mjs'); const s = await import('./runner/session-store.mjs'); process.stdout.write(JSON.stringify({ assistant: p.assistant, sessions: await s.piSessionDirectory({ assistant: p.assistant, home: '/tmp', nativeDir: '/workspace/tasks/x/cli-state/pi/k', key: 'k' }) }));"], { env, encoding: 'utf8' }));
  assert.deepEqual(paths(assistant), { assistant: true, sessions: '/tmp/.bot/pi-sessions/k' }, 'the agent process keeps its sessions in HOME');
  assert.deepEqual(paths(project), { assistant: false, sessions: '/workspace/tasks/x/cli-state/pi/k/sessions' });
});

test('harness assistant computer allows tasks_remove strictly for the calling holder\'s own unshared workspace_ids (#537)', async t => {
  const f = await fixture(t), id = f.owner();
  await f.acquire(id, 'turn-a', { harness: true });
  await f.acquire(id, 'turn-b', { harness: true });
  const wsA = opId(), wsB = opId(), wsUnknown = opId();
  assert.equal((await f.computers.execute(id, { turn: 'turn-a', operation_id: opId(), request: { type: 'workspace_init', workspace_id: wsA } })).ok, true);
  assert.equal((await f.computers.execute(id, { turn: 'turn-b', operation_id: opId(), request: { type: 'workspace_init', workspace_id: wsB } })).ok, true);

  // Holder A cannot remove an unknown workspace or Holder B's workspace.
  await assert.rejects(
    f.computers.execute(id, { turn: 'turn-a', operation_id: opId(), request: { type: 'tasks_remove', entries: [{ name: wsUnknown, active_at: 1 }] } }),
    /invalid_runner_request/,
  );
  await assert.rejects(
    f.computers.execute(id, { turn: 'turn-a', operation_id: opId(), request: { type: 'tasks_remove', entries: [{ name: wsB, active_at: 1 }] } }),
    /invalid_runner_request/,
  );

  // Holder A CAN remove its own unshared workspace.
  const removed = await f.computers.execute(id, { turn: 'turn-a', operation_id: opId(), request: { type: 'tasks_remove', entries: [{ name: wsA, active_at: Number.MAX_SAFE_INTEGER }] } });
  assert.equal(removed.ok, true);
  assert.equal(f.docker.runs.at(-1).type, 'tasks_remove');
  assert.deepEqual(f.docker.runs.at(-1).entries, [{ name: wsA, active_at: Number.MAX_SAFE_INTEGER }]);
});
