import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_STORAGE_SCAN_TIME,
  DEFAULT_STORAGE_SCAN_TIMEZONE,
  defaultStorageScanSchedule,
  isDailyScanDue,
  latestScheduledSlotMs,
  nextScheduledSlotMs,
  parseStorageScanScheduleInput,
} from '../../../../manager/storage-schedule.mjs';
import { Projects } from '../../../../manager/projects.mjs';
import { createManagerServer } from '../../../../manager/server.mjs';
import { openStore } from '../../../fixtures/store.mjs';
import { managerDatabase } from '../../../fixtures/manager-database.mjs';
import { auditGet } from '../../../fixtures/identity-copies.mjs';
import { StorageReport } from '../../../../dist/app/storage.js';
import { harness, setup } from '../../../fixtures/helpers.mjs';
import { FakeDocker } from '../../../fixtures/fake-docker.mjs';

test('daily storage scan schedule defaults to 04:00 Asia/Shanghai and validates inputs', () => {
  assert.deepEqual(defaultStorageScanSchedule({}), {
    time: DEFAULT_STORAGE_SCAN_TIME,
    timezone: DEFAULT_STORAGE_SCAN_TIMEZONE,
  });
  assert.deepEqual(defaultStorageScanSchedule({ BOT_STORAGE_SCAN_TIME: '03:15', BOT_STORAGE_SCAN_TIMEZONE: 'UTC' }), {
    time: '03:15',
    timezone: 'UTC',
  });
  assert.deepEqual(defaultStorageScanSchedule({ BOT_STORAGE_SCAN_TIME: '25:99', BOT_STORAGE_SCAN_TIMEZONE: 'Invalid/Zone' }), {
    time: '04:00',
    timezone: 'Asia/Shanghai',
  });

  assert.deepEqual(parseStorageScanScheduleInput({ time: '02:45' }, { time: '04:00', timezone: 'Asia/Shanghai' }), {
    time: '02:45',
    timezone: 'Asia/Shanghai',
  });
  assert.deepEqual(parseStorageScanScheduleInput({ time: '00:00', timezone: 'America/New_York' }), {
    time: '00:00',
    timezone: 'America/New_York',
  });

  assert.throws(() => parseStorageScanScheduleInput({}), err => err.code === 'invalid_storage_scan_schedule');
  assert.throws(() => parseStorageScanScheduleInput({ time: '04:00', extra: 1 }), err => err.code === 'invalid_storage_scan_schedule');
  for (const badTime of ['4:00', '24:00', '04:60', 'abc', '', null, 400]) {
    assert.throws(() => parseStorageScanScheduleInput({ time: badTime }), err => err.code === 'invalid_storage_scan_time');
  }
  for (const badTz of ['', 'Not/A_Zone', '   ', null, 123, 'A'.repeat(101)]) {
    assert.throws(() => parseStorageScanScheduleInput({ timezone: badTz }), err => err.code === 'invalid_storage_scan_timezone');
  }
});

