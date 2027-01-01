import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

// #47: the steward panel of one pull request in the console. It shows the pause and its kind, the budget, the recent
// actions with their reasons, and the way to resume; a reader the service refuses sees one neutral sentence and nothing
// about the pull request. It is mounted on the expanded row of "PR 进展" and has a direct address.

const text = node => [node.textContent, ...node.children.map(text)].filter(Boolean).join('\n');
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 5)); };
const ADDRESS = '/api/repositories/301/steward/pull-requests/7';
const BREAKER = 'steward:failure_breaker';
const actions = [
  { id: 9, pr_number: 7, kind: 'ci_failure_watch', result: 'denied', reason: 'failure_breaker_tripped', write_kind: null, write_replayed: false, created_at: '2027-01-01T04:05:00.000Z' },
  { id: 8, pr_number: 7, kind: 'ci_failure_watch', result: 'failed', reason: null, write_kind: 'push', write_replayed: false, created_at: '2027-01-01T04:04:00.000Z' },
  { id: 7, pr_number: 7, kind: 'conflict_sync', result: 'denied', reason: 'steward_unauthorized', write_kind: null, write_replayed: false, created_at: '2027-01-01T04:03:00.000Z' },
  { id: 6, pr_number: 7, kind: 'simple_review_fix', result: 'suggested', reason: 'fork_pull_request', write_kind: 'comment', write_replayed: false, created_at: '2027-01-01T04:02:00.000Z' },
  { id: 5, pr_number: 7, kind: 'ci_failure_watch', result: 'pushed', reason: null, write_kind: 'push', write_replayed: false, created_at: '2027-01-01T04:01:00.000Z' },
];
const breakerPause = {
  repository_id: '301', pr_number: 7,
  pause: { paused_by: BREAKER, paused_at: '2027-01-01T04:05:10.000Z', kind: 'failure_breaker' },
  can_resume: true,
  budgets: { pull_request_actions: { used: 3, limit: 6, exhausted: false }, consecutive_failures: { used: 0, limit: 3, exhausted: false } },
  actions,
};

/** The console with the panel's two requests answered: the read gives `value` until a resume, which ends the pause. */
function panelPage(value, { read = [200, value] } = {}) {
  const requests = [];
  let resumed = false;
  const page = loadConsole(['static/app.js', 'static/views.js'], (method, path, body) => {
    requests.push({ method, path, body });
    if (path === `${ADDRESS}/resume` && method === 'POST') { resumed = true; return [201, { repository_id: '301', pr_number: 7, resumed: true }]; }
    if (path === ADDRESS && method === 'GET') return resumed ? [200, { ...value, pause: null, can_resume: false }] : read;
    return [404, {}];
  });
  return { page, requests };
}

const mount = page => {
  const host = page.run("document.createElement('div')");
  host.append(page.run(`renderStewardPullRequestPanel('301', 7, { heading: 'h4' })`));
  return host;
};
const factsOf = node => Object.fromEntries(node.querySelectorAll('.facts').flatMap(list => list.children
  .reduce((rows, child, index, all) => { if (child.tagName === 'DT') rows.push([child.textContent, all[index + 1].textContent]); return rows; }, [])));

