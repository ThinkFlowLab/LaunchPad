import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';
import { loadConsoleShell } from '../../fixtures/console-shell.mjs';
import { readFileSync } from 'node:fs';

// 待处理: everything that waits for a person, in all projects, with the chosen thing beside the list.
const textOf = node => [node.textContent, ...(node.children || []).map(textOf)].join(' ').replace(/\s+/g, ' ').trim();
const plain = value => JSON.parse(JSON.stringify(value));
const work = (number, overrides = {}) => ({
  repository_id: '101', full_name: 'acme/app', object_type: 'issue', number, title: 'Issue no. ' + number, url: 'https://github.com/acme/app/issues/' + number,
  detail_url: '#/projects/101/delivery/issue/' + number, bucket: 'needs_human', attention: 'decide', count_key: 'issue:101:' + number, owner: { name: 'alice' },
  stages: [], shared_issues: [], pull_requests: [], linked_issues: [], task: null, primary_action: null,
  headline: { now: '开发受阻', blocked_on: null, waiting_on: { actor: 'human', label: '等你决定', since: null }, primary_action: null },
  waiting_since: '2026-12-10T09:00:00.000Z', last_activity: '2026-12-10T09:00:00.000Z', merged: false, merged_at: null, closed_at: null, workflows_touched: false, high_risk_stale: false, ...overrides,
});
const request = { ...work(null), object_type: 'request', full_name: 'acme/new', title: null, url: null, detail_url: '#/inbox?item=request%3Ar1', count_key: 'request:r1',
  headline: { now: '申请启动', blocked_on: null, waiting_on: { actor: 'human', label: '等你同意启动', since: null }, primary_action: null } };
const decision = { id: 'd1', task_id: 't1', repository_id: '101', source_type: 'issue', object_number: 1, title: 'x', can_respond_directly: true, can_write_tasks: true, decision: { question: 'Which way?', options: [{ id: 'A', title: 'Left' }] } };
const attentionOf = items => {
  const repositories = [...new Set(items.filter(item => item.object_type !== 'request').map(item => item.repository_id))].map(id => ({ id, full_name: id === '101' ? 'acme/app' : 'acme/web', ...numbers(items.filter(item => item.repository_id === id && item.object_type !== 'request')) }));
  return { ...numbers(items), requests: items.filter(item => item.object_type === 'request').length, repositories };
};
const numbers = items => ({ total: items.length, ...Object.fromEntries(['decide', 'review', 'stopped'].map(kind => [kind, items.filter(item => item.attention === kind).length])) });

// Opens the page on a fake document. `state.items` is what the server has; the page's own timers wait in `polls`.
async function open(hash, items, { narrow = false, respond = () => null } = {}) {
  const state = { items }, urls = [];
  const page = loadConsoleShell(async (method, url, body) => {
    urls.push(`${method} ${url}`);
    const own = respond(method, url, body, state); if (own) return own;
    if (url.startsWith('/api/board/delivery-progress?')) {
      const params = new URLSearchParams(url.split('?')[1]), project = params.get('repository_id'), kind = params.get('attention');
      const shown = state.items.filter(item => (!project || item.repository_id === project) && (!kind || item.attention === kind));
      return [200, { items: shown, total: shown.length, ...(project ? {} : { attention: attentionOf(state.items) }) }];
    }
    if (url === '/api/board/attention') return [200, attentionOf(state.items)];
    const one = /^\/api\/board\/delivery-progress\/101\/issue\/(\d+)$/.exec(url);
    if (one) return [200, { item: null, attention: { decisions: one[1] === '1' ? [decision] : [], blockers: [], can_write_tasks: true } }];
    return [200, {}];
  });
  page.run(readFileSync('static/management/onboarding-requests.js', 'utf8'));
  page.run(`
    Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { return true; } });
    var CSS = { escape: value => value };
    history.replaceState = (_state, _title, next) => { location.hash = next; };
    matchMedia = media => ({ media, matches: ${narrow}, addEventListener() {}, removeEventListener() {} });
    window.polls = []; setTimeout = (fn, ms) => ms === 5000 ? window.polls.push(fn) : 0;
    repositories = [{ id: '101', full_name: 'acme/app' }, { id: '202', full_name: 'acme/web' }];
    me = { id: 'u1', role: 'super_admin' }; tab = 'inbox'; location.hash = ${JSON.stringify(hash)};`);
  const settle = () => new Promise(resolve => setTimeout(resolve, 15));
  await page.run('renderInbox()'); await settle();
  const root = page.$('console-page').querySelector('.inbox-page'), rows = root.querySelector('.inbox-rows');
  return { page, root, rows, state, urls, settle,
    detail: root.querySelector('.inbox-detail'), keys: () => plain(rows.querySelectorAll('.inbox-row').map(row => row.dataset.workKey)),
    chosen: () => rows.querySelector('.inbox-row[aria-current=true]')?.dataset.workKey || null, address: () => page.run('location.hash'),
    tabs: () => plain(root.querySelectorAll('.project-subtab-count').map(node => Number(node.textContent))),
    press: async (key, event = {}) => { const row = rows.querySelector(`[data-work-key="${key}"]`); let kept = false; rows.listeners.click[0]({ target: row, button: 0, preventDefault() { kept = true; }, ...event }); await settle(); return kept; } };
}
const four = () => [work(1), work(2), work(3, { attention: 'review' }), work(4, { repository_id: '202', full_name: 'acme/web', attention: 'stopped', count_key: 'issue:202:4' })];

