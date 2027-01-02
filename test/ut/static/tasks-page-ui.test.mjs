import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

// 任务: the one list of a project's work, and the addresses of the pages it replaced.
// shell.js draws the whole chrome when it loads; the page needs only its icons and its sidebar number.
const shell = `var consoleIcon = name => Object.assign(element('svg', ''), { icon: name }), syncWorkCount = (id, total) => { window.sidebarCount = [id, total]; },
  pageHead = title => { const head = element('div', '', 'project-head'); head.append(element('h1', title)); return head; }, replaceConsoleAddress = hash => { location.hash = hash; };`;
const scripts = ['static/app.js', 'static/views.js', 'static/project.js', 'static/workbench.js', 'static/overview.js', 'static/workspace.js'];
const textOf = node => [node.textContent, ...(node.children || []).map(textOf)].join(' ').replace(/\s+/g, ' ').trim();
const plain = value => JSON.parse(JSON.stringify(value));

const stages = (...states) => ['issue', 'pr', 'gate', 'review', 'merge'].map((key, index) => ({ key, title: key, state: states[index], label: '', detail: null, stale: false, updated_at: null }));
const work = (overrides = {}) => ({
  repository_id: '101', full_name: 'acme/app', object_type: 'issue', number: 24, title: 'Batch the sync', url: 'https://github.com/acme/app/issues/24',
  detail_url: '#/projects/101/delivery/issue/24', bucket: 'needs_human', attention: 'decide', count_key: 'issue:101:24', owner: { name: 'alice' },
  stages: stages('done', 'failed', 'not_started', 'not_started', 'not_started'), shared_issues: [], pull_requests: [], linked_issues: [], task: null,
  headline: { now: '开发受阻', blocked_on: null, waiting_on: { actor: 'human', label: '等你决定', since: '2026-12-10T09:00:00.000Z' }, primary_action: null },
  waiting_since: '2026-12-10T09:00:00.000Z', last_activity: '2026-12-10T09:00:00.000Z', merged: false, merged_at: null, closed_at: null,
  workflows_touched: false, high_risk_stale: false, ...overrides,
});
const totals = { all: 30, needs_human: 25, bot_working: 3, waiting_ci_or_queue: 2, done: 9 };
const counts = { ...totals, type_all: 25, type_issue: 18, type_pr: 6, type_task: 1, origin_all: 25, origin_bot: 4, origin_human: 11, origin_no_pr: 10, gate_failed: 3, conflicted: 2, high_risk_stale: 1, in_queue: 1 };
const status = (overrides = {}) => ({ revision: 'r1', can_write_tasks: true, public_board_url: null, running: 1, queued: 2, slots: 3, delivery_guardrails: { default_branch: 'main', main_ci: { status: 'healthy' } }, ...overrides });

// Draws the page on a fake document; `polls` holds the page's own timers so that a test decides when the next read happens.
async function open(t, hash, { respond = () => null, project = {} } = {}) {
  const urls = [];
  const page = loadConsole(scripts, (_method, url) => {
    urls.push(url);
    const own = respond(url);
    if (own) return own;
    if (url.startsWith('/api/board/delivery-progress?')) return [200, { items: [work()], totals, counts, total: 25, limit: 20, offset: 0, required_checks_configured: true }];
    if (url === '/api/repositories/101/workbench/status') return [200, status()];
    return [200, {}];
  });
  page.run(`
    Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { return true; } });
    document.createTextNode = text => Object.assign(document.createElement('#text'), { textContent: String(text) });
    var CSS = { escape: value => value }, getSelection = () => '';
    ${shell}
    window.polls = []; setTimeout = (fn, ms) => ms === 5000 ? window.polls.push(fn) : 0;
  `);
  t.after(() => page.run('current = null'));
  const settle = () => new Promise(resolve => setTimeout(resolve, 25));
  const everywhere = hash.startsWith('#/tasks'), item = /\/tasks(?:\/(\w+))?/.exec(hash)[1] || null;
  const [root] = page.run(`me = { id: 'u1', role: 'super_admin' }; tab = 'tasks'; location.hash = ${JSON.stringify(hash)};
    current = ${everywhere} ? null : Object.assign({ id: '101', section: 'tasks', item: ${JSON.stringify(item)}, repository: { id: '101', full_name: 'acme/app' }, policy: { enabled: true }, canWriteTasks: true, canConfigure: true }, ${JSON.stringify(project)});
    workSection()`);
  await settle();
  return { page, root, urls, settle, poll: async () => { page.run('window.polls.shift()()'); await settle(); }, lists: () => urls.filter(url => url.startsWith('/api/board/delivery-progress?')).map(url => new URLSearchParams(url.split('?')[1])) };
}

