import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { storageScan } from '../../../../runner/storage-scan.mjs';
import { openStore, pgStatements, seed } from '../../../fixtures/store.mjs';
import { StorageReport, directoryBytes } from '../../../../dist/app/storage.js';
import { workspaceClasses, taskUsageBytes } from '../../../../dist/projects/workspace-cleanup.js';
import { managerFixture } from '../../../fixtures/project-manager-fixture.mjs';

// #671: the storage page shows every kind of storage: the computers' volumes from a background scan, Docker's images and
// build cache, the control plane's directories, "other", what can be reclaimed and what the last cleanups freed.
const GiB = 1024 ** 3, id = () => randomBytes(24).toString('hex');
const tree = (t, files) => {
  const root = mkdtempSync(join(tmpdir(), 'storage-scan-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, bytes] of Object.entries(files)) { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), randomBytes(bytes)); }
  return root;
};

test('a computer scan splits the work volume into task workspaces, journal, git store, HOME and other files', async t => {
  const a = id(), b = id(), root = tree(t, { [`tasks/${a}/repo/big`]: 400_000, [`tasks/${b}/f`]: 100_000, '.runner-journal/x.json': 10_000, 'git/repo.git/pack': 50_000,
    'home/.cache/pip/w': 200_000, 'home/.npm/n': 30_000, 'tmp/t': 20_000, 'stray/s': 60_000, 'loose-file': 70_000,
    // The project notes are another volume mounted in; their history directory is not readable by the computer's user.
    'project-notes/notes.md': 90_000, 'project-notes/.write-history/x': 10, [`tasks/${b}/project-notes/kept`]: 30_000 });
  chmodSync(join(root, 'project-notes/.write-history'), 0o000);
  const scan = await storageScan(root);
  chmodSync(join(root, 'project-notes/.write-history'), 0o700);
  assert.equal(scan.complete, true, 'the notes mount is left out, so its unreadable history does not mark the scan incomplete'); assert.equal(scan.task_count, 2);
  assert.ok(!scan.other_entries.some(entry => entry.name === 'project-notes')); assert.ok(scan.tasks.find(entry => entry.name === b).bytes >= 130_000, 'a directory of that name inside a task still counts');
  assert.deepEqual(scan.tasks.map(entry => entry.name), [a, b], 'largest first');
  assert.ok(scan.tasks[0].bytes >= 400_000 && scan.tasks_bytes >= 500_000);
  assert.ok(scan.journal_bytes >= 10_000 && scan.store_bytes >= 50_000 && scan.tmp_bytes >= 20_000);
  assert.deepEqual(scan.home_entries.map(entry => entry.name), ['.cache', '.npm']); assert.ok(scan.home_bytes >= 230_000);
  assert.deepEqual(scan.other_entries.map(entry => entry.name), ['stray']);
  assert.ok(scan.other_bytes >= 130_000, 'the stray directory and the loose file');
  const parts = scan.tasks_bytes + scan.journal_bytes + scan.store_bytes + scan.home_bytes + scan.tmp_bytes + scan.other_bytes;
  assert.equal(parts, scan.total_bytes, 'the groups add up to the volume');
  assert.ok(scan.disk.total_bytes > 0);
  // The runner answers it as a repeatable call that is never journaled.
  const request = Buffer.from(JSON.stringify({ operation_id: id(), type: 'storage_scan' })).toString('base64url');
  const answer = await new Promise((resolve, reject) => execFile(process.execPath, ['runner/runner.mjs', request], { env: { ...process.env, BOT_LOCAL_EXECUTION: 'true', BOT_LOCAL_WORKSPACE: root } },
    (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout))));
  assert.equal(answer.ok, true); assert.equal(answer.result.task_count, 2);
  assert.equal((await directoryBytes(join(root, 'missing'))), 0); assert.ok(await directoryBytes(join(root, 'git')) >= 50_000);
});

test('the manager scans one running computer at a time once per day in the configured window (preferring idle over busy) and reads Docker usage on the same daily schedule', async t => {
  const f = await managerFixture(t);
  for (const repo of ['101', '102']) await f.projects.register(repo);
  const scans = []; let gate = null;
  f.docker.runner = async (container, input) => {
    if (input.type !== 'storage_scan') return { ok: true, result: { ready: true } };
    scans.push(container); await gate?.promise;
    return { ok: true, result: { scanned_at: new Date().toISOString(), complete: true, total_bytes: 1000, tasks: [{ name: 'a'.repeat(48), bytes: 600 }], tasks_bytes: 600 } };
  };
  const day1Daytime = Date.parse('2026-12-07T15:00:00+08:00');
  // Newly registered computers scan at once for a baseline, one at a time. A check while a scan runs starts none;
  // scanStorage() returns the scan it started, to be awaited.
  gate = Promise.withResolvers(); const first = f.projects.scanStorage(day1Daytime);
  assert.equal(f.projects.scanStorage(day1Daytime), undefined, 'one scan at a time');
  gate.resolve(); gate = null; await first; assert.equal(scans.length, 1);
  await f.projects.scanStorage(day1Daytime);
  assert.equal(scans.length, 2); assert.match(scans[0], /-101-g1$/); assert.match(scans[1], /-102-g1$/);
  // Outside the daily 04:00 Asia/Shanghai trigger window, no periodic rescan fires.
  await f.projects.scanStorage(Date.parse('2026-12-07T22:00:00+08:00'));
  await f.projects.scanStorage(Date.parse('2026-12-08T03:59:00+08:00'));
  assert.equal(scans.length, 2, 'neither computer rescans before the next 04:00 Asia/Shanghai slot');
  // At 04:00 Asia/Shanghai on Day 2, an idle computer scans first while a busy computer defers for one cycle.
  await f.db.sql`UPDATE projects SET state = 'busy' WHERE repository_id = '101'`;
  const day2At0400 = Date.parse('2026-12-08T04:00:00+08:00');
  await f.projects.scanStorage(day2At0400);
  assert.equal(scans.length, 3); assert.match(scans.at(-1), /-102-g1$/, 'idle computer scans in the daily window');
  await f.projects.scanStorage(Date.parse('2026-12-08T04:15:00+08:00'));
  assert.equal(scans.length, 3, 'busy computer defers periodic rescan when it did not miss the prior cycle');
  // Daytime on Day 2 still does not trigger rescans.
  await f.projects.scanStorage(Date.parse('2026-12-08T15:00:00+08:00'));
  assert.equal(scans.length, 3, 'no daytime rescan');
  // On Day 3 at 04:00 Asia/Shanghai, 102 scans first (ready), then 101 scans even while busy because it missed Day 2's slot.
  const day3At0400 = Date.parse('2026-12-09T04:00:00+08:00');
  await f.projects.scanStorage(day3At0400);
  assert.equal(scans.length, 4); assert.match(scans.at(-1), /-102-g1$/);
  await f.projects.scanStorage(day3At0400 + 60_000);
  assert.equal(scans.length, 5); assert.match(scans.at(-1), /-101-g1$/, 'busy computer scans inside the daily window once it missed a prior cycle');
  await f.db.sql`UPDATE projects SET state = 'ready' WHERE repository_id = '101'`;
  // A reset computer (new generation) is due at once even outside the daily window.
  await f.db.sql`UPDATE projects SET generation = 2 WHERE repository_id = '102'`;
  await f.db.sql`INSERT INTO resources VALUES ('102', 2, 'approved')`;
  f.docker.containers.set(f.projects.names('102', 2).container, { Config: { Labels: f.projects.labels('102', 2, 'container') }, State: { Running: true } });
  await f.projects.scanStorage(Date.parse('2026-12-09T14:00:00+08:00')); assert.match(scans.at(-1), /-102-g2$/);
  // A failed scan is kept with its error and waits for the next daily slot.
  f.docker.runner = async () => ({ ok: false, error: 'storage_scan_failed' });
  t.mock.method(console, 'error', () => {});
  const day4At0400 = Date.parse('2026-12-10T04:00:00+08:00');
  await f.projects.scanStorage(day4At0400);
  const report = await f.projects.storage(), row = report.computers.find(entry => entry.repository_id === '101');
  assert.equal(row.result.error, 'storage_scan_failed');
  assert.equal(report.computers.find(entry => entry.repository_id === '102').result.total_bytes, 1000);
  // Docker: images, container writable layers, the build cache and (since #968) the volumes outside what is already
  // counted, with what no container uses.
  f.docker.df = { LayersSize: 9 * GiB,
    Images: [{ Size: 5 * GiB, SharedSize: GiB, Containers: 2 }, { Size: 3 * GiB, SharedSize: GiB, Containers: 0 }, { Size: GiB, SharedSize: 0, Containers: 0 }],
    Containers: [{ SizeRw: 0.5 * GiB }, { SizeRw: 0.5 * GiB }],
    BuildCache: [{ Size: 2 * GiB, InUse: false, Shared: false }, { Size: GiB, InUse: true, Shared: false }] };
  await f.projects.readDockerUsage(day1Daytime);
  await f.projects.readDockerUsage(Date.parse('2026-12-07T22:00:00+08:00'));
  await f.projects.readDockerUsage(Date.parse('2026-12-08T03:59:00+08:00'));
  assert.equal(f.docker.calls.filter(call => call.startsWith('GET /system/df')).length, 3, 'read once per day at 04:00 Asia/Shanghai');
  const docker = (await f.projects.storage()).docker;
  assert.deepEqual(docker.images, { count: 3, bytes: 9 * GiB, unused_count: 2, reclaimable_bytes: 3 * GiB });
  assert.deepEqual(docker.containers, { count: 2, bytes: GiB });
  assert.deepEqual(docker.volumes, { count: 0, bytes: 0 });
  assert.equal(docker.assistant_homes, null);
  assert.deepEqual(docker.build_cache, { count: 2, bytes: 3 * GiB, reclaimable_bytes: 2 * GiB });
});

async function storeFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'storage-everything-')), store = await openStore(join(directory, 'control.sqlite'), Buffer.alloc(32, 6));
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01')");
  for (const repo of ['101', '102']) { await seed(store, 'INSERT INTO repositories VALUES(?,?,?,?)', repo, 'fixture/project-' + repo, '10', 'a'); await seed(store, 'INSERT INTO policies(repository_id) VALUES(?)', repo); }
  return { store, directory };
}
// A task using a workspace, in a given state.
async function owned(store, repo, workspace, task, status, kind = 'review.issue', number = 1) {
  await seed(store, 'INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,workspace_id) VALUES(?,?,?,?,?,?,?)', task, repo, kind, status, 'fixture', number, workspace);
  await seed(store, "INSERT INTO task_workspaces(repository_id,workspace_id,task_id,task_kind,object_number,kind,created_at) VALUES(?,?,?,?,?,'task',?)", repo, workspace, task, kind, number, new Date().toISOString());
}

