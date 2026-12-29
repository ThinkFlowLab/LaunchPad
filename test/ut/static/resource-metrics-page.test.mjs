import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = ['static/app.js', 'static/views.js', 'static/costs.js', 'static/project.js', 'static/settings.js'];
const MINUTE = 60_000, GIB = 1024 ** 3, STEP = 5 * MINUTE;
const textOf = node => [node.textContent, ...node.children.map(textOf)].join(' ').replace(/\s+/g, ' ').trim();
const settled = () => new Promise(resolve => setTimeout(resolve, 5));

// Six hours of points up to 10:00; `series` and `counts` name the value of each of the last points.
function answer({ series = {}, counts = {}, current = {}, range = '6h' } = {}) {
  const last = Date.parse('2026-12-28T10:00:00.000Z'), points = 72, at = Array.from({ length: points }, (_, i) => last - (points - 1 - i) * STEP);
  const line = values => [...Array(points - values.length).fill(null), ...values];
  return { range, step_ms: STEP, interval_ms: MINUTE, retention_days: 7, first_sample_at: '2026-12-28T09:50:00.000Z', at,
    series: Object.fromEntries(Object.entries(series).map(([key, values]) => [key, { average: line(values), peak: line(values.map(value => value === null ? null : value * 2)) }])),
    counts: Object.fromEntries(Object.entries(counts).map(([key, values]) => [key, line(values)])),
    current: current && { sampled_at: sampled, nodes: [node()], queues: {}, running_tasks: 0, manager_error: null, ...current } };
}
const sampled = '2026-12-28T10:00:00.000Z';
const node = (extra = {}) => ({ node_id: 'local', name: 'main', error: null, read_at: sampled, host, containers_read_at: sampled, containers: [], stopped_projects: [], ...extra });
const host = { cpus: 32, cpu_percent: 12.5, memory_used_bytes: 40 * GIB, memory_total_bytes: 120 * GIB, load: [3, 2, 1] };
const box = (id, extra = {}) => ({ key: 'container/local/project/' + id, node_id: 'local', kind: 'project', repository_id: id, name: 'org/' + id, count: 1, cpu_cores: .5, cpu_limit: 4, memory_bytes: GIB, memory_limit_bytes: 8 * GIB, pids: 9, ...extra });

async function panelFor(respond, mode = 'all') {
  const page = loadConsole(scripts, (method, path) => { if (path.startsWith('/api/storage/metrics')) return respond(path); throw new Error('Unexpected request: ' + method + ' ' + path); });
  page.panel = page.run(`resourceMetricsPanel(renderVersion, { mode: ${JSON.stringify(mode)} })`);
  page.$('settings-panel').append(page.panel);
  await settled();
  page.chart = title => page.panel.querySelectorAll('.resource-chart').find(node => textOf(node).startsWith(title));
  return page;
}
const readout = chart => chart.querySelector('.resource-readout');
const press = (chart, key) => { for (const listener of chart.querySelector('.resource-plot').listeners.keydown) listener({ key, preventDefault() {} }); };

test('axis tops are round values with a round half, for counts, sizes, cores and waits', () => {
  const page = loadConsole(scripts, () => [200, {}]), run = code => page.run(code);
  assert.deepEqual([0, 1, 3, 9, 11, 21, 475, 1000, 157_000].map(value => run(`resourceTop(${value})`)), [2, 2, 4, 10, 20, 40, 600, 1000, 200_000]);
  assert.deepEqual([.03, .35, 3.64].map(value => run(`resourceCoresTop(${value})`)), [.2, .4, 4]);
  assert.equal(run(`resourceSizeTop(${5.1 * GIB})`), 6 * GIB); assert.equal(run('resourceSizeTop(0)'), 2);
  assert.deepEqual([0, 61_000, 40 * MINUTE, 30 * 60 * MINUTE, 9 * 24 * 60 * MINUTE].map(ms => run(`resourceWait(resourceWaitTop(${ms}))`)), ['1 分钟', '2 分钟', '1 小时', '2 天', '10 天']);
  assert.deepEqual([0, 45_400, 90_000, 5_400_000].map(ms => run(`resourceWait(${ms})`)), ['0 秒', '45 秒', '1.5 分钟', '1.5 小时']);
});

