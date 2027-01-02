import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

// #75: the 执行记录 card on the project's activity page. It reads `/api/runs` on its own (the status grid above it
// refreshes on a timer), keeps its filter chips, pages with the `before` cursor, and a late answer from a filter the
// reader already left never paints.
const scripts = [
  'static/app/state.js',
  'static/app/states.js',
  'static/app/api.js',
  'static/app/boot.js',
  'static/views/widgets.js',
  'static/views/status-text.js',
  'static/project/fields.js',
  'static/project/task-models.js',
  'static/metrics.js',
  'static/project/activity.js',
];

function collectText(node) {
  if (!node) return '';
  const parts = [];
  if (node.textContent) parts.push(node.textContent);
  for (const child of node.children || []) parts.push(collectText(child));
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20));

const runRow = (over = {}) => ({
  id: 'run-1', seq: 10, task_id: 't1', kind: 'execution', status: 'succeeded', stop_reason: null,
  role: 'dev', role_name: '开发工程师', harness: 'claude_code', started_at: '2026-12-15T01:02:03Z',
  ended_at: '2026-12-15T01:03:03Z', duration_ms: 60000,
  task: { id: 't1', repository_id: '101', kind: 'review.issue', status: 'succeeded', object_number: 7, summary: '修复登录回调' },
  usage: { requests: 3, input_tokens: 100, output_tokens: 40, cached_input_tokens: 10, unpriced_requests: 1, costs: [{ currency: 'USD', cost: 0.5 }] },
  ...over,
});

const project = { id: '101', environment: { running_tasks: [], queued_tasks: [], task_concurrency: 1, tasks: [] } };
const mount = (respond) => {
  const page = loadConsole(scripts, respond);
  // The fake document has no isConnected of its own; the console fixture's convention (see management-history-
  // pagination) is to force it on mounted roots — a real page guarantees exactly that by appending the panel.
  const parts = page.run(`var dispatchCard = () => element('section', ''); current = ${JSON.stringify(project)}; const parts = activitySection(); document.body.append(...parts);
    for (const part of parts) Object.assign(part, { isConnected: true }); parts`);
  return { page, parts };
};
const runsCardOf = parts => parts.find(part => part.id === 'project-runs');
const chipsOf = card => [...card.querySelectorAll('[data-runs-filter]')];

