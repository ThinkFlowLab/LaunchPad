import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import {
  DEFAULT_PROGRESS_LOOP_ATTEMPTS_PER_MIN,
  DEFAULT_PROGRESS_STALE_DURATION_MS,
  DEFAULT_PROGRESS_STALE_THRESHOLD,
  formatHeapSpacesSummary,
  formatMemoryDiagnosticLine,
  formatTopGaugesSummary,
  parseCgroupMemoryLimit,
  parseProcSelfStatus,
  progressLoopRecoverThreshold,
  readLinuxProcMetrics,
  registerDefaultRuntimeGauges,
  RuntimeHealthMonitor,
  runtimeHealthConfigFromEnv,
} from '../../../../dist/core/runtime-health.js';
import { StallMonitor } from '../../../../dist/core/stalls.js';
import { SlowStatements } from '../../../../dist/storage/sql-telemetry.js';

const MIB = 1024 * 1024;

function fakeMemory({
  rssMib = 300,
  heapUsedMib = 200,
  heapTotalMib = 256,
  heapLimitMib = 1024,
  externalMib = 16,
  arrayBuffersMib = 8,
  mallocedMib = 12,
} = {}) {
  return {
    rss: rssMib * MIB,
    heapUsed: heapUsedMib * MIB,
    heapTotal: heapTotalMib * MIB,
    external: externalMib * MIB,
    arrayBuffers: arrayBuffersMib * MIB,
    heapSizeLimit: heapLimitMib * MIB,
    usedHeapSize: heapUsedMib * MIB,
    totalHeapSize: heapTotalMib * MIB,
    mallocedMemory: mallocedMib * MIB,
    peakMallocedMemory: mallocedMib * MIB,
    heapSpaces: [
      { name: 'old_space', size_bytes: heapTotalMib * MIB, used_bytes: Math.round(heapUsedMib * 0.85 * MIB), available_bytes: 16 * MIB, physical_bytes: heapTotalMib * MIB },
      { name: 'new_space', size_bytes: 32 * MIB, used_bytes: Math.round(heapUsedMib * 0.1 * MIB), available_bytes: 16 * MIB, physical_bytes: 32 * MIB },
      { name: 'code_space', size_bytes: 16 * MIB, used_bytes: Math.round(heapUsedMib * 0.05 * MIB), available_bytes: 4 * MIB, physical_bytes: 16 * MIB },
    ],
  };
}

function fakeProc({ available = true, rssAnonMib = 220, vmHwmMib = 360, threads = 11, openFds = 48, cgroupLimitMib = null } = {}) {
  return {
    available,
    rss_anon_bytes: available && rssAnonMib !== null ? rssAnonMib * MIB : null,
    vm_hwm_bytes: available && vmHwmMib !== null ? vmHwmMib * MIB : null,
    threads: available ? threads : null,
    open_fds: available ? openFds : null,
    cgroup_memory_limit_bytes: available && cgroupLimitMib !== null ? cgroupLimitMib * MIB : null,
  };
}

test('parseProcSelfStatus and parseCgroupMemoryLimit handle Linux proc, cgroup v1/v2, and unlimited sentinels', () => {
  const sampleStatus = [
    'Name:\tnode',
    'State:\tS (sleeping)',
    'VmHWM:\t  524288 kB',
    'RssAnon:\t  262144 kB',
    'RssFile:\t   32768 kB',
    'Threads:\t14',
  ].join('\n');
  assert.deepEqual(parseProcSelfStatus(sampleStatus), {
    rss_anon_bytes: 262144 * 1024,
    vm_hwm_bytes: 524288 * 1024,
    threads: 14,
  });
  assert.deepEqual(parseProcSelfStatus('Name:\tnode\n'), {
    rss_anon_bytes: null,
    vm_hwm_bytes: null,
    threads: null,
  });

  assert.equal(parseCgroupMemoryLimit('max\n'), null);
  assert.equal(parseCgroupMemoryLimit('9223372036854771712\n'), null); // cgroup v1 unlimited sentinel
  assert.equal(parseCgroupMemoryLimit('4294967296\n'), 4294967296);
  assert.equal(parseCgroupMemoryLimit('not-a-number'), null);
  assert.equal(parseCgroupMemoryLimit('0'), null);
});