test('daily storage scan triggers once per day inside the 04:00 Asia/Shanghai window and never on daytime surprises', () => {
  const schedule = { time: '04:00', timezone: 'Asia/Shanghai' };
  // Never scanned yet: baseline allowed immediately.
  assert.equal(isDailyScanDue(0, Date.parse('2026-12-07T15:00:00+08:00'), schedule), true);

  // Scanned yesterday at 15:00 CST.
  const lastAt = Date.parse('2026-12-07T15:00:00+08:00');
  assert.equal(isDailyScanDue(lastAt, Date.parse('2026-12-07T23:59:00+08:00'), schedule), false);
  assert.equal(isDailyScanDue(lastAt, Date.parse('2026-12-08T03:59:59+08:00'), schedule), false);
  // Right at 04:00 CST -> due!
  assert.equal(isDailyScanDue(lastAt, Date.parse('2026-12-08T04:00:00+08:00'), schedule), true);
  assert.equal(isDailyScanDue(lastAt, Date.parse('2026-12-08T05:59:59+08:00'), schedule), true);
  // Outside the 2-hour trigger window -> never triggers during daytime.
  assert.equal(isDailyScanDue(lastAt, Date.parse('2026-12-08T06:00:00+08:00'), schedule), false);
  assert.equal(isDailyScanDue(lastAt, Date.parse('2026-12-08T15:00:00+08:00'), schedule), false);

  // Once scanned at 04:02 CST, it will not run again that day even inside the window.
  const scannedToday = Date.parse('2026-12-08T04:02:00+08:00');
  assert.equal(isDailyScanDue(scannedToday, Date.parse('2026-12-08T04:10:00+08:00'), schedule), false);
  assert.equal(isDailyScanDue(scannedToday, Date.parse('2026-12-08T05:50:00+08:00'), schedule), false);
  assert.equal(isDailyScanDue(scannedToday, Date.parse('2026-12-09T03:59:59+08:00'), schedule), false);
  assert.equal(isDailyScanDue(scannedToday, Date.parse('2026-12-09T04:00:00+08:00'), schedule), true);

  // Changing schedule at 15:00 CST from 04:00 to 03:00 waits until next day 03:00 CST.
  const earlierSchedule = { time: '03:00', timezone: 'Asia/Shanghai' };
  assert.equal(isDailyScanDue(Date.parse('2026-12-07T04:00:00+08:00'), Date.parse('2026-12-08T15:00:00+08:00'), earlierSchedule), false);
  assert.equal(nextScheduledSlotMs(Date.parse('2026-12-08T03:59:00+08:00'), schedule), Date.parse('2026-12-08T04:00:00+08:00'));
  assert.equal(nextScheduledSlotMs(Date.parse('2026-12-08T04:00:00+08:00'), schedule), Date.parse('2026-12-09T04:00:00+08:00'));
});

test('daily storage scan handles DST spring-forward gaps and fall-back folds deterministically', () => {
  // America/New_York springs forward on 2026-03-08 from 01:59 EST (UTC-5) to 03:00 EDT (UTC-4).
  const gapSchedule = { time: '02:30', timezone: 'America/New_York' };
  const afterGap = Date.parse('2026-03-08T03:05:00-04:00');
  assert.equal(latestScheduledSlotMs(afterGap, gapSchedule), Date.parse('2026-03-08T03:00:00-04:00'));

  // America/New_York falls back on 2026-11-01 (01:30 occurs at UTC-4 and again at UTC-5).
  const foldSchedule = { time: '01:30', timezone: 'America/New_York' };
  const firstOccurrence = Date.parse('2026-11-01T01:30:00-04:00');
  const secondOccurrence = Date.parse('2026-11-01T01:30:00-05:00');
  assert.equal(latestScheduledSlotMs(firstOccurrence, foldSchedule), firstOccurrence);
  assert.equal(isDailyScanDue(firstOccurrence, secondOccurrence, foldSchedule), false, 'does not run twice during DST fall-back');
});

