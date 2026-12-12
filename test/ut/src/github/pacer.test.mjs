import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {
  classifyGithubRequest,
  configureGithubPacing,
  DEFAULT_GITHUB_PACING,
  DISABLED_GITHUB_PACING,
  GithubPacer,
  GithubPacerBlockedError,
  GithubPacerDeferredError,
  githubPacingConfig,
  initialGithubPacingConfig,
  resetGithubPacingConfig,
} from '../../../../dist/github/pacer.js';
import {
  blockedUntil,
  installationBucket,
  observe,
  parseRetryAfterMs,
  refused,
} from '../../../../dist/github/rate-limits.js';

function fakeClock(start = 1_700_000_000_000) {
  let now = start;
  const sleeps = [];
  return {
    now: () => now,
    advance: ms => { now += ms; },
    sleep: async ms => {
      sleeps.push(ms);
      now += ms;
    },
    sleeps,
  };
}

test('classifyGithubRequest separates REST reads/writes, GraphQL queries/mutations, and token/rate_limit routes', () => {
  assert.deepEqual(classifyGithubRequest('GET', '/repos/a/b/pulls/1'), { lane: 'read', points: 1, countTowardsWriteCaps: false, resource: 'core' });
  assert.deepEqual(classifyGithubRequest('POST', '/repos/a/b/issues/1/comments', { body: 'hi' }), { lane: 'write', points: 5, countTowardsWriteCaps: true, resource: 'core' });
  assert.deepEqual(classifyGithubRequest('PATCH', '/repos/a/b/issues/comments/9', { body: 'hi' }), { lane: 'write', points: 5, countTowardsWriteCaps: true, resource: 'core' });
  assert.deepEqual(classifyGithubRequest('DELETE', '/repos/a/b/issues/1/labels/x'), { lane: 'write', points: 5, countTowardsWriteCaps: true, resource: 'core' });
  assert.deepEqual(classifyGithubRequest('GET', '/rate_limit'), { lane: 'read', points: 0, countTowardsWriteCaps: false, resource: 'core' });
  assert.deepEqual(classifyGithubRequest('DELETE', '/installation/token'), { lane: 'read', points: 0, countTowardsWriteCaps: false, resource: 'core' });
  assert.deepEqual(classifyGithubRequest('POST', '/app/installations/55/access_tokens', {}), { lane: 'read', points: 1, countTowardsWriteCaps: false, resource: 'core' });
  assert.deepEqual(
    classifyGithubRequest('POST', '/graphql', { query: 'query { viewer { login } }' }),
    { lane: 'read', points: 1, countTowardsWriteCaps: false, resource: 'graphql' },
  );
  assert.deepEqual(
    classifyGithubRequest('POST', '/graphql', { query: '# comment\n  mutation($id:ID!) { resolveReviewThread(input:{threadId:$id}) { thread { id } } }' }),
    { lane: 'write', points: 5, countTowardsWriteCaps: true, resource: 'graphql' },
  );
  assert.deepEqual(
    classifyGithubRequest('GET', '/search/issues?q=repo:a/b+is:open'),
    { lane: 'read', points: 1, countTowardsWriteCaps: false, resource: 'search' },
  );
});