test('readLinuxProcMetrics reads /proc and cgroup on Linux and degrades gracefully to null on non-Linux or read failure', async () => {
  const nonLinux = await readLinuxProcMetrics('darwin', {
    readFile: async () => { throw new Error('should not read on darwin'); },
    readdir: async () => { throw new Error('should not readdir on darwin'); },
  });
  assert.deepEqual(nonLinux, {
    available: false,
    rss_anon_bytes: null,
    vm_hwm_bytes: null,
    threads: null,
    open_fds: null,
    cgroup_memory_limit_bytes: null,
  });

  const files = new Map([
    ['/proc/self/status', 'VmHWM:\t102400 kB\nRssAnon:\t51200 kB\nThreads:\t9\n'],
    ['/sys/fs/cgroup/memory.max', '2147483648\n'],
  ]);
  const linux = await readLinuxProcMetrics('linux', {
    readFile: async p => {
      if (!files.has(p)) throw new Error('ENOENT');
      return files.get(p);
    },
    readdir: async p => {
      assert.equal(p, '/proc/self/fd');
      return ['0', '1', '2', '3', '4'];
    },
  });
  assert.deepEqual(linux, {
    available: true,
    rss_anon_bytes: 51200 * 1024,
    vm_hwm_bytes: 102400 * 1024,
    threads: 9,
    open_fds: 5,
    cgroup_memory_limit_bytes: 2147483648,
  });

  const unavailable = await readLinuxProcMetrics('linux', {
    readFile: async () => { throw new Error('EACCES'); },
    readdir: async () => { throw new Error('EACCES'); },
  });
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.rss_anon_bytes, null);
  assert.equal(unavailable.open_fds, null);
});

test('runtimeHealthConfigFromEnv parses overrides and rejects invalid values', () => {
  const defaults = runtimeHealthConfigFromEnv({});
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.intervalMs, 60_000);
  assert.equal(defaults.heapRatioThreshold, 0.75);
  assert.equal(defaults.heapConsecutiveSamples, 3);
  assert.equal(defaults.rssAnonThresholdBytes, null);
  assert.equal(defaults.memoryWatchHeapRatio, 0.5);
  assert.equal(defaults.memoryWatchRssBytes, 2048 * MIB);
  assert.equal(defaults.memoryDiagLogIntervalMs, 15 * 60_000);
  assert.equal(DEFAULT_PROGRESS_LOOP_ATTEMPTS_PER_MIN, 50);
  assert.equal(defaults.progressLoopAttemptsPerMin, 50);
  assert.equal(progressLoopRecoverThreshold(50), 20);
  assert.equal(progressLoopRecoverThreshold(60), 24);
  assert.equal(progressLoopRecoverThreshold(10), 4);
  assert.equal(progressLoopRecoverThreshold(1), 1);
  // One variable limits the pushes (#506). Reminders in the log and the audit keep their own pace, unless pushes are
  // asked for more often than that.
  const paces = env => { const { pushIntervalMs, cooldownMs } = runtimeHealthConfigFromEnv(env); return [pushIntervalMs / 60_000, cooldownMs / 60_000]; };
  assert.deepEqual(paces({}), [240, 30]);
  assert.deepEqual(paces({ BOT_RUNTIME_HEALTH_COOLDOWN_MS: '3600000' }), [60, 30]);
  assert.deepEqual(paces({ BOT_RUNTIME_HEALTH_COOLDOWN_MS: '600000' }), [10, 10]);

  const custom = runtimeHealthConfigFromEnv({
    BOT_RUNTIME_HEALTH_ENABLED: 'false',
    BOT_RUNTIME_HEALTH_INTERVAL_MS: '15000',
    BOT_RUNTIME_HEALTH_HEAP_RATIO_PCT: '80',
    BOT_RUNTIME_HEALTH_HEAP_CONSECUTIVE: '5',
    BOT_RUNTIME_HEALTH_RSS_ANON_MIB: '3072',
    BOT_WEBHOOK_INBOX_PENDING_THRESHOLD: '250',
    BOT_PROGRESS_LOOP_ATTEMPTS_PER_MIN: '80',
    BOT_STALL_ALERT_SINGLE_MS: '8000',
    BOT_SLOW_SQL_ALERT_WINDOW_COUNT: '15',
    BOT_RUNTIME_HEALTH_MEMORY_WATCH_HEAP_PCT: '60',
    BOT_RUNTIME_HEALTH_MEMORY_WATCH_RSS_MIB: '3072',
    BOT_RUNTIME_HEALTH_MEMORY_DIAG_INTERVAL_MS: '300000',
  });
  assert.equal(custom.enabled, false);
  assert.equal(custom.intervalMs, 15_000);
  assert.equal(custom.heapRatioThreshold, 0.8);
  assert.equal(custom.heapConsecutiveSamples, 5);
  assert.equal(custom.rssAnonThresholdBytes, 3072 * MIB);
  assert.equal(custom.webhookInboxPendingThreshold, 250);
  assert.equal(custom.progressLoopAttemptsPerMin, 80);
  assert.equal(custom.stallSingleMs, 8000);
  assert.equal(custom.slowSqlWindowCount, 15);
  assert.equal(custom.memoryWatchHeapRatio, 0.6);
  assert.equal(custom.memoryWatchRssBytes, 3072 * MIB);
  assert.equal(custom.memoryDiagLogIntervalMs, 300_000);

  const disabledDiag = runtimeHealthConfigFromEnv({
    BOT_RUNTIME_HEALTH_MEMORY_WATCH_RSS_MIB: '0',
    BOT_RUNTIME_HEALTH_MEMORY_DIAG_INTERVAL_MS: '0',
  });
  assert.equal(disabledDiag.memoryWatchRssBytes, 0);
  assert.equal(disabledDiag.memoryDiagLogIntervalMs, 0);

  assert.throws(() => runtimeHealthConfigFromEnv({ BOT_RUNTIME_HEALTH_ENABLED: 'maybe' }));
  assert.throws(() => runtimeHealthConfigFromEnv({ BOT_RUNTIME_HEALTH_HEAP_RATIO_PCT: '100' }));
  assert.throws(() => runtimeHealthConfigFromEnv({ BOT_RUNTIME_HEALTH_INTERVAL_MS: '500' }));
  assert.throws(() => runtimeHealthConfigFromEnv({ BOT_RUNTIME_HEALTH_MEMORY_WATCH_HEAP_PCT: '0' }));
  assert.throws(() => runtimeHealthConfigFromEnv({ BOT_RUNTIME_HEALTH_MEMORY_DIAG_INTERVAL_MS: '500' }));
  assert.throws(() => runtimeHealthConfigFromEnv({ BOT_PROGRESS_LOOP_ATTEMPTS_PER_MIN: '0' }));

  // docker/compose.yaml fallback defaults must stay synchronized with code defaults so deployments inherit them.
  const compose = parseYaml(readFileSync('docker/compose.yaml', 'utf8'));
  const botEnv = compose?.services?.bot?.environment ?? {};
  assert.equal(botEnv.BOT_PROGRESS_STALE_THRESHOLD, `\${BOT_PROGRESS_STALE_THRESHOLD:-${DEFAULT_PROGRESS_STALE_THRESHOLD}}`);
  assert.equal(botEnv.BOT_PROGRESS_STALE_DURATION_MS, `\${BOT_PROGRESS_STALE_DURATION_MS:-${DEFAULT_PROGRESS_STALE_DURATION_MS}}`);
  assert.equal(botEnv.BOT_PROGRESS_LOOP_ATTEMPTS_PER_MIN, `\${BOT_PROGRESS_LOOP_ATTEMPTS_PER_MIN:-${DEFAULT_PROGRESS_LOOP_ATTEMPTS_PER_MIN}}`);
});