test('a line breaks where nothing was sampled, and a lone point still shows', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  assert.equal(page.run('resourcePath([0, 5, null, 10], 10)'), 'M125.0 100.00l0 0L375.0 50.00M875.0 0.00l0 0');
  assert.match(page.run('resourceAreaPath([0, 5, null, 10], 10)'), /^M125\.0 100L125\.0 100\.00L375\.0 50\.00L375\.0 100Z$/);
});

test('resources mode shows KPIs, host CPU/memory/load, container ranking bars and selected container charts', async () => {
  const page = await panelFor(() => [200, answer({ current: { running_tasks: 3, nodes: [node({ stopped_projects: ['org/quiet'],
    containers: [box('a'), box('b', { cpu_cores: null }), { ...box('x'), key: 'container/local/assistant', kind: 'assistant', repository_id: null, name: '', count: 2, cpu_limit: null, memory_limit_bytes: null }] })] },
  series: { 'host/local/cpu_percent': [10, null, 12.5], 'host/local/load': [2, 3], 'container/local/project/a/cpu_cores': [.4, .5], 'container/local/project/b/memory_bytes': [GIB, 2 * GIB] } })], 'resources');
  const shown = textOf(page.panel);
  for (const text of ['12.5% 共 32 核', '33.3% 40 GiB，共 120 GiB', '运行中任务 3', '期间最高 25%', '0.5 核 上限 4 核', '1 GiB 上限 8 GiB', '助手电脑（2 台）', '另有 1 个项目的工作容器没有运行：org/quiet', '监控从', '内存占用排行', 'CPU 占用排行', '系统负载（1 分钟）']) {
    assert.ok(shown.includes(text), text);
  }
  // Does not render queue/throughput sections in resources mode.
  assert.ok(!shown.includes('消息队列积压'));
  assert.ok(!shown.includes('消息与任务处理量'));
  assert.ok(page.chart('org/a 的 CPU'));
  const [first, second] = page.panel.querySelectorAll('.resource-containers button');
  assert.equal(first.getAttribute('aria-pressed'), 'true');
  second.click();
  assert.equal(first.getAttribute('aria-pressed'), 'false');
  assert.equal(second.getAttribute('aria-pressed'), 'true');
  assert.ok(textOf(page.chart('org/b 的 CPU')).includes('没有采样'));
  assert.ok(textOf(page.chart('org/b 的内存')).includes('期间最高 4 GiB'));
  // Ranking bar button selects container in sync with the table.
  const rankBtns = page.panel.querySelectorAll('.resource-rank-item');
  assert.ok(rankBtns.length >= 2);
  rankBtns.find(b => b.dataset.containerKey === 'container/local/project/a').click();
  assert.ok(page.chart('org/a 的 CPU'));
  assert.equal(first.getAttribute('aria-pressed'), 'true');
});

test('the arrow keys read a chart point by point, and a gap says that nothing was sampled', async () => {
  const page = await panelFor(() => [200, answer({ series: { 'host/local/cpu_percent': [10, null, 12.5] } })], 'resources');
  const chart = page.chart('CPU 使用率');
  assert.equal(readout(chart).hidden, true);
  press(chart, 'End'); assert.match(textOf(readout(chart)), /平均 12\.5% 最高 25%$/);
  press(chart, 'ArrowLeft'); assert.match(textOf(readout(chart)), /这段时间没有采样$/);
  press(chart, 'ArrowLeft'); assert.match(textOf(readout(chart)), /平均 10% 最高 20%$/);
  press(chart, 'Escape'); assert.equal(readout(chart).hidden, true);
});