test('every address of the pages that 任务 replaced leads to the same work, with its filters', () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js']);
  const go = path => { const next = page.run(`normalizeProjectHash('#/projects/101/${path}')`); return next && plain(next).hash.replace('#/projects/101/', ''); };
  for (const [from, to] of Object.entries({
    // 项目总览 and its tabs
    overview: 'tasks', 'overview/workbench': 'tasks', 'overview/delivery': 'tasks', 'overview/delivery?window=30d&metric=ci_first_pass': 'tasks', 'overview/ops': 'tasks',
    'overview/health': 'health', 'overview/summary': 'health',
    // 交付进展
    'overview/delivery-progress': 'tasks/all', 'overview/delivery-progress.needs_human': 'tasks', 'overview/delivery-progress.bot_working': 'tasks/running',
    'overview/delivery-progress.waiting_ci_or_queue': 'tasks/checks', 'overview/delivery-progress.done.20': 'tasks/done?offset=20', 'overview/delivery-progress.all.20': 'tasks/all?offset=20',
    'overview/delivery-progress.needs_human?type=pr&origin=human&sort=waiting&q=sync': 'tasks?q=sync&type=pr&origin=human&sort=waiting',
    'overview/delivery-progress?high_risk=1': 'tasks/all?high_risk=1', 'overview/delivery-progress?conflicted=1': 'tasks/all?conflicted=1', 'overview/delivery-progress?only_bot=1': 'tasks/all?origin=bot',
    // the older lists of Issues and PRs
    delivery: 'tasks/all', 'overview/objects': 'tasks/all', 'overview/issues.needs_human': 'tasks', 'overview/issues.developing': 'tasks/running',
    'overview/prs?filter=high_risk_stale': 'tasks/all?high_risk=1', 'overview/prs.merged': 'tasks/done', 'overview/prs.reviewing': 'tasks/running', 'overview/prs.draft': 'tasks/checks',
    // 全部任务表
    'overview/tasks': 'tasks/all?each=1', 'overview/tasks.active': 'tasks/all?each=1&group=active', 'overview/tasks.attention.40': 'tasks/all?each=1&group=attention&offset=40', 'overview/completed': 'tasks/all?each=1&group=completed',
    // 待我决定, 正在处理 and 历史记录
    inbox: 'tasks', 'ai/decisions': 'tasks?mine=1', 'ai/running': 'tasks/running', 'ai/running?q=42': 'tasks/running?q=42', ai: 'ai/roles',
    'ai/history?role=dev&status=failed&days=all': 'tasks/all?each=1&group=history&role=dev&status=failed&days=all',
  })) assert.equal(go(from), to, from);
  // A delivery address with a number is a page of its own, and the new addresses stay what they are.
  for (const path of ['delivery/pr/42', 'tasks', 'tasks/running', 'health', 'ai/roles', 'overview/unknown']) assert.equal(go(path), null, path);
});