test('memory high-water requires 3 consecutive samples, deduplicates in cooldown, reminds with incremented sequence, and recovers', async () => {
  const baseMs = Date.parse('2026-12-28T10:00:00.000Z');
  let clock = baseMs;
  let mem = fakeMemory({ heapUsedMib: 800, heapLimitMib: 1024, rssMib: 950 });
  let proc = fakeProc({ rssAnonMib: 820, cgroupLimitMib: 1024 }); // cgroup threshold = 768 MiB
  const notices = [];
  const monitor = new RuntimeHealthMonitor({
    now: () => clock,
    config: { cooldownMs: 30 * 60_000, heapRatioThreshold: 0.75, heapConsecutiveSamples: 3 },
    log: () => {},
    notifier: payload => { notices.push(payload); },
    readMemory: () => mem,
    readProc: async () => proc,
  });
  monitor.registerGauge('custom_queue', () => ({ key: 'custom_queue', label: '测试队列', value: 42, unit: 'count', limit: 100 }));

  // Sample 1 and 2: below consecutive requirement -> ok, zero alerts.
  assert.equal((await monitor.sampleMemory(clock)).highWaterAction, 'ok');
  clock += 60_000;
  assert.equal((await monitor.sampleMemory(clock)).highWaterAction, 'ok');
  assert.equal(notices.length, 0);

  // Sample 3: consecutive >= 3 -> alerts with both heap_ratio and rss_anon reasons.
  clock += 60_000;
  const third = await monitor.sampleMemory(clock);
  assert.equal(third.highWaterAction, 'alerted');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].alertKey, 'runtime_memory_high_water');
  assert.equal(notices[0].kind, 'alert');
  assert.equal(notices[0].sequence, 1);
  assert.match(notices[0].text, /进程内存达到高水位/);
  assert.match(notices[0].text, /old_space/);
  assert.match(notices[0].text, /测试队列 42/);
  const statusAlerting = monitor.status(clock);
  assert.equal(statusAlerting.memory.current.rss_anon_threshold_source, 'cgroup');
  assert.equal(statusAlerting.memory.current.rss_anon_threshold_bytes, Math.round(1024 * MIB * 0.75));
  assert.deepEqual(statusAlerting.memory.alerts.high_water.reasons.sort(), ['heap_ratio', 'rss_anon']);
  assert.equal(statusAlerting.alerts.active_count, 1);

  // Sample 4 inside cooldown -> suppressed.
  clock += 5 * 60_000;
  assert.equal((await monitor.sampleMemory(clock)).highWaterAction, 'suppressed');
  assert.equal(notices.length, 1);

  // After cooldown -> reminder #2 with sequence === 2 (critical for outbox idempotency).
  clock += 25 * 60_000;
  assert.equal((await monitor.sampleMemory(clock)).highWaterAction, 'reminded');
  assert.equal(notices.length, 2);
  assert.equal(notices[1].kind, 'alert');
  assert.equal(notices[1].sequence, 2);
  assert.match(notices[1].text, /已持续约 30\.0 分钟/);

  // Memory drops back -> recovers cleanly.
  clock += 60_000;
  mem = fakeMemory({ heapUsedMib: 300, heapLimitMib: 1024, rssMib: 420 });
  proc = fakeProc({ rssAnonMib: 320, cgroupLimitMib: 1024 });
  assert.equal((await monitor.sampleMemory(clock)).highWaterAction, 'recovered');
  assert.equal(notices.length, 3);
  assert.equal(notices[2].kind, 'recovered');
  assert.match(notices[2].text, /进程内存水位已恢复正常/);
  assert.equal(monitor.status(clock).alerts.active_count, 0);
  assert.ok(monitor.status(clock).alerts.recent_recovered_at);
});

