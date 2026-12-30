import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

// #642: route matching. An address under #/ that names no page is reported as unknown, so the console can say
// 找不到这个页面 instead of keeping (or silently loading) another page; every address the console knows is left alone.
test('unknownAddress separates unknown console addresses from known ones and in-page anchors', () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js'], () => [200, {}]);
  const unknown = hash => page.run(`location.hash = ${JSON.stringify(hash)}; unknownAddress(location.hash)`);
  for (const hash of ['#/nonexistent', '#/nonexistent/deeper', '#/events', '#/external', '#/projects/abc', '#/projects/101/Members', '#/projects/101/a-b', '#/Projects', '#/123'])
    assert.equal(unknown(hash), true, hash);
  for (const hash of ['', '#', '#/', '#main-content', '#/projects', '#/projects/101', '#/projects/101/overview', '#/projects/101/bogus',
    '#/board', '#/costs', '#/inbox', '#/inbox/101', '#/more', '#/more/', '#/more?from=bookmark', '#/new-task', '#/new-task/2', '#/conversations', '#/identity',
    '#/identity/feishu?section=groups', '#/preferences', '#/management', '#/settings', '#/settings/users', '#/settings/onboarding/3', '#/design',
    '#/reviews', '#/developments', '#/accounts', '#/users'])
    assert.equal(unknown(hash), false, hash);
});

// #736: an address whose id cannot be decoded is no address the console knows. The legacy computer address is unknown
// (it would otherwise redirect to a project path built from garbage); a settings detail id that cannot be decoded reads
// as "no id", so its section still opens as a list.
test('an address with malformed percent-encoding is unknown, except where the id reads as no id', () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js'], () => [200, {}]);
  const unknown = hash => page.run(`location.hash = ${JSON.stringify(hash)}; unknownAddress(location.hash)`);
  assert.equal(unknown('#/settings/computers/%E0%A4%A'), true);
  for (const hash of ['#/settings/users/%E0%A4%A', '#/settings/installations/%E0%A4%A', '#/settings/work-computers'])
    assert.equal(unknown(hash), false, hash);
  // The shared decoder answers the decoded value or null, and leaves a legal encoding alone.
  assert.equal(page.run("safeDecode('%61')"), 'a');
  assert.equal(page.run("safeDecode('%E0%A4%A')"), null);
});

test('the not-found state has one primary way back: the project list, or the project overview inside a project', () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js'], () => [200, {}]);
  const links = state => state.querySelectorAll('a').map(a => [a.textContent, a.href, /btn-primary/.test(a.className)]);
  const top = page.run('pageNotFoundState()');
  assert.equal(top.querySelector('h2').textContent, '找不到这个页面');
  assert.equal(top.querySelector('p').textContent, '链接可能已过期或输入有误。');
  assert.deepEqual(links(top), [['回到项目列表', '#/projects', true], ['查看身份与权限', '#/identity', false]]);
  const inner = page.run("pageNotFoundState('101')");
  assert.equal(inner.dataset.pageNotFound, 'project');
  assert.deepEqual(links(inner), [['回到项目总览', '#/projects/101/overview', true], ['回到项目列表', '#/projects', false]]);
  // #779: a title belongs to a session. Without one the sign-in screen keeps the chrome name, so a project render still
  // in flight when the reader signs out cannot rename it; the page names below are written for a signed-in reader.
  page.run("document.title = 'launchpad 管理'");
  page.run('setNotFoundTitle(true)'); assert.equal(page.run('document.title'), 'launchpad 管理');
  page.run("me = { role: 'super_admin' }");
  page.run('setNotFoundTitle(true)'); assert.equal(page.run('document.title'), '找不到页面 · launchpad 管理');
  // #737: the title names the page the address belongs to; the default tab here is 项目.
  page.run('setNotFoundTitle(false)'); assert.equal(page.run('document.title'), '项目 · launchpad 管理');
});