test('a pull request paused by its failures shows the pause, its marker and what it means, the budget without the run of failures, and resumes once', async () => {
  const { page, requests } = panelPage(breakerPause);
  const host = mount(page);
  await settle();

  const panel = host.children[0];
  assert.equal(panel.tagName, 'SECTION');
  assert.deepEqual([panel.dataset.repositoryId, panel.dataset.prNumber], ['301', '7']);
  const heading = panel.querySelectorAll('h4').map(node => node.textContent);
  assert.deepEqual(heading.slice(0, 1), ['steward 面板']);
  assert.ok(panel.querySelectorAll('.status').some(node => node.textContent === '连续失败自动暂停'), 'the pause is named');
  const note = text(panel);
  assert.ok(note.includes(`暂停标记：${BREAKER}`), 'the marker of the ledger stays visible for audit');
  assert.ok(note.includes('steward 在这个 PR 上连续 3 次动作失败，因此自动暂停'), 'the limit comes from what the service answered');
  assert.ok(note.includes('恢复之前，steward 不会再向这个 PR 推送或评论'), 'what the pause means');
  assert.deepEqual(factsOf(panel), {
    '今日动作': '3 / 6',
    // While the failures paused the pull request there is no run of failures to count; the service leaves the hour to administrators.
    '暂停于': '2027-01-01 04:05:10',
  });
  assert.equal('连续失败' in factsOf(panel), false, 'no count of failures is shown during a pause by failures');
  assert.equal(text(panel).includes('本小时推送'), false, 'an author does not read the hour of the project');

  // The recent actions, newest first, in the wording the pull request uses.
  assert.deepEqual(panel.querySelectorAll('.steward-panel-action').map(node => [
    node.dataset.result, node.querySelectorAll('span')[0].textContent, node.querySelectorAll('span')[1].textContent,
  ]), [
    ['denied', '看 CI 失败', '连续失败自动暂停，没有执行'],
    ['failed', '看 CI 失败', '推送失败'],
    ['denied', '同步冲突', 'steward 未获授权改动这个 PR，没有做任何改动'],
    ['suggested', '落实简单的检视意见', 'steward 不改动来自 fork 的 PR，没有做任何改动'],
    ['pushed', '看 CI 失败', '已推送'],
  ]);

  const resume = panel.querySelectorAll('button').find(node => node.textContent === '恢复 steward');
  assert.ok(resume, 'a paused pull request can be resumed');
  resume.click();
  await settle();
  assert.deepEqual(requests.slice(1, 3), [{ method: 'POST', path: `${ADDRESS}/resume`, body: {} }, { method: 'GET', path: ADDRESS, body: undefined }]);
  assert.ok(text(panel).includes('已恢复：steward 可以继续处理这个 PR，连续失败数从 0 重新计数。'), 'the resume is confirmed');
  assert.ok(panel.querySelectorAll('.status').some(node => node.textContent === '未暂停'), 'the panel is read again');
  assert.equal(panel.querySelectorAll('button').some(node => node.textContent === '恢复 steward'), false, 'nothing is left to resume');
});

test('a pause made by a person keeps the count of failures and the hour an administrator reads', async () => {
  const { page } = panelPage({
    ...breakerPause,
    pause: { paused_by: 'alice', paused_at: '2027-01-01T03:00:00.000Z', kind: 'manual' },
    budgets: { ...breakerPause.budgets, consecutive_failures: { used: 1, limit: 3, exhausted: false }, repository_pushes: { used: 2, limit: 10, exhausted: false } },
  });
  const host = mount(page);
  await settle();
  const panel = host.children[0];
  assert.ok(panel.querySelectorAll('.status').some(node => node.textContent === '人工暂停'));
  assert.ok(text(panel).includes('由 alice 于'), 'who paused it');
  assert.ok(text(panel).includes('暂停标记：alice'));
  assert.deepEqual(factsOf(panel), { '今日动作': '3 / 6', '连续失败': '1 / 3', '本小时推送': '2 / 10', '暂停于': '2027-01-01 03:00:00' });
});

test('a pull request that is not paused says so, offers no resume and lists what the steward did', async () => {
  const { page, requests } = panelPage({ ...breakerPause, pause: null, can_resume: false, actions: [] });
  const host = mount(page);
  await settle();
  const panel = host.children[0];
  assert.ok(panel.querySelectorAll('.status').some(node => node.textContent === '未暂停'));
  assert.deepEqual(factsOf(panel), { '今日动作': '3 / 6', '连续失败': '0 / 3' });
  assert.ok(text(panel).includes('steward 还没有对这个 PR 做过任何动作。'));
  assert.equal(panel.querySelectorAll('button').length, 0);
  assert.deepEqual(requests.map(request => request.method), ['GET']);
});

test('a reader the service refuses sees one neutral sentence: no pause, no error, nothing to retry', async () => {
  const { page, requests } = panelPage(breakerPause, { read: [403, { error: 'steward_pull_request_forbidden' }] });
  const host = mount(page);
  await settle();
  const panel = host.children[0];
  assert.deepEqual(panel.children.map(node => [node.tagName, node.className, node.textContent]), [
    ['P', 'muted steward-panel-refused', '只有这个 PR 的作者和项目管理员能查看 steward 状态。'],
  ]);
  assert.equal(panel.querySelectorAll('.status, .console-state-error, button').length, 0);
  for (const hidden of [BREAKER, '连续失败自动暂停', '今日动作', 'steward 未获授权']) assert.equal(text(panel).includes(hidden), false, hidden);
  assert.deepEqual(requests.map(request => request.method), ['GET']);
});