test('memory hourly buckets track peak/avg/latest and evict hours older than 24h', async () => {
  const hour0 = Date.parse('2026-12-28T00:00:00.000Z');
  const hourMs = 3_600_000;
  let heapMib = 100;
  let rssMib = 200;
  const monitor = new RuntimeHealthMonitor({
    config: { windowHours: 24 },
    log: () => {},
    readMemory: () => fakeMemory({ heapUsedMib: heapMib, rssMib, heapLimitMib: 2048 }),
    readProc: async () => fakeProc({ rssAnonMib: rssMib - 50, openFds: 50 }),
  });

  await monitor.sampleMemory(hour0 + 60_000);
  heapMib = 200; rssMib = 300;
  await monitor.sampleMemory(hour0 + hourMs + 60_000);
  heapMib = 400; rssMib = 500;
  await monitor.sampleMemory(hour0 + hourMs + 120_000);

  // At hour 24, hour 0 is outside rolling 24h (hours 1..24) and evicted.
  const hours = monitor.memoryHours(hour0 + 24 * hourMs + 1000);
  assert.equal(hours.length, 1);
  assert.equal(hours[0].hour, new Date(hour0 + hourMs).toISOString());
  assert.equal(hours[0].samples, 2);
  assert.equal(hours[0].heap_used_peak_bytes, 400 * MIB);
  assert.equal(hours[0].heap_used_avg_bytes, 300 * MIB);
  assert.equal(hours[0].heap_used_latest_bytes, 400 * MIB);
  assert.equal(hours[0].rss_peak_bytes, 500 * MIB);
  assert.equal(hours[0].rss_anon_peak_bytes, 450 * MIB);
  assert.equal(hours[0].open_fds_peak, 50);
});

test('memory leak trend detection ignores GC sawtooth spikes and alerts on true monotonic floor growth with top growing gauge', async () => {
  const baseMs = Date.parse('2026-12-28T08:00:00.000Z');
  let clock = baseMs;
  let heapMib = 200;
  let cacheEntries = 10;
  const notices = [];
  const monitor = new RuntimeHealthMonitor({
    now: () => clock,
    config: {
      leakWindowMs: 60 * 60_000,
      leakGrowthBytes: 512 * MIB,
      heapRatioThreshold: 0.95,
      cooldownMs: 30 * 60_000,
    },
    log: () => {},
    notifier: payload => { notices.push(payload); },
    readMemory: () => fakeMemory({ heapUsedMib: heapMib, heapLimitMib: 4096, rssMib: heapMib + 100 }),
    readProc: async () => fakeProc({ available: false }),
  });
  monitor.registerGauge('leaking_cache', () => ({ key: 'leaking_cache', label: '疑似增长缓存', value: cacheEntries, unit: 'count' }));

  // Phase 1: GC sawtooth over 60 minutes (peaks up to 1000 MiB, always drops back to ~200 MiB) -> ZERO leak alerts.
  for (let i = 0; i <= 60; i += 5) {
    clock = baseMs + i * 60_000;
    heapMib = i % 10 === 0 ? 200 : 950;
    const res = await monitor.sampleMemory(clock);
    assert.equal(res.leakAction, 'ok', `GC sawtooth at minute ${i} must not false-alarm`);
  }
  assert.equal(notices.length, 0);

  // Phase 2: Sustained monotonic floor growth from 200 MiB -> 1000 MiB over next 60 minutes while gauge grows.
  const phase2Start = baseMs + 120 * 60_000;
  for (let i = 0; i <= 60; i += 5) {
    clock = phase2Start + i * 60_000;
    heapMib = 200 + Math.round((800 * i) / 60);
    cacheEntries = 10 + i * 10;
    await monitor.sampleMemory(clock);
  }
  const leakAlert = notices.find(n => n.alertKey === 'runtime_memory_leak_trend' && n.kind === 'alert');
  assert.ok(leakAlert, 'sustained monotonic heap floor growth should trigger leak alert');
  assert.match(leakAlert.text, /堆内存持续爬升/);
  assert.match(leakAlert.text, /疑似增长缓存/);
  assert.equal(monitor.status(clock).memory.alerts.leak_trend.alerting, true);

  // Phase 3: Heap drops back to baseline -> recovers cleanly.
  clock += 5 * 60_000;
  heapMib = 210;
  const recovered = await monitor.sampleMemory(clock);
  assert.equal(recovered.leakAction, 'recovered');
  assert.equal(monitor.status(clock).memory.alerts.leak_trend.alerting, false);
});