test('the sidebar, the tabs and the projects show the numbers of one read, and the first thing is open at once', async () => {
  const inbox = await open('#/inbox', four());
  assert.deepEqual(inbox.tabs(), [4, 2, 1, 1]);
  assert.equal(inbox.page.run("workCounts.get('').total"), 4);
  assert.deepEqual(plain(inbox.root.querySelector('.inbox-project').options.map(option => option.textContent)), ['全部项目', 'acme/app (3)', 'acme/web (1)']);
  assert.ok(!inbox.urls.includes('GET /api/board/attention'), 'the list of all projects brings every number itself');
  // Reading the first one is no choice of the reader, so it is not in the address.
  assert.equal(inbox.chosen(), 'issue:101:1'); assert.equal(inbox.address(), '#/inbox');
  assert.match(textOf(inbox.detail), /acme\/app Issue #1 Issue no\. 1 .*alice.*Which way\?/);
});

test('picking changes the right side and the address without another page; a changed click keeps its own meaning', async () => {
  const inbox = await open('#/inbox?kind=decide', four());
  assert.deepEqual(inbox.keys(), ['issue:101:1', 'issue:101:2']);
  assert.deepEqual(inbox.tabs(), [4, 2, 1, 1], 'the numbers do not follow the chosen tab');
  assert.equal(await inbox.press('issue:101:2'), true);
  assert.equal(inbox.chosen(), 'issue:101:2'); assert.match(textOf(inbox.detail), /Issue no\. 2/);
  assert.equal(inbox.address(), '#/inbox?kind=decide&item=issue%3A101%3A2');
  assert.equal(await inbox.press('issue:101:1', { ctrlKey: true }), false, 'a new browser tab stays possible');
  assert.equal(inbox.chosen(), 'issue:101:2');
  // The arrow keys walk through the list and end at its ends.
  const key = async name => { inbox.rows.listeners.keydown[0]({ key: name, target: inbox.rows.querySelector('[aria-current=true]'), preventDefault() {} }); await inbox.settle(); return inbox.chosen(); };
  assert.equal(await key('ArrowDown'), 'issue:101:2'); assert.equal(await key('ArrowUp'), 'issue:101:1');
});

test('after an answer the next thing takes its place, but a refresh never changes what somebody reads', async () => {
  let answered = null;
  const inbox = await open('#/inbox?item=issue%3A101%3A1', four(), { respond: (method, url, body, state) => {
    if (method !== 'POST' || !url.endsWith('/respond-decision')) return null;
    answered = body; state.items = state.items.slice(1); return [200, {}];
  } });
  const form = inbox.detail.querySelector('form'); form.querySelector('textarea').value = '';
  await form.listeners.submit[0]({ preventDefault() {} }); await inbox.settle();
  assert.equal(answered.option_id, 'A');
  assert.equal(inbox.chosen(), 'issue:101:2'); assert.equal(inbox.address(), '#/inbox'); assert.deepEqual(inbox.tabs(), [3, 1, 1, 1]);

  // Somebody else handles the one that is open: it stays named as gone, with a way to open it. In between the end of the
  // permission check replaced the signed-in user with a new reading of the same one, which stops no refresh.
  await inbox.press('issue:101:3'); inbox.state.items = inbox.state.items.filter(item => item.number !== 3);
  inbox.page.run('const now = Date.now; Date.now = () => now() + 60_000; me = { ...me }; window.polls.shift()()'); await inbox.settle();
  assert.equal(inbox.chosen(), null); assert.deepEqual(inbox.keys(), ['issue:101:2', 'issue:202:4']);
  assert.match(textOf(inbox.detail), /这件事不在列表里了/);
  assert.equal(inbox.detail.querySelector('a').href, '#/projects/101/delivery/issue/3');
});

test('with one project the tabs show its numbers, and the other projects stay in the choice', async () => {
  const inbox = await open('#/inbox?project=202', four());
  assert.deepEqual(inbox.tabs(), [1, 0, 0, 1]); assert.deepEqual(inbox.keys(), ['issue:202:4']);
  assert.equal(inbox.page.run("workCounts.get('').total"), 4, 'the sidebar counts every project');
  assert.equal(inbox.root.querySelector('.inbox-project').options.length, 3);
});

test('a narrow window shows the list or one thing, each with its own address', async () => {
  const list = await open('#/inbox', four(), { narrow: true });
  assert.equal(list.detail.hidden, true); assert.equal(list.chosen(), null);
  assert.equal(await list.press('issue:101:1'), false, 'the row is a link, so Back returns to the list');
  assert.equal(list.rows.querySelector('.inbox-row').href, '#/inbox?item=issue%3A101%3A1');
  const one = await open('#/inbox?kind=review&item=issue%3A101%3A3', four(), { narrow: true });
  assert.ok(one.root.classList.contains('is-detail')); assert.match(textOf(one.detail), /Issue no\. 3/);
  assert.equal(one.detail.querySelector('.inbox-back').href, '#/inbox?kind=review');
});

test('a start request is decided in the same place, and its form survives a refresh', async () => {
  const inbox = await open('#/inbox', [request], { respond: (method, url, _body, state) => {
    if (url === '/api/management/onboarding-requests') return [200, { requests: state.items.length ? [{ id: 'r1', repository: { id: '303', full_name: 'acme/new' }, requested_by: { github_login: 'bob' }, requested_at: '2027-01-01T00:00:00Z', plan_version: null, summary: { labels: [], schedules: [], ci: false, capability_ceiling: null, profile: '' } }] : [] }];
    if (url === '/api/models') return [200, { models: [] }];
    if (method === 'POST') { state.items = []; return [200, {}]; }
    return null;
  } });
  assert.deepEqual(inbox.tabs(), [1, 1, 0, 0]);
  assert.match(textOf(inbox.detail), /申请启动 acme\/new .*@bob/);
  const card = inbox.detail.querySelector('.start-request');
  inbox.page.run('const now = Date.now; Date.now = () => now() + 60_000; window.polls.shift()()'); await inbox.settle();
  assert.equal(inbox.detail.querySelector('.start-request'), card);
  card.querySelectorAll('button').find(node => node.textContent === '拒绝…').click();
  const form = card.querySelector('form'); form.querySelector('textarea').value = 'no CI yet';
  form.listeners.submit[0]({ preventDefault() {} }); await inbox.settle();
  assert.ok(inbox.urls.includes('POST /api/management/onboarding-requests/r1/reject'));
  assert.deepEqual(inbox.keys(), []); assert.match(textOf(inbox.rows), /没有等你处理的事/);
});

test('待处理 is the first page of the console, and every address of the pages it replaced leads there', async () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js'], () => [200, {}]);
  page.run(`me = { id: 'admin', role: 'super_admin' }; history.replaceState = (_state, _title, next) => { location.hash = next; }; tab = 'inbox';`);
  const start = hash => page.run(`location.hash = ${JSON.stringify(hash)}; restoreConsoleStart(); location.hash`);
  assert.equal(start(''), '#/inbox'); assert.equal(start('#/'), '#/inbox'); assert.equal(start('#/projects'), '#/projects');
  for (const old of ['#/workbench', '#/workbench?section=blockers', '#/more', '#/more/old?tab=1', '#/efficiency', '#/efficiency?window=30d']) {
    assert.equal(page.run(`addressTab(${JSON.stringify(old)})`), 'inbox', old); assert.equal(page.run(`unknownAddress(${JSON.stringify(old)})`), false, old);
  }
  assert.equal(page.run('pageTitleFor(false, null)'), '待处理');
  for (const hash of ['#/inbox', '#/inbox?item=task%3A1', '#/tasks?tab=done', '#/costs?days=7']) assert.equal(page.run(`consoleAddressScope(${JSON.stringify(hash)})`), null, hash);
});