// #966: the old delivery list has no page. #/events is the same unknown address as any other missing hash, so it draws
// 找不到这个页面 and never reads GET /api/events.
test('#/events is unknown and does not read the delivery list', async () => {
  const page = loadConsole(['static/app.js', 'static/views.js'], () => [200, {}]);
  page.run("me = { role: 'super_admin' }; projectRoute = () => null; renderConsolePage = () => { if (tab === 'not-found') renderNotFoundPage(); }; $('list-panel').className = 'list-panel'; location.hash = '#/events';");
  await page.run('route()');
  assert.equal(page.run('tab'), 'not-found');
  assert.equal(page.run("unknownAddress('#/events')"), true);
  const missing = page.$('console-page').querySelector('[data-page-not-found=console]');
  assert.equal(missing.querySelector('h2').textContent, '找不到这个页面');
  assert.equal(page.requests.some(request => request.includes('/api/events')), false);
  assert.equal(page.$('console-page').querySelector('[data-delivery-record]'), null);
});

describe('notice-semantics', () => {
  // #738: `#message` used to keep whatever role the last write gave it — a failed login set role=alert and only a successful
  // login put role=status back — while every other failure (a save, a retry, an installation sync, an auth error) was
  // announced politely because `notice()` never wrote `role` at all. The strip must now carry the semantics of the message
  // in it: an error is an alert, the next ordinary message is a status again. Both attributes are written because
  // `static/index.html` sets `aria-live="polite"` statically, which otherwise wins over role=alert's assertive default.
  test('#738: notice() writes role and aria-live for the message it shows, so an error does not stay an alert', async () => {
    const page = loadConsole(['static/app/state.js', 'static/app/api.js'], async () => [200, {}]);
    const message = page.$('message');

    page.run(`notice('message', '保存失败：权限不足', '', 'alert')`);
    assert.equal(message.getAttribute('role'), 'alert');
    assert.equal(message.getAttribute('aria-live'), 'assertive');

    page.run(`notice('message', '已保存')`);
    assert.equal(message.getAttribute('role'), 'status');
    assert.equal(message.getAttribute('aria-live'), 'polite');

    // The shared error path is an alert on its own, without a hand-written role in the caller.
    page.run(`notice('message')`);
    page.run(`error(new Error('500 · internal_error'))`);
    assert.equal(message.getAttribute('role'), 'alert');
    assert.equal(message.getAttribute('aria-live'), 'assertive');

    // Clearing the strip leaves nothing to announce, and it must not keep the previous message's role: a failed login's
    // alert used to survive into the retry because the old reset was the only thing that put role=status back.
    page.run(`notice('message')`);
    assert.equal(message.childElementCount, 0);
    assert.equal(message.getAttribute('role'), 'status');
    assert.equal(message.getAttribute('aria-live'), 'polite');
    page.run(`notice('message', '安装列表已同步', 'view-success')`);
    assert.equal(message.getAttribute('role'), 'status');
    assert.equal(message.getAttribute('aria-live'), 'polite');
  });

  // #738 review: `#task-error` is created by static/views/widgets.js as a role=alert box that only ever holds an error, and
  // every caller (task-session.js, task-cards.js) passes it an error message. Treating it like the shared strip and
  // defaulting it to `kind: 'status'` made it polite, so a failed task read or a failed retry was announced after the page
  // had moved on. A box a page authored keeps its own role unless the caller says otherwise; aria-live follows the role that
  // is actually written, so the announcement stays assertive either way.
  test('#738: a notice in an authored alert box stays an alert, and an explicit kind still wins', async () => {
    const page = loadConsole(['static/app/state.js', 'static/app/api.js'], async () => [200, {}]);
    const taskError = page.$('task-error');
    taskError.setAttribute('role', 'alert');

    page.run(`notice('task-error', '503 · service_unavailable')`);
    assert.equal(taskError.getAttribute('role'), 'alert');
    assert.equal(taskError.getAttribute('aria-live'), 'assertive');
    assert.equal(taskError.querySelector('span').textContent, '503 · service_unavailable');

    // A box without an authored role is not silently promoted to an alert, but a caller can still ask for one.
    const editorError = page.$('editor-error');
    page.run(`notice('editor-error', '保存失败：权限不足')`);
    assert.equal(editorError.getAttribute('role'), 'status');
    assert.equal(editorError.getAttribute('aria-live'), 'polite');
    page.run(`notice('editor-error', '保存失败：权限不足', '', 'alert')`);
    assert.equal(editorError.getAttribute('role'), 'alert');
    assert.equal(editorError.getAttribute('aria-live'), 'assertive');
  });
});