test('internal gauge registry collects built-in default gauges and isolates throwing custom providers', () => {
  const monitor = new RuntimeHealthMonitor({ log: () => {} });
  registerDefaultRuntimeGauges(monitor, {
    activeTasks: () => 3,
    webhookProcessor: () => ({ activeItems: 2, activeQueues: 2, concurrency: 4 }),
  });
  monitor.registerGauge('broken_gauge', () => { throw new Error('boom'); });

  const gauges = monitor.collectGauges();
  const keys = new Set(gauges.map(g => g.key));
  for (const expected of [
    'pending_suite_flushes',
    'approval_gate_inflight',
    'event_filter_sandbox_queue',
    'action_script_sandbox_queue',
    'board_redaction_worker_queue',
    'public_board_caches',
    'active_tasks',
    'model_gateway_sessions',
    'open_trajectories',
    'webhook_processor_active',
    'task_payload_body_cache',
    'store_audit_queue',
  ]) {
    assert.ok(keys.has(expected), `expected gauge ${expected} to be registered`);
  }
  assert.equal(gauges.find(g => g.key === 'active_tasks').value, 3);
  assert.equal(gauges.find(g => g.key === 'webhook_processor_active').value, 2);
});

test('StallMonitor storm linkage alerts on single >=10s block or >=3 blocks in 5m, reminds after cooldown, and recovers', async t => {
  const baseMs = Date.parse('2026-12-28T12:00:00.000Z');
  let clock = baseMs;
  const notices = [];
  const stalls = new StallMonitor({ stallMs: 2000, now: () => clock, log: () => {} });
  const monitor = new RuntimeHealthMonitor({
    stalls,
    now: () => clock,
    config: {
      cooldownMs: 30 * 60_000,
      stallSingleMs: 10_000,
      stallWindowMs: 5 * 60_000,
      stallWindowCount: 3,
    },
    log: () => {},
    notifier: payload => { notices.push(payload); },
  });
  monitor.attachEventListeners();
  t.after(() => monitor.stop());

  const emitStall = async lateMs => {
    stalls.start(1000);
    stalls.stop();
    clock += 1000 + lateMs;
    stalls.check(clock);
    await monitor.flushEvents();
  };

  // In-flight request carries query string secret; alert must never leak query params.
  const doneReq = stalls.request('GET', '/api/tasks/t1?token=super-secret-query');

  // 2 stalls of 3s each -> below storm threshold (3) and below single threshold (10s).
  await emitStall(3000);
  clock += 30_000;
  await emitStall(3000);
  assert.equal(notices.length, 0);

  // 3rd stall of 3s within 5 minutes -> triggers stall_storm alert.
  clock += 30_000;
  await emitStall(3000);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].alertKey, 'event_loop_stall');
  assert.equal(notices[0].kind, 'alert');
  assert.equal(notices[0].sequence, 1);
  assert.match(notices[0].text, /事件循环出现严重阻塞或卡顿风暴/);
  assert.match(notices[0].text, /\/api\/tasks\/t1/);
  assert.ok(!notices[0].text.includes('super-secret-query'), 'alert text must never leak query string');
  doneReq();

  // After 5+ minutes with no new stalls -> recovery notice.
  clock += 6 * 60_000;
  assert.equal(await monitor.evaluateStallAlerts(clock), 'recovered');
  assert.equal(notices.length, 2);
  assert.equal(notices[1].kind, 'recovered');

  // Single severe stall (>= 10s) triggers immediately.
  clock += 60_000;
  await emitStall(12_000);
  assert.equal(notices.length, 3);
  assert.equal(notices[2].kind, 'alert');
  assert.match(notices[2].text, /单次主线程阻塞 >= 10\.0s/);
  assert.equal(monitor.status(clock).alerts.active.some(a => a.alert_key === 'event_loop_stall'), true);

  // Still stalling past cooldown -> reminder #2 with incremented sequence.
  clock += 30 * 60_000;
  await emitStall(11_000);
  assert.equal(notices.length, 4);
  assert.equal(notices[3].sequence, 2);
  assert.match(notices[3].text, /已持续约 \d+\.\d 分钟/);
});