test('control plane and manager hydrate persisted footprints and docker usage across restarts so daytime restarts do not rescan', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'storage-persist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Control plane StorageReport persists storage_footprint in its platform settings.
  const dbPath = join(dir, 'control.sqlite');
  const store1 = await openStore(dbPath, Buffer.alloc(32, 7));
  const day1 = Date.parse('2026-12-07T15:00:00+08:00');
  const report1 = new StorageReport(store1, undefined, { git_cache: join(dir, 'git-cache') });
  await report1.refresh({ now: day1 });
  const persistedControl = store1.settings.get('storage_footprint') ?? null;
  assert.ok(persistedControl?.measured_at, 'control plane persists storage_footprint');
  assert.equal(persistedControl.measured_at, new Date(day1).toISOString());
  store1.close();

  // Simulated daytime restart on the same DB: hydrated footprint prevents a daytime re-scan.
  const store2 = await openStore(dbPath, Buffer.alloc(32, 7));
  t.after(() => store2.close());
  const report2 = new StorageReport(store2, undefined, { git_cache: join(dir, 'git-cache') });
  const laterSameDay = Date.parse('2026-12-07T18:00:00+08:00');
  await report2.refresh({ now: laterSameDay });
  const afterRestart = store2.settings.get('storage_footprint') ?? null;
  assert.equal(afterRestart.measured_at, new Date(day1).toISOString(), 'daytime restart keeps persisted footprint without rescanning');

  // Next morning at 04:00 Asia/Shanghai: triggers a fresh footprint measurement.
  const nextMorning = Date.parse('2026-12-08T04:00:00+08:00');
  await report2.refresh({ now: nextMorning });
  const after0400 = store2.settings.get('storage_footprint') ?? null;
  assert.equal(after0400.measured_at, new Date(nextMorning).toISOString(), 'next 04:00 Asia/Shanghai refreshes footprint');

  // 2. Manager Projects persists docker_usage, storage_footprint, and storage_scan_schedule in its database.
  const managerDb = await managerDatabase(t), managerData = join(dir, 'manager');
  const docker1 = new FakeDocker();
  docker1.df = { LayersSize: 1000, Images: [{ Size: 1000, Containers: 1 }], Containers: [{ SizeRw: 50 }], Volumes: [], BuildCache: [] };
  const p1 = new Projects({ db: managerDb, data: managerData, docker: docker1, deployment: 'persist', image: 'bot-project-computer:test' });
  await p1.setScanSchedule({ time: '03:30', timezone: 'Asia/Shanghai' });
  await p1.readDockerUsage(day1);
  await p1.refreshFootprint(day1);
  assert.equal(docker1.calls.filter(c => c.startsWith('GET /system/df')).length, 3);
  assert.equal(p1.footprint.measured_at, new Date(day1).toISOString());
  // A manager restart: the first process's trajectory writes end before the second starts on the same database.
  p1.trajectories.closeAll(); await p1.trajectories.settle();

  const docker2 = new FakeDocker();
  docker2.df = docker1.df;
  const p2 = new Projects({ db: managerDb, data: managerData, docker: docker2, deployment: 'persist', image: 'bot-project-computer:test' });
  managerDb.beforeClose(() => p2.trajectories.settle());
  await p2.loadScanState();
  assert.deepEqual(p2.getScanSchedule(), { time: '03:30', timezone: 'Asia/Shanghai' });
  await p2.readDockerUsage(laterSameDay);
  await p2.refreshFootprint(laterSameDay);
  assert.equal(docker2.calls.length, 0, 'manager restart during daytime does not re-run /system/df');
  assert.equal(p2.footprint.measured_at, new Date(day1).toISOString(), 'manager restart during daytime keeps persisted footprint');

  const nextAt0330 = Date.parse('2026-12-08T03:30:00+08:00');
  await p2.readDockerUsage(nextAt0330);
  await p2.refreshFootprint(nextAt0330);
  assert.equal(docker2.calls.filter(c => c.startsWith('GET /system/df')).length, 3, 'manager triggers /system/df at configured 03:30 Asia/Shanghai');
  assert.equal(p2.footprint.measured_at, new Date(nextAt0330).toISOString(), 'manager triggers footprint at configured 03:30 Asia/Shanghai');
});