test('queues mode shows interactive 4-queue cards, focused queue charts with alert lines, and expand-all comparison', async () => {
  const queue = (length, wait, alert_length = null, alert_age_ms = null) => ({ length, oldest_age_ms: wait, alert_length, alert_age_ms });
  const page = await panelFor(() => [200, answer({ current: { queues: { webhook_inbox: queue(12, 90_000, 500), dispatch_events: queue(3, 1000, 100, 10 * MINUTE), tasks: queue(0, 0) } },
    series: { 'queue/webhook_inbox/length': [300], 'queue/webhook_inbox/age_ms': [90_000], 'queue/dispatch_events/length': [3], 'queue/dispatch_events/age_ms': [1000] } })], 'queues');
  // Four interactive queue cards are rendered; highest-backlog queue (webhook_inbox) is focused by default.
  const queueCards = page.panel.querySelectorAll('.resource-queue-card');
  assert.equal(queueCards.length, 4);
  assert.equal(queueCards[0].getAttribute('aria-pressed'), 'true');
  const focused = () => page.panel.querySelector('.resource-queue-detail').querySelectorAll('.resource-chart').map(textOf);
  assert.equal(focused().length, 2);
  assert.match(focused()[0], /^积压长度 12 条 期间最高 600 虚线为告警线 500/);
  assert.match(focused()[1], /^最久等待 1\.5 分钟 期间最高 3 分钟/);
  // Clicking another queue card switches the focused pair of charts.
  queueCards[1].click();
  assert.equal(queueCards[1].getAttribute('aria-pressed'), 'true');
  assert.doesNotMatch(focused()[0], /告警线/);
  queueCards[2].click();
  assert.match(focused()[0], /^积压长度 — 没有采样/);
  queueCards[3].click();
  assert.match(focused()[0], /^积压长度 0 条/);
  // Expanding the compare toggle renders all 4 queues (8 charts) together.
  const toggle = page.panel.querySelector('.resource-compare-toggle');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(page.panel.querySelector('.resource-queue-compare').querySelectorAll('.resource-chart').length, 8);
});

test('arrivals and finished work add up per bar with pipeline proportions and totals in legend', async () => {
  const page = await panelFor(() => [200, answer({ counts: { webhook_received: [100, 50, 30], webhook_queued: [40, 20, 10], webhook_completed: [38, 20, 9], webhook_failed: [2, 0, 0], channel_received: [1, 0, 2],
    tasks_succeeded: [1, 1, 1], tasks_failed: [1, 0, 0], tasks_succeeded_runtime_ms: [MINUTE, 3 * MINUTE, 5 * MINUTE] } })], 'queues');
  const shown = textOf(page.panel);
  for (const text of ['入站消息 183 Webhook 180，飞书 3', '已处理的 Webhook 69 其中失败 2', '成功的任务 3 失败 1，成功率 75%', '成功任务平均运行时长 3 分钟', 'Webhook 入站分流', '任务结束构成']) {
    assert.ok(shown.includes(text), text);
  }
  const inbound = page.chart('Webhook 入站');
  assert.match(textOf(inbound), /^Webhook 入站 180 每半小时最多 150 进入收件队列 70 仅存档，不处理 110/);
  press(inbound, 'End'); assert.match(textOf(readout(inbound)), /进入收件队列 10 仅存档，不处理 20 合计 30$/);
  press(inbound, 'ArrowLeft'); assert.match(textOf(readout(inbound)), /进入收件队列 60 仅存档，不处理 90 合计 150$/);
  press(inbound, 'Home'); assert.match(textOf(readout(inbound)), /这段时间没有采样$/);
  // The table repeats the bars, newest first, and leaves what was never counted open.
  const [newest, , oldest] = page.panel.querySelectorAll('details').at(-1).querySelectorAll('tbody tr').map(textOf);
  assert.match(newest, / 10 20 9 0 2 /);
  assert.match(oldest, /— — —/);
});