test('SlowStatements storm linkage alerts on single >=10s SQL or >=20 slow SQL in 5m with sanitized fingerprints only', async t => {
  const baseMs = Date.parse('2026-12-28T13:00:00.000Z');
  let clock = baseMs;
  const notices = [];
  const slow = new SlowStatements({ thresholdMs: 100, logMs: 1000, wallClock: () => clock, log: () => {} });
  const monitor = new RuntimeHealthMonitor({
    slowStatements: slow,
    now: () => clock,
    config: {
      cooldownMs: 30 * 60_000,
      slowSqlSingleMs: 10_000,
      slowSqlWindowMs: 5 * 60_000,
      slowSqlWindowCount: 20,
    },
    log: () => {},
    notifier: payload => { notices.push(payload); },
  });
  monitor.attachEventListeners();
  t.after(() => monitor.stop());

  // 19 slow statements (>= 1s, < 10s) -> no alert yet.
  for (let i = 0; i < 19; i++) {
    clock = baseMs + i * 5000;
    slow.observe({ query: `SELECT * FROM tasks WHERE summary = 'secret-param-${i}' AND id = $1`, sent: 0, complete: 1500, command: 'SELECT' });
  }
  await monitor.flushEvents();
  assert.equal(notices.length, 0);

  // 20th slow statement within 5m -> triggers slow_sql_storm with sanitized fingerprint.
  clock = baseMs + 19 * 5000;
  slow.observe({ query: "SELECT * FROM tasks WHERE summary = 'secret-param-19' AND id = $1", sent: 0, complete: 1500, command: 'SELECT' });
  await monitor.flushEvents();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].alertKey, 'slow_sql_storm');
  assert.equal(notices[0].kind, 'alert');
  assert.equal(notices[0].sequence, 1);
  assert.match(notices[0].text, /SELECT \* FROM tasks WHERE summary = \? AND id = \?/);
  assert.ok(!notices[0].text.includes('secret-param-'), 'slow SQL alert must never leak literal values');

  // After 5+ minutes with no slow SQL -> recovers cleanly.
  clock += 6 * 60_000;
  assert.equal(await monitor.evaluateSlowSqlAlerts(clock), 'recovered');
  assert.equal(notices.length, 2);
  assert.equal(notices[1].kind, 'recovered');

  // Single >= 10s SQL triggers immediately.
  clock += 60_000;
  slow.observe({ query: "UPDATE deliveries SET response = 'top-secret-token' WHERE id = $1", sent: 0, complete: 11_500, command: 'UPDATE' });
  await monitor.flushEvents();
  assert.equal(notices.length, 3);
  assert.equal(notices[2].kind, 'alert');
  assert.match(notices[2].text, /单条 SQL >= 10\.0s/);
  assert.match(notices[2].text, /UPDATE deliveries SET response = \? WHERE id = \?/);
  assert.ok(!notices[2].text.includes('top-secret-token'));
});

test('SlowStatements burst of 100 events coalesces into a single alert evaluation with zero missed alerts', async t => {
  const baseMs = Date.parse('2026-12-28T14:00:00.000Z');
  let clock = baseMs;
  const notices = [];
  const slow = new SlowStatements({ thresholdMs: 100, logMs: 1000, wallClock: () => clock, log: () => {} });
  const monitor = new RuntimeHealthMonitor({
    slowStatements: slow,
    now: () => clock,
    config: {
      cooldownMs: 30 * 60_000,
      slowSqlSingleMs: 10_000,
      slowSqlWindowMs: 5 * 60_000,
      slowSqlWindowCount: 20,
    },
    log: () => {},
    notifier: payload => { notices.push(payload); },
  });
  monitor.attachEventListeners();
  t.after(() => monitor.stop());

  let evalCalls = 0;
  const originalEvaluate = monitor.evaluateSlowSqlAlerts.bind(monitor);
  monitor.evaluateSlowSqlAlerts = async (...args) => {
    evalCalls++;
    return originalEvaluate(...args);
  };

  // Emit 100 slow SQL events synchronously in one burst (including 1 severe >= 10s statement).
  for (let i = 0; i < 100; i++) {
    clock = baseMs + i * 10;
    const duration = i === 42 ? 12_500 : 1_500;
    slow.observe({ query: `SELECT * FROM channel_event_deliveries WHERE id = ${i}`, sent: 0, complete: duration, command: 'SELECT' });
  }
  await monitor.flushEvents();

  assert.equal(evalCalls, 1, 'synchronous burst of 100 slow SQL samples must coalesce into 1 evaluation');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].alertKey, 'slow_sql_storm');
  assert.equal(notices[0].kind, 'alert');
  assert.match(notices[0].text, /慢 SQL 100 条/);
  assert.match(notices[0].text, /单条 SQL >= 10\.0s/);
  const active = monitor.status(clock).alerts.active.find(a => a.alert_key === 'slow_sql_storm');
  assert.ok(active);
  assert.deepEqual([...active.reasons].sort(), ['single_slow_sql', 'slow_sql_storm']);
});

