import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { managerDatabase } from '../../../fixtures/manager-database.mjs';
import { FakeDocker } from '../../../fixtures/fake-docker.mjs';
import { Projects } from '../../../../manager/projects.mjs';
import { ProjectService } from '../../../../dist/projects/service.js';
import { ClusterManager } from '../../../../dist/cluster/manager.js';
import { ClusterStore, LOCAL_NODE_ID } from '../../../../dist/cluster/storage.js';
import { ChannelService } from '../../../../dist/channels/service.js';
import { ChannelConnections } from '../../../../dist/channels/connections.js';
import { channelRun } from '../../../../dist/channels/repo.js';
import { ManagementService } from '../../../../dist/management/service.js';
import { ManagementAgent } from '../../../../dist/management/agent.js';
import { RuleService } from '../../../../dist/rules/service.js';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { ScheduleService } from '../../../../dist/schedules/service.js';
import { Scheduler } from '../../../../dist/schedules/worker.js';
import { claimDueExtensionTriggers } from '../../../../dist/public-board/extension-triggers.js';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { SafeShutdown, requestPause } from '../../../../dist/maintenance/safe-shutdown.js';
import { ActionsScheduleGuard } from '../../../../dist/actions/schedule-guard.js';
import { HttpError } from '../../../../dist/core/security.js';

/** Counts queries and outer transactions issued through a PostgreSQL Database wrapper. */
function spyDatabase(db) {
  const queries = [];
  let transactions = 0;
  const origPool = db.pool;
  const origTransaction = db.transaction.bind(db);

  const wrapQueryable = target => new Proxy(target, {
    apply(fn, thisArg, args) {
      const first = args[0];
      const pending = Reflect.apply(fn, thisArg, args);
      if (Array.isArray(first) && 'raw' in first) {
        const text = first.join('?').replace(/\s+/g, ' ').trim();
        // Count tagged-template queries only when actually awaited/executed so nested postgres.js SQL fragments
        // composed inside one outer statement are not double-counted as separate wire queries.
        if (pending && typeof pending.then === 'function') {
          const origThen = pending.then.bind(pending);
          let counted = false;
          pending.then = (onFulfilled, onRejected) => {
            if (!counted) { counted = true; queries.push(text); }
            return origThen(onFulfilled, onRejected);
          };
        } else {
          queries.push(text);
        }
      }
      return pending;
    },
    get(obj, prop, receiver) {
      if (prop === 'unsafe') {
        return (text, ...rest) => {
          const pending = obj.unsafe(text, ...rest);
          if (pending && typeof pending.then === 'function') {
            const origThen = pending.then.bind(pending);
            let counted = false;
            pending.then = (onFulfilled, onRejected) => {
              if (!counted) { counted = true; queries.push(String(text).replace(/\s+/g, ' ').trim()); }
              return origThen(onFulfilled, onRejected);
            };
          }
          return pending;
        };
      }
      const value = Reflect.get(obj, prop, receiver);
      return typeof value === 'function' ? value.bind(obj) : value;
    },
  });

  Object.defineProperty(db, 'pool', { value: wrapQueryable(origPool), configurable: true, writable: true });
  db.transaction = async (fn, options) => {
    if (!db.inTransaction) transactions++;
    return origTransaction(sql => fn(wrapQueryable(sql)), options);
  };

  return {
    queries,
    get transactions() { return transactions; },
    reset() { queries.length = 0; transactions = 0; },
    restore() {
      Object.defineProperty(db, 'pool', { value: origPool, configurable: true, writable: true });
      db.transaction = origTransaction;
    },
  };
}

async function seedRepositories(store, count) {
  const now = new Date().toISOString();
  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc-1','A','bot_account','{}',?)", now);
  for (let i = 1; i <= count; i++) {
    const id = String(100 + i);
    await seed(store, 'INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', id, `org/repo-${i}`, '10', 'acc-1');
    await seed(store, 'INSERT INTO policies(repository_id,enabled) VALUES(?,1)', id);
  }
  await store.directory.refresh();
}