test('task workspaces are counted as running, kept for an open pull request or waiting for removal', async t => {
  const { store } = await storeFixture(t), [running, pr, done, failed, unowned] = [id(), id(), id(), id(), id()];
  await owned(store, '101', running, 't-running', 'running');
  await owned(store, '101', pr, 't-pr', 'pr_opened', 'development.pr', 7);
  await owned(store, '101', done, 't-done', 'succeeded', 'review.issue', 2);
  await owned(store, '101', failed, 't-failed', 'failed', 'review.issue', 3);
  const classes = await workspaceClasses(store, '101', [[running, 10], [pr, 20], [done, 30], [failed, 40], [unowned, 50]].map(([name, bytes]) => ({ name, bytes })));
  assert.deepEqual(classes, { active: { count: 1, bytes: 10 }, pull_request: { count: 1, bytes: 20 }, expiring: { count: 3, bytes: 120 } });
});

test('the view lists each computer, the data filesystem, what can be reclaimed and what cleanups freed; page loads read no new tables', async t => {
  const { store } = await storeFixture(t), [running, done] = [id(), id()];
  await owned(store, '101', running, 't-running', 'running'); await owned(store, '101', done, 't-done', 'succeeded', 'review.issue', 2);
  await store.pg.sql`INSERT INTO trajectory_usage VALUES('101','files',3,4000)`;
  await store.settings.set('workspace_cleanup', { 101: { at: '2026-11-14T01:00:00Z', removed: 4, bytes: 4000, skipped: 0 }, 102: { at: '2026-11-14T02:00:00Z', removed: 1, bytes: 1000, skipped: 0 } });
  t.mock.method(store.disk, 'check', () => ({ free_bytes: 400 * GiB, total_bytes: 1000 * GiB, used_bytes: 600 * GiB, reserve_bytes: 50 * GiB, floor_bytes: GiB, low: false, full: false }));
  let calls = 0;
  const manager = { async call(method, path) {
    calls++; assert.equal(`${method} ${path}`, 'GET /v1/storage');
    return { usage: [{ repository_id: '101', kind: 'files', count: 1, bytes: 2 * GiB }],
      database: { bytes: 10 * GiB }, disk: null, expiry: { window_days: 2, last_pass: { finished_at: '2026-11-14T03:00:00Z', files: 9, bytes: 90 * GiB } },
      docker: { images: { count: 3, bytes: 9 * GiB, unused_count: 2, reclaimable_bytes: 3 * GiB }, containers: { count: 2, bytes: GiB }, build_cache: { count: 2, bytes: 3 * GiB, reclaimable_bytes: 2 * GiB },
        volumes: { count: 2, bytes: 7 * GiB }, assistant_homes: { bytes: 3 * GiB } },
      computers: [{ repository_id: '101', generation: 1, scanned_at: '2026-11-14T00:00:00Z', result: { complete: true, total_bytes: 100 * GiB, tasks_bytes: 70 * GiB, journal_bytes: GiB, store_bytes: 4 * GiB,
        home_bytes: 20 * GiB, home_entries: [{ name: '.cache', bytes: 15 * GiB }], tmp_bytes: 0, other_bytes: 5 * GiB, tasks: [{ name: running, bytes: 30 * GiB }, { name: done, bytes: 40 * GiB }] } }] };
  } };
  const report = new StorageReport(store, manager, { git_cache: join(tmpdir(), 'missing-' + id()) });
  await report.refresh();
  const admin = { id: 'admin', role: 'super_admin', repositories: [] }, view = await report.view(admin), project = view.projects.find(row => row.repository_id === '101');
  assert.deepEqual(project.computer.workspaces, { active: { count: 1, bytes: 30 * GiB }, pull_request: { count: 0, bytes: 0 }, expiring: { count: 1, bytes: 40 * GiB } });
  assert.equal(project.computer.tasks, undefined, 'the per-directory list stays in the snapshot');
  assert.equal(taskUsageBytes(store, '101'), 40 * GiB, 'the most one task took on the computer sets its task-start floor');
  assert.equal(project.computer.home_entries[0].name, '.cache'); assert.equal(project.computer.cleanup.bytes, 4000);
  assert.equal(view.projects.find(row => row.repository_id === '102').computer, null);
  assert.equal(view.host.known.computers, 100 * GiB); assert.equal(view.host.known.docker_images, 9 * GiB); assert.equal(view.host.known.manager_database, 10 * GiB);
  assert.equal(view.host.known.docker_containers, GiB);
  // #968: only the volume bytes outside the rows above, and the assistant HOME named on its own.
  assert.equal(view.host.known.docker_volumes, 7 * GiB); assert.equal(view.host.known.assistant_homes, 3 * GiB);
  assert.equal(view.host.known.git_cache, 0); assert.equal(view.host.known.channel_resources, 0); assert.equal(view.host.known.channel_cards, 0); assert.equal(view.host.used_bytes, 600 * GiB);
  // Sealed Feishu attachments under channel-resources/ and card specs under channel-cards/ are accounted in host.known and overview.amounts.other.
  const sampleResourceDir = join(store.channelResourcesDir, 'ab');
  mkdirSync(sampleResourceDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(sampleResourceDir, 'ab'.repeat(24) + '.enc'), randomBytes(8192));
  const sampleCardDir = join(store.channelCardsDir, 'cd');
  mkdirSync(sampleCardDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(sampleCardDir, 'cd'.repeat(24) + '.enc'), randomBytes(4096));
  report.directories.at = 0;
  await report.refresh();
  const afterResources = await report.view(admin);
  assert.ok(afterResources.host.known.channel_resources >= 8192, 'channel-resources directory bytes are measured');
  assert.ok(afterResources.host.known.channel_cards >= 4096, 'channel-cards directory bytes are measured');
  assert.ok(afterResources.overview.amounts.other >= afterResources.host.known.channel_resources + afterResources.host.known.channel_cards, 'overview.other includes channel-resources and channel-cards');
  assert.equal(view.host.other_bytes, null); assert.equal(view.overview.machine, null); assert.deepEqual(view.host.unmeasured, []);
  const reclaim = Object.fromEntries(view.reclaimable.map(item => [item.key, item]));
  assert.equal(reclaim.manager_free_pages, undefined, 'PostgreSQL returns the manager database space itself'); assert.deepEqual([reclaim.expiring_workspaces.bytes, reclaim.expiring_workspaces.count], [40 * GiB, 1]);
  assert.equal(reclaim.docker_build_cache.bytes, 2 * GiB); assert.equal(reclaim.docker_unused_images.bytes, 3 * GiB);
  const freed = Object.fromEntries(view.freed.map(item => [item.key, item]));
  assert.deepEqual([freed.manager_expiry.count, freed.manager_expiry.bytes], [9, 90 * GiB]);
  assert.deepEqual([freed.workspace_cleanup.at, freed.workspace_cleanup.count, freed.workspace_cleanup.bytes], ['2026-11-14T02:00:00Z', 5, 5000]);
  // A project administrator sees the computer of their project, nothing of the host.
  const own = await report.view({ id: 'p', role: 'project_admin', repositories: ['101'] });
  assert.equal(own.projects[0].computer.total_bytes, 100 * GiB); assert.equal(own.host, undefined); assert.equal(own.reclaimable, undefined);
  // Page loads read counters and the snapshot: no classification, scan or manager call.
  const before = calls;
  const { seen } = await pgStatements(store, async () => {
    for (let i = 0; i < 3; i++) await report.api(admin, 'GET', '/api/storage');
  });
  assert.equal(calls, before);
  assert.equal(seen.length, 3);
  for (const sql of seen) assert.match(sql, /FROM trajectory_usage\b/, sql);
  // The classification runs again only for a new scan.
  const { seen: refreshed } = await pgStatements(store, () => report.refresh());
  assert.ok(refreshed.every(sql => !/FROM task_workspaces/.test(sql)));

});

