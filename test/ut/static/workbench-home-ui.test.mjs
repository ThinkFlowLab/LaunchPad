import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const settle = () => new Promise(resolve => setTimeout(resolve, 25));
const walk = (node, visit) => {
  if (!node) return;
  visit(node);
  for (const child of node.children || []) walk(child, visit);
};
const textOf = (node) => {
  if (!node) return '';
  return [node.textContent || '', ...(node.children || []).map(textOf)].join(' ');
};
const byTestId = (root, id) => {
  let hit = null;
  walk(root, node => { if (!hit && node.dataset?.testid === id) hit = node; });
  return hit;
};
const buttons = (root) => {
  const found = [];
  walk(root, node => { if (node.tagName === 'BUTTON') found.push(node); });
  return found;
};
const anchors = (root) => {
  const found = [];
  walk(root, node => { if (node.tagName === 'A') found.push(node); });
  return found;
};

const sampleWorkbench = {
  counts: { total: 3, decisions: 1, human_reviews: 2, blockers: 0, start_requests: 0 },
  decisions: [{
    id: 'dec-1', task_id: 'task-dec-1', repository_id: '101', full_name: 'acme/app', priority: 'P1',
    source_type: 'issue', object_number: 7, title: '是否需要更换缓存层', waiting_since: '2026-12-18T10:00:00.000Z',
    decision: { kind: 'escalation', question: '是否采用方案 B 的缓存迁移？', options: [{ id: 'A', title: '保持现状' }, { id: 'B', title: '迁移缓存', recommended: true }] },
    can_write_tasks: true, can_respond_directly: true,
  }],
  human_reviews: [
    { repository_id: '101', full_name: 'acme/app', number: 42, title: '修复登录超时', is_bot_pr: false, waiting_since: '2026-12-18T11:00:00.000Z', action_link: '#/inbox', url: 'https://github.com/acme/app/pull/42', findings_count: 1, actionable_findings_count: 1, review_tier: 'actionable', checks: { total: 2, passed: 2, failed: 0, running: 0 } },
    { repository_id: '202', full_name: 'acme/web', number: 43, title: '升级依赖', is_bot_pr: true, waiting_since: '2026-12-18T12:00:00.000Z', url: 'https://github.com/acme/web/pull/43', review_tier: 'ready', checks: { total: 1, passed: 1, failed: 0, running: 0 } },
  ],
};
const sampleTasks = {
  tasks: [{
    id: 'task-run-1', repository_id: '101', full_name: 'acme/app', kind: 'development.issue', status: 'implementing',
    summary: '实现工作台首页', priority: 'P1', object_number: 50, updated_at: '2026-12-19T04:00:00.000Z',
    origin: { source_kind: 'operator' },
  }],
  summary: { all: 4, active: 1, queued: 2, attention: 1, sampled_at: '2026-12-19T04:00:00.000Z' },
};
const sampleHeadline = {
  window: { name: '30d', days: 30, from: '2026-11-19T04:00:00.000Z', to: '2026-12-19T04:00:00.000Z', baseline_from: '2026-10-20T04:00:00.000Z', baseline_to: '2026-11-19T04:00:00.000Z' },
  merged_current: 12, merged_baseline: 14, sufficient: true, rollback_escape: false,
  metrics: [
    { key: 'ready_to_merge', value: 6, baseline: 8, unit: 'hours', direction: 'lower_is_better', ratio: 0.75, status: 'green', sample_count: 12, baseline_sample_count: 14, details: { p90_hours: 10, baseline_p90_hours: 12 } },
    { key: 'review_round_trip', value: 3, baseline: 2.5, unit: 'hours', direction: 'lower_is_better', ratio: 1.2, status: 'yellow', sample_count: 12, baseline_sample_count: 14, details: { round_trip_hours: 2, baseline_round_trip_hours: 2, rounds_p95: 2, baseline_rounds_p95: 2 } },
    { key: 'ai_review_dismissal', value: 25, baseline: 10, unit: 'pct', direction: 'lower_is_better', ratio: 2.5, status: 'red', sample_count: 8, baseline_sample_count: 9, details: { adoption_rate_pct: 75, baseline_adoption_rate_pct: 90, must_fix_resolution_rate_pct: 80 } },
    { key: 'ci_first_pass', value: 80, baseline: 90, unit: 'pct', direction: 'higher_is_better', ratio: 1.125, status: 'yellow', sample_count: 5, baseline_sample_count: 6, details: { rerun_waste_rate_pct: 10, baseline_rerun_waste_rate_pct: 5 } },
  ],
};
const sampleSnapshot = {
  sampled_at: '2026-12-19T04:00:00.000Z', window: '7d',
  totals: { repositories: 2, breached: 1, attention: 0, healthy: 1, merged_7d: 9, reverts_7d: 1, reverts_30d: 1, fix_forward_30d: 1, high_risk_stale_total: 1, open_non_draft_total: 5, conflicted_total: 1, main_ci_red_repos: 1, nightly_breached_repos: 0 },
  repositories: [
    { repository_id: '101', full_name: 'acme/app', health_status: 'breached', breach_count: 2, attention_count: 0, breaches: [{ severity: 'breach', label: '默认分支 CI 持续红灯' }, { severity: 'breach', label: '高风险 PR 滞留超时' }], merged_7d: 4, reverts_7d_count: 1, high_risk_stale_count: 1, conflicted_count: 1, open_non_draft_count: 3, main_ci_status: 'broken', main_ci_red_hours: 3.5, public_board_url: 'https://boards.example.test/boards/acme/app/', headline: sampleHeadline },
    { repository_id: '202', full_name: 'acme/web', health_status: 'healthy', breach_count: 0, attention_count: 0, breaches: [], merged_7d: 5, reverts_7d_count: 0, high_risk_stale_count: 0, conflicted_count: 0, open_non_draft_count: 2, main_ci_status: 'healthy', main_ci_red_hours: 0, public_board_url: null, headline: sampleHeadline },
  ],
};