test('GithubPacer serializes concurrent writes per bucket with minWriteIntervalMs spacing', async () => {
  const pacer = new GithubPacer();
  const clock = fakeClock();
  const bucket = installationBucket('acc-1', '55', 'org-a');
  const config = {
    minWriteIntervalMs: 1500,
    maxWritesPerMinute: 30,
    maxWritesPerHour: 250,
    maxPointsPerMinute: 450,
    maxReadConcurrency: 4,
    maxInlineWaitMs: 20_000,
    now: clock.now,
    sleep: clock.sleep,
  };
  const spec = classifyGithubRequest('POST', '/repos/org-a/repo/issues/1/comments');
  let active = 0;
  let maxActive = 0;
  const starts = [];

  await Promise.all([1, 2, 3].map(idx => pacer.run(bucket, spec, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    starts.push({ idx, at: clock.now() });
    clock.advance(100);
    active -= 1;
    return idx;
  }, { config })));

  assert.equal(maxActive, 1, 'writes must run strictly serially');
  assert.deepEqual(starts.map(s => s.idx), [1, 2, 3], 'writes must preserve FIFO order');
  assert.equal(starts[1].at - (starts[0].at + 100), 1500);
  assert.equal(starts[2].at - (starts[1].at + 100), 1500);
  assert.deepEqual(clock.sleeps, [1500, 1500]);

  const snap = pacer.snapshot(bucket.key, clock.now(), config);
  assert.equal(snap.writes_last_minute, 3);
  assert.equal(snap.writes_last_hour, 3);
  assert.equal(snap.points_last_minute, 15);
  assert.equal(snap.active_write, false);
  assert.equal(snap.queued_writes, 0);
});

test('GithubPacer bounds concurrent reads per bucket in FIFO order', async () => {
  const pacer = new GithubPacer();
  const bucket = installationBucket('acc-1', '55', 'org-a');
  const config = {
    minWriteIntervalMs: 0,
    maxWritesPerMinute: 0,
    maxWritesPerHour: 0,
    maxPointsPerMinute: 0,
    maxReadConcurrency: 2,
    maxInlineWaitMs: 5000,
  };
  const spec = classifyGithubRequest('GET', '/repos/org-a/repo/pulls/1');
  let active = 0;
  let maxActive = 0;
  const order = [];
  const gates = [];

  const tasks = [1, 2, 3, 4].map(idx => pacer.run(bucket, spec, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    order.push(idx);
    await new Promise(resolve => { gates.push(resolve); });
    active -= 1;
    return idx;
  }, { config }));

  // Wait a microtask tick so the first two acquire slots and the rest queue.
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(active, 2);
  assert.equal(pacer.snapshot(bucket.key, Date.now(), config).queued_reads, 2);

  while (order.length < 4 || gates.length > 0) {
    const release = gates.shift();
    if (release) release();
    await Promise.resolve();
    await Promise.resolve();
  }
  await Promise.all(tasks);
  assert.equal(maxActive, 2);
  assert.deepEqual(order, [1, 2, 3, 4]);
});

test('GithubPacer enforces per-minute/per-hour write caps and defers long waits cleanly', async () => {
  const pacer = new GithubPacer();
  const clock = fakeClock();
  const bucket = installationBucket('acc-1', '77', 'org-b');
  const spec = classifyGithubRequest('POST', '/repos/org-b/repo/issues/1/comments');
  const config = {
    minWriteIntervalMs: 0,
    maxWritesPerMinute: 2,
    maxWritesPerHour: 3,
    maxPointsPerMinute: 450,
    maxReadConcurrency: 4,
    maxInlineWaitMs: 10_000,
    now: clock.now,
    sleep: clock.sleep,
  };

  await pacer.run(bucket, spec, async () => 'w1', { config });
  clock.advance(5000);
  await pacer.run(bucket, spec, async () => 'w2', { config });

  // 3rd write within 1 minute needs 55s > maxInlineWaitMs (10s) -> deferred immediately.
  await assert.rejects(
    pacer.run(bucket, spec, async () => 'w3', { config }),
    err => err instanceof GithubPacerDeferredError && err.reason === 'writes_per_minute' && err.waitMs === 55_000,
  );

  // Advance to 52s (8s remaining <= 10s maxInlineWaitMs) -> waits inline and runs.
  clock.advance(47_000);
  const r3 = await pacer.run(bucket, spec, async () => 'w3', { config });
  assert.equal(r3, 'w3');
  assert.deepEqual(clock.sleeps, [8000]);

  // 4th write hits hourly cap (3/hr) -> deferred until first write expires at +3600s.
  await assert.rejects(
    pacer.run(bucket, spec, async () => 'w4', { config }),
    err => err instanceof GithubPacerDeferredError && err.reason === 'writes_per_hour' && err.waitMs > 3_500_000,
  );
});