test('manager describeAll matches describe and keeps check() query count O(1) across repositories', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-idle-mgr-'));
  const db = await managerDatabase(t);
  const docker = new FakeDocker();
  const projects = new Projects({ db, data: dir, docker, deployment: 'idle-test', image: 'approved' });
  db.beforeClose(async () => {
    await projects.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  const ids = ['101', '102', '103', '104', '105'];
  for (const id of ids) await projects.register(id);
  // Warm initial storage scan state so subsequent check() reflects steady-state idle polling.
  await projects.check();
  await Promise.allSettled([...projects.pending]);

  const spy = spyDatabase(db);
  t.after(() => spy.restore());

  const batch = await projects.describeAll();
  const describeAllCount = spy.queries.length;
  assert.equal(batch.length, ids.length);
  assert.ok(describeAllCount <= 4, `expected describeAll() to stay O(1) (<=4 queries), got ${describeAllCount}`);

  for (const item of batch) {
    const single = await projects.describe(item.repository_id);
    assert.deepEqual(item, single, `describeAll mismatch for ${item.repository_id}`);
  }

  spy.reset();
  await projects.check();
  await Promise.allSettled([...projects.pending]);
  const checkQueries = spy.queries.filter(q => !q.includes('computer_storage'));
  assert.ok(checkQueries.length <= 5, `expected steady check() over 5 ready projects to stay O(1) (<=5 non-storage queries), got ${checkQueries.length}: ${checkQueries.join(' | ')}`);
  assert.equal(spy.queries.filter(q => /SELECT \* FROM projects WHERE repository_id/i.test(q)).length, 0, 'idle check() must not re-read every project row');
  assert.equal(spy.queries.filter(q => /SELECT 1 FROM resources WHERE repository_id/i.test(q)).length, 0, 'idle check() must not re-check resources row-by-row');
});

test('ProjectService reconcile batches detail reads, caches ensured volumes, and falls back for legacy mocks', async t => {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.closeAsync());
  await seedRepositories(store, 5);

  const states = new Map(Array.from({ length: 5 }, (_, i) => {
    const id = String(101 + i);
    return [id, {
      repository_id: id, generation: 1, state: 'ready', desired: 'ready', error: null,
      started_at: '2026-12-13T00:00:00Z', revision: 1, parallel: 1,
      computer: {
        spec_revision: 0, own: {}, resources_pending: false, image_pending: false,
        tools_revision: null, applied_tools_revision: null, tools_pending: false,
        skills_pending: false, toolchain_pending: false,
      },
    }];
  }));
  const managerCalls = [];
  const localManager = {
    async call(method, path) {
      managerCalls.push(`${method} ${path}`);
      if (method === 'GET' && path === '/v1/projects?detail=1') return [...states.values()];
      const m = /^\/v1\/projects\/(\d+)$/.exec(path);
      if (method === 'GET' && m) return states.get(m[1]) ?? null;
      return null;
    },
  };
  const cs = new ClusterStore(store);
  const cm = new ClusterManager({ store, clusterStore: cs, localManager });
  t.after(() => cm.close());
  const service = new ProjectService(store, cm);

  // First pass warms project_environments and repository_node_volumes cache.
  await service.reconcile();
  assert.equal(service.isSteady(), true);

  const spy = spyDatabase(store.pg);
  t.after(() => spy.restore());
  managerCalls.length = 0;

  await service.reconcile();
  assert.deepEqual(managerCalls, ['GET /v1/projects?detail=1'], 'steady reconcile should make only one batch manager call');
  assert.equal(service.isSteady(), true);
  assert.equal(spy.queries.filter(q => /repository_node_volumes/i.test(q)).length, 0, 'confirmed node volumes should be served from cache');
  assert.ok(spy.queries.length <= 14, `expected O(1) control-plane queries for 5 steady repos (<=14), got ${spy.queries.length}`);

  // Clearing a volume invalidates the cache so the next reconcile restores the tracking row.
  await cs.clearNodeVolume('101', LOCAL_NODE_ID, 'workspace');
  await service.reconcile();
  const restored = await cs.listNodeVolumes({ repositoryId: '101', nodeId: LOCAL_NODE_ID, volumeKind: 'workspace' });
  assert.equal(restored.length, 1);

  // Legacy/mock managers that do not implement ?detail=1 fall back cleanly to one GET per repo (no double pass).
  const fallbackCalls = [];
  const legacyService = new ProjectService(store, {
    async call(method, path) {
      fallbackCalls.push(`${method} ${path}`);
      if (path === '/v1/projects?detail=1') throw new HttpError(404, 'not_found');
      const m = /^\/v1\/projects\/(\d+)$/.exec(path);
      if (method === 'GET' && m) return states.get(m[1]) ?? null;
      return null;
    },
  });
  await legacyService.reconcile();
  fallbackCalls.length = 0;
  await legacyService.reconcile();
  assert.equal(fallbackCalls.length, 5, 'fallback should fetch each repo once per reconcile pass, not twice');
});