function workbenchRespond(overrides = {}) {
  return (method, path) => {
    if (path.startsWith('/api/workbench?')) return overrides.workbench ? overrides.workbench() : [200, sampleWorkbench];
    if (path.startsWith('/api/tasks?')) return overrides.tasks ? overrides.tasks() : [200, sampleTasks];
    if (path.startsWith('/api/pr-metrics/cross-repo-snapshot')) return overrides.snapshot ? overrides.snapshot() : [200, sampleSnapshot];
    throw new Error(`Unexpected request: ${method} ${path}`);
  };
}

function loadWorkbench(respond) {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/workbench.js'], respond);
  page.run(`
    try { Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { return true; } }); } catch {}
    me = { id: 'admin', role: 'super_admin' };
    tab = 'workbench';
    renderVersion = 1;
    location.hash = '#/workbench';
  `);
  return page;
}

test('daily workbench renders three read-only sections from the existing APIs', async () => {
  const page = loadWorkbench(workbenchRespond());
  await page.run('renderConsoleWorkbench(1)');
  await settle();
  const root = page.run('renderConsoleWorkbench ? document.getElementById("console-page") : null');
  const home = byTestId(root, 'workbench-home');
  assert.ok(home, 'workbench home root');
  const shown = textOf(home);
  assert.ok(shown.includes('待我处理'), 'action section');
  assert.ok(shown.includes('进行中 Bot'), 'running section');
  assert.ok(shown.includes('项目与效率速览'), 'project snapshot section');

  const action = byTestId(root, 'workbench-home-action');
  assert.ok(textOf(action).includes('是否采用方案 B 的缓存迁移？'));
  assert.ok(textOf(action).includes('修复登录超时'));
  assert.ok(textOf(action).includes('升级依赖'));
  assert.equal(action.querySelectorAll('.wb-reply-form').length, 0, 'home cards stay read-only');
  assert.equal(action.querySelectorAll('[data-decision-respond-trigger]').length, 0);
  assert.equal(buttons(action).filter(btn => btn.textContent.includes('回复')).length, 0);
  const inboxLink = anchors(action).find(a => a.textContent.includes('查看全部待处理'));
  assert.equal(inboxLink.href, '#/inbox');

  const running = byTestId(root, 'workbench-home-running');
  assert.ok(textOf(running).includes('实现工作台首页'));
  assert.ok(textOf(running).includes('1 运行中 · 2 排队'));
  const taskLink = anchors(running).find(a => a.textContent === '查看任务');
  assert.equal(taskLink.href, '#/tasks/task-run-1');

  const projects = byTestId(root, 'workbench-home-projects');
  assert.ok(textOf(projects).includes('acme/app'));
  assert.ok(textOf(projects).includes('当前告警：默认分支 CI 持续红灯；高风险 PR 滞留超时'));
  const projectLink = anchors(projects).find(a => a.textContent === 'acme/app');
  assert.equal(projectLink.href, '#/projects/101/overview');
  const projectAnchors = anchors(projects);
  assert.ok(projectAnchors.some(a => a.textContent === '查看全部项目 →' && a.href === '#/projects'));
  const headlines = [];
  walk(projects, node => { if (node.dataset?.testid === 'workbench-headline') headlines.push(node); });
  assert.equal(headlines.length, 2, 'efficiency health lamps render on both project cards');
  for (const headline of headlines) {
    assert.equal(headline.className, 'eff-headline eff-headline-compact');
    assert.equal(headline.textContent, '');
  }
  const lamps101 = [];
  walk(headlines[0], node => { if (node.dataset?.metricKey) lamps101.push(node); });
  assert.deepEqual(lamps101.map(l => [l.dataset.metricKey, l.dataset.status]), [
    ['ready_to_merge', 'green'], ['review_round_trip', 'yellow'], ['ai_review_dismissal', 'red'], ['ci_first_pass', 'yellow'],
  ]);
  assert.equal(lamps101[0].href, 'https://boards.example.test/boards/acme/app/#prs');
  assert.equal(lamps101[1].href, 'https://boards.example.test/boards/acme/app/#prs');
  assert.equal(lamps101[2].href, 'https://boards.example.test/boards/acme/app/#prs');
  assert.equal(lamps101[3].href, 'https://boards.example.test/boards/acme/app/#ci');
  assert.equal(lamps101[0].target, '_blank');
  assert.equal(lamps101[0].rel, 'noopener');
  assert.ok((lamps101[0].attributes['aria-label'] || '').includes('Ready→合入耗时：绿灯'));

  const lamps202 = [];
  walk(headlines[1], node => { if (node.dataset?.metricKey) lamps202.push(node); });
  assert.equal(lamps202[0].href, '#/projects/202/integrations?tab=board');
  assert.equal(lamps202[0].target, undefined);

  assert.deepEqual(page.requests, [
    'GET /api/workbench?section=all&limit=50&offset=0',
    'GET /api/tasks?group=active&limit=6&summary=1',
    'GET /api/pr-metrics/cross-repo-snapshot?window=30d',
  ]);
});