test('GithubPacer aborts queued followers without invoking fn when an active blockedUntil window appears', async () => {
  const pacer = new GithubPacer();
  const clock = fakeClock();
  const bucket = installationBucket('acc-1', '88', 'org-c');
  const spec = classifyGithubRequest('POST', '/repos/org-c/repo/issues/1/comments');
  const config = {
    minWriteIntervalMs: 1000,
    maxWritesPerMinute: 30,
    maxWritesPerHour: 250,
    maxPointsPerMinute: 450,
    maxReadConcurrency: 4,
    maxInlineWaitMs: 20_000,
    now: clock.now,
    sleep: clock.sleep,
  };

  let blocked = null;
  let secondCalled = false;
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });

  const p1 = pacer.run(bucket, spec, async () => {
    await firstGate;
    // Simulate GitHub returning 429 secondary rate limit on request #1.
    blocked = clock.now() + 60_000;
    return 'first-hit-limit';
  }, { config, checkBlocked: () => blocked });

  const p2 = pacer.run(bucket, spec, async () => {
    secondCalled = true;
    return 'should-not-run';
  }, { config, checkBlocked: () => blocked });

  releaseFirst();
  assert.equal(await p1, 'first-hit-limit');
  await assert.rejects(p2, err => err instanceof GithubPacerBlockedError && err.until === blocked);
  assert.equal(secondCalled, false, 'queued follower must never send into an active rate limit');
});

test('parseRetryAfterMs handles seconds and HTTP-date; silent secondary refusals escalate exponentially and reset on 2xx', async t => {
  const now = Date.parse('2026-12-05T10:00:00.000Z');
  assert.equal(parseRetryAfterMs('45', now), 45_000);
  assert.equal(parseRetryAfterMs('Sat, 05 Dec 2026 10:02:00 GMT', now), 120_000);
  assert.equal(parseRetryAfterMs('invalid-date', now), null);

  const store = await openStore(':memory:', Buffer.alloc(32, 7));
  t.after(() => store.close());
  const bucket = installationBucket('acc-1', '99', 'org-exp');

  // Consecutive silent secondary refusals without Retry-After escalate 1m -> 2m -> 4m -> 8m -> 15m.
  const backoffsMin = [];
  for (let i = 0; i < 5; i++) {
    const res = await refused(store, bucket, new Headers(), now + i * 1000, 'core');
    assert.equal(res.reported, false);
    backoffsMin.push(Math.round((res.until - (now + i * 1000)) / 60_000));
  }
  assert.deepEqual(backoffsMin, [1, 2, 4, 8, 15]);
  assert.ok(await blockedUntil(store, bucket, now) >= now + 15 * 60_000);

  // A successful 200 response resets the secondary strike counter back to 1m.
  await observe(store, bucket, new Headers({ 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(Math.floor((now + 3600_000) / 1000)) }), 200);
  const resetAfterOk = await refused(store, bucket, new Headers(), now + 10_000, 'core');
  assert.equal(Math.round((resetAfterOk.until - (now + 10_000)) / 60_000), 1);
});

test('finishInstallationSync aligns retry next_attempt with active github_rate_limits cooldown', async t => {
  const { claimInstallationSync, finishInstallationSync } = await import('../../../../dist/installations/projection.js');
  const store = await openStore(':memory:', Buffer.alloc(32, 7));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc-rl','app','github_app','1','{}','2026-12-05T00:00:00Z')");
  const claim = await claimInstallationSync(store, 'acc-rl');
  assert.ok(claim);
  const now = Date.now();
  const bucket = installationBucket('acc-rl', '88', 'acme');
  await refused(store, bucket, new Headers({ 'retry-after': '180' }), now, 'core');
  await finishInstallationSync(store, claim, new Error('github_http_429'));
  const [job] = await store.pg.sql`SELECT state,next_attempt,last_error FROM account_syncs WHERE account_id=${'acc-rl'}`;
  assert.equal(job.state, 'retry');
  assert.equal(job.last_error, 'github_http_429');
  const nextAttempt = job.next_attempt.getTime();
  assert.ok(nextAttempt >= now + 175_000, `expected next_attempt >= now+175s, got delta ${nextAttempt - now}ms`);
});