test('SlowStatements storm arriving during an in-flight async notification coalesces into one follow-up evaluation', async t => {
  const baseMs = Date.parse('2026-12-28T15:00:00.000Z');
  let clock = baseMs;
  const notices = [];
  let releaseFirstNotice;
  let notifyStartedResolve;
  const notifyStarted = new Promise(resolve => { notifyStartedResolve = resolve; });
  const firstNoticeGate = new Promise(resolve => { releaseFirstNotice = resolve; });

  const slow = new SlowStatements({ thresholdMs: 100, logMs: 1000, wallClock: () => clock, log: () => {} });
  const monitor = new RuntimeHealthMonitor({
    slowStatements: slow,
    now: () => clock,
    config: {
      cooldownMs: 30 * 60_000,
      slowSqlSingleMs: 10_000,
      slowSqlWindowMs: 5 * 60_000,
      slowSqlWindowCount: 20,
    },
    log: () => {},
    notifier: async payload => {
      notices.push(payload);
      if (notices.length === 1) {
        notifyStartedResolve();
        await firstNoticeGate;
      }
    },
  });
  monitor.attachEventListeners();
  t.after(() => monitor.stop());

  let evalCalls = 0;
  const originalEvaluate = monitor.evaluateSlowSqlAlerts.bind(monitor);
  monitor.evaluateSlowSqlAlerts = async (...args) => {
    evalCalls++;
    return originalEvaluate(...args);
  };

  // Wave 1 (25 slow SQLs of 1.5s) triggers evaluation #1 and pauses inside notifier.
  for (let i = 0; i < 25; i++) {
    clock = baseMs + i * 10;
    slow.observe({ query: `SELECT * FROM tasks WHERE id = ${i}`, sent: 0, complete: 1_500, command: 'SELECT' });
  }
  await notifyStarted;
  assert.equal(evalCalls, 1);

  // Wave 2 (50 slow SQLs including a severe 15s SQL) arrives while evaluation #1 is awaiting notifier.
  for (let i = 0; i < 50; i++) {
    clock = baseMs + 1000 + i * 10;
    const duration = i === 10 ? 15_000 : 1_500;
    slow.observe({ query: `UPDATE tasks SET status = 'queued' WHERE id = ${i}`, sent: 0, complete: duration, command: 'UPDATE' });
  }

  releaseFirstNotice();
  await monitor.flushEvents();

  assert.equal(evalCalls, 2, '50 slow SQL events during in-flight evaluation must coalesce into 1 follow-up');
  const active = monitor.status(clock).alerts.active.find(a => a.alert_key === 'slow_sql_storm');
  assert.ok(active);
  assert.deepEqual([...active.reasons].sort(), ['single_slow_sql', 'slow_sql_storm']);
});

test('StallMonitor burst coalesces alert evaluation and stop() cancels any pending follow-up', async t => {
  const baseMs = Date.parse('2026-12-28T16:00:00.000Z');
  let clock = baseMs;
  const notices = [];
  let releaseNotice;
  let noticeStartedResolve;
  const noticeStarted = new Promise(resolve => { noticeStartedResolve = resolve; });
  const noticeGate = new Promise(resolve => { releaseNotice = resolve; });

  const stalls = new StallMonitor({ stallMs: 2000, now: () => clock, log: () => {} });
  const monitor = new RuntimeHealthMonitor({
    stalls,
    now: () => clock,
    config: {
      cooldownMs: 30 * 60_000,
      stallSingleMs: 10_000,
      stallWindowMs: 5 * 60_000,
      stallWindowCount: 3,
    },
    log: () => {},
    notifier: async payload => {
      notices.push(payload);
      if (notices.length === 1) {
        noticeStartedResolve();
        await noticeGate;
      }
    },
  });
  monitor.attachEventListeners();
  t.after(() => monitor.stop());

  let evalCalls = 0;
  const originalEvaluate = monitor.evaluateStallAlerts.bind(monitor);
  monitor.evaluateStallAlerts = async (...args) => {
    evalCalls++;
    return originalEvaluate(...args);
  };

  // Emit 5 stalls synchronously in one burst.
  for (let i = 0; i < 5; i++) {
    stalls.start(1000);
    stalls.stop();
    clock += 1000 + 3000;
    stalls.check(clock);
  }
  await noticeStarted;
  assert.equal(evalCalls, 1, 'burst of 5 stalls must coalesce into 1 evaluation');

  // Emit more stalls while notifier is paused, then stop() before releasing.
  for (let i = 0; i < 3; i++) {
    stalls.start(1000);
    stalls.stop();
    clock += 1000 + 3000;
    stalls.check(clock);
  }
  const stopping = monitor.stop();
  releaseNotice();
  await stopping;

  assert.equal(evalCalls, 1, 'stop() must cancel queued follow-up stall evaluation');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].alertKey, 'event_loop_stall');
});

