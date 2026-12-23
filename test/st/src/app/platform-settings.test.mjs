import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '../../../../dist/db/database.js';
import { Notifications } from '../../../../dist/db/notify.js';
import { PlatformSettings } from '../../../../dist/app/platform-settings.js';
import { testDatabase } from '../../../fixtures/postgres.mjs';
import { openStore } from '../../../fixtures/store.mjs';

// Two control planes on one database: each has its own pool and its own snapshot of the platform settings.
async function processes(t, count = 2) {
  const { url, drop } = await testDatabase(null);
  const opened = [];
  t.after(async () => {
    for (const { settings, db } of opened) { await settings.stop(); await db.close(); }
    await drop();
  });
  for (let i = 0; i < count; i++) {
    const db = new Database({ url, applicationName: `settings-${i}`, log: () => {} });
    const settings = new PlatformSettings(db, new Notifications(db));
    opened.push({ db, settings });
  }
  return opened;
}
async function eventually(read, expected) {
  for (let i = 0; i < 200; i++) { if (read() === expected) return; await new Promise(resolve => setTimeout(resolve, 25)); }
  assert.equal(read(), expected);
}

test('a write is in its own snapshot when it returns and reaches another process through the notification', async t => {
  const [a, b] = await processes(t);
  assert.throws(() => a.settings.get('tasks.concurrency'), /before the settings were loaded/);
  await a.settings.start(); await b.settings.start();
  assert.equal(a.settings.get('tasks.concurrency'), undefined);
  await a.settings.set('tasks.concurrency', 4, 'admin');
  assert.equal(a.settings.get('tasks.concurrency'), 4);
  await eventually(() => b.settings.get('tasks.concurrency'), 4);
  const [row] = await a.db.sql`SELECT value, updated_by FROM settings WHERE key = 'tasks.concurrency'`;
  assert.deepEqual(row, { value: 4, updated_by: 'admin' });
  await assert.rejects(a.settings.set('unknown.key', 1), /unknown platform setting/);
});

test('a self-write does not echo a redundant refresh through LISTEN while another process still refreshes', async t => {
  const { url, drop } = await testDatabase(null);
  const seenA = [], seenB = [];
  const dbA = new Database({ url, applicationName: 'settings-self-a', log: () => {}, onStatement: sql => seenA.push(sql) });
  const dbB = new Database({ url, applicationName: 'settings-self-b', log: () => {}, onStatement: sql => seenB.push(sql) });
  const a = new PlatformSettings(dbA, new Notifications(dbA));
  const b = new PlatformSettings(dbB, new Notifications(dbB));
  t.after(async () => { await a.stop(); await b.stop(); await dbA.close(); await dbB.close(); await drop(); });
  await a.start(); await b.start();
  seenA.length = 0; seenB.length = 0;
  await a.set('tasks.concurrency', 5);
  await eventually(() => b.get('tasks.concurrency'), 5);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(seenA.filter(sql => /SELECT key, value FROM settings/.test(sql)).length, 1);
  assert.ok(seenB.some(sql => /SELECT key, value FROM settings/.test(sql)));
  // setIfAbsent on an existing key emits neither a notify nor a refresh.
  seenA.length = 0; seenB.length = 0;
  assert.equal(await a.setIfAbsent('tasks.concurrency', 9), false);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(seenA.filter(sql => /SELECT key, value FROM settings/.test(sql)).length, 0);
  assert.equal(seenB.filter(sql => /SELECT key, value FROM settings/.test(sql)).length, 0);
});

test('a write rolled back with its transaction changes no snapshot', async t => {
  const [a, b] = await processes(t);
  await a.settings.start(); await b.settings.start();
  await a.settings.set('project_tools.quota_gb', 20);
  await eventually(() => b.settings.get('project_tools.quota_gb'), 20);
  await assert.rejects(a.db.transaction(async () => {
    await a.settings.set('project_tools.quota_gb', 30);
    throw new Error('validation failed later');
  }), /validation failed later/);
  assert.equal(a.settings.get('project_tools.quota_gb'), 20);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(b.settings.get('project_tools.quota_gb'), 20);
});

test('a process whose listening connection dropped reads again once it listens again', async t => {
  const [a, b] = await processes(t);
  await a.settings.start(); await b.settings.start();
  // A change b never hears about: written without a notification, as one sent while b's connection was down is lost.
  await a.db.sql`INSERT INTO settings (key, value) VALUES ('tasks.concurrency', '7'::jsonb)`;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(b.settings.get('tasks.concurrency'), undefined);
  // The listener and the pool that reloads the snapshot share an application name. Drop only the listener.
  const listeners = await a.db.sql`SELECT pid FROM pg_stat_activity
    WHERE datname = current_database() AND application_name = 'settings-1' AND query ILIKE 'listen %'`;
  assert.equal(listeners.length, 1);
  const [drop] = await a.db.sql`SELECT pg_terminate_backend(${listeners[0].pid}) AS terminated`;
  assert.equal(drop.terminated, true);
  await eventually(() => b.settings.get('tasks.concurrency'), 7);
});

test('platform settings reject keys that have no runtime owner', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 3));
  t.after(() => store.closeAsync());
  await assert.rejects(store.settings.set('roles:101', {}), /unknown platform setting/);
  await store.settings.set('tasks.concurrency', 4);
  assert.equal(store.settings.get('tasks.concurrency'), 4);
});

test('a rejected refresh refuses stale settings, releases a queued refresh and retries without another write', async t => {
  let read = async () => [{ key: 'feedback_box', value: 'old' }];
  const settings = new PlatformSettings({ independentSql: () => read() }, {});
  t.after(() => settings.stop());
  await settings.refresh();
  const gate = Promise.withResolvers();
  read = () => gate.promise;
  const first = settings.refresh(), next = settings.refresh();
  read = async () => [{ key: 'feedback_box', value: 'new' }];
  gate.reject(new Error('disconnect'));
  await assert.rejects(first, /disconnect/);
  await next;
  assert.equal(settings.get('feedback_box'), 'new');
  read = async () => { throw new Error('disconnect'); };
  await assert.rejects(settings.refresh(), /disconnect/);
  assert.throws(() => settings.get('feedback_box'), /stale/);
  read = async () => [{ key: 'feedback_box', value: 'recovered' }];
  await eventually(() => { try { return settings.get('feedback_box'); } catch { return null; } }, 'recovered');
});