test('GithubPacer overview aggregates 60-minute timeline, reads/writes, deferred/blocked counts, and bucket states', async () => {
  const pacer = new GithubPacer();
  const clock = fakeClock(Date.parse('2026-12-05T14:00:00.000Z'));
  const cfg = {
    minWriteIntervalMs: 1000,
    maxWritesPerMinute: 2,
    maxWritesPerHour: 20,
    maxPointsPerMinute: 100,
    maxReadConcurrency: 4,
    maxInlineWaitMs: 5000,
    now: clock.now,
    sleep: clock.sleep,
  };
  const b1 = installationBucket('acc-1', '10', 'org-alpha');
  const b2 = installationBucket('acc-1', '20', 'org-beta');
  const writeSpec = classifyGithubRequest('POST', '/repos/a/b/issues/1/comments');
  const readSpec = classifyGithubRequest('GET', '/repos/a/b/pulls/1');

  await pacer.run(b1, readSpec, async () => 'r1', { config: cfg });
  await pacer.run(b1, writeSpec, async () => 'w1', { config: cfg });
  await pacer.run(b1, writeSpec, async () => 'w2', { config: cfg });
  // Third write in the same minute exceeds maxWritesPerMinute=2 -> deferred.
  await assert.rejects(pacer.run(b1, writeSpec, async () => 'w3', { config: cfg }), GithubPacerDeferredError);
  // Blocked check increments blocked_last_hour and timeline blocked counter.
  await assert.rejects(
    pacer.run(b2, readSpec, async () => 'b1', { config: cfg, checkBlocked: () => clock.now() + 60_000 }),
    GithubPacerBlockedError,
  );
  pacer.recordBlocked(b2, clock.now());

  const ov = pacer.overview(clock.now(), cfg);
  assert.equal(ov.timeline.length, 60);
  assert.equal(ov.totals.writes_last_minute, 2);
  assert.equal(ov.totals.writes_last_hour, 2);
  assert.equal(ov.totals.reads_last_minute, 1);
  assert.equal(ov.totals.reads_last_hour, 1);
  assert.equal(ov.totals.points_last_minute, 11);
  assert.equal(ov.totals.deferred_last_hour, 1);
  assert.equal(ov.totals.blocked_last_hour, 2);
  assert.equal(ov.buckets.length, 2);
  const lastBin = ov.timeline.at(-1);
  assert.deepEqual([lastBin.writes, lastBin.reads, lastBin.points, lastBin.deferred, lastBin.blocked], [2, 1, 11, 1, 2]);
});