test('#550 elevated-memory watch logs concise V8 heapSpaces and Top gauges summaries with rate limiting and status exposure', async () => {
  const baseMs = Date.parse('2026-12-30T10:00:00.000Z');
  let clock = baseMs;
  let mem = fakeMemory({ rssMib: 600, heapUsedMib: 400, heapTotalMib: 512, heapLimitMib: 8192 });
  let proc = fakeProc({ rssAnonMib: 520, openFds: 64 });
  const logs = [];
  const monitor = new RuntimeHealthMonitor({
    now: () => clock,
    config: {
      heapRatioThreshold: 0.75,
      memoryWatchHeapRatio: 0.5,
      memoryWatchRssBytes: 2048 * MIB,
      memoryDiagLogIntervalMs: 15 * 60_000,
    },
    log: (level, line) => { logs.push({ level, line }); },
    readMemory: () => mem,
    readProc: async () => proc,
  });
  monitor.registerGauge('public_board_caches', () => ({ key: 'public_board_caches', label: '公开看板缓存', value: 18, unit: 'count', bytes: 12 * MIB }));
  monitor.registerGauge('open_trajectories', () => ({ key: 'open_trajectories', label: '打开的轨迹文件', value: 7, unit: 'count' }));
  monitor.registerGauge('zero_queue', () => ({ key: 'zero_queue', label: '空队列', value: 0, unit: 'count' }));

  // 1. Normal memory (< 50% heap and < 2048 MiB RSS): silent, but status().memory.diagnostics still exposes concise summaries.
  await monitor.sampleMemory(clock);
  assert.equal(logs.length, 0, 'normal memory must not emit diagnostic snapshot logs');
  const normalStatus = monitor.status(clock);
  assert.match(normalStatus.memory.diagnostics.heap_spaces_summary, /old_space=340\.0\/512\.0MiB/);
  assert.match(normalStatus.memory.diagnostics.top_gauges_summary, /public_board_caches=18\(12\.0MiB\), open_trajectories=7/);
  assert.ok(!normalStatus.memory.diagnostics.top_gauges_summary.includes('zero_queue'));

  // 2. Production-like 5 GiB residency under 8 GiB heap limit (62.5% < 75% alert threshold, but >= 50% watch & >= 2 GiB RSS):
  // emits an immediate concise diagnostic log with heap_spaces and top_gauges without spamming.
  clock += 60_000;
  mem = fakeMemory({ rssMib: 5200, heapUsedMib: 5120, heapTotalMib: 5400, heapLimitMib: 8192 });
  proc = fakeProc({ rssAnonMib: 5050, openFds: 96 });
  const elevated = await monitor.sampleMemory(clock);
  assert.equal(elevated.highWaterAction, 'ok');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, 'info');
  assert.match(logs[0].line, /\[runtime-health\] memory snapshot \(heap_watch,rss_watch\):/);
  assert.match(logs[0].line, /rss=5200\.0MiB rss_anon=5050\.0MiB heap=5120\.0MiB\/8192\.0MiB \(62\.5%\)/);
  assert.match(logs[0].line, /heap_spaces=\[old_space=4352\.0\/5400\.0MiB/);
  assert.match(logs[0].line, /top_gauges=\[public_board_caches=18\(12\.0MiB\), open_trajectories=7\]/);

  // 3. Within 15-minute interval -> suppressed.
  clock += 5 * 60_000;
  await monitor.sampleMemory(clock);
  assert.equal(logs.length, 1);

  // 4. After 15-minute interval -> emits next periodic diagnostic snapshot.
  clock += 10 * 60_000;
  await monitor.sampleMemory(clock);
  assert.equal(logs.length, 2);

  // 5. Oscillating below watch thresholds and back above within 15 minutes must STILL respect the 15-minute rate limit.
  clock += 60_000;
  mem = fakeMemory({ rssMib: 500, heapUsedMib: 300, heapTotalMib: 400, heapLimitMib: 8192 });
  proc = fakeProc({ rssAnonMib: 450, openFds: 50 });
  await monitor.sampleMemory(clock);
  assert.equal(logs.length, 2);

  clock += 60_000;
  mem = fakeMemory({ rssMib: 2500, heapUsedMib: 1500, heapTotalMib: 1800, heapLimitMib: 8192 });
  proc = fakeProc({ rssAnonMib: 2300, openFds: 70 });
  await monitor.sampleMemory(clock);
  assert.equal(logs.length, 2, 'brief dip below watch thresholds must not reset the 15-minute rate limit');

  // After a genuinely quiet period >= 15 minutes since the last log, crossing back above logs immediately.
  clock += 14 * 60_000;
  await monitor.sampleMemory(clock);
  assert.equal(logs.length, 3);
  assert.match(logs[2].line, /memory snapshot \(rss_watch\):/);

  // 6. High-water alert log itself also carries heap_spaces and top_gauges.
  mem = fakeMemory({ rssMib: 7000, heapUsedMib: 6600, heapTotalMib: 7000, heapLimitMib: 8192 });
  proc = fakeProc({ rssAnonMib: 6800, openFds: 110 });
  for (let i = 0; i < 3; i++) {
    clock += 60_000;
    await monitor.sampleMemory(clock);
  }
  const hwWarn = logs.find(entry => entry.level === 'warn' && entry.line.includes('memory high-water alert'));
  assert.ok(hwWarn, 'expected high-water warning log');
  assert.match(hwWarn.line, /heap_spaces=\[old_space=/);
  assert.match(hwWarn.line, /top_gauges=\[public_board_caches=18\(12\.0MiB\)/);

  // Pure helper edge cases.
  assert.equal(formatHeapSpacesSummary([]), 'none');
  assert.equal(formatTopGaugesSummary([{ key: 'k', label: 'l', value: 0, unit: 'count' }]), 'none');
  assert.match(formatMemoryDiagnosticLine(normalStatus.memory.current, [], 'manual'), /top_gauges=\[none\]/);
});