test('one failing section keeps the other two sections usable and retries on its own', async () => {
  let workbenchOffline = true;
  const page = loadWorkbench(workbenchRespond({
    workbench: () => workbenchOffline ? [500, { error: 'internal_error' }] : [200, sampleWorkbench],
  }));
  await page.run('renderConsoleWorkbench(1)');
  await settle();
  const root = page.$('console-page');
  const action = byTestId(root, 'workbench-home-action');
  assert.ok(textOf(action).includes('待处理事项未能读取'), textOf(action));
  assert.ok(textOf(action).includes('尚不能判断是否有待处理事项'));
  assert.ok(textOf(byTestId(root, 'workbench-home-running')).includes('实现工作台首页'));
  assert.ok(textOf(byTestId(root, 'workbench-home-projects')).includes('acme/app'));
  assert.equal(page.requests.filter(line => line.startsWith('GET /api/tasks?')).length, 1);

  workbenchOffline = false;
  const retry = buttons(action).find(btn => btn.textContent === '重新加载');
  assert.ok(retry, 'section error offers retry');
  await retry.listeners.click[0]();
  await settle();
  assert.ok(textOf(byTestId(root, 'workbench-home-action')).includes('是否采用方案 B 的缓存迁移？'));
  assert.equal(page.requests.filter(line => line.startsWith('GET /api/workbench?')).length, 2);
  assert.equal(page.requests.filter(line => line.startsWith('GET /api/pr-metrics/cross-repo-snapshot')).length, 1);
});

test('all three sections show their own empty states', async () => {
  const page = loadWorkbench(workbenchRespond({
    workbench: () => [200, { counts: { total: 0, decisions: 0, human_reviews: 0, blockers: 0 }, decisions: [], human_reviews: [], blockers: [] }],
    tasks: () => [200, { tasks: [], summary: { active: 0, queued: 0 } }],
    snapshot: () => [200, { totals: { repositories: 0, breached: 0, attention: 0, merged_7d: 0, high_risk_stale_total: 0 }, repositories: [] }],
  }));
  await page.run('renderConsoleWorkbench(1)');
  await settle();
  const root = page.$('console-page');
  assert.ok(textOf(byTestId(root, 'workbench-home-action')).includes('当前没有待我处理的事项'));
  assert.ok(textOf(byTestId(root, 'workbench-home-running')).includes('当前没有进行中的 Bot 任务'));
  assert.ok(textOf(byTestId(root, 'workbench-home-projects')).includes('还没有可查看的项目'));
});

test('the workbench address is a global console home and bare or retired addresses restore to it', () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js'], () => [200, {}]);
  page.run(`
    me = { id: 'admin', role: 'super_admin' };
    var replaced = [];
    history.replaceState = (state, title, url) => { replaced.push(url); };
    tab = 'workbench';
  `);
  assert.equal(page.run("tabAddresses.workbench"), '#/workbench');
  assert.equal(page.run("addressTab('#/workbench')"), 'workbench');
  assert.equal(page.run("consoleTabs.includes('workbench')"), true);
  assert.equal(page.run("consoleAddressScope('#/workbench')"), null);
  assert.equal(page.run("consolePageAddress('workbench', '101')"), '#/workbench');
  assert.equal(page.run("pageTitleFor(false, null)"), '工作台');

  for (const hash of ['', '#/', '#/more', '#/more/old?tab=1']) {
    page.run(`replaced = []; location.hash = ${JSON.stringify(hash)}; restoreConsoleStart();`);
    assert.equal(page.run('replaced.join(",")'), '#/workbench', `hash ${hash || '(empty)'}`);
  }
  page.run("replaced = []; location.hash = '#/projects'; restoreConsoleStart();");
  assert.equal(page.run('replaced.length'), 0, 'explicit routes are not redirected');

  // English dictionary stays in sync for the new navigation entry.
  assert.equal(page.run("i18nMessages.en['nav.workbench']"), 'Workbench');
  assert.equal(page.run("i18nMessages['zh-CN']['nav.workbench']"), '工作台');
});