test('GET/PUT /api/storage/scan-schedule enforces super_admin, validates, audits, and syncs to manager', async t => {
  let remoteSchedule = { time: '04:00', timezone: 'Asia/Shanghai' };
  let storage;
  const managerCalls = [];
  const h = await harness(t, undefined, store => {
    const manager = {
      async call(method, path, body) {
        managerCalls.push({ method, path, body });
        if (method === 'PUT' && path === '/v1/storage/scan-schedule') {
          remoteSchedule = { ...body };
          return remoteSchedule;
        }
        if (method === 'GET' && path === '/v1/storage') {
          return { usage: [], database: {}, disk: {}, migration: {}, expiry: {}, docker: null, scan_schedule: remoteSchedule };
        }
        return {};
      },
    };
    storage = new StorageReport(store, manager);
    return { storage };
  });
  const { admin } = await setup(h);
  const member = h.client();
  await admin('/api/users', 'POST', { username: 'viewer', password: 'sample-password', role: 'project_admin', repository_ids: [] });
  await member('/api/auth/login', 'POST', { username: 'viewer', password: 'sample-password' });

  // Auth checks.
  assert.equal((await h.client()('/api/storage/scan-schedule')).status, 401);
  assert.equal((await member('/api/storage/scan-schedule')).status, 403);
  assert.equal((await member('/api/storage/scan-schedule', 'PUT', { time: '03:00', timezone: 'Asia/Shanghai' })).status, 403);

  // Default GET.
  const initial = await admin('/api/storage/scan-schedule');
  assert.equal(initial.status, 200);
  assert.equal(initial.value.time, '04:00');
  assert.equal(initial.value.timezone, 'Asia/Shanghai');
  assert.ok(initial.value.next_run_at);

  // Validation errors.
  assert.equal((await admin('/api/storage/scan-schedule', 'PUT', { time: '99:00', timezone: 'Asia/Shanghai' })).status, 400);
  assert.equal((await admin('/api/storage/scan-schedule', 'PUT', { time: '03:00', timezone: 'Bad/Zone' })).status, 400);

  // Valid update persists, audits, and pushes to manager.
  const updated = await admin('/api/storage/scan-schedule', 'PUT', { time: '02:30', timezone: 'Asia/Tokyo' });
  assert.equal(updated.status, 200);
  assert.equal(updated.value.time, '02:30');
  assert.equal(updated.value.timezone, 'Asia/Tokyo');
  assert.equal(updated.value.manager_synced, true);
  assert.deepEqual(remoteSchedule, { time: '02:30', timezone: 'Asia/Tokyo' });
  assert.equal((await auditGet(h.store, "SELECT count(*) AS n FROM audit WHERE action='storage.scan_schedule.updated'")).n, 1);

  // GET /api/storage exposes the updated schedule for both super_admin and project_admin.
  const storageView = await admin('/api/storage');
  assert.equal(storageView.value.scan_schedule.time, '02:30');
  assert.equal(storageView.value.scan_schedule.timezone, 'Asia/Tokyo');
  const memberStorageView = await member('/api/storage');
  assert.equal(memberStorageView.value.scan_schedule.time, '02:30');

  // If manager drifts (e.g., restarted while offline), refresh() automatically reconciles it.
  remoteSchedule = { time: '04:00', timezone: 'Asia/Shanghai' };
  const before = managerCalls.filter(c => c.method === 'PUT' && c.path === '/v1/storage/scan-schedule').length;
  await storage.refresh();
  const after = managerCalls.filter(c => c.method === 'PUT' && c.path === '/v1/storage/scan-schedule').length;
  assert.equal(after, before + 1, 'refresh reconciles drifted manager scan schedule');
  assert.deepEqual(remoteSchedule, { time: '02:30', timezone: 'Asia/Tokyo' });
});

test('manager HTTP API serves PUT /v1/storage/scan-schedule and exposes scan_schedule in GET /v1/storage', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'manager-scan-schedule-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const docker = new FakeDocker(), db = await managerDatabase(t);
  const projects = new Projects({ db, data: dir, docker, deployment: 'http-sched', image: 'approved' });
  db.beforeClose(() => projects.trajectories.settle());
  const token = Buffer.from('manager-secret-token');
  const { server, recovered } = createManagerServer({ projects, token });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  await recovered;
  const { port } = server.address();
  const auth = { Authorization: 'Bearer ' + token.toString('base64'), 'Content-Type': 'application/json' };

  const putOk = await fetch(`http://127.0.0.1:${port}/v1/storage/scan-schedule`, {
    method: 'PUT',
    headers: auth,
    body: JSON.stringify({ time: '05:15', timezone: 'Asia/Shanghai' }),
  });
  assert.equal(putOk.status, 200);
  assert.deepEqual((await putOk.json()).result, { time: '05:15', timezone: 'Asia/Shanghai' });

  const putBad = await fetch(`http://127.0.0.1:${port}/v1/storage/scan-schedule`, {
    method: 'PUT',
    headers: auth,
    body: JSON.stringify({ time: '99:99', timezone: 'Asia/Shanghai' }),
  });
  assert.equal(putBad.status, 400);
  assert.equal((await putBad.json()).error, 'invalid_storage_scan_time');

  const getStorage = await fetch(`http://127.0.0.1:${port}/v1/storage`, { headers: auth });
  assert.equal(getStorage.status, 200);
  assert.deepEqual((await getStorage.json()).result.scan_schedule, { time: '05:15', timezone: 'Asia/Shanghai' });
});
