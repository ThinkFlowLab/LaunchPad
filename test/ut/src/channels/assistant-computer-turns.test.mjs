import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { Redactor, TaskError } from '../../../../dist/agent/common.js';
import { HttpError } from '../../../../dist/core/security.js';
import { AssistantComputerService, assistantComputerTools, assistantSessionCwd, computerInstructions, ownerId } from '../../../../dist/service-roles/assistant-computers.js';
import { assistantCommentMediaSchema } from '../../../../dist/github/pull-request-media.js';
import { checkoutRepositoryTool } from '../../../../dist/service-roles/checkout.js';
import { mediaTools } from '../../../../dist/channels/media.js';
import { assistantManager } from '../../../fixtures/assistant-computer-fixture.mjs';

const gib = 1024 ** 3;
async function fixture(t) {
  const m = await assistantManager(t), store = await openStore(':memory:', Buffer.alloc(32, 7)); t.after(() => store.close());
  const service = new AssistantComputerService(store, m.manager, m.homes);
  let fence = 'a'.repeat(64);
  const notices = [];
  const turn = (id, extra = {}) => service.turn({ owner: { kind: 'group', subject: 'chat-a', tenant: 't' }, turn: id, fence: () => fence, check: () => {},
    facts: () => ({ binding: 'binding-1', role: 'role-1', repositories: ['101', '102'] }), commands: () => true, eligible: () => {}, notify: text => notices.push(text), ...extra });
  return { ...m, store, service, turn, notices, setFence: value => { fence = value; }, owner: ownerId({ kind: 'group', subject: 'chat-a', tenant: 't' }) };
}
const created = f => f.docker.created || 0;

test('HOME is served without a computer when a turn may not run commands, and a symlink never leads out of it', async t => {
  const f = await fixture(t), turn = f.turn('turn-1', { commands: () => false });
  assert.deepEqual(await turn.execute('write_file', { path: '~/notes/a.txt', content: '群里的数据' }), { path: '~/notes/a.txt', written: true });
  assert.equal((await turn.execute('read_file', { path: '/home/assistant/notes/a.txt' })).content, '群里的数据');
  assert.equal(created(f), 0, 'file access alone starts no computer');
  const home = join(f.homes, f.owner, 'home-1');
  assert.equal(readFileSync(join(home, 'notes/a.txt'), 'utf8'), '群里的数据');
  await assert.rejects(turn.execute('read_file', { path: '/tmp/x' }), { code: 'assistant_computer_requires_commands' });
  await assert.rejects(turn.execute('run_command', { command: 'true' }), { code: 'assistant_computer_requires_commands' });
  // Another owner's data, reached through a symlink a command could have left in this HOME, or through '..'.
  const other = join(f.homes, 'b'.repeat(32), 'home-1'); mkdirSync(other, { recursive: true }); writeFileSync(join(other, 'secret.txt'), 'other group');
  symlinkSync(join(other, 'secret.txt'), join(home, 'link.txt')); symlinkSync(other, join(home, 'dir'));
  for (const path of ['~/link.txt', '~/dir/secret.txt', '~/../../' + 'b'.repeat(32) + '/home-1/secret.txt'])
    await assert.rejects(turn.execute('read_file', { path }), { code: 'invalid_path' }, path);
  for (const path of ['~/dir/secret.txt', '~/dir/new.txt', '~/link.txt'])
    await assert.rejects(turn.execute('write_file', { path, content: 'overwritten' }), { code: 'invalid_path' }, path);
  assert.equal(readFileSync(join(other, 'secret.txt'), 'utf8'), 'other group');
  assert.ok(!existsSync(join(other, 'new.txt')));
  // Deleting the link removes the link only.
  assert.deepEqual(await turn.execute('delete_file', { path: '~/dir' }), { path: '~/dir', deleted: true, directory: false });
  assert.ok(existsSync(join(other, 'secret.txt')));
  await turn.close();
  assert.equal(created(f), 0);
});