test('items not measured yet are null and named, not a measured zero', async t => {
  const { store } = await storeFixture(t);
  t.mock.method(store.disk, 'check', () => ({ free_bytes: 400 * GiB, total_bytes: 1000 * GiB, used_bytes: 600 * GiB, reserve_bytes: 50 * GiB, floor_bytes: GiB, low: false, full: false }));
  // The manager does not answer, and the git cache could not be measured.
  const report = new StorageReport(store, { call: async () => { throw new Error('manager_unavailable'); } }, { git_cache: join(tmpdir(), 'missing-' + id()) });
  await report.refresh();
  report.directories.values.git_cache.bytes = null;
  const view = await report.view({ id: 'admin', role: 'super_admin', repositories: [] });
  for (const key of ['manager_database', 'manager_trajectories', 'computers', 'docker_images', 'docker_containers', 'docker_build_cache', 'docker_volumes', 'assistant_homes', 'git_cache']) assert.equal(view.host.known[key], null, key);
  assert.deepEqual(view.host.unmeasured.sort(), ['assistant_homes', 'computers', 'docker_build_cache', 'docker_containers', 'docker_images', 'docker_volumes', 'git_cache', 'manager_database', 'manager_trajectories']);
  assert.equal(view.host.other_bytes, null, 'data disk and Docker numbers have different scopes');
  const reclaim = Object.fromEntries(view.reclaimable.map(item => [item.key, item]));
  assert.equal(reclaim.docker_build_cache.bytes, null); assert.equal(reclaim.docker_unused_images.count, null);
});

