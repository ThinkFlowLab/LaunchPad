import { ResourceMetrics, RESOURCE_PERIOD_MS } from '../../dist/core/resource-metrics.js';

const GIB = 1024 ** 3, MINUTE = 60_000;
// A repeatable value between 0 and 1 for each series and period, so two runs draw the same curves.
const noise = (seed, index) => { const x = Math.sin(seed * 91.7 + index * 12.9898) * 43758.5453; return x - Math.floor(x); };
// Busy during working hours (UTC+8), quiet at night.
const busy = at => .35 + .65 * Math.max(0, Math.sin(((at / 3_600_000 + 8) % 24 - 7) / 14 * Math.PI));

/**
 * Seven days of monitoring samples for these projects up to `now`, with a gap of an hour, and a `ResourceMetrics` over
 * them that has read its (stand-in) manager twice. `monitors` are the queue monitors it takes two of the queues from.
 */
export async function resourceSamples(store, repositories, monitors = {}, now = Date.now()) {
  const containers = [...repositories.map((id, i) => ({ id: 'work-' + id, kind: 'project', repository_id: id, cpu_limit: 4 + i % 3 * 4, cores: .4 + i * .35, memory: (1.2 + i * .8) * GIB, memory_limit_bytes: (8 + i % 2 * 8) * GIB })),
    { id: 'assistant', kind: 'assistant', cores: .05, memory: .3 * GIB, memory_limit_bytes: 4 * GIB },
    ...[['control-plane', .8, 1.4], ['manager', .1, .2], ['postgres', .5, 3.1]].map(([service, cores, memory]) => ({ id: service, kind: 'service', service, cores, memory: memory * GIB, memory_limit_bytes: 121 * GIB }))];
  const keyOf = row => 'container/local/' + row.kind + (row.kind === 'project' ? '/' + row.repository_id : row.kind === 'service' ? '/' + row.service : '');
  const rows = [], last = Math.floor(now / RESOURCE_PERIOD_MS) * RESOURCE_PERIOD_MS;
  for (let at = last - 7 * 24 * 60 * MINUTE; at < last; at += RESOURCE_PERIOD_MS) {
    const index = at / RESOURCE_PERIOD_MS, load = busy(at), pair = (value, spread = 1.3) => [Number(value.toFixed(2)), Number((value * spread).toFixed(2))];
    if (last - at > 9 * 60 * MINUTE && last - at < 10 * 60 * MINUTE) continue;
    const series = { 'host/local/cpu_percent': pair(8 + load * 40 + noise(1, index) * 12), 'host/local/memory_bytes': pair((38 + load * 30 + noise(2, index) * 3) * GIB, 1.02), 'host/local/load': pair(2 + load * 12),
      'tasks/running': pair(Math.round(load * 6 + noise(3, index) * 2), 1) };
    for (const [i, row] of containers.entries()) { series[keyOf(row) + '/cpu_cores'] = pair(row.cores * load * (.6 + noise(i + 5, index))); series[keyOf(row) + '/memory_bytes'] = pair(row.memory * (.8 + load * .3), 1.05); }
    // One burst of webhooks two hours ago fills the first two queues for half an hour.
    const burst = Math.max(0, 1 - Math.abs(last - at - 130 * MINUTE) / (20 * MINUTE));
    for (const [name, length, age] of [['webhook_inbox', 4 + noise(20, index) * 12 + burst * 460, 2000 + burst * 260_000], ['dispatch_events', 2 + noise(21, index) * 9 + burst * 140, 15_000 + noise(22, index) * 30_000 + burst * 540_000],
      ['channel_inbox', noise(23, index) > .9 ? 2 : 0, noise(23, index) > .9 ? 4000 : 0], ['tasks', Math.floor(load * 4 * noise(24, index)), load * 180_000 * noise(24, index)]]) {
      series[`queue/${name}/length`] = pair(Math.round(length), 1); series[`queue/${name}/age_ms`] = pair(age, 1);
    }
    const received = Math.round(1500 * load + burst * 2500), counts = { webhook_received: received, webhook_queued: Math.round(received * .4), webhook_completed: Math.round(received * .4), webhook_failed: noise(30, index) > .97 ? 3 : 0,
      channel_received: Math.round(load * 3 * noise(31, index)), dispatch_decided: Math.round(load * 6), dispatch_filtered: Math.round(load * 24), tasks_created: Math.round(load * 3 * noise(32, index)),
      tasks_succeeded: Math.round(load * 2.4 * noise(33, index)), tasks_failed: noise(34, index) > .93 ? 1 : 0, tasks_cancelled: noise(35, index) > .95 ? 1 : 0, tasks_succeeded_runtime_ms: Math.round(load * 2.4 * noise(33, index)) * 7 * MINUTE };
    rows.push({ at: new Date(at + 4 * MINUTE).toISOString(), data: { series, counts, cursor: { at: at + RESOURCE_PERIOD_MS, webhook_seq: 0 } } });
  }
  await store.pg.sql`INSERT INTO resource_samples(at, data) SELECT (row->>'at')::timestamptz, row->'data' FROM jsonb_array_elements(${JSON.stringify(rows)}::text::jsonb) row`;
  let clock = now - MINUTE;
  const manager = { async call() {
    const ticks = clock / 10;
    return { sampled_at: new Date(clock).toISOString(), host: { cpus: 32, cpu_total: ticks * 32, cpu_idle: ticks * 19, memory_total_bytes: 121 * GIB, memory_available_bytes: 52 * GIB, load: [13.2, 11.8, 9.4] }, projects: repositories,
      containers: containers.map(({ cores, memory, ...row }) => ({ ...row, cpu_ns: clock * 1e6 * cores, read_at: new Date(clock).toISOString(), memory_bytes: memory, pids: 42 })) };
  } };
  const metrics = new ResourceMetrics({ store, manager, ...monitors, now: () => clock });
  await metrics.sample(); clock = now; await metrics.sample();
  return metrics;
}