test('ChannelService folds reactions, backs off when idle, wakes immediately on writes, and ChannelConnections skips no-op updates', async t => {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.closeAsync());
  const rules = new RuleService(store);
  await rules.imported;
  const management = new ManagementService(store, rules, new TaskCommands(store));
  const agent = new ManagementAgent(store, management, { origin: 'https://console.example.test' });
  const channels = new ChannelService(store, agent, { origin: 'https://console.example.test' });
  t.after(() => { channels.close(); agent.close(); });

  await channels.start();
  // Let the initial 3 s active window elapse so adaptive idle backoff engages.
  await new Promise(resolve => setTimeout(resolve, 3600));

  const spy = spyDatabase(store.pg);
  t.after(() => spy.restore());
  await new Promise(resolve => setTimeout(resolve, 2400));

  const inboxProbes = spy.queries.filter(q => /FROM channel_inbox/i.test(q));
  const reactionPolls = spy.queries.filter(q => /FROM channel_reactions r JOIN channel_inbox/i.test(q));
  assert.equal(reactionPolls.length, 0, 'idle ChannelService must not run standalone channel_reactions joins');
  assert.ok(inboxProbes.length <= 5, `expected adaptive backoff <=5 probes in 2.4s when idle (was ~24 at 100ms), got ${inboxProbes.length}`);

  // Local write into channel_inbox via channelRun wakes the worker immediately without waiting 2 s.
  spy.reset();
  const startedAt = Date.now();
  await channelRun(store, "INSERT INTO channel_inbox(id,connector_id,event_id,dedup_key,payload,state,created_at) VALUES('wake-1','c-missing','ev-wake','k-wake',?,'queued',?)",
    store.secrets.seal({ provider: 'feishu', connector_id: 'c-missing', connector_revision: 1, app_id: 'a', installation_tenant: 't', actor_tenant: 't', actor_id: 'u', chat_id: 'ch', chat_type: 'p2p', message_id: 'm', event_id: 'ev-wake', created_at: Date.now(), updated_at: Date.now(), received_at: Date.now(), kind: 'message', content: 'hi', command_text: 'hi', sender_type: 'user', addressed: true }, 'channel-event:wake-1'),
    Date.now());
  for (let i = 0; i < 40; i++) {
    const [row] = await store.pg.sql`SELECT state FROM channel_inbox WHERE id = 'wake-1'`;
    if (row && row.state !== 'queued') break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const elapsed = Date.now() - startedAt;
  const [after] = await store.pg.sql`SELECT state FROM channel_inbox WHERE id = 'wake-1'`;
  assert.notEqual(after?.state, 'queued', 'woken tick should pick up new inbox row');
  assert.ok(elapsed < 1000, `expected immediate wake (<1000ms), took ${elapsed}ms`);

  // Stopping the interval (as channel tests do before deterministic manual ticks) prevents wake() from running tick() behind the caller's back.
  clearInterval(channels.timer);
  for (let i = 0; i < 20 && channels.busy; i++) await new Promise(resolve => setTimeout(resolve, 10));
  await channelRun(store, "INSERT INTO channel_inbox(id,connector_id,event_id,dedup_key,payload,state,created_at) VALUES('wake-2','c-missing','ev-wake-2','k-wake-2',?,'queued',?)",
    store.secrets.seal({ provider: 'feishu', connector_id: 'c-missing', connector_revision: 1, app_id: 'a', installation_tenant: 't', actor_tenant: 't', actor_id: 'u', chat_id: 'ch', chat_type: 'p2p', message_id: 'm2', event_id: 'ev-wake-2', created_at: Date.now(), updated_at: Date.now(), received_at: Date.now(), kind: 'message', content: 'hi', command_text: 'hi', sender_type: 'user', addressed: true }, 'channel-event:wake-2'),
    Date.now());
  await new Promise(resolve => setTimeout(resolve, 250));
  const [pausedRow] = await store.pg.sql`SELECT state FROM channel_inbox WHERE id = 'wake-2'`;
  assert.equal(pausedRow?.state, 'queued', 'cleared interval must stay paused until tick() is called explicitly');

  // ChannelConnections skips redundant UPDATE channel_connectors when connection_state is unchanged.
  await seed(store, "INSERT INTO channel_credentials(id,sealed) VALUES('cred-1',?)",
    store.secrets.seal({ app_secret: 'secret' }, 'channel-credential:cred-1'));
  await seed(store, "INSERT INTO channel_connectors(id,provider,app_id,installation_tenant,bot_open_id,application_type,transport,credential_ref,enabled,revision,connection_state,created_at) VALUES('conn-ws','feishu','cli_1','t1','ou_1','enterprise','websocket','cred-1',1,1,'idle',1)");
  const sockets = new ChannelConnections(channels, () => ({
    start: async () => {},
    close() {},
    getConnectionStatus: () => ({ state: 'connected' }),
  }));
  t.after(() => sockets.close());
  await sockets.reconcile();
  await sockets.reconcile(); // transitions connecting -> connected
  spy.reset();
  await sockets.reconcile(); // already connected: must not issue UPDATE
  assert.equal(spy.queries.filter(q => /UPDATE channel_connectors SET connection_state/i.test(q)).length, 0);
});