test('a read that fails for another reason is an error state with a way to read again', async () => {
  let reads = 0;
  const page = loadConsole(['static/app.js', 'static/views.js'], (method, path) => {
    if (path === ADDRESS && ++reads > 1) return [200, { ...breakerPause, pause: null, can_resume: false }];
    return [500, { error: 'internal_error' }];
  });
  const host = mount(page);
  await settle();
  const failed = host.children[0];
  assert.equal(failed.querySelectorAll('.console-state-error').length, 1);
  assert.equal(failed.querySelectorAll('.steward-panel-refused').length, 0);
  assert.ok(text(failed).includes('steward 状态读取失败'));
  failed.querySelectorAll('button').find(node => node.textContent === '重新加载').click();
  await settle();
  assert.ok(host.children[0].querySelectorAll('.status').some(node => node.textContent === '未暂停'), 'the retry read the panel');
});

test('the expanded row of a pull request carries the panel; the panel has a direct address under the project overview', async t => {
  const requests = [];
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/workbench.js', 'static/overview.js', 'static/workspace.js'], (method, path) => {
    requests.push(`${method} ${path}`);
    if (path === ADDRESS) return [200, breakerPause];
    if (path === '/api/repositories/301/steward/pull-requests/9') return [403, { error: 'steward_pull_request_forbidden' }];
    return [200, {}];
  });
  page.run(`
    try { Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { return true; } }); } catch {}
    document.createDocumentFragment = () => document.createElement('div');
    document.createTextNode = text => Object.assign(document.createElement('#text'), { textContent: String(text) });
    window.__pollTimers = [];
    const __origSetTimeout = setTimeout;
    setTimeout = (fn, ms, ...args) => { const id = __origSetTimeout(fn, ms, ...args); window.__pollTimers.push(id); return id; };
    me = { id: 'member', role: 'project_admin' };
    current = { id: '301', section: 'overview', item: 'prs' };
    location.hash = '#/projects/301/overview/prs';
  `);
  const clear = () => page.run('current = null; for (const id of window.__pollTimers || []) clearTimeout(id);');
  t.after(clear);
  const pr = { number: 7, repository_id: '301', title: 'A pull request', status: 'all' };

  // Expanded, a pull request's row ends with the steward panel after its chain.
  const row = page.run(`renderWorkbenchPrRow(${JSON.stringify(pr)}, { expanded: true, detail: { pr: {} }, onToggle() {} })`);
  await settle();
  const [chain, panel] = row.children.slice(-2);
  assert.ok(chain.classList.contains('issue-chain-panel'));
  assert.ok(panel.classList.contains('steward-panel'), 'the steward panel is mounted on the expanded pull request');
  assert.ok(requests.includes(`GET ${ADDRESS}`));
  // Collapsed, nothing of the steward is read.
  page.run(`renderWorkbenchPrRow(${JSON.stringify(pr)}, { expanded: false, onToggle() {} })`);
  assert.equal(requests.filter(request => request.endsWith(ADDRESS)).length, 1);

  // The direct address names the project and the pull request, in the form the project overview already uses.
  assert.deepEqual(JSON.parse(JSON.stringify(page.run("parseWorkbenchRoute('steward.7')"))), { view: 'steward', subview: null, group: 'all', offset: 0, pr: 7 });
  for (const other of ['steward', 'steward.0', 'steward.7a', 'steward.']) assert.equal(page.run(`parseWorkbenchRoute('${other}')`), null, other);
  assert.equal(page.run("stewardPanelAddress('301', 7)"), '#/projects/301/overview/steward.7');

  page.run("current = { id: '301', section: 'overview', item: 'steward.9' }; location.hash = '#/projects/301/overview/steward.9'");
  const [root] = page.run('workspaceOverview()');
  await settle();
  const section = root.querySelectorAll('.workbench-steward').find(node => !node.hidden);
  assert.ok(section, 'the direct address opens the panel of that pull request');
  assert.equal(section.querySelectorAll('h2')[0].textContent, 'PR #9 的 steward 面板');
  assert.equal(section.querySelectorAll('.steward-panel')[0].dataset.prNumber, '9');
  assert.ok(requests.includes('GET /api/repositories/301/steward/pull-requests/9'));
  assert.ok(root.querySelectorAll('.wb-objects-btn').some(node => node.dataset.workbenchSubview === 'prs' && node.getAttribute('aria-current') === 'page'), 'it counts as the PR view');
});