test('list_files lists ~/memory without starting a computer, enforces symlink boundaries, and works symmetrically in /workspace and /tmp', async t => {
  const f = await fixture(t), turn = f.turn('turn-list', { commands: () => false });
  // Fresh HOME: listing a missing directory returns exists: false without error or container startup.
  assert.deepEqual(await turn.execute('list_files', { path: '~/memory' }), { path: '~/memory', exists: false, entries: [], truncated: false });
  assert.equal(created(f), 0);
  // Write nested Markdown memory files and list flat and recursively.
  assert.deepEqual(await turn.execute('write_file', { path: '~/memory/preferences.md', content: '# Preferences\nPrefer concise replies.' }), { path: '~/memory/preferences.md', written: true });
  assert.deepEqual(await turn.execute('write_file', { path: '~/memory/topics/release.md', content: '# Release\nThursday night window.' }), { path: '~/memory/topics/release.md', written: true });
  const rootList = await turn.execute('list_files', {});
  assert.equal(rootList.path, '~/');
  assert.equal(rootList.exists, true);
  assert.deepEqual(rootList.entries.map(e => [e.path, e.type]), [['memory', 'directory']]);
  const flat = await turn.execute('list_files', { path: '~/memory' });
  assert.equal(flat.exists, true);
  assert.equal(flat.truncated, false);
  assert.deepEqual(flat.entries.map(e => [e.path, e.type]), [['preferences.md', 'file'], ['topics', 'directory']]);
  const rec = await turn.execute('list_files', { path: '/home/assistant/memory', recursive: true });
  assert.equal(rec.path, '~/memory');
  assert.deepEqual(rec.entries.map(e => [e.path, e.type]), [['preferences.md', 'file'], ['topics', 'directory'], ['topics/release.md', 'file']]);
  // Listing a regular file fails clearly.
  await assert.rejects(turn.execute('list_files', { path: '~/memory/preferences.md' }), { code: 'not_a_directory' });
  // Symlinks placed inside HOME cannot be listed or descended into.
  const home = join(f.homes, f.owner, 'home-1');
  const other = join(f.homes, 'c'.repeat(32), 'home-1');
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'secret.md'), 'other owner secret');
  symlinkSync(other, join(home, 'memory', 'escape'));
  symlinkSync(join(other, 'secret.md'), join(home, 'memory', 'file-escape'));
  await assert.rejects(turn.execute('list_files', { path: '~/memory/escape' }), { code: 'invalid_path' });
  await assert.rejects(turn.execute('list_files', { path: '~/memory/escape/missing' }), { code: 'invalid_path' });
  await assert.rejects(turn.execute('list_files', { path: '~/memory/file-escape' }), { code: 'invalid_path' });
  const withLink = await turn.execute('list_files', { path: '~/memory', recursive: true });
  assert.ok(withLink.entries.some(e => e.path === 'escape' && e.type === 'symlink'));
  assert.ok(!withLink.entries.some(e => e.path.includes('secret.md')));
  // Concurrent rename + symlink swap while recursive listing is in flight never escapes via TOCTOU.
  const raceDir = join(home, 'memory', 'race');
  const raceMoved = join(home, 'memory', 'race-moved');
  const raceOther = join(f.homes, 'd'.repeat(32), 'home-1');
  mkdirSync(join(raceDir, 'deep'), { recursive: true });
  mkdirSync(join(raceOther, 'deep'), { recursive: true });
  writeFileSync(join(raceDir, 'deep', 'ok.md'), 'inside');
  writeFileSync(join(raceOther, 'secret.md'), 'other owner secret');
  writeFileSync(join(raceOther, 'deep', 'secret.md'), 'other deep secret');
  for (let i = 0; i < 80; i++) {
    const name = `f-${String(i).padStart(3, '0')}.md`;
    writeFileSync(join(raceDir, name), 'inside');
    writeFileSync(join(raceOther, name), 'SECRET'.repeat(33));
  }
  let inFlightSucceeded = 0;
  for (let i = 0; i < 80 && inFlightSucceeded < 5; i++) {
    let finished = false;
    const listing = f.service.homes.list(home, 'memory/race', true);
    listing.then(() => { finished = true; }, () => { finished = true; });
    for (let tick = 0; tick < i; tick++) await new Promise(resolve => setImmediate(resolve));
    const inFlight = !finished;
    renameSync(raceDir, raceMoved);
    symlinkSync(raceOther, raceDir);
    let result = null;
    let caught = null;
    try {
      result = await listing;
    } catch (error) {
      caught = error;
    } finally {
      rmSync(raceDir, { force: true });
      renameSync(raceMoved, raceDir);
    }
    if (caught) {
      assert.ok(['invalid_path', 'file_not_found'].includes(caught.code), caught.code);
      continue;
    }
    assert.ok(!result.entries.some(e => e.path.includes('secret.md')), JSON.stringify(result.entries));
    if (!result.exists) continue;
    const files = result.entries.filter(e => e.type === 'file');
    assert.equal(files.length, 81);
    assert.ok(files.every(e => e.size === 6), 'every file entry must come from the original HOME inode, never the swapped symlink target');
    if (inFlight) inFlightSucceeded++;
  }
  assert.ok(inFlightSucceeded >= 5, `expected >= 5 in-flight swaps during traversal, got ${inFlightSucceeded}`);
  rmSync(raceDir, { recursive: true, force: true });
  assert.equal(created(f), 0, 'all HOME memory list/read/write calls start no container');
  // Exact truncation boundary: 200 entries -> truncated: false; 201 entries -> 200 entries + truncated: true.
  const manyDir = join(home, 'many');
  mkdirSync(manyDir);
  for (let i = 0; i < 200; i++) writeFileSync(join(manyDir, `f-${String(i).padStart(3, '0')}.md`), 'x');
  const exact = await turn.execute('list_files', { path: '~/many' });
  assert.deepEqual([exact.entries.length, exact.truncated], [200, false]);
  writeFileSync(join(manyDir, 'f-200.md'), 'x');
  const over = await turn.execute('list_files', { path: '~/many' });
  assert.deepEqual([over.entries.length, over.truncated], [200, true]);
  await assert.rejects(turn.execute('list_files', { path: '/tmp' }), { code: 'assistant_computer_requires_commands' });
  await turn.close();
  // Container path: list_files on /workspace and /tmp runs through runner assistant_list symmetrically.
  const cmdTurn = f.turn('turn-list-container');
  assert.equal((await cmdTurn.execute('write_file', { path: '/tmp/work/a.md', content: 'tmp-a' })).written, true);
  assert.equal((await cmdTurn.execute('write_file', { path: 'sub/b.md', content: 'ws-b' })).written, true);
  const tmpListed = await cmdTurn.execute('list_files', { path: '/tmp', recursive: true });
  assert.equal(tmpListed.exists, true);
  assert.deepEqual(tmpListed.entries.map(e => [e.path, e.type]), [['work', 'directory'], ['work/a.md', 'file']]);
  const wsListed = await cmdTurn.execute('list_files', { path: '/workspace', recursive: true });
  assert.equal(wsListed.exists, true);
  assert.deepEqual(wsListed.entries.map(e => [e.path, e.type]), [['sub', 'directory'], ['sub/b.md', 'file']]);
  assert.deepEqual(await cmdTurn.execute('list_files', { path: '/tmp/missing-dir' }), { path: '/tmp/missing-dir', exists: false, entries: [], truncated: false });
  assert.equal((await cmdTurn.execute('list_files', { path: '/tmp/work/a.md' })).error, 'not_a_directory');
  assert.equal((await cmdTurn.execute('list_files', { path: '/etc' })).error, 'invalid_path');
  await cmdTurn.close();
});

test('commands run on the owner\'s computer, created at first use and reused by the next turn; a changed fence removes it', async t => {
  const f = await fixture(t), first = f.turn('turn-1');
  await first.execute('write_file', { path: '~/keep.txt', content: 'kept' });
  assert.equal(created(f), 0);
  const ran = await first.execute('run_command', { command: 'cat ~/keep.txt; echo temp > scratch.txt' });
  assert.deepEqual([ran.exit_code, ran.output], [0, 'kept']);
  assert.equal((await first.execute('write_file', { path: '/tmp/work.txt', content: 'tmp data' })).written, true);
  assert.equal((await first.execute('read_file', { path: 'scratch.txt' })).content, 'temp\n');
  assert.equal(created(f), 1);
  assert.equal(f.computers.leases.get(f.owner).state, 'busy');
  await first.close();
  assert.equal(f.computers.leases.get(f.owner).state, 'idle', 'the turn ended: idle, not removed');
  // The next turn within the idle time reuses it and sees the earlier /tmp.
  const second = f.turn('turn-2');
  assert.equal((await second.execute('read_file', { path: '/tmp/work.txt' })).content, 'tmp data');
  assert.equal(created(f), 1);
  // A turn that ends because what the group may see changed removes the computer at once; HOME stays.
  f.setFence('b'.repeat(64)); await second.close(true);
  await Promise.all([...f.computers.removing.values()]);
  assert.ok(!f.computers.leases.has(f.owner));
  const third = f.turn('turn-3');
  assert.equal((await third.execute('read_file', { path: '~/keep.txt' })).content, 'kept');
  assert.equal((await third.execute('read_file', { path: '/tmp/work.txt' })).error, 'file_not_found');
  assert.equal(created(f), 2);
  await third.close();
});

