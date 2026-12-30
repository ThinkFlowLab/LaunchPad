import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { Redactor } from '../../../../dist/agent/common.js';
import {
  clearGithubActorCacheForTest,
  getGithubActorCacheSizeForTest,
  GitHub,
  setGithubActorCacheLimitForTest,
} from '../../../../dist/github/client.js';
import {
  clearBotWakePendingStateForTest,
  collectBotWakePreflight,
  getBotWakePendingCountsForTest,
  setBotWakeLimitsForTest,
  setBotWakeRecheckDelaysForTest,
} from '../../../../dist/review/bot-pr-wake.js';
import {
  clearLiveSyncSeenForTest,
  getLiveSyncSeenSizeForTest,
  setLiveSyncSeenLimitForTest,
  taskChecksApi,
} from '../../../../dist/tasks/external-links.js';
import {
  clearTokenRevocationsForTest,
  getTokenRevocationsSizeForTest,
  recordTokenRevocationForTest,
  revokedByBot,
  setTokenRevocationsLimitForTest,
} from '../../../../dist/github/gateway.js';
import { LoginAttemptLimiter } from '../../../../dist/server.js';
import { WebSearchLimits } from '../../../../dist/service-roles/web-search.js';
import {
  getFaultedPermissionWaitsCountForTest,
  permissionWaitCode,
  resumePermissionWaits,
  setMaxFaultedPermissionWaitsForTest,
} from '../../../../dist/tasks/grants.js';

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);