describe('list-retry-binding', () => {
  // #872: the error card's retry belongs to the read that failed, not to whatever `tab`/`offset`/filters happen to say
  // when the button is pressed. The console bumps `renderVersion` on every navigation and redraw, so a card whose version
  // is behind is a card for a page the console has already left.
  function failedProjectsPage() {
    let failing = true;
    const page = loadConsole(['static/app.js', 'static/views.js'], (method, path) => {
      if (path.startsWith('/api/integrations')) return [200, {integrations: []}];
      if (failing) return [500, {error: 'fixture_unavailable'}];
      return [200, {repositories: [{id: '101', owner_id: '10', full_name: 'fixture/project-101', registered: true, enabled: true, running_tasks: 0, queued_tasks: 0}], syncs: []}];
    });
    page.run("var projectRoute = () => null; me = {role: 'project_admin'}; tab = 'projects'; offset = 0;");
    return {page, recover: () => { failing = false; }};
  }
  const retryButton = page => page.$('rows').querySelector('[data-testid=console-state-retry]');
  // The listener wrapper drops the promise, so a click is waited on the way the page is: let the read it starts finish.
  const settle = () => new Promise(resolve => setTimeout(resolve, 30));

  test('the error card retries the list whose read failed, at the same address', async () => {
    const {page, recover} = failedProjectsPage();
    await page.run('render()');
    const card = page.$('rows').querySelector('[data-testid=console-state-error]');
    assert.ok(card, 'the failed read draws the error card');
    assert.equal(card.getAttribute('role'), 'alert');
    const button = retryButton(page);
    assert.ok(button, 'the card offers a retry');
    const read = page.requests.filter(request => request.startsWith('GET /api/repositories'));
    assert.equal(read.length, 1);
    recover();
    button.listeners.click[0]();
    await settle();
    const again = page.requests.filter(request => request.startsWith('GET /api/repositories'));
    assert.equal(again.length, 2, 'the retry reads the list again');
    assert.equal(again[1], again[0], 'and asks for exactly the address that failed');
    assert.equal(page.$('rows').querySelectorAll('.row').length, 1, 'the rows that came back are the same list');
  });

  test('a card the console has left behind redraws nothing and says where to retry', async () => {
    const {page, recover} = failedProjectsPage();
    await page.run('render()');
    const button = retryButton(page);
    assert.ok(button);
    // A navigation that keeps the card in the DOM but moves the console on: `route()` bumps the version before it draws
    // its own page (a project page, a console page), and the list panel is hidden rather than emptied.
    page.run("tab = 'board'; renderVersion++");
    const before = page.requests.length;
    recover();
    button.listeners.click[0]();
    await settle();
    assert.equal(page.requests.length, before, 'the stale card issues no read for the page the console is on');
    assert.equal(page.$('rows').querySelectorAll('.row').length, 0, 'and draws no rows over it');
    assert.equal(retryButton(page), null, 'the stale button is not left offering the same mistake');
    assert.match(page.$('rows').querySelector('p.muted').textContent, /已经离开当前页面/);
  });

  test('a newer read of the same list replaces the card and its retry', async () => {
    const {page, recover} = failedProjectsPage();
    await page.run('render()');
    const stale = retryButton(page);
    assert.ok(stale);
    recover();
    await page.run('render()');
    assert.equal(retryButton(page), null, 'the drawn list carries no error card');
    stale.listeners.click[0]();
    await settle();
    const reads = page.requests.filter(request => request.startsWith('GET /api/repositories'));
    assert.equal(reads.length, 2, 'the replaced button reads nothing further');
    assert.equal(page.$('rows').querySelectorAll('.row').length, 1, 'and leaves the drawn rows alone');
  });
});