test('a removed workspace invalidates both the stored reading and an overlapping volume scan', async t => {
  const f = await managerFixture(t);
  await f.projects.register('101');
  await f.db.sql`INSERT INTO computer_storage VALUES ('101', 1, '2000-01-01T00:00:00Z', ${JSON.stringify({ total_bytes: 9000 })}::text::jsonb)`;
  const started = Promise.withResolvers(), pending = Promise.withResolvers(), workspace = id();
  f.docker.runner = async (_, input) => {
    if (input.type === 'storage_scan') { started.resolve(); await pending.promise; return { ok: true, result: { total_bytes: 9000 } }; }
    return { ok: true, result: { removed: [{ name: workspace, bytes: 4000 }] } };
  };
  const inWindow = Date.parse('2026-12-08T04:00:00+08:00');
  const scan = f.projects.scanStorage(inWindow); await started.promise;
  await f.projects.operate('101', 'execute', { operation_id: id(), generation: 1, request: { type: 'tasks_remove', entries: [{ name: workspace, active_at: 1 }] } });
  assert.equal((await f.projects.storage()).computers.length, 0);
  pending.resolve(); await scan;
  assert.equal((await f.projects.storage()).computers.length, 0, 'a pre-removal scan cannot repopulate the total');
  f.docker.runner = async () => ({ ok: true, result: { total_bytes: 5000, complete: true } });
  await f.projects.scanStorage(inWindow);
  assert.equal((await f.projects.storage()).computers[0].result.total_bytes, 5000);
});