test('a row names the thing, where it stands, who owns it and how long it has waited', () => {
  const page = loadConsole(scripts); page.run(shell);
  const row = item => page.run(`renderWorkRow(${JSON.stringify(item)}, { open: false, detail: [], onToggle() {} })`);
  const issue = row(work({ shared_issues: [{ number: 25 }] }));
  assert.match(textOf(issue), /Batch the sync #24 #25 等你决定 alice/);
  assert.equal(issue.querySelector('.work-title').href, '#/projects/101/delivery/issue/24');
  assert.equal(issue.querySelectorAll('.work-segment').length, 5);
  assert.equal(issue.querySelectorAll('.is-done').length, 1);
  assert.equal(issue.querySelectorAll('.is-failed').length, 1);

  // Without a title the number stands in for it, once.
  assert.equal(textOf(row(work({ title: null, object_type: 'pr', number: 9, count_key: 'pr:101:9' })).querySelector('.work-thing')), 'PR #9');

  // A request to start a repository has nothing to unfold: the row leads to the request in 待处理.
  const asked = row(work({ object_type: 'request', number: null, title: null, full_name: 'acme/new', stages: [], owner: null, count_key: 'request:r-1', detail_url: '#/inbox?item=request%3Ar-1' }));
  assert.deepEqual([asked.querySelectorAll('button').length, asked.querySelector('.work-title').textContent], [0, 'acme/new']);
  page.run("location.hash = '#/tasks?tab=all'; globalThis.getSelection = () => '';"); asked.querySelector('.work-row-main').click();
  assert.equal(page.run('location.hash'), '#/inbox?item=request%3Ar-1');

  // A task of its own has no stages: one bar, its short id and its priority.
  const single = work({ object_type: 'task', number: null, title: '项目模型配置缺失', attention: 'stopped', stages: [], owner: null, count_key: 'task:t-1', detail_url: '#/tasks/t-1',
    task: { id: 't-1', status: 'waiting_configuration', priority: 'P1' }, headline: { now: '缺少项目配置', blocked_on: null, waiting_on: { label: '缺少项目配置', since: null }, primary_action: null } }), task = row(single);
  assert.equal(task.querySelectorAll('.work-segment').length, 1);
  // Only a failure is red, on the bar and on the icon.
  const tones = status => { const shown = row({ ...single, task: { ...single.task, status } }); return ['.is-failed', '.is-waiting'].map(tone => shown.querySelectorAll(tone).length); };
  assert.deepEqual([tones('failed'), tones('paused'), tones('waiting_configuration')], [[2, 0], [0, 2], [0, 2]]);
  assert.match(textOf(task), /项目模型配置缺失 t-1 .*P1 缺少项目配置 —/);

  // What is over shows neither its priority nor the risks it had.
  const done = row(work({ bucket: 'done', attention: null, merged: true, merged_at: '2026-12-11T09:00:00.000Z', workflows_touched: true, task: { id: 't-2', priority: 'P0' } }));
  assert.match(textOf(done), /已合入/); assert.doesNotMatch(textOf(done), /P0|CI 配置/);
  // A merged PR with a stopped task waits for a person: the row says so, not that it is merged.
  const held = row(work({ merged: true, task: { id: 't-3', status: 'paused' }, headline: { now: '', blocked_on: null, waiting_on: { label: '等你决定是否继续', since: null }, primary_action: null } }));
  assert.match(textOf(held), /等你决定是否继续/); assert.doesNotMatch(textOf(held), /已合入/);
});

test('the tab numbers, the rows and the sidebar number come from one read, and filters live in the address', async t => {
  const { root, page, lists, settle } = await open(t, '#/projects/101/tasks?type=pr');
  assert.deepEqual(plain(root.querySelectorAll('.project-subtab-count').map(node => [node.dataset.tabCount, node.textContent])), [['', '25'], ['running', '3'], ['checks', '2'], ['done', '9']]);
  assert.deepEqual(plain(page.run('window.sidebarCount')), ['101', 25]);
  assert.deepEqual([lists()[0].get('bucket'), lists()[0].get('object_type'), lists()[0].get('limit')], ['needs_human', 'pr', '20']);
  assert.deepEqual(root.querySelector('.work-paging').querySelectorAll('a').map(link => link.href), ['#/projects/101/tasks?type=pr&offset=20']);

  // A filter keeps the others, starts at the first page again and can be taken off above the list. The page also goes on
  // when the end of the permission check replaced the signed-in user with a new reading of the same one.
  page.run('me = { ...me }');
  root.querySelectorAll('[data-work-filter=origin]').find(pick => pick.dataset.workValue === 'human').click(); await settle();
  assert.equal(page.run('location.hash'), '#/projects/101/tasks?type=pr&origin=human');
  assert.equal(lists().at(-1).get('origin'), 'human');
  assert.deepEqual(root.querySelectorAll('[data-work-chip]').map(chip => chip.dataset.workChip), ['type', 'origin']);
  root.querySelector('[data-work-chip=type]').click(); await settle();
  assert.equal(page.run('location.hash'), '#/projects/101/tasks?origin=human');
  assert.equal(lists().at(-1).get('object_type'), null);
});

test('opened rows stay untouched while another row changes, and keep their folds when they change themselves', async t => {
  let first = 'First v1', second = 'Second v1', revision = 1;
  const item = (number, title) => work({ number, title, count_key: 'issue:101:' + number, detail_url: '#/projects/101/delivery/issue/' + number });
  const detail = (number, title) => ({ item: item(number, title), attention: { decisions: [], blockers: [], can_write_tasks: true },
    stage_history: [{ key: 'pr', title: 'PR', tasks: [{ id: 't-' + number, kind: 'development.issue', role_kind: 'development', status: 'pr_opened', summary: 'Develop', updated_at: '2026-12-10T08:30:00Z' }], dispatch_events: [] }], tasks_total: 1, dispatch_events_total: 0 });
  const { root, settle, poll } = await open(t, '#/projects/101/tasks', { respond: url => {
    if (url.startsWith('/api/board/delivery-progress?')) return [200, { items: [item(24, first), item(25, second)], totals, counts, total: 2, required_checks_configured: true }];
    if (url === '/api/board/delivery-progress/101/issue/24') return [200, detail(24, first)];
    if (url === '/api/board/delivery-progress/101/issue/25') return [200, detail(25, second)];
    if (url.endsWith('/workbench/status')) return [200, status({ revision: 'r' + revision })];
    return null;
  } });
  const row = number => root.querySelectorAll('.work-row').find(node => node.dataset.workKey === 'issue:101:' + number), fold = number => row(number).querySelector('[data-stage-history=pr]');
  row(24).querySelector('.work-toggle').click(); await settle();
  fold(24).open = true; for (const listener of fold(24).listeners.toggle || []) listener({ type: 'toggle', target: fold(24) });
  const kept = row(24);
  row(25).querySelector('.work-toggle').click(); await settle();
  assert.equal(row(24), kept, 'opening another row leaves this one alone');

  second = 'Second v2'; revision = 2; await poll();
  assert.match(textOf(row(25)), /Second v2/); assert.equal(row(24), kept); assert.equal(fold(24).open, true);

  first = 'First v2'; revision = 3; await poll();
  assert.match(textOf(row(24)), /First v2/); assert.equal(fold(24).open, true, 'the fold stays open after the row itself changed');

  // Nothing changed: no read of the list at all.
  const before = kept; revision = 3; await poll(); assert.notEqual(row(24), before); const same = row(24); await poll(); assert.equal(row(24), same);
});

test('the page says what stops the project only when it does, and points to where it can be fixed', async t => {
  const broken = status({ public_board_url: 'https://boards.example.test/boards/acme/app/', delivery_guardrails: { default_branch: 'main', main_ci: { status: 'broken', red_duration_hours: 3.5 } } });
  const quiet = await open(t, '#/projects/101/tasks');
  assert.equal(quiet.root.querySelector('.work-notices').hidden, true);

  const red = await open(t, '#/projects/101/tasks', { respond: url => url.endsWith('/workbench/status') ? [200, broken] : null, project: { policy: { enabled: false } } });
  const notices = red.root.querySelectorAll('.work-notice');
  assert.equal(notices.length, 2);
  assert.equal(notices[0].querySelector('a').href, '#/projects/101/basic');
  assert.match(textOf(notices[1]), /main .*3 小时/);
  assert.equal(notices[1].querySelector('a').href, 'https://boards.example.test/boards/acme/app/#ci');

  const unpublished = await open(t, '#/projects/101/tasks', { respond: url => url.endsWith('/workbench/status') ? [200, { ...broken, public_board_url: null, can_write_tasks: false }] : null });
  assert.equal(unpublished.root.querySelector('.work-notice').querySelector('a').href, 'https://github.com/acme/app/actions');
  assert.equal(unpublished.root.querySelector('[data-testid=work-new-task]').hidden, true, 'a reader cannot create a task');

  // Required checks matter on the tab of things that wait for them.
  const checks = await open(t, '#/projects/101/tasks/checks', { respond: url => url.startsWith('/api/board/delivery-progress?') ? [200, { items: [], totals, counts, total: 0, required_checks_configured: false }] : null });
  assert.equal(checks.root.querySelector('.work-notice').querySelector('a').href, '#/projects/101/basic?focus=required-checks');
});

test('for all projects the page lists what nobody has to handle, and its tabs are parameters of the address', async t => {
  const { root, page, lists, urls, settle } = await open(t, '#/tasks?tab=checks&type=pr');
  // What waits for a person is 待处理; no number of a project's own tab is repeated here.
  assert.deepEqual(plain(root.querySelectorAll('.project-subtab').map(link => link.href)), ['#/tasks?type=pr', '#/tasks?tab=checks&type=pr', '#/tasks?tab=done&type=pr', '#/tasks?tab=all&type=pr']);
  assert.deepEqual([lists()[0].get('bucket'), lists()[0].get('repository_id'), lists()[0].get('object_type')], ['waiting_ci_or_queue', null, 'pr']);
  assert.deepEqual(plain(page.run('window.sidebarCount')), ['', 25], 'the sidebar number of all projects follows the same read');
  assert.ok(!urls.some(url => url.endsWith('/workbench/status')), 'nothing of one project is read');
  // A row names its repository.
  const ref = root.querySelector('.work-ref'); assert.deepEqual([ref.textContent, ref.title], ['app #24', 'acme/app']);
  root.querySelector('[data-work-chip=type]').click(); await settle();
  assert.equal(page.run('location.hash'), '#/tasks?tab=checks');

  // The first tab is what runs; the address of a task is never taken for a tab.
  assert.equal((await open(t, '#/tasks')).lists()[0].get('bucket'), 'bot_working');
  assert.equal(page.run("addressTab('#/tasks')"), 'tasks'); assert.equal(page.run("addressTab('#/tasks/abc')"), 'task');
});