test('PublicBoards extension claims and Scheduler idle ticks open zero transactions', async t => {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.closeAsync());
  await store.settings.set('public_board.origin', { origin: 'https://board.example.test', checked_at: new Date().toISOString() });
  await seedRepositories(store, 3);

  const rules = new RuleService(store);
  await rules.imported;
  const management = new ManagementService(store, rules, new TaskCommands(store));
  const agent = new ManagementAgent(store, management, { origin: 'https://console.example.test' });
  const channels = new ChannelService(store, agent, { origin: 'https://console.example.test' });
  const schedules = new ScheduleService(store, management, channels);
  const scheduler = new Scheduler(schedules);
  t.after(async () => { await scheduler.close(); channels.close(); agent.close(); });

  const spy = spyDatabase(store.pg);
  t.after(() => spy.restore());

  const claimed = await claimDueExtensionTriggers(store, Date.now());
  assert.deepEqual(claimed, []);
  assert.equal(spy.transactions, 0, 'claimDueExtensionTriggers must not open a transaction when nothing is due');
  assert.equal(spy.queries.length, 1, 'claimDueExtensionTriggers should exit after 1 lightweight EXISTS probe');

  spy.reset();
  await scheduler.tick();
  assert.equal(spy.transactions, 0, 'idle Scheduler.tick() must open 0 transactions (was 4)');
  assert.equal(spy.queries.length, 1, 'idle Scheduler.tick() should run 1 single read-only probe');
  assert.equal(spy.queries.filter(q => /pg_advisory_xact_lock/i.test(q)).length, 0, 'idle Scheduler.tick() must not take advisory locks');
});

test('TaskEngine idle tick runs a single combined probe and SafeShutdown wakes via PG NOTIFY', async t => {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.closeAsync());
  await seedRepositories(store, 2);

  const engine = new TaskEngine(store, { call: async () => null });
  await engine.rules.imported;
  // Prevent the 30 s metrics checkpoint & 60 s orphan sweep from firing on the very first tick.
  engine.metricsCheckpointAt = Date.now();
  engine.orphanCheckAt = Date.now();
  t.after(() => engine.close());

  const spy = spyDatabase(store.pg);
  t.after(() => spy.restore());

  await engine.tick();
  assert.equal(spy.queries.length, 1, `expected idle TaskEngine.tick() to issue 1 combined probe (was 10), got ${spy.queries.length}: ${spy.queries.join(' | ')}`);

  // SafeShutdown with a 60 s fallback poll still picks up CLI requests immediately via PG NOTIFY.
  const shutdown = new SafeShutdown({ log() {} });
  await shutdown.attach(store, 60_000);
  t.after(async () => { shutdown.reset(); await shutdown.close(); });

  const startedAt = Date.now();
  await requestPause(store, { action: 'pause', by: 'test-cli', wait_ms: 10_000 });
  for (let i = 0; i < 40; i++) {
    if (shutdown.pausing) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(shutdown.pausing, true, 'SafeShutdown should receive pause request immediately via NOTIFY');
  assert.ok(Date.now() - startedAt < 1000, 'NOTIFY pickup should not wait for the 60 s fallback interval');
});

test('ActionsScheduleGuard batches readiness checks into O(1) queries across repositories', async t => {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.closeAsync());
  await seedRepositories(store, 5);
  const futureMs = Date.now() + 60 * 60_000;
  const nowIso = new Date().toISOString();
  for (let i = 1; i <= 5; i++) {
    await seed(store, 'INSERT INTO actions_schedule_guard_state(repository_id,activated_at_ms,scan_needed,next_scan_at_ms,updated_at) VALUES(?,?,0,?,?)',
      String(100 + i), Date.now(), futureMs, nowIso);
  }

  const guard = new ActionsScheduleGuard(store);
  t.after(() => guard.close());

  const spy = spyDatabase(store.pg);
  t.after(() => spy.restore());

  await guard.tick();
  assert.ok(spy.queries.length <= 8, `expected O(1) queries for 5 steady repositories (<=8, was 30+), got ${spy.queries.length}`);
});