test('a chosen range is asked for, and a failed read keeps the charts and says so', async () => {
  let failing = false; const asked = [];
  const page = await panelFor(path => { asked.push(path.split('=')[1]); return failing ? [503, { error: 'internal' }] : [200, answer({ range: path.split('=')[1] })]; }, 'resources');
  const [six, day] = page.panel.querySelectorAll('.resource-ranges button'); assert.equal(day.getAttribute('aria-pressed'), 'true');
  six.click(); await settled(); assert.deepEqual(asked, ['24h', '6h']); assert.equal(six.getAttribute('aria-pressed'), 'true');
  failing = true; page.panel.querySelectorAll('.resource-filter button').at(-1).click(); await settled();
  assert.match(textOf(page.panel.querySelector('.resource-filter')), /读取监控数据失败：.*下面是上一次读到的数据/); assert.ok(page.chart('CPU 使用率'));
});

test('without samples, or without a manager, the page says why instead of drawing empty charts', async () => {
  const none = await panelFor(() => [200, answer({ current: null })], 'resources');
  assert.match(textOf(none.panel), /整机与容器监控.*还没有采样/);
  assert.equal(none.panel.querySelectorAll('.resource-chart').length, 0);
  assert.equal(none.panel.querySelector('h2')?.textContent, '整机与容器监控');
  const lost = await panelFor(() => [200, answer({ current: { nodes: [], manager_error: 'manager_unavailable' } })], 'all');
  assert.match(textOf(lost.panel), /读取 manager 失败（manager_unavailable），还没有读到过/); assert.equal(lost.panel.querySelectorAll('.resource-containers').length, 0); assert.ok(lost.chart('积压长度'));
  const then = '2026-12-28T09:30:00.000Z', stale = await panelFor(() => [200, answer({ current: { nodes: [node({ error: 'manager_unavailable', read_at: then, containers_read_at: then, containers: [box('a')] })], manager_error: 'manager_unavailable' }, series: { 'host/local/cpu_percent': [10] } })], 'resources');
  assert.match(textOf(stale.panel), /本次读取 manager 失败（manager_unavailable），整机和容器的当前值是 .* 读到的/); assert.ok(stale.chart('CPU 使用率')); assert.ok(stale.chart('org/a 的 CPU'));
});

test('with several nodes, each failure is named at its node and the containers say which node they run on', async () => {
  const then = '2026-12-28T09:30:00.000Z', far = box('a', { key: 'container/n1/project/a', node_id: 'n1' });
  const page = await panelFor(() => [200, answer({ current: { nodes: [node({ stopped_projects: ['org/a', 'org/quiet'], containers: [box('b')] }),
    node({ node_id: 'n1', name: 'second', error: 'node_offline', read_at: then, containers_read_at: then, containers: [far] }),
    node({ node_id: 'n2', name: 'third', error: 'node_offline', read_at: null, host: null, containers_read_at: null })] } })], 'resources');
  const shown = textOf(page.panel);
  assert.match(shown, /节点 main 在线 CPU 使用率/); assert.match(shown, /节点 second 读取失败 本次读取这个节点失败（node_offline），整机和容器的当前值是 .*? 读到的/); assert.match(shown, /节点 third 读取失败 本次读取这个节点失败（node_offline），还没有读到过/);
  assert.match(shown, /本次没有读到节点 second 的容器列表，下面是 .*? 读到的/); assert.match(shown, /本次没有读到节点 third 的容器列表，稍后自动重试/); assert.doesNotMatch(shown, /节点 main 的容器列表/);
  assert.deepEqual(page.panel.querySelectorAll('.resource-containers button').map(textOf), ['org/b · main', 'org/a · second']);
  // It runs on the second node, so the first one, which it left, does not make it a stopped project.
  assert.match(shown, /另有 1 个项目的工作容器没有运行：org\/quiet/);
});