test('the project usage shows the pushes of the hour against the cap, the paused pull requests and the latest actions of the project, each linked to its panel', async () => {
  const project = {
    repository_id: '301', steward_enabled: true,
    budgets: { repository_pushes: { used: 7, limit: 10, exhausted: false } },
    paused: [
      { pr_number: 12, paused_by: BREAKER, paused_at: '2027-01-01T04:05:10.000Z', kind: 'failure_breaker' },
      { pr_number: 15, paused_by: 'u-9', paused_at: '2027-01-01T03:00:00.000Z', kind: 'manual' },
    ],
    actions: [
      { ...actions[0], id: 30, pr_number: 15, kind: 'conflict_sync' },
      { ...actions[4], id: 29, pr_number: 12 },
    ],
  };
  const page = loadConsole(['static/app.js', 'static/views.js'], (method, path) => path === '/api/repositories/301/steward' && method === 'GET' ? [200, project] : [404, {}]);
  const host = page.run("document.createElement('div')");
  host.append(page.run("renderStewardProjectUsage('301')"));
  await settle();
  assert.equal(host.querySelectorAll('.steward-project').length, 1);
  assert.deepEqual(factsOf(host), { '本小时推送': '7 / 10', '暂停中的 PR': '2' });
  assert.equal(host.querySelectorAll('.status-warning').length, 0, 'the hour is not spent');
  assert.deepEqual(host.querySelectorAll('.steward-project-pause').map(row => {
    const link = row.querySelectorAll('a')[0];
    return [row.dataset.prNumber, row.dataset.kind, link.textContent, link.href, row.querySelectorAll('.steward-panel-action-kind')[0].textContent];
  }), [
    ['12', 'failure_breaker', '#12', '#/projects/301/overview/steward.12', '连续失败自动暂停'],
    ['15', 'manual', '#15', '#/projects/301/overview/steward.15', '人工暂停'],
  ]);
  assert.deepEqual(host.querySelectorAll('.steward-panel-action-linked').map(row => {
    const link = row.querySelectorAll('a')[0];
    return [link.textContent, link.href, ...row.querySelectorAll('span').map(node => node.textContent)];
  }), [
    ['#15', '#/projects/301/overview/steward.15', '同步冲突', '连续失败自动暂停，没有执行'],
    ['#12', '#/projects/301/overview/steward.12', '看 CI 失败', '已推送'],
  ]);

  // A spent hour is said; a project without pauses or actions says so.
  const spent = page.run(`stewardProjectUsageParts('301', ${JSON.stringify({ ...project, budgets: { repository_pushes: { used: 10, limit: 10, exhausted: true } }, paused: [], actions: [] })})`);
  const spentHost = page.run("document.createElement('div')");
  spentHost.append(...spent);
  assert.deepEqual(factsOf(spentHost), { '本小时推送': '10 / 10', '暂停中的 PR': '0' });
  assert.equal(text(spentHost.querySelector('.status-warning')), '本小时推送数已用完');
  assert.ok(text(spentHost).includes('没有暂停中的 PR。') && text(spentHost).includes('steward 还没有在这个项目里做过任何动作。'));
});

test('a project usage that cannot be read is an error state that can be read again, and a refused read is one sentence', async () => {
  let reads = 0;
  const page = loadConsole(['static/app.js', 'static/views.js'], (method, path) => {
    if (path !== '/api/repositories/301/steward') return [404, {}];
    reads += 1;
    return reads > 1 ? [200, { repository_id: '301', steward_enabled: true, budgets: { repository_pushes: { used: 0, limit: 10, exhausted: false } }, paused: [], actions: [] }] : [500, { error: 'internal_error' }];
  });
  const host = page.run("document.createElement('div')");
  host.append(page.run("renderStewardProjectUsage('301')"));
  await settle();
  assert.equal(host.querySelectorAll('.console-state-error').length, 1);
  assert.equal(reads, 1);
  host.querySelectorAll('button').find(node => node.textContent === '重新加载').click();
  await settle();
  assert.equal(reads, 2);
  assert.ok(text(host).includes('没有暂停中的 PR'), 'the retry read the usage');

  const refused = loadConsole(['static/app.js', 'static/views.js'], () => [403, { error: 'forbidden' }]);
  const refusedHost = refused.run("document.createElement('div')");
  refusedHost.append(refused.run("renderStewardProjectUsage('301')"));
  await settle();
  assert.equal(refusedHost.querySelectorAll('.console-state-error').length, 0);
  assert.deepEqual(refusedHost.querySelectorAll('.steward-panel-refused').map(text), ['只有项目管理员能查看 steward 用量。']);
});