test('GithubPacer enforces platform-wide global read concurrency and global points/min across distinct buckets', async () => {
  const pacer = new GithubPacer();
  const clock = fakeClock();
  const b1 = installationBucket('acc-1', '101', 'org-1');
  const b2 = installationBucket('acc-2', '202', 'org-2');
  const readSpec = classifyGithubRequest('GET', '/repos/a/b/issues');

  // 1. Global read concurrency cap = 2 across 2 buckets (each bucket allows 4, global caps total at 2).
  const concCfg = {
    minWriteIntervalMs: 0,
    maxWritesPerMinute: 0,
    maxWritesPerHour: 0,
    maxPointsPerMinute: 0,
    maxReadConcurrency: 4,
    maxGlobalReadConcurrency: 2,
    maxGlobalPointsPerMinute: 0,
    maxInlineWaitMs: 5000,
  };
  let active = 0;
  let maxActive = 0;
  const releases = [];
  const work = [b1, b2, b1, b2].map((b, i) => pacer.run(b, readSpec, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => { releases.push(resolve); });
    active -= 1;
    return i;
  }, { config: concCfg }));

  await Promise.resolve();
  await Promise.resolve();
  assert.equal(active, 2, 'global concurrency cap must bound reads across buckets');
  while (releases.length > 0 || active > 0) {
    const fn = releases.shift();
    if (fn) fn();
    await Promise.resolve();
    await Promise.resolve();
  }
  await Promise.all(work);
  assert.equal(maxActive, 2);

  // 2. Global points/min cap = 3 across distinct buckets defers 4th read when wait exceeds maxInlineWaitMs.
  const ptsPacer = new GithubPacer();
  const ptsCfg = {
    minWriteIntervalMs: 0,
    maxWritesPerMinute: 0,
    maxWritesPerHour: 0,
    maxPointsPerMinute: 100,
    maxReadConcurrency: 4,
    maxGlobalReadConcurrency: 12,
    maxGlobalPointsPerMinute: 3,
    maxInlineWaitMs: 10_000,
    now: clock.now,
    sleep: clock.sleep,
  };
  await ptsPacer.run(b1, readSpec, async () => 'p1', { config: ptsCfg });
  clock.advance(1000);
  await ptsPacer.run(b2, readSpec, async () => 'p2', { config: ptsCfg });
  clock.advance(1000);
  await ptsPacer.run(b1, readSpec, async () => 'p3', { config: ptsCfg });
  await assert.rejects(
    ptsPacer.run(b2, readSpec, async () => 'p4', { config: ptsCfg }),
    err => err instanceof GithubPacerDeferredError && err.reason === 'global_points_per_minute',
  );
});

test('initialGithubPacingConfig respects BOT_GITHUB_PACING_DISABLED and BOT_GITHUB_WRITE_INTERVAL_MS while keeping production defaults intact', t => {
  t.after(() => resetGithubPacingConfig());
  // Production default keeps 1.5s write spacing and full caps when test disable flag is absent.
  assert.deepEqual(initialGithubPacingConfig({}), DEFAULT_GITHUB_PACING);
  assert.equal(DEFAULT_GITHUB_PACING.minWriteIntervalMs, 1500);
  // Explicit BOT_GITHUB_WRITE_INTERVAL_MS=0 overrides write interval without clearing other caps.
  assert.equal(initialGithubPacingConfig({ BOT_GITHUB_WRITE_INTERVAL_MS: '0' }).minWriteIntervalMs, 0);
  assert.equal(initialGithubPacingConfig({ BOT_GITHUB_WRITE_INTERVAL_MS: '0' }).maxWritesPerMinute, DEFAULT_GITHUB_PACING.maxWritesPerMinute);
  // Invalid values fall back safely so src/main.ts performs strict startup validation.
  assert.equal(initialGithubPacingConfig({ BOT_GITHUB_WRITE_INTERVAL_MS: '-5' }).minWriteIntervalMs, DEFAULT_GITHUB_PACING.minWriteIntervalMs);
  // BOT_GITHUB_PACING_DISABLED=1 / true zeroes all pacing caps and delays for loopback tests.
  assert.deepEqual(initialGithubPacingConfig({ BOT_GITHUB_PACING_DISABLED: '1' }), DISABLED_GITHUB_PACING);
  assert.deepEqual(initialGithubPacingConfig({ BOT_GITHUB_PACING_DISABLED: 'true' }), DISABLED_GITHUB_PACING);
  // Explicit configureGithubPacing still overrides even when BOT_GITHUB_PACING_DISABLED=1 is set in the environment.
  configureGithubPacing({ minWriteIntervalMs: 40, maxWritesPerMinute: 2 });
  assert.equal(githubPacingConfig().minWriteIntervalMs, 40);
  assert.equal(githubPacingConfig().maxWritesPerMinute, 2);
  resetGithubPacingConfig();
  assert.deepEqual(githubPacingConfig(), initialGithubPacingConfig(process.env));
});