test('HOME generations: a narrower scope, another binding or role seals the old one; members and a wider scope keep it', async t => {
  const f = await fixture(t);
  let facts = { binding: 'binding-1', role: 'role-1', repositories: ['101', '102'] };
  const use = async (id, change) => { if (change) facts = { ...facts, ...change }; const turn = f.turn(id, { facts: () => facts }); await turn.execute('write_file', { path: `~/${id}.txt`, content: id }); await turn.close(); return copyGet(f.store, 'SELECT * FROM assistant_homes WHERE owner=?', f.owner); };
  assert.equal((await use('t1')).generation, 1);
  assert.equal((await use('t2', { repositories: ['101', '102', '103'] })).generation, 1, 'a wider scope keeps the HOME');
  f.setFence('c'.repeat(64));
  assert.equal((await use('t3')).generation, 1, 'a changed fence (for example a new member) keeps the HOME');
  assert.equal((await use('t4', { repositories: ['101', '102'] })).generation, 2, 'a narrower scope starts a new generation');
  assert.equal((await use('t5', { role: 'role-2' })).generation, 3);
  assert.equal((await use('t6', { binding: 'binding-2' })).generation, 4);
  assert.deepEqual(copyAll(f.store, 'SELECT generation,reason FROM assistant_home_sealed WHERE owner=? ORDER BY generation', f.owner).map(r => ({ ...r })),
    [{ generation: 1, reason: 'scope_narrowed' }, { generation: 2, reason: 'service_role_changed' }, { generation: 3, reason: 'binding_changed' }]);
  // Only the current generation is visible (and mounted): earlier data stays sealed until retention removes it.
  const turn = f.turn('t7', { facts: () => facts });
  await assert.rejects(turn.execute('read_file', { path: '~/t1.txt' }), { code: 'file_not_found' });
  assert.equal((await turn.execute('read_file', { path: '~/t6.txt' })).content, 't6');
  await turn.execute('run_command', { command: 'true' });
  assert.equal(f.docker.containers.get(f.computers.name(f.owner)).HostConfig.Mounts[0].VolumeOptions.Subpath, `${f.owner}/home-4`);
  assert.ok(existsSync(join(f.homes, f.owner, 'home-1', 't1.txt')));
  await turn.close();
});

test('the soft limit mounts an over-limit HOME read-only for the next turn; deleting brings it back', async t => {
  const f = await fixture(t), first = f.turn('turn-1');
  await first.execute('write_file', { path: '~/big.bin', content: 'x' });
  await first.execute('run_command', { command: 'true' });
  // Measured after the turn: pretend the HOME holds 6 GB.
  const usage = f.service.homes.usage.bind(f.service.homes); f.service.homes.usage = async () => ({ bytes: 6 * gib, files: 1, complete: true });
  await first.close(); await f.service.homes.measure(f.owner);
  assert.equal(copyGet(f.store, 'SELECT over_limit FROM assistant_homes WHERE owner=?', f.owner).over_limit, 1);
  const second = f.turn('turn-2');
  const read = await second.execute('read_file', { path: '~/big.bin' });
  assert.deepEqual([read.content, read.home_read_only], ['x', true]);
  await assert.rejects(second.execute('write_file', { path: '~/more.txt', content: 'y' }), { code: 'assistant_home_read_only' });
  // The idle read-write computer is replaced by one that mounts HOME read-only.
  assert.equal((await second.execute('run_command', { command: 'true' })).home_read_only, true);
  assert.equal(f.docker.containers.get(f.computers.name(f.owner)).HostConfig.Mounts[0].ReadOnly, true);
  // A read-only HOME cannot change under the control plane, so it deletes directly.
  assert.equal((await second.execute('delete_file', { path: '~/big.bin' })).deleted, true);
  f.service.homes.usage = usage; await second.close(); await f.service.homes.measure(f.owner);
  const third = f.turn('turn-3');
  assert.equal((await third.execute('write_file', { path: '~/more.txt', content: 'z' })).written, true);
  await third.close();
});

test('the first sweep after a start does not end a turn whose computer is still being created', async t => {
  const f = await fixture(t), request = f.docker.request;
  // The container create waits until the sweep's reconcile has removed the lease being created.
  let created, creating = new Promise(resolve => { created = resolve; }), reached;
  const atCreate = new Promise(resolve => { reached = resolve; });
  f.docker.request = async (method, path, body) => {
    if (method === 'POST' && path.startsWith('/containers/create') && created) { reached(); await creating; }
    return request(method, path, body);
  };
  const turn = f.turn('turn-1'), ran = turn.execute('run_command', { command: 'echo ok' });
  await atCreate;
  // The turn is not among the turns the control plane holds yet, so the reconcile removes its lease.
  await f.service.sweep();
  const release = created; created = null; release();
  const result = await ran;
  assert.deepEqual([result.exit_code, result.output], [0, 'ok\n'], JSON.stringify(result));
  assert.equal(f.computers.leases.get(f.owner)?.state, 'busy');
  await turn.close();
  // It is taken again once only: a turn whose computer is removed again while being created (here by a direct removal,
  // as a console clear or retention does) ends instead of trying forever.
  await f.service.remove(f.owner); await Promise.all([...f.computers.removing.values()]);
  let creates = 0;
  f.docker.request = async (method, path, body) => {
    if (method === 'POST' && path.startsWith('/containers/create')) { creates++; await f.service.remove(f.owner); }
    return request(method, path, body);
  };
  await assert.rejects(f.turn('turn-2').execute('run_command', { command: 'echo again' }), { code: 'assistant_computer_released' });
  assert.equal(creates, 2);
});