test('the card lists runs with role, harness, timing, usage and stop reason, and links each row to its task', async () => {
  const { page, parts } = mount(async (method, path) => {
    if (path.startsWith('/api/runs?')) return [200, { runs: [runRow()], next_before: null }];
    if (path.startsWith('/api/audit')) return [200, { audit: [] }];
    return [200, {}];
  });
  await settle();
  const card = runsCardOf(parts);
  assert.ok(card, 'the activity section carries the runs card');
  const text = collectText(card);
  assert.match(text, /执行记录/);
  assert.match(text, /检视 Issue #7/);
  assert.match(text, /开发工程师 · Claude Code/);
  assert.match(text, /耗时 1 分 0 秒/);
  assert.match(text, /输入 100 · 输出 40/);
  assert.match(text, /USD 0\.500000/);
  assert.match(text, /1 次未计价/);
  assert.match(text, /修复登录回调/);
  assert.doesNotMatch(text, /无用量记录/);
  // The chips the card offers, with the default view pressed.
  assert.deepEqual(chipsOf(card).map(chip => chip.textContent), ['全部', '运行中', '异常']);
  assert.deepEqual(chipsOf(card).map(chip => chip.getAttribute('aria-pressed')), ['true', 'false', 'false']);
  assert.ok(page.requests.some(request => request === 'GET /api/runs?repository_id=101&limit=20'));
});

test('a fault row says why it stopped, and a row without usage says so instead of zeroes', async () => {
  const { parts } = mount(async (method, path) => {
    if (path.startsWith('/api/runs?')) {
      return [200, { runs: [runRow({ id: 'run-f', status: 'fault', stop_reason: 'model_unavailable', usage: null, role_name: null, role: null, harness: null, duration_ms: null, started_at: null, task: { id: 't2', kind: 'task.request', object_number: null, summary: null } })], next_before: null }];
    }
    if (path.startsWith('/api/audit')) return [200, { audit: [] }];
    return [200, {}];
  });
  await settle();
  const card = runsCardOf(parts), text = collectText(card);
  assert.match(text, /中止/);
  assert.match(text, /model_unavailable/);
  assert.match(text, /未指派角色 · —/);
  assert.match(text, /无用量记录/);
  assert.match(text, /普通任务/);
  assert.doesNotMatch(text, /undefined/);
});

test('the cursor pages with 加载更多, and the chips re-read with the filter the reader chose', async () => {
  let served = 0;
  const { page, parts } = mount(async (method, path) => {
    if (path.startsWith('/api/runs?')) {
      served += 1;
      if (served === 1) return [200, { runs: [runRow({ id: 'r1', seq: 30 })], next_before: 30 }];
      if (path.includes('before=30')) return [200, { runs: [runRow({ id: 'r2', seq: 5 })], next_before: null }];
      return [200, { runs: [], next_before: null }];
    }
    if (path.startsWith('/api/audit')) return [200, { audit: [] }];
    return [200, {}];
  });
  await settle();
  const card = runsCardOf(parts);
  assert.match(collectText(card), /已显示 1 条，可能还有更多/);
  assert.match(collectText(card), /检视 Issue #7/);
  const more = [...card.querySelectorAll('button')].find(btn => btn.textContent === '加载更多');
  assert.ok(more, 'the card offers 加载更多 while a cursor remains');
  more.click();
  await settle();
  assert.ok(page.requests.some(request => request === 'GET /api/runs?repository_id=101&limit=20&before=30'), 'the second page follows the cursor');
  assert.match(collectText(card), /已显示 2 条/);
  assert.doesNotMatch(collectText(card), /加载更多/);

  const running = chipsOf(card).find(chip => chip.textContent === '运行中');
  running.click();
  await settle();
  assert.ok(page.requests.some(request => request === 'GET /api/runs?repository_id=101&limit=20&status=running'));
  assert.match(collectText(card), /这个筛选下没有执行记录/);
  assert.deepEqual(chipsOf(card).map(chip => chip.getAttribute('aria-pressed')), ['false', 'true', 'false']);
});

test('a failed read is one error card with its own retry', async () => {
  const { parts } = mount(async () => [500, { error: 'boom' }]);
  await settle();
  const card = runsCardOf(parts);
  assert.match(collectText(card), /执行记录读取失败/);
  const retry = [...card.querySelectorAll('button')].find(btn => btn.textContent === '重新加载');
  assert.ok(retry, 'the error offers the card\'s own retry');
});

test('a late answer from a filter the reader already left never paints', async () => {
  let releaseSecond, secondServed = false, reads = 0;
  const second = new Promise(resolve => { releaseSecond = resolve; });
  const { parts } = mount(async (method, path) => {
    if (path.startsWith('/api/audit')) return [200, { audit: [] }];
    if (path.startsWith('/api/runs?')) {
      reads += 1;
      // The first read (all) answers at once; the second (运行中) hangs until the test releases it, by which time the
      // reader has already switched back to 全部 and taken the third answer.
      if (reads === 2) { secondServed = true; await second; return [200, { runs: [runRow({ id: 'late', task: { id: 't9', kind: 'review.issue', object_number: 9, summary: '迟到响应不该上屏' } })], next_before: null }]; }
      return [200, { runs: [runRow({ id: 'now', task: { id: 't8', kind: 'review.issue', object_number: 8, summary: reads === 1 ? '第一页' : '及时响应' } })], next_before: null }];
    }
    return [200, {}];
  });
  await settle();
  const card = runsCardOf(parts);
  assert.match(collectText(card), /第一页/);
  chipsOf(card).find(chip => chip.textContent === '运行中').click();
  await settle();
  assert.ok(secondServed, 'the second read is the one in flight');
  chipsOf(card).find(chip => chip.textContent === '全部').click();
  await settle();
  releaseSecond();
  await settle();
  const text = collectText(card);
  assert.match(text, /及时响应/);
  assert.doesNotMatch(text, /迟到响应不该上屏/);
});

test('a late failure from 加载更多 never paints on the filter the reader already switched to', async () => {
  let rejectMore;
  const morePending = new Promise((_, reject) => { rejectMore = reject; });
  let startedMore;
  const moreStarted = new Promise(resolve => { startedMore = resolve; });
  let reads = 0;
  const { parts } = mount(async (method, path) => {
    if (path.startsWith('/api/audit')) return [200, { audit: [] }];
    if (path.startsWith('/api/runs?')) {
      reads += 1;
      if (reads === 1) return [200, { runs: [runRow({ id: 'r1', seq: 30 })], next_before: 30 }];
      if (path.includes('before=30')) { startedMore(); await morePending; return [200, { runs: [], next_before: null }]; }
      return [200, { runs: [], next_before: null }];
    }
    return [200, {}];
  });
  await settle();
  const card = runsCardOf(parts);
  const more = [...card.querySelectorAll('button')].find(btn => btn.textContent === '加载更多');
  assert.ok(more);
  more.click();
  await moreStarted;
  chipsOf(card).find(chip => chip.textContent === '运行中').click();
  await settle();
  rejectMore(new Error('network down'));
  await settle();
  const text = collectText(card);
  assert.match(text, /这个筛选下没有执行记录/);
  assert.doesNotMatch(text, /network down|加载失败|读取失败/);
});

test('a project with no runs says so in the default view', async () => {
  const { parts } = mount(async (method, path) => {
    if (path.startsWith('/api/runs?')) return [200, { runs: [], next_before: null }];
    if (path.startsWith('/api/audit')) return [200, { audit: [] }];
    return [200, {}];
  });
  await settle();
  assert.match(collectText(runsCardOf(parts)), /这个项目还没有执行记录/);
});