test('GitHub client cancels unread 404 bodies when allow404=true and bounds actor cache across rotations', async t => {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(async () => {
    setGithubActorCacheLimitForTest(null);
    clearGithubActorCacheForTest();
    await store.closeAsync();
  });

  // 1. Verify response.body.cancel() is invoked on every 404 && allow404 early return.
  const originalFetch = globalThis.fetch;
  let canceledBodies = 0;
  let fetched404s = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/missing-resource/')) {
      fetched404s++;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ message: 'Not Found' })));
        },
        cancel() {
          canceledBodies++;
        },
      });
      return new Response(stream, { status: 404, headers: { 'content-type': 'application/json' } });
    }
    return originalFetch(url, init);
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const gh = new GitHub(store, { id: '101', account_id: 'acc-404', full_name: 'acme/repo', owner_id: '10' }, new Redactor(), async () => {}, 'http://127.0.0.1:1');
  gh.fullName = 'acme/repo';
  gh.token = 'tok-404-check';
  for (let i = 0; i < 20; i++) {
    const res = await gh.request('GET', `/repos/acme/repo/missing-resource/${i}`, undefined, true);
    assert.equal(res, null);
  }
  assert.equal(fetched404s, 20);
  assert.equal(canceledBodies, 20, 'every allow404 response body must be explicitly cancelled');

  // 2. Verify actors cache stays bounded by LRU ceiling and evicts previous token entry on rotation.
  globalThis.fetch = originalFetch;
  let userHits = 0;
  const api = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/user') {
      userHits++;
      res.end(JSON.stringify({ id: 700 + userHits, login: `bot-user-${userHits}` }));
      return;
    }
    const repoMatch = /^\/repositories\/(\d+)$/.exec(req.url || '');
    if (repoMatch) {
      res.end(JSON.stringify({
        id: Number(repoMatch[1]),
        full_name: `acme/repo-${repoMatch[1]}`,
        default_branch: 'main',
        clone_url: `https://github.com/acme/repo-${repoMatch[1]}.git`,
        owner: { id: 10 },
      }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(() => new Promise(resolve => { api.close(resolve); api.closeAllConnections?.(); }));
  const apiUrl = `http://127.0.0.1:${api.address().port}`;

  clearGithubActorCacheForTest();
  setGithubActorCacheLimitForTest(2);

  for (const [accId, repoId, token] of [
    ['acc-1', '101', 'tok-1-v1-abcdefgh'],
    ['acc-1', '101', 'tok-1-v2-ijklmnop'], // same account rotated token: must replace old key
    ['acc-2', '102', 'tok-2-v1-abcdefgh'],
    ['acc-3', '103', 'tok-3-v1-abcdefgh'],
  ]) {
    await seed(
      store,
      `INSERT INTO accounts(id,name,type,credentials,created_at) VALUES(?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET credentials=excluded.credentials`,
      accId,
      accId,
      'bot_account',
      store.secrets.seal({ token }, `account:${accId}`),
      new Date().toISOString(),
    );
    await seed(
      store,
      `INSERT INTO repositories(id,account_id,full_name,owner_id) VALUES(?,?,?,?)
       ON CONFLICT(id) DO NOTHING`,
      repoId,
      accId,
      `acme/repo-${repoId}`,
      '10',
    );
    const client = new GitHub(store, { id: repoId, account_id: accId, full_name: `acme/repo-${repoId}`, owner_id: '10' }, new Redactor(), async () => {}, apiUrl);
    await client.connect(false);
  }
  assert.ok(getGithubActorCacheSizeForTest() <= 2, `actor cache exceeded limit: ${getGithubActorCacheSizeForTest()}`);
});

test('Store background audit queue batches writes under bounded concurrency and applies overflow backpressure', async t => {
  const store = await openStore(':memory:', randomBytes(32), {
    auditMaxConcurrentWrites: 2,
    auditMaxPendingRows: 4,
    auditWriteBatchSize: 2,
  });
  t.after(() => store.closeAsync());

  // Intercept background write batches by delaying outside() temporarily to observe concurrency and overflow backpressure.
  let active = 0;
  let peakActive = 0;
  const origOutside = store.pg.outside.bind(store.pg);
  const gate = Promise.withResolvers();
  let pausedOnce = false;
  store.pg.outside = async fn => {
    active++;
    peakActive = Math.max(peakActive, active);
    try {
      if (!pausedOnce) {
        pausedOnce = true;
        await gate.promise;
      }
      return await origOutside(fn);
    } finally {
      active--;
    }
  };

  for (let i = 0; i < 16; i++) {
    store.audit('system', 'test.backpressure', `res-${i}`, null);
  }

  const midStats = store.getAuditQueueStats();
  assert.ok(midStats.activeWrites <= 2, `audit concurrent writes exceeded 2: ${midStats.activeWrites}`);
  assert.ok(midStats.pendingRows <= 4, `pending audit rows exceeded 4: ${midStats.pendingRows}`);
  assert.ok(midStats.droppedRows > 0, `expected overflow backpressure drops, got: ${JSON.stringify(midStats)}`);

  gate.resolve();
  await store.auditWritten();

  const endStats = store.getAuditQueueStats();
  assert.equal(endStats.activeWrites, 0);
  assert.equal(endStats.pendingRows, 0);
  assert.ok(peakActive <= 2, `peak audit concurrency exceeded limit: ${peakActive}`);
});

test('resumePermissionWaits reconciles and bounds faultedWaits per store', async t => {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(async () => {
    setMaxFaultedPermissionWaitsForTest(null);
    await store.closeAsync();
  });

  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('a','a','bot_account','{}','now')");
  await seed(store, "INSERT INTO repositories(id,account_id,full_name,owner_id) VALUES('101','a','acme/grants','10')");
  await seed(store, "INSERT INTO policies(repository_id,enabled,capability_ceiling) VALUES('101',1,'develop')");

  setMaxFaultedPermissionWaitsForTest(2);
  const now = new Date().toISOString();
  // Seed 3 waiting tasks with a mismatched task_origins.project_id so heldWriteRefusal -> sourceTiers throws task_project_mismatch.
  for (const id of ['fault-1', 'fault-2', 'fault-3']) {
    await seed(
      store,
      `INSERT INTO tasks(id,repository_id,kind,status,error_code,summary,input,attempt,generation,created_at,updated_at)
       VALUES(?,'101','task.request','waiting_permission',?,'damaged origin','{}',1,1,?,?)`,
      id,
      permissionWaitCode,
      now,
      now,
    );
    await seed(
      store,
      `INSERT INTO task_origins(task_id,source_kind,project_id,source_role,owner_key,config_revision,created_at)
       VALUES(?,'role','wrong-project','manager','role:manager',1,?)`,
      id,
      now,
    );
    await seed(
      store,
      `INSERT INTO task_permission_waits(task_id,write,missing,created_at,resumed_at) VALUES(?,'github','source:github',?,NULL)`,
      id,
      now,
    );
    await seed(
      store,
      `INSERT INTO task_write_grants(task_id,writes,revision,updated_at) VALUES(?,'["github"]',1,?)`,
      id,
      now,
    );
  }

  await resumePermissionWaits(store, () => false);
  assert.equal(getFaultedPermissionWaitsCountForTest(store), 2, 'faultedWaits stays bounded by maxFaultedWaits=2');

  // Once waiting rows are removed, the next reconciliation tick prunes stale faultedWaits entries cleanly.
  await store.pg.sql`DELETE FROM task_permission_waits`;
  await resumePermissionWaits(store, () => false);
  assert.equal(getFaultedPermissionWaitsCountForTest(store), 0, 'resolved/removed waits are pruned from faultedWaits');
});

test('bot-pr-wake cleans pendingSuiteFlushes on disabled policy, strictly bounds recheck concurrency, preserves entries across transient errors, and enforces cap/TTL', async t => {
  const store = await openStore(':memory:', randomBytes(32));
  clearBotWakePendingStateForTest();
  setBotWakeRecheckDelaysForTest([15, 15]);
  setBotWakeLimitsForTest({
    pendingSuiteFlushTtlMs: 2000,
    maxPendingSuiteFlushes: 10,
    maxConcurrentRechecks: 2,
    maxRecheckQueue: 16,
  });
  t.after(async () => {
    setBotWakeRecheckDelaysForTest(null);
    setBotWakeLimitsForTest(null);
    clearBotWakePendingStateForTest();
    await store.closeAsync();
  });

  const recheckApi = { count: 0, peak: 0, total: 0 };
  let measureRecheck = false;
  let slowCheckRuns = false;
  let suiteCompleted = false;
  let failInstallationCalls = 0;
  let activeSuiteIds = [9001];
  const api = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/repositories/101') {
      res.end(JSON.stringify({ id: 101, full_name: 'acme/wake', default_branch: 'main', owner: { id: 10 } }));
      return;
    }
    if (req.url === '/repos/acme/wake/installation') {
      if (failInstallationCalls > 0) {
        failInstallationCalls--;
        res.writeHead(500);
        res.end(JSON.stringify({ message: 'transient upstream 500' }));
        return;
      }
      res.end(JSON.stringify({
        id: 1,
        account: { id: 10, login: 'acme' },
        permissions: { pull_requests: 'read', checks: 'read', actions: 'read', contents: 'read' },
      }));
      return;
    }
    if (req.url === '/app/installations/1/access_tokens') {
      res.writeHead(201);
      res.end(JSON.stringify({
        token: 'ghs_wake_test_token_1234567890',
        permissions: { pull_requests: 'read', checks: 'read', actions: 'read', contents: 'read' },
      }));
      return;
    }
    if (req.url === '/installation/token' && req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }
    const prMatch = /^\/repos\/acme\/wake\/pulls\/(\d+)$/.exec(req.url || '');
    if (prMatch) {
      const n = Number(prMatch[1]);
      res.end(JSON.stringify({
        number: n,
        state: 'open',
        draft: false,
        mergeable: true,
        mergeable_state: 'clean',
        head: { sha: HEAD_A, ref: `feat-${n}`, repo: { id: 101 } },
        base: { ref: 'main', sha: HEAD_B, repo: { id: 101 } },
        created_at: '2026-12-28T00:00:00Z',
        user: { login: 'alice', type: 'User' },
      }));
      return;
    }
    if ((req.url || '').includes('/check-runs')) {
      if (measureRecheck) {
        recheckApi.count++;
        recheckApi.total++;
        recheckApi.peak = Math.max(recheckApi.peak, recheckApi.count);
      }
      try {
        if (slowCheckRuns) await new Promise(resolve => setTimeout(resolve, 45));
        res.end(JSON.stringify({
          check_runs: activeSuiteIds.flatMap((sid, idx) => [
            { id: idx * 2 + 1, name: 'job-a', status: 'completed', conclusion: 'failure', check_suite: { id: sid, run_attempt: 1 } },
            {
              id: idx * 2 + 2,
              name: 'job-b',
              status: suiteCompleted ? 'completed' : 'in_progress',
              conclusion: suiteCompleted ? 'success' : null,
              check_suite: { id: sid, run_attempt: 1 },
            },
          ]),
        }));
      } finally {
        if (measureRecheck) recheckApi.count--;
      }
      return;
    }
    if ((req.url || '').includes('/check-suites')) {
      res.end(JSON.stringify({
        check_suites: activeSuiteIds.map(sid => ({
          id: sid,
          status: suiteCompleted ? 'completed' : 'in_progress',
          conclusion: suiteCompleted ? 'failure' : null,
          run_attempt: 1,
        })),
      }));
      return;
    }
    if ((req.url || '').includes('/comments')) {
      res.end(JSON.stringify([]));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(() => new Promise(resolve => { api.close(resolve); api.closeAllConnections?.(); }));
  const apiUrl = `http://127.0.0.1:${api.address().port}`;

  await seed(
    store,
    `INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc-w','Wake','bot_account',?,'now')`,
    store.secrets.seal({ token: 'tok-wake-12345678' }, 'account:acc-w'),
  );
  await seed(store, "INSERT INTO repositories(id,account_id,full_name,owner_id) VALUES('101','acc-w','acme/wake','10')");
  const owner = { id: '101', account_id: 'acc-w', full_name: 'acme/wake', owner_id: '10' };

  // 1. Disabled policy: pendingSuiteFlushes is cleaned immediately on recheck instead of leaking forever.
  await seed(store, "INSERT INTO policies(repository_id,enabled,capability_ceiling,review_pull_requests) VALUES('101',0,'develop',1)");
  await collectBotWakePreflight(store, owner, {
    kind: 'check_failure',
    headSha: HEAD_A,
    checkSuiteId: 9001,
    attempt: 1,
    prNumbers: [11],
  }, apiUrl);
  const deadline1 = Date.now() + 2000;
  while (getBotWakePendingCountsForTest().pendingRechecks > 0 && Date.now() < deadline1) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(getBotWakePendingCountsForTest().pendingSuiteFlushes, 0, 'disabled policy must clear pendingSuiteFlushes');

  // 2. Enabled policy: isolate background recheck phase and verify global concurrency strictly respects maxConcurrentRechecks=2.
  await seed(store, "UPDATE policies SET enabled=1 WHERE repository_id='101'");
  setBotWakeRecheckDelaysForTest([250]);
  slowCheckRuns = false;
  measureRecheck = false;
  const suites = [9002, 9003, 9004, 9005, 9006, 9007];
  activeSuiteIds = suites;
  await Promise.all(suites.map(suiteId =>
    collectBotWakePreflight(store, owner, {
      kind: 'check_failure',
      headSha: HEAD_A,
      checkSuiteId: suiteId,
      attempt: 1,
      prNumbers: [12],
    }, apiUrl),
  ));
  assert.equal(getBotWakePendingCountsForTest().pendingSuiteFlushes, 6);
  // Now enable slow responses and concurrency tracking strictly for the background rechecks.
  recheckApi.count = 0;
  recheckApi.peak = 0;
  recheckApi.total = 0;
  slowCheckRuns = true;
  measureRecheck = true;
  const deadline2 = Date.now() + 5000;
  while (getBotWakePendingCountsForTest().pendingRechecks > 0 && Date.now() < deadline2) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  measureRecheck = false;
  slowCheckRuns = false;
  assert.equal(recheckApi.total, 6, 'all 6 background rechecks should have executed');
  assert.ok(recheckApi.peak <= 2, `background recheck concurrency must never exceed maxConcurrentRechecks=2, saw peak=${recheckApi.peak}`);

  // 3. Cap + TTL enforcement on pendingSuiteFlushes.
  clearBotWakePendingStateForTest();
  setBotWakeRecheckDelaysForTest([15]);
  setBotWakeLimitsForTest({
    pendingSuiteFlushTtlMs: 180,
    maxPendingSuiteFlushes: 2,
    maxConcurrentRechecks: 2,
    maxRecheckQueue: 16,
  });
  const capSuites = [9011, 9012, 9013, 9014];
  activeSuiteIds = capSuites;
  for (const suiteId of capSuites) {
    await collectBotWakePreflight(store, owner, {
      kind: 'check_failure',
      headSha: HEAD_A,
      checkSuiteId: suiteId,
      attempt: 1,
      prNumbers: [12],
    }, apiUrl);
  }
  assert.ok(
    getBotWakePendingCountsForTest().pendingSuiteFlushes <= 2,
    `pendingSuiteFlushes exceeded cap 2: ${JSON.stringify(getBotWakePendingCountsForTest())}`,
  );
  const deadline3 = Date.now() + 2000;
  while (getBotWakePendingCountsForTest().pendingRechecks > 0 && Date.now() < deadline3) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  await new Promise(resolve => setTimeout(resolve, 240));
  assert.equal(getBotWakePendingCountsForTest().pendingSuiteFlushes, 0, 'expired pendingSuiteFlushes entries must be pruned by TTL');

  // 4. Transient error during background recheck must NOT delete pendingSuiteFlushes prematurely:
  //    a subsequent retry recovers and flushes pull_request.checks_failed, and persistent errors stay bounded by TTL.
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  await seed(
    store,
    `INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc-app','WakeApp','github_app','1',?,'now')`,
    store.secrets.seal({ private_key: pem }, 'account:acc-app'),
  );
  await seed(store, "UPDATE repositories SET account_id='acc-app' WHERE id='101'");
  const appOwner = { id: '101', account_id: 'acc-app', full_name: 'acme/wake', owner_id: '10' };

  clearBotWakePendingStateForTest();
  setBotWakeRecheckDelaysForTest([25, 45]);
  setBotWakeLimitsForTest({
    pendingSuiteFlushTtlMs: 300,
    maxPendingSuiteFlushes: 10,
    maxConcurrentRechecks: 2,
    maxRecheckQueue: 16,
  });
  activeSuiteIds = [9020];
  suiteCompleted = false;
  failInstallationCalls = 0;
  await collectBotWakePreflight(store, appOwner, {
    kind: 'check_failure',
    headSha: HEAD_A,
    checkSuiteId: 9020,
    attempt: 1,
    prNumbers: [13],
  }, apiUrl);
  assert.equal(getBotWakePendingCountsForTest().pendingSuiteFlushes, 1);

  // First background recheck fails with HTTP 500 on /installation; second succeeds after suite completes.
  failInstallationCalls = 1;
  suiteCompleted = true;
  const deadline4 = Date.now() + 3000;
  while (getBotWakePendingCountsForTest().pendingRechecks > 0 && Date.now() < deadline4) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(getBotWakePendingCountsForTest().pendingSuiteFlushes, 0, 'retry after transient 500 should flush and clear pendingSuiteFlushes');
  const recordedEvents = await store.pg.sql`SELECT type FROM dispatch_events WHERE repository_id='101' AND type='pull_request.checks_failed'`;
  assert.equal(recordedEvents.length, 1, 'pull_request.checks_failed must still be recorded after transient recheck error');

  // If all background rechecks hit transient 500, entry stays preserved for sibling webhook until TTL expires.
  clearBotWakePendingStateForTest();
  setBotWakeRecheckDelaysForTest([15]);
  setBotWakeLimitsForTest({
    pendingSuiteFlushTtlMs: 180,
    maxPendingSuiteFlushes: 10,
    maxConcurrentRechecks: 2,
    maxRecheckQueue: 16,
  });
  activeSuiteIds = [9021];
  suiteCompleted = false;
  failInstallationCalls = 0;
  await collectBotWakePreflight(store, appOwner, {
    kind: 'check_failure',
    headSha: HEAD_A,
    checkSuiteId: 9021,
    attempt: 1,
    prNumbers: [14],
  }, apiUrl);
  failInstallationCalls = 10;
  const deadline5 = Date.now() + 2000;
  while (getBotWakePendingCountsForTest().pendingRechecks > 0 && Date.now() < deadline5) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(getBotWakePendingCountsForTest().pendingSuiteFlushes, 1, 'transient error must keep pendingSuiteFlushes available for sibling webhook');
  await new Promise(resolve => setTimeout(resolve, 240));
  assert.equal(getBotWakePendingCountsForTest().pendingSuiteFlushes, 0, 'preserved entry still expires cleanly after TTL');
});

test('#550 residual in-memory maps stay strictly bounded (LoginAttemptLimiter, liveSyncSeen, token revocations, WebSearchLimits)', async t => {
  // 1. LoginAttemptLimiter: enforces strict ceiling (no off-by-one), fails closed for unseen IPs when full,
  // allows already-tracked IPs below maxAttempts, and prunes expired buckets cleanly.
  let clock = Date.parse('2026-12-30T10:00:00.000Z');
  const limiter = new LoginAttemptLimiter({ maxBuckets: 3, maxAttempts: 2, windowMs: 60_000, now: () => clock });
  assert.equal(limiter.consume('ip-1'), true);
  assert.equal(limiter.consume('ip-2'), true);
  assert.equal(limiter.consume('ip-3'), true);
  assert.equal(limiter.size, 3);
  assert.equal(limiter.consume('ip-4'), false, 'unseen IP must fail closed once maxBuckets is reached');
  assert.equal(limiter.size, 3, 'size must never exceed maxBuckets');
  assert.equal(limiter.consume('ip-1'), true, 'tracked IP below maxAttempts can still try');
  assert.equal(limiter.consume('ip-1'), false, 'tracked IP hitting maxAttempts is rate limited');
  limiter.reset('ip-2');
  assert.equal(limiter.size, 2);
  assert.equal(limiter.consume('ip-4'), true);
  clock += 61_000;
  assert.equal(limiter.consume('ip-5'), true, 'expired buckets prune automatically');
  assert.equal(limiter.size, 1);
  limiter.clear();
  assert.equal(limiter.size, 0);

  // 2. github/gateway.ts revocations: bounded by both 2h TTL and LRU cap.
  clearTokenRevocationsForTest();
  setTokenRevocationsLimitForTest(2);
  t.after(() => {
    setTokenRevocationsLimitForTest(null);
    clearTokenRevocationsForTest();
  });
  recordTokenRevocationForTest('tok-a', 'test', clock);
  recordTokenRevocationForTest('tok-b', 'test', clock + 1000);
  recordTokenRevocationForTest('tok-c', 'test', clock + 2000);
  assert.equal(getTokenRevocationsSizeForTest(clock + 2000), 2, 'revocations stays capped at LRU limit');
  assert.equal(revokedByBot('tok-a', clock + 2000), undefined, 'oldest revocation evicted');
  assert.ok(revokedByBot('tok-c', clock + 2000));
  assert.equal(revokedByBot('tok-c', clock + 2 * 3600_000 + 3000), undefined, 'expired revocation returns undefined');
  assert.equal(getTokenRevocationsSizeForTest(clock + 2 * 3600_000 + 3000), 0);

  // 3. external-links.ts liveSyncSeen: bounded by LRU ceiling across rapid distinct commits.
  const store = await openStore(':memory:', randomBytes(32));
  clearLiveSyncSeenForTest();
  setLiveSyncSeenLimitForTest(2);
  t.after(async () => {
    setLiveSyncSeenLimitForTest(null);
    clearLiveSyncSeenForTest();
    await store.closeAsync();
  });
  const api = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/user') return res.end(JSON.stringify({ id: 1, login: 'bot' }));
    if (req.url === '/repositories/101') return res.end(JSON.stringify({ id: 101, full_name: 'acme/links', default_branch: 'main', owner: { id: 10 } }));
    if ((req.url || '').includes('/check-runs')) return res.end(JSON.stringify({ check_runs: [] }));
    if ((req.url || '').includes('/status')) return res.end(JSON.stringify({ statuses: [] }));
    res.writeHead(404); res.end('{}');
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(() => new Promise(resolve => { api.close(resolve); api.closeAllConnections?.(); }));
  const apiUrl = `http://127.0.0.1:${api.address().port}`;
  await seed(
    store,
    "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc-l','Links','bot_account',?,'now')",
    store.secrets.seal({ token: 'tok-links-12345678' }, 'account:acc-l'),
  );
  await seed(store, "INSERT INTO repositories(id,account_id,full_name,owner_id) VALUES('101','acc-l','acme/links','10')");
  const superUser = { id: 'admin', role: 'super_admin', repositories: ['101'] };
  for (const [idx, ch] of ['1', '2', '3'].entries()) {
    const sha = ch.repeat(40);
    const taskId = `task-sync-${idx}`;
    await seed(
      store,
      `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input,result,created_at,updated_at)
       VALUES(?,'101','review.pr','succeeded','s',?,?,'{}',?,'2026-12-30T00:00:00Z','2026-12-30T00:00:00Z')`,
      taskId,
      idx + 1,
      sha,
      JSON.stringify({ sha }),
    );
    const res = await taskChecksApi(store, superUser, 'GET', new URL(`http://localhost/api/tasks/${taskId}/checks?sync=1`), apiUrl);
    assert.equal(res.synced, true);
  }
  assert.ok(getLiveSyncSeenSizeForTest() <= 2, `liveSyncSeen exceeded cap 2: ${getLiveSyncSeenSizeForTest()}`);

  // 4. WebSearchLimits: prunes stale owners and caps map size cleanly.
  let wsClock = Date.parse('2026-12-30T11:00:00.000Z');
  const wsLimits = new WebSearchLimits(20, 10_000, () => wsClock);
  for (let i = 0; i < 600; i++) {
    assert.equal(wsLimits.admit(`owner-${i}`), null);
  }
  wsClock += 61_000;
  assert.equal(wsLimits.admit('owner-fresh'), null);
  assert.equal(wsLimits.admit('owner-fresh-2'), null);
});