test('a harness turn takes its computer early: the first use shares that take, and a turn that ends meanwhile gives it back (#1254)', async t => {
  const f = await fixture(t), request = f.docker.request, until = async test => { for (let i = 0; i < 200 && !test(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(test()); };
  let puts = 0;
  const call = f.manager.call.bind(f.manager);
  f.manager.call = (method, path, ...rest) => { if (method === 'PUT' && path.startsWith('/v1/assistant-computers/') && path !== '/v1/assistant-computers/settings') puts++; return call(method, path, ...rest); };
  // Without a command permission, like a group whose role lacks run_command: the harness runtime needs none.
  const first = f.turn('turn-1', { commands: () => false });
  first.warm();
  // Wait for the control plane to record the active turn, not only the manager lease flipping to busy before the PUT reply lands.
  await until(() => f.service.active.has('turn-1') && f.computers.leases.get(f.owner)?.state === 'busy');
  assert.deepEqual([created(f), f.computers.view(f.computers.leases.get(f.owner)).turn, f.computers.leases.get(f.owner).harness], [1, 'turn-1', true]);
  first.warm(); await first.close();
  assert.deepEqual([puts, f.computers.leases.get(f.owner).state], [1, 'idle']);
  // A first use while the early take is under way shares it: one request, the idle container reused.
  const next = f.turn('turn-1b'); next.warm();
  assert.equal((await next.execute('run_command', { command: 'echo shared' })).output, 'shared\n');
  assert.deepEqual([puts, created(f)], [2, 1]);
  await next.close();
  // The turn ends while the computer is still being taken (an early start the turn never used): it is given back, idle,
  // and never held by the ended turn.
  let resume; const paused = new Promise(resolve => { resume = resolve; }); let reached; const atStart = new Promise(resolve => { reached = resolve; });
  f.docker.request = async (method, path, body) => {
    if (method === 'POST' && /^\/containers\/[^/]+\/start/.test(path) && resume) { reached(); await paused; }
    return request(method, path, body);
  };
  f.setFence('b'.repeat(64));
  const second = f.turn('turn-2'); second.warm();
  await atStart; await second.close();
  resume(); resume = null;
  await until(() => f.computers.leases.get(f.owner)?.state === 'idle');
  assert.ok(!f.service.active.has('turn-2'));
  const third = f.turn('turn-3');
  assert.equal((await third.execute('run_command', { command: 'echo next' })).output, 'next\n');
  assert.equal(created(f), 2, 'the computer created for the ended turn is reused');
  await third.close();
  // A failed early take changes nothing: the first use meets the same failure and reports it.
  f.docker.failCreate = true; f.setFence('c'.repeat(64));
  const failing = f.turn('turn-4'); failing.warm();
  await assert.rejects(failing.execute('run_command', { command: 'true' }), { code: 'assistant_computer_unavailable' });
  await failing.close();
  // Without assistant computers in the deployment an early start does nothing.
  const none = new AssistantComputerService(f.store).turn({ owner: { kind: 'group', subject: 'chat-b', tenant: 't' }, turn: 'turn-5', fence: () => 'a'.repeat(64), check: () => {},
    facts: () => ({}), commands: () => true, eligible: () => {} });
  none.warm(); await none.close();
});

test('the status of assistant computers and the start-up warning for assistants on a harness (#1254)', async t => {
  const f = await fixture(t), lines = [];
  const log = line => lines.push(line);
  assert.deepEqual(await f.service.status(), { available: true });
  assert.deepEqual(await new AssistantComputerService(f.store).status(), { available: false, reason: 'manager_not_configured' });
  assert.deepEqual(await new AssistantComputerService(f.store, f.manager).status(), { available: false, reason: 'assistant_homes_missing' });
  const down = new AssistantComputerService(f.store, { call: async () => { throw new Error('connect ECONNREFUSED'); } }, f.homes);
  assert.deepEqual(await down.status(), { available: false, reason: 'manager_unavailable' });
  // Nobody enabled (no group bound, the management assistant turned off): nothing to warn about.
  await seed(f.store, "UPDATE service_roles SET enabled=0 WHERE id='management-assistant'");
  assert.equal(await down.warnIfRequired(log), null);
  // The management assistant on Pi, the default since #1255; every backend needs a computer since Native is gone (#1257).
  await seed(f.store, "UPDATE service_roles SET enabled=1 WHERE id='management-assistant'");
  assert.equal(await f.service.warnIfRequired(log), null, 'available: no warning');
  assert.match(await down.warnIfRequired(log), /the management assistant \(pi\) run on a harness that needs an assistant computer for every turn, but assistant computers are unavailable \(manager_unavailable\)/);
  // The manager without the HOME volume.
  f.docker.homesMount = '/elsewhere'; f.computers.volumeName = undefined;
  assert.deepEqual(await f.service.status(), { available: false, reason: 'assistant_homes_unavailable' });
  assert.equal(lines.length, 1);
});

test('retention removes inactive HOMEs and sealed generations; the sweep removes computers whose fence changed', async t => {
  const f = await fixture(t), day = 86400_000;
  // The first sweep after a start reconciles: no computer of an earlier control plane survives it.
  await f.service.sweep();
  const turn = f.turn('turn-1');
  await turn.execute('run_command', { command: 'echo data > ~/a.txt' }); await turn.close();
  f.service.resolve('group', () => 'a'.repeat(64));
  await f.service.sweep();
  assert.ok(f.computers.leases.has(f.owner), 'an unchanged fence keeps the computer');
  f.service.resolve('group', () => 'd'.repeat(64));
  await f.service.sweep(); await Promise.all([...f.computers.removing.values()]);
  assert.ok(!f.computers.leases.has(f.owner), 'a changed fence removes it');
  // 31 days without a turn: the HOME goes.
  await seed(f.store, 'UPDATE assistant_homes SET active_at=?', Date.now() - 31 * day);
  await seed(f.store, "INSERT INTO assistant_home_sealed VALUES(?,7,?,'scope_narrowed',10)", f.owner, Date.now() - 31 * day);
  mkdirSync(join(f.homes, f.owner, 'home-7'));
  await f.service.retain();
  assert.ok(!existsSync(join(f.homes, f.owner)));
  assert.equal(copyGet(f.store, 'SELECT count(*) n FROM assistant_homes').n, 0);
  assert.equal(copyGet(f.store, 'SELECT count(*) n FROM assistant_home_sealed').n, 0);
});

test('a full capacity queues the turn and tells the conversation once; a failed creation is an error, never a fallback', async t => {
  const f = await fixture(t);
  await f.service.saveSettings({ max_containers: 1 });
  const other = f.service.turn({ owner: { kind: 'person', subject: 'principal-1', tenant: '' }, turn: 'person-turn', fence: () => 'e'.repeat(64), check: () => {},
    facts: () => ({ repositories: ['101'] }), commands: () => true, eligible: () => {} });
  await other.execute('run_command', { command: 'true' });
  const waiting = f.turn('group-turn').execute('run_command', { command: 'echo after' });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(f.notices, ['助手电脑繁忙，正在排队（第 1 位），轮到后继续。']);
  await other.close();
  assert.equal((await waiting).output, 'after\n');
  assert.equal(f.notices.length, 1);
  // Docker refuses to create the computer: the tool says so, nothing runs elsewhere.
  f.docker.failCreate = true;
  const failing = f.service.turn({ owner: { kind: 'person', subject: 'principal-2', tenant: '' }, turn: 'failing', fence: () => 'f'.repeat(64), check: () => {},
    facts: () => ({ repositories: [] }), commands: () => true, eligible: () => {} });
  await f.service.saveSettings({ max_containers: 5 });
  await assert.rejects(failing.execute('run_command', { command: 'true' }), { code: 'assistant_computer_unavailable' });
  // Without the right to use a computer nothing is prepared.
  const refused = f.turn('refused', { eligible: () => { throw Object.assign(new Error('capability_forbidden'), { code: 'capability_forbidden' }); } });
  await assert.rejects(refused.execute('write_file', { path: '~/x', content: 'x' }), { code: 'capability_forbidden' });
});

test('a person\'s private chat and console turns share one HOME; another person or a group never sees it', async t => {
  const f = await fixture(t);
  const person = (subject, id) => f.service.turn({ owner: { kind: 'person', subject, tenant: '' }, turn: id, fence: () => 'e'.repeat(64), check: () => {},
    facts: () => ({ repositories: ['101'] }), commands: () => true, eligible: () => {} });
  const feishu = person('alice', 'feishu-turn'); await feishu.execute('write_file', { path: '~/plan.md', content: 'alice' }); await feishu.close();
  const console_ = person('alice', 'console-turn');
  assert.equal((await console_.execute('read_file', { path: '~/plan.md' })).content, 'alice'); await console_.close();
  const bob = person('bob', 'bob-turn');
  await assert.rejects(bob.execute('read_file', { path: '~/plan.md' }), { code: 'file_not_found' }); await bob.close();
  const group = f.turn('group-turn');
  await assert.rejects(group.execute('read_file', { path: '~/plan.md' }), { code: 'file_not_found' }); await group.close();
  assert.equal(new Set(copyAll(f.store, 'SELECT owner FROM assistant_homes').map(r => r.owner)).size, 3);
});

test('a HOME cleared under a running turn turns its file calls into observations, not failures of the turn', async t => {
  const f = await fixture(t), turn = f.turn('turn-1', { commands: () => false });
  await turn.execute('write_file', { path: '~/a/b.txt', content: 'x' });
  await f.service.clear(f.owner);
  await assert.rejects(turn.execute('write_file', { path: '~/a/c.txt', content: 'y' }), error => error.status === 400 && error.code === 'file_not_writable');
  await assert.rejects(turn.execute('read_file', { path: '~/a/b.txt' }), error => error.status === 400 && error.code === 'file_not_found');
  await turn.close();
  // The next turn prepares the HOME again, empty.
  const next = f.turn('turn-2', { commands: () => false });
  assert.equal((await next.execute('write_file', { path: '~/again.txt', content: 'z' })).written, true);
  await next.close();
});

test('shutdown cancels startup maintenance and waits for an already running retention pass', async t => {
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  const service=new AssistantComputerService({});service.available=()=>true;
  let sweeps=0,retentions=0,finish;
  service.sweep=async()=>{sweeps++;};
  service.retain=async()=>{retentions++;await new Promise(resolve=>{finish=resolve;});};
  service.start();t.mock.timers.tick(1000);
  assert.equal(sweeps,1);assert.equal(retentions,1);
  let closed=false;const closing=service.close().then(()=>{closed=true;});
  await Promise.resolve();assert.equal(closed,false,'storage must stay open while retention still runs');
  finish();await closing;
  t.mock.timers.tick(3600_000);assert.equal(sweeps,1);assert.equal(retentions,1);
  service.start();await service.close();t.mock.timers.tick(1000);
  assert.equal(sweeps,1);assert.equal(retentions,1,'closing before startup cancels its deferred pass');
});

import {ResultSession,resultScope} from '../../../../dist/agent/tool-results.js';
import { copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';
test('assistant command results are copied before turn release and remain readable without starting a computer',async t=>{
  const f=await fixture(t),turn=f.turn('turn-pages'),source='HEAD\n'+'中😀'.repeat(300000)+'\nTAIL\n',data=Buffer.from(source),original=f.docker.runner.bind(f.docker);let commands=0,pages=0;
  f.docker.runner=async(name,input)=>{
    if(input.type==='command'){commands++;return {ok:true,result:{exit_code:0,truncated:true,head:'HEAD',tail:'TAIL',output_file:'/runner/private'}};}
    if(input.type==='tail'){pages++;let end=Math.min(input.offset+65536,data.length);while(end<data.length&&(data[end]&0xc0)===0x80)end--;return {ok:true,result:{data:data.subarray(input.offset,end).toString('utf8'),offset:end,size:data.length}};}
    return original(name,input);
  };
  const session=new ResultSession(f.store,resultScope(f.store,{id:'turn-pages',conversation_id:'chat'}),()=> 'group-owner',()=>{});
  const result=await session.execute('run_command',{},()=>turn.execute('run_command',{command:'large result'}));
  assert.equal(result.error,undefined);assert.ok(result.file);assert.equal(result.output_file,undefined);await turn.close();
  const before=f.docker.runs.length;assert.equal((await session.read({file:result.file})).content,source.slice(0,(await session.read({file:result.file})).content.length));
  assert.equal(f.docker.runs.length,before);assert.equal(commands,1);assert.ok(pages>1);
});

test('concurrent same-owner turns share one container with isolated per-session cwd and non-blocking HOME deletion (#1491)', async t => {
  const f = await fixture(t);
  const owner = { kind: 'person', subject: 'alice', tenant: '' };
  const ownerKey = ownerId(owner);
  const makeTurn = (turnId, session, extra = {}) => f.service.turn({
    owner,
    turn: turnId,
    session,
    fence: () => 'e'.repeat(64),
    check: () => {},
    facts: () => ({ repositories: ['101'] }),
    commands: () => true,
    eligible: () => {},
    notify: text => f.notices.push(text),
    ...extra,
  });

  const t1 = makeTurn('turn-conv-1', 'management:conv-1');
  const t2 = makeTurn('turn-conv-2', 'management:conv-2');
  assert.equal(t1.defaultCwd, assistantSessionCwd('management:conv-1'));
  assert.equal(t2.defaultCwd, assistantSessionCwd('management:conv-2'));
  assert.notEqual(t1.defaultCwd, t2.defaultCwd);

  // Both turns execute concurrently on the same owner's single container without owner_busy.
  const [r1, r2] = await Promise.all([
    t1.execute('run_command', { command: 'echo from-conv-1 > note.txt && pwd' }),
    t2.execute('run_command', { command: 'echo from-conv-2 > note.txt && pwd' }),
  ]);
  assert.equal(created(f), 1, 'both concurrent sessions share a single container');
  assert.equal(f.notices.length, 0, 'no owner_busy wait notice');
  assert.equal(f.computers.leases.get(ownerKey).holders.size, 2);
  assert.ok(r1.output.includes(t1.defaultCwd.slice('/workspace'.length)));
  assert.ok(r2.output.includes(t2.defaultCwd.slice('/workspace'.length)));

  // Relative file reads/writes stay isolated in each session's own directory, while explicit /workspace and ~/ stay shared.
  assert.equal((await t1.execute('read_file', { path: 'note.txt' })).content, 'from-conv-1\n');
  assert.equal((await t2.execute('read_file', { path: 'note.txt' })).content, 'from-conv-2\n');
  assert.equal((await t1.execute('write_file', { path: '/workspace/shared.txt', content: 'shared-ok' })).written, true);
  assert.equal((await t2.execute('read_file', { path: '/workspace/shared.txt' })).content, 'shared-ok');

  // HOME writes and deletions while an rw container is busy route INSIDE the container (no host-vs-container mixed writes).
  const runsBeforeHomeOps = f.docker.runs.length;
  await t1.execute('write_file', { path: '~/memory/tmp.md', content: 'from-t1' });
  const t3 = makeTurn('turn-conv-3', 'management:conv-3');
  await t3.execute('write_file', { path: '~/memory/t3.md', content: 'from-t3' });
  assert.equal((await t3.execute('delete_file', { path: '~/memory/tmp.md' })).deleted, true);
  const homeRunnerOps = f.docker.runs.slice(runsBeforeHomeOps).map(r => [r.type, r.path]);
  assert.ok(homeRunnerOps.some(([type, p]) => type === 'assistant_write' && p === '/home/assistant/memory/tmp.md'), JSON.stringify(homeRunnerOps));
  assert.ok(homeRunnerOps.some(([type, p]) => type === 'assistant_write' && p === '/home/assistant/memory/t3.md'), JSON.stringify(homeRunnerOps));
  assert.ok(homeRunnerOps.some(([type, p]) => type === 'assistant_delete' && p === '/home/assistant/memory/tmp.md'), JSON.stringify(homeRunnerOps));
  // A non-command turn mutating HOME while another active rw container runs fails closed with assistant_computer_busy.
  const nonCmdTurn = makeTurn('turn-no-cmd', 'management:no-cmd', { commands: () => false });
  await assert.rejects(nonCmdTurn.execute('write_file', { path: '~/memory/blocked.md', content: 'x' }), { code: 'assistant_computer_busy' });
  await assert.rejects(nonCmdTurn.execute('delete_file', { path: '~/memory/t3.md' }), { code: 'assistant_computer_busy' });
  await nonCmdTurn.close();
  await t3.close();

  // Closing t1 keeps t2 alive and container busy; closing t2 transitions container to idle.
  await t1.close();
  assert.equal(f.computers.leases.get(ownerKey).state, 'busy');
  assert.equal((await t2.execute('read_file', { path: 'note.txt' })).content, 'from-conv-2\n');
  await t2.close();
  assert.equal(f.computers.leases.get(ownerKey).state, 'idle');

  // Exclusive turns (e.g. memory consolidation) queue cleanly with owner_exclusive while an interactive turn runs,
  // and execute HOME memory operations inside the container once acquired.
  const activeInteractive = makeTurn('turn-active', 'management:active');
  await activeInteractive.execute('run_command', { command: 'true' });
  const exclusiveNotices = [];
  const exclusiveTurn = makeTurn('turn-consolidation', undefined, {
    exclusive: true,
    commands: () => false,
    notify: text => exclusiveNotices.push(text),
  });
  const waitingExclusive = exclusiveTurn.sessionWorkspace({ id: 'consolidation:1', conversation_id: 'consolidation:1', attempt: 1 }, 'a'.repeat(48), new Redactor([]), () => {});
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(exclusiveNotices, ['助手电脑正在执行记忆整理等独占任务，等当前任务结束后继续。']);
  await activeInteractive.close();
  const ws = await waitingExclusive;
  const runsBeforeConsWrite = f.docker.runs.length;
  const wrote = await exclusiveTurn.writeHomeMemoryText('~/memory/consolidated.md', '# Consolidated\n');
  assert.equal(wrote.path, '~/memory/consolidated.md');
  assert.equal((await exclusiveTurn.readHomeFile('memory/consolidated.md', 4096)).data.toString('utf8'), '# Consolidated\n');
  assert.equal((await exclusiveTurn.listHomeFiles('memory', true)).entries.some(e => e.path === 'consolidated.md'), true);
  assert.equal((await exclusiveTurn.deleteHomeFile('memory/consolidated.md')).deleted, true);
  const consOps = f.docker.runs.slice(runsBeforeConsWrite).map(r => r.type);
  assert.ok(consOps.includes('assistant_write') && consOps.includes('assistant_read') && consOps.includes('assistant_list') && consOps.includes('assistant_delete'), JSON.stringify(consOps));
  await ws.release(false);
  await exclusiveTurn.close();

  // Incompatible home_mode (ro after over-limit flip while rw holder runs) queues with owner_incompatible without killing the live turn.
  const liveRw = makeTurn('turn-rw-live', 'management:rw-live');
  await liveRw.execute('run_command', { command: 'true' });
  await seed(f.store, 'UPDATE assistant_homes SET over_limit=1 WHERE owner=?', ownerKey);
  const incompatNotices = [];
  const waitingRo = makeTurn('turn-ro-waiter', 'management:ro-waiter', { notify: text => incompatNotices.push(text) });
  const roRun = waitingRo.execute('run_command', { command: 'echo ro-ready' });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(incompatNotices, ['助手电脑配置或挂载状态正在变更，等当前会话结束后继续。']);
  // Live rw holder is completely undisturbed while ro waiter is queued.
  assert.equal((await liveRw.execute('run_command', { command: 'echo still-alive' })).output, 'still-alive\n');
  await liveRw.close();
  assert.equal((await roRun).output, 'ro-ready\n');
  await waitingRo.close();
});

test('runner assistant_write replaces files atomically on offset 0, supports multi-chunk append, and rejects symlinks (#1491)', async t => {
  const { assistantFile } = await import('../../../../runner/assistant-files.mjs');
  const root = mkdtempSync(join(tmpdir(), 'assistant-atomic-write-'));
  const ws = join(root, 'workspace'), tmp = join(root, 'tmp'), home = join(root, 'home');
  mkdirSync(ws); mkdirSync(tmp); mkdirSync(home);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const opts = { workspaceRoot: ws, tmpRoot: tmp, homeRoot: home, volume: () => ({ full: false }) };

  // Single-chunk atomic write + overwrite leaves no stray .write-* temp files.
  const first = await assistantFile({ type: 'assistant_write', path: join(home, 'memory', 'note.md'), base64: Buffer.from('v1').toString('base64'), offset: 0 }, opts);
  assert.deepEqual(first, { written: true, size: 2 });
  const second = await assistantFile({ type: 'assistant_write', path: join(home, 'memory', 'note.md'), base64: Buffer.from('v2-longer').toString('base64'), offset: 0 }, opts);
  assert.deepEqual(second, { written: true, size: 9 });
  assert.equal(readFileSync(join(home, 'memory', 'note.md'), 'utf8'), 'v2-longer');
  const listed = await assistantFile({ type: 'assistant_list', path: join(home, 'memory'), recursive: false }, opts);
  assert.deepEqual(listed.entries.map(e => e.path), ['note.md']);

  // Multi-chunk write (offset 0 atomic + offset > 0 append) preserves full content.
  await assistantFile({ type: 'assistant_write', path: join(home, 'memory', 'chunked.md'), base64: Buffer.from('part1-').toString('base64'), offset: 0 }, opts);
  await assistantFile({ type: 'assistant_write', path: join(home, 'memory', 'chunked.md'), base64: Buffer.from('part2').toString('base64'), offset: 6 }, opts);
  assert.equal(readFileSync(join(home, 'memory', 'chunked.md'), 'utf8'), 'part1-part2');

  // Symlink target is rejected fail-closed without touching link target.
  const secret = join(root, 'outside.txt');
  writeFileSync(secret, 'untouched');
  symlinkSync(secret, join(home, 'memory', 'sym.md'));
  await assert.rejects(
    assistantFile({ type: 'assistant_write', path: join(home, 'memory', 'sym.md'), base64: Buffer.from('evil').toString('base64'), offset: 0 }, opts),
    /regular_file_required/,
  );
  assert.equal(readFileSync(secret, 'utf8'), 'untouched');
});

test('model-visible assistant tool and prompt descriptions document per-session working directory under /workspace (#1491)', () => {
  const byName = new Map(assistantComputerTools.map(tool => [tool.function.name, tool.function]));
  const readPathDesc = byName.get('read_file').parameters.properties.path.description;
  const runCmdDesc = byName.get('run_command').description;
  const instructions = computerInstructions('is private to you');
  const checkoutDesc = checkoutRepositoryTool.function.description;
  const viewImgTool = mediaTools.find(t => t.function.name === 'view_workspace_image').function;

  for (const [label, text] of [
    ['read_file.path', readPathDesc],
    ['run_command', runCmdDesc],
    ['computerInstructions', instructions],
    ['assistantCommentMediaSchema', assistantCommentMediaSchema.description],
    ['checkout_repository', checkoutDesc],
    ['view_workspace_image', viewImgTool.description],
    ['view_workspace_image.path', viewImgTool.parameters.properties.path.description],
  ]) {
    assert.ok(!/working directory \/workspace(?=[),.;\s]|$)/.test(text), `${label} must not hardcode "working directory /workspace": ${text}`);
    assert.ok(!/\/workspace-relative/.test(text), `${label} must not say "/workspace-relative": ${text}`);
    assert.match(text, /session (?:working )?directory under \/workspace/i, `${label} must describe the session working directory under /workspace`);
  }
  assert.match(readPathDesc, /\/workspace\/sessions\/<hash>/);
  assert.match(runCmdDesc, /\/workspace\/sessions\/<hash>/);
  assert.match(instructions, /\/workspace\/sessions\/<hash>/);
});

test('runner executor isolates command cwd safely and scoped reap kills only the departing workspace processes (#1491)', t => {
  const wsDir = mkdtempSync(join(tmpdir(), 'runner-multi-session-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'runner-outside-'));
  t.after(() => {
    rmSync(wsDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });
  mkdirSync(join(wsDir, 'sessions'), { recursive: true });
  symlinkSync(outsideDir, join(wsDir, 'sessions', 'escape'));

  const script = `
    import assert from 'node:assert/strict';
    import { executeRunnerRequest } from './runner/executor.mjs';
    const wsA = 'a'.repeat(48), wsB = 'b'.repeat(48);
    const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const waitDead = async pid => { for (let i = 0; i < 40 && alive(pid); i++) await new Promise(r => setTimeout(r, 50)); };

    // 1. Safe session cwd creation & BOT_WORKSPACE_ID tagging
    const resA = await executeRunnerRequest({
      type: 'command',
      operation_id: '1'.repeat(48),
      workspace_id: wsA,
      cwd: '/workspace/sessions/sess-a',
      command: 'pwd && printf "%s" "$BOT_WORKSPACE_ID"',
      timeout_ms: 10_000,
    });
    assert.equal(resA.ok, true, JSON.stringify(resA));
    assert.match(resA.result.output, /\\/sessions\\/sess-a\\n/);
    assert.ok(resA.result.output.endsWith(wsA));

    // 2. Symlink escape in cwd is refused fail-closed
    const bad = await executeRunnerRequest({
      type: 'command',
      operation_id: '2'.repeat(48),
      workspace_id: wsA,
      cwd: '/workspace/sessions/escape',
      command: 'pwd',
      timeout_ms: 10_000,
    });
    assert.equal(bad.ok, false);
    assert.match(bad.detail || '', /invalid_path/);

    // 3. Background processes of wsA and wsB run concurrently; scoped reap(wsA) kills ONLY wsA and preserves wsB
    const bgA = await executeRunnerRequest({
      type: 'command',
      operation_id: '3'.repeat(48),
      workspace_id: wsA,
      cwd: '/workspace/sessions/sess-a',
      command: 'sleep 60 </dev/null >/dev/null 2>&1 & echo $!',
      timeout_ms: 10_000,
      keep_background: true,
    });
    const bgB = await executeRunnerRequest({
      type: 'command',
      operation_id: '4'.repeat(48),
      workspace_id: wsB,
      cwd: '/workspace/sessions/sess-b',
      command: 'sleep 60 </dev/null >/dev/null 2>&1 & echo $!',
      timeout_ms: 10_000,
      keep_background: true,
    });
    const pidA = Number(bgA.result.output.trim());
    const pidB = Number(bgB.result.output.trim());
    try {
      assert.ok(pidA > 1 && alive(pidA), 'wsA background process should be alive');
      assert.ok(pidB > 1 && alive(pidB), 'wsB background process should be alive');

      const reapedA = await executeRunnerRequest({ type: 'reap', operation_id: '5'.repeat(48), workspace_id: wsA });
      assert.equal(reapedA.ok, true, JSON.stringify(reapedA));
      await waitDead(pidA);
      assert.equal(alive(pidA), false, 'wsA background process must be terminated by scoped reap(wsA)');
      assert.equal(alive(pidB), true, 'wsB background process must survive scoped reap(wsA)');
    } finally {
      await executeRunnerRequest({ type: 'reap', operation_id: '6'.repeat(48), workspace_id: wsB }).catch(() => {});
      await waitDead(pidB);
      assert.equal(alive(pidB), false, 'wsB background process must be terminated by scoped reap(wsB)');
    }
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { PATH: process.env.PATH, HOME: wsDir, BOT_LOCAL_EXECUTION: 'true', BOT_LOCAL_WORKSPACE: wsDir },
    encoding: 'utf8',
    timeout: 30_000,
  });
});

test('sessionWorkspace turns disk_full refusals on acquire and execute into TaskError(assistant_computer_disk_full) while execute() keeps returning model tool observations', async t => {
  const f = await fixture(t);
  const originalCall = f.manager.call.bind(f.manager);

  // 1. disk_full during container acquisition: sessionWorkspace rejects with TaskError + Chinese detail,
  //    while model tool execute() still catches Refusal and returns a structured observation.
  let failAcquire = true;
  let releaseAcquireGate = null;
  let acquireGate = null;
  f.manager.call = async (method, path, ...rest) => {
    if (failAcquire && method === 'PUT' && path.startsWith('/v1/assistant-computers/')) {
      if (acquireGate) await acquireGate;
      throw new HttpError(507, 'disk_full');
    }
    return originalCall(method, path, ...rest);
  };

  const runtimeTurn = f.turn('disk-full-acquire');
  await assert.rejects(
    runtimeTurn.sessionWorkspace({ id: 'msg-disk-1', conversation_id: 'conv-1', attempt: 1 }, 'a'.repeat(48), new Redactor([]), () => {}),
    error => error instanceof TaskError
      && error.code === 'assistant_computer_disk_full'
      && error.state === 'failed'
      && /宿主机数据盘剩余空间低于安全预留/.test(error.detail || ''),
  );
  await runtimeTurn.close();

  const toolTurn = f.turn('disk-full-tool');
  const toolResult = await toolTurn.execute('run_command', { command: 'true' });
  assert.equal(toolResult.error, 'assistant_computer_disk_full');
  assert.match(toolResult.detail, /宿主机数据盘剩余空间低于安全预留/);
  await toolTurn.close();

  // Sharing an in-flight warm() acquisition preserves both semantics simultaneously:
  // execute() receives tool observation while sessionWorkspace() receives TaskError.
  acquireGate = new Promise(resolve => { releaseAcquireGate = resolve; });
  const sharedToolTurn = f.turn('disk-full-warm-tool');
  sharedToolTurn.warm();
  const pendingTool = sharedToolTurn.execute('run_command', { command: 'true' });
  const sharedRuntimeTurn = f.turn('disk-full-warm-runtime');
  sharedRuntimeTurn.warm();
  const pendingWorkspace = sharedRuntimeTurn.sessionWorkspace({ id: 'msg-disk-2', conversation_id: 'conv-1', attempt: 1 }, 'b'.repeat(48), new Redactor([]), () => {});
  releaseAcquireGate();
  acquireGate = null;
  const sharedToolResult = await pendingTool;
  assert.equal(sharedToolResult.error, 'assistant_computer_disk_full');
  await assert.rejects(
    pendingWorkspace,
    error => error instanceof TaskError && error.code === 'assistant_computer_disk_full' && /宿主机数据盘剩余空间低于安全预留/.test(error.detail || ''),
  );
  await sharedToolTurn.close();
  await sharedRuntimeTurn.close();

  // 2. disk_full during workspace_init or later deliver() inside sessionWorkspace() also throws TaskError(assistant_computer_disk_full)
  //    instead of being swallowed as execution_interrupted or runner_operation_failed.
  failAcquire = false;
  let failExecuteMode = 'http';
  f.manager.call = async (method, path, body, ...rest) => {
    if (method === 'POST' && path.endsWith('/execute')) {
      if (failExecuteMode === 'http') throw new HttpError(507, 'disk_full');
      if (failExecuteMode === 'deliver' && body?.request?.type === 'workspace_harness_poll') throw new HttpError(507, 'disk_full');
      if (failExecuteMode === 'runner_body' && body?.request?.type === 'workspace_harness_poll') return { ok: false, error: 'disk_full', detail: '0 MiB free' };
    }
    return originalCall(method, path, body, ...rest);
  };

  const initDiskFullTurn = f.turn('disk-full-init');
  await assert.rejects(
    initDiskFullTurn.sessionWorkspace({ id: 'msg-disk-3', conversation_id: 'conv-1', attempt: 1 }, 'c'.repeat(48), new Redactor([]), () => {}),
    error => error instanceof TaskError && error.code === 'assistant_computer_disk_full' && /宿主机数据盘剩余空间低于安全预留/.test(error.detail || ''),
  );
  await initDiskFullTurn.close();

  failExecuteMode = 'deliver';
  const deliverDiskFullTurn = f.turn('disk-full-deliver');
  const space = await deliverDiskFullTurn.sessionWorkspace({ id: 'msg-disk-4', conversation_id: 'conv-1', attempt: 1 }, 'd'.repeat(48), new Redactor([]), () => {});
  await assert.rejects(
    space.deliver({ type: 'workspace_harness_poll' }),
    error => error instanceof TaskError && error.code === 'assistant_computer_disk_full' && /宿主机数据盘剩余空间低于安全预留/.test(error.detail || ''),
  );
  failExecuteMode = 'runner_body';
  await assert.rejects(
    space.deliver({ type: 'workspace_harness_poll' }),
    error => error instanceof TaskError && error.code === 'assistant_computer_disk_full' && /0 MiB free/.test(error.detail || ''),
  );
  await deliverDiskFullTurn.close();
});
