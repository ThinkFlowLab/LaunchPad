import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

// #779: signing out and deleting your own account end the same session. The sign-in screen keeps the chrome title, the
// next sign-in opens and announces a page of its own, and the previous reader's address is gone.
const respond = (method, path) => method === 'DELETE' && /^\/api\/users\//.test(path) ? [204, {}] : [200, {}];

test('endSession() clears the page name, the announcement, the address and the lists it drew', () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js'], respond);
  page.run(`me = { id: '1', role: 'super_admin' }; tab = 'settings'; location.hash = '#/settings/users';
    document.title = '设置 · launchpad 管理'; announcedPage = 'page:settings';
    $('rows').append(document.createElement('div')); $('detail-body').append(document.createElement('div'));
    globalThis.replaced = null; history.replaceState = (...args) => { globalThis.replaced = args; location.hash = ''; };`);
  page.run('endSession()');
  assert.equal(page.run('document.title'), 'launchpad 管理');
  assert.equal(page.run('announcedPage'), null);
  assert.equal(page.run('me'), null);
  assert.equal(page.run('tab'), 'projects');
  assert.equal(page.run('location.hash'), '');
  // The call is compared as JSON: the value was built inside the sandbox realm, so its prototypes are not this realm's.
  assert.equal(JSON.stringify(page.run('replaced')), JSON.stringify([null, '', '/']));
  assert.equal(page.run("$('rows').children.length"), 0);
  assert.equal(page.run("$('detail-body').children.length"), 0);
  // The next sign-in's first page is drawn from nothing announced yet, so it is set up without being announced.
  page.run(`me = { id: '2', role: 'super_admin' }; announcedPage = null;`);
  const heading = page.run("pageHeading(null) || null");
  page.run('announcePage(false, null)');
  assert.equal(page.run('announcedPage'), 'page:projects');
  assert.equal(heading.ownerFocus, undefined);
});

test('endSession() keeps the wizard address, which onboarding.js resets to its first step', () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js'], respond);
  page.run(`me = { id: '1' }; location.hash = '#/settings/onboarding/3';
    globalThis.replaced = null; history.replaceState = (...args) => { globalThis.replaced = args; location.hash = ''; };`);
  page.run('endSession()');
  assert.equal(page.run('replaced'), null);
});

// #779 F2: a project render still in flight when the reader signed out must not rename the sign-in screen.
test('applyDocumentTitle() writes nothing without a session', () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js'], respond);
  page.run("document.title = 'launchpad 管理';");
  page.run('applyDocumentTitle(true)');
  assert.equal(page.run('document.title'), 'launchpad 管理');
  page.run("applyDocumentTitle(false, { id: '101', section: 'overview' })");
  assert.equal(page.run('document.title'), 'launchpad 管理');
  page.run("me = { id: '1', role: 'super_admin' }; tab = 'projects';");
  page.run('applyDocumentTitle(false)');
  assert.equal(page.run('document.title'), '项目 · launchpad 管理');
});

// #869 review F1: the recorded check failure belongs to the signed-in account. Signing out drops it, so the next
// reader is not shown the previous account's failed check, its reading time, or a retry the new session cannot use.
test('endSession() drops the project check statement so the next account does not inherit it', async () => {
  const base = { owner_id: '10', full_name: 'fixture/project-101', registered: true, enabled: true, installed: true, running_tasks: 0,
    queued_tasks: 0, review_enabled: true, development_enabled: false, model_id: 'm', board_enabled: false, board_state: 'none' };
  const stale = { ...base, id: '101', access_gaps: [], permissions_stale: true, permissions_checked_at: '2026-01-01T00:00:00.000Z' };
  const fresh = { ...base, id: '101', access_gaps: [], permissions_stale: false, permissions_checked_at: '2026-01-02T00:00:00.000Z' };
  let rows = [stale];
  const page = loadConsole(['static/app.js', 'static/views.js'], (method, path) => {
    if (path.startsWith('/api/integrations')) return [200, { integrations: [] }];
    if (method === 'POST' && path === '/api/installations/permissions/check') return [503, { error: 'github_unavailable' }];
    return [200, { repositories: rows, syncs: [] }];
  });
  page.run("var projectRoute = () => null; history.replaceState = () => {}; me = { id: '1', role: 'super_admin' }; tab = 'projects';");
  const settle = () => new Promise(resolve => setTimeout(resolve, 50));
  await page.run('render()'); await settle();
  assert.equal(page.run('projectCheckFailures.size'), 1, 'the failed check is recorded for the account that ran it');
  assert.ok(page.$('rows').querySelector('[data-testid=project-check-status]'), 'the failed check is stated for that account');
  page.run('endSession()');
  assert.equal(page.run('projectCheckFailures.size'), 0, 'signing out forgets the failed check');
  assert.equal(page.run('projectCheckReads.size'), 0, 'signing out forgets when the reading was taken');
  // The next account reads a list it can judge itself; nothing of the previous reader's check may appear on it.
  rows = [fresh];
  page.run("me = { id: '2', role: 'super_admin' }; tab = 'projects';");
  await page.run('render()'); await settle();
  assert.equal(page.$('rows').querySelector('[data-testid=project-check-status]'), null, 'the next account inherits no statement');
  assert.equal(page.run('projectCheckFailures.size'), 0);
});

// #869 review F1: a check that answers after the reader signed out must not write into the session that comes next.
test('a project check that answers after sign-out writes nothing', async () => {
  let checks = 0;
  const page = loadConsole(['static/app.js', 'static/views.js'], (method, path) => {
    if (method === 'POST' && path === '/api/installations/permissions/check') { checks++; return [503, { error: 'github_unavailable' }]; }
    return [200, { integrations: [], repositories: [], syncs: [] }];
  });
  page.run("var projectRoute = () => null; history.replaceState = () => {}; me = { id: '1', role: 'super_admin' }; tab = 'projects';");
  const pending = page.run('refreshStalePermissions()');
  page.run('endSession()');
  await pending;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(checks, 1, 'the check did run for the account that asked');
  assert.equal(page.run('projectCheckFailures.size'), 0, 'the late answer is not recorded for the next reader');
  assert.equal(page.run('projectCheckReads.size'), 0);
  assert.equal(page.$('rows').querySelector('[data-testid=project-check-status]'), null, 'the sign-in screen gets no project statement');
});

// #869 review R1: the statement belongs to the account, not to one list render. A check that answers after the list drew
// again is still that account's failure and has to be stated — the first version treated the new render as "another list"
// and swallowed it, which is exactly the silence #869 removed.
test('a failed check that answers after the list drew again is still stated', async () => {
  const base = { owner_id: '10', full_name: 'fixture/project-101', registered: true, enabled: true, installed: true, running_tasks: 0,
    queued_tasks: 0, review_enabled: true, development_enabled: false, model_id: 'm', board_enabled: false, board_state: 'none' };
  const stale = { ...base, id: '101', access_gaps: [], permissions_stale: true, permissions_checked_at: '2026-01-01T00:00:00.000Z' };
  let answer;
  const inFlight = new Promise(resolve => { answer = resolve; });
  const page = loadConsole(['static/app.js', 'static/views.js'], (method, path) => {
    if (method === 'POST' && path === '/api/installations/permissions/check') return inFlight;
    if (path.startsWith('/api/integrations')) return [200, { integrations: [] }];
    return [200, { repositories: [stale], syncs: [] }];
  });
  page.run("var projectRoute = () => null; history.replaceState = () => {}; me = { id: '1', role: 'super_admin' }; tab = 'projects';");
  await page.run('render()');
  // A second draw of the same page: a filter change, a poll, or the reader coming back to the list.
  await page.run('render()');
  answer([503, { error: 'github_unavailable' }]);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(page.run('projectCheckFailures.size'), 1, 'the failure reaches the account that ran the check');
  assert.ok(page.$('rows').querySelector('[data-testid=project-check-status]'), 'and it is drawn on the list that is now current');
});

// #869 review R1 (success half): a retry that answers after the list drew again takes the statement away instead of
// leaving it saying the badge is 未检查 while the badge has just been replaced.
test('a successful retry that answers after the list drew again clears the statement', async () => {
  const base = { owner_id: '10', full_name: 'fixture/project-101', registered: true, enabled: true, installed: true, running_tasks: 0,
    queued_tasks: 0, review_enabled: true, development_enabled: false, model_id: 'm', board_enabled: false, board_state: 'none' };
  const stale = { ...base, id: '101', access_gaps: [], permissions_stale: true, permissions_checked_at: '2026-01-01T00:00:00.000Z' };
  const fresh = { ...base, id: '101', access_gaps: [], permissions_stale: false, permissions_checked_at: '2026-01-02T00:00:00.000Z' };
  let checks = 0, answer;
  const inFlight = new Promise(resolve => { answer = resolve; });
  const page = loadConsole(['static/app.js', 'static/views.js'], (method, path) => {
    if (method === 'POST' && path === '/api/installations/permissions/check') {
      checks += 1;
      return checks === 1 ? [503, { error: 'github_unavailable' }] : inFlight;
    }
    if (path.startsWith('/api/integrations')) return [200, { integrations: [] }];
    return [200, { repositories: [stale], syncs: [] }];
  });
  page.run("var projectRoute = () => null; history.replaceState = () => {}; me = { id: '1', role: 'super_admin' }; tab = 'projects';");
  await page.run('render()');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(page.run('projectCheckFailures.size'), 1, 'the failed check is stated first');
  const retry = page.run('refreshStalePermissions()');
  await page.run('render()');
  answer([200, { repositories: [fresh] }]);
  await retry;
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(page.run('projectCheckFailures.size'), 0, 'the success withdraws the statement');
  assert.equal(page.$('rows').querySelector('[data-testid=project-check-status]'), null);
});

// #869 review R2: the render half of the guard is gone, but the account half still holds the chips and the navigation
// bar: an answer that arrives for the previous account must not paint the next account's list.
test('a late success for the previous account does not paint the next account chip', async () => {
  const base = { owner_id: '10', full_name: 'fixture/project-101', registered: true, enabled: true, installed: true, running_tasks: 0,
    queued_tasks: 0, review_enabled: true, development_enabled: false, model_id: 'm', board_enabled: false, board_state: 'none' };
  const stale = { ...base, id: '101', access_gaps: [], permissions_stale: true, permissions_checked_at: '2026-01-01T00:00:00.000Z' };
  const fresh = { ...base, id: '101', access_gaps: [], permissions_stale: false, permissions_checked_at: '2026-01-02T00:00:00.000Z' };
  let answer;
  const inFlight = new Promise(resolve => { answer = resolve; });
  const page = loadConsole(['static/app.js', 'static/views.js'], (method, path) => {
    if (method === 'POST' && path === '/api/installations/permissions/check') return inFlight;
    if (path.startsWith('/api/integrations')) return [200, { integrations: [] }];
    return [200, { repositories: [stale], syncs: [] }];
  });
  page.run("var projectRoute = () => null; history.replaceState = () => {}; me = { id: '1', role: 'super_admin' }; tab = 'projects';");
  await page.run('render()');
  page.run('endSession()');
  page.run("me = { id: '2', role: 'project_admin' }; tab = 'projects';");
  await page.run('render()');
  const before = page.$('rows').querySelector('[data-permission]')?.textContent;
  answer([200, { repositories: [fresh] }]);
  await new Promise(resolve => setTimeout(resolve, 60));
  const after = page.$('rows').querySelector('[data-permission]')?.textContent;
  assert.equal(after, before, "the previous account's answer does not replace this account's chip");
  assert.equal(page.run('projectCheckFailures.size'), 0);
});

describe('session-expired', () => {
  // #715: a 401 from a signed-in console is one expired-session state, not a per-page read failure.
  const page = (respond = () => [401, { error: 'login_required' }]) => {
    const p = loadConsole(['static/app.js', 'static/views.js', 'static/project.js'], respond);
    p.run(`var projectRoute = () => null; me = { role: 'project_admin', username: 'member', csrf_token: 'x' };`);
    return p;
  };

  test('concurrent 401 login_required answers raise one banner and the header stops naming a role', async () => {
    const p = page();
    assert.equal(p.run('currentRoleText()'), '普通账号');
    const results = await p.run(`Promise.allSettled([api('/api/repositories'), api('/api/identity'), api('/api/costs')])`);
    assert.deepEqual(JSON.parse(JSON.stringify(results.map(r => r.status))), ['rejected', 'rejected', 'rejected']);
    assert.equal(results[0].reason.code, 'login_required', 'callers still get the error');
    const banners = p.$('main-content').querySelectorAll('.session-expired-banner');
    assert.equal(banners.length, 1);
    assert.equal(banners[0].getAttribute('role'), 'alert');
    assert.equal(banners[0].querySelector('span').textContent, '登录已过期，请重新登录后继续。');
    assert.equal(banners[0].querySelector('button').textContent, '重新登录');
    assert.ok(p.run('document.body.classList.contains("session-expired")'));
    assert.equal(p.run('currentRoleText()'), '登录已过期');
    assert.equal(p.$('console-account-role').textContent, '登录已过期');
    assert.ok(!p.$('who').querySelectorAll('span').some(el => el.textContent === '普通账号'));
    // The raw toast is not added on top of the banner.
    p.run(`error(Object.assign(new Error('401 · login_required'), { status: 401, code: 'login_required' }))`);
    assert.equal(p.$('message').childElementCount, 0);
  });

  test('every error card shown while expired says 登录已过期 with 重新登录 and keeps the raw text under 技术信息', async () => {
    const p = page();
    await p.run(`api('/api/costs').catch(() => {})`);
    const card = p.run(`consoleState('统计未能读取', '401 · login_required。这不是空结果，当前无法判断这个范围内是否有记录。', { tone: 'error', retry: () => {} })`);
    assert.equal(card.querySelector('h2').textContent, '登录已过期');
    assert.equal(card.querySelector('p').textContent, '当前登录已失效，请重新登录后再查看。');
    assert.deepEqual(card.querySelectorAll('button').map(b => b.textContent), ['重新登录'], 'no useless 重新加载');
    assert.equal(card.querySelector('details summary').textContent, '技术信息');
    assert.match(card.querySelector('details code').textContent, /401 · login_required/);
    // Empty and loading states are not affected.
    assert.equal(p.run(`consoleState('还没有仓库', '空列表')`).querySelector('h2').textContent, '还没有仓库');
    // The project page's own login branch now uses the same card instead of stacking a second set of actions.
    const project = p.run(`projectUnavailable(Object.assign(new Error('401 · login_required'), { status: 401, code: 'login_required' }), { id: '7', section: 'overview' })`);
    assert.equal(project.dataset.sessionExpired, 'true');
    assert.match(project.querySelector('details code').textContent, /401 · login_required/);
    assert.equal(project.querySelectorAll('button').length, 1);
  });

  test('the list page error card becomes the expired-session card', async () => {
    const p = page();
    p.run(`tab = 'projects'; repositories = [];`);
    await p.run('render().catch(() => {})');
    const card = p.$('rows').querySelector('.console-state');
    assert.equal(card.querySelector('h2').textContent, '登录已过期');
    assert.ok(!card.querySelector('p').textContent.includes('login_required'));
  });

  test('a wrong password, a signed-out boot check and other errors are not an expired session', async () => {
    const signedOut = page(() => [401, { error: 'login_required' }]);
    signedOut.run('me = null');
    await signedOut.run(`api('/api/auth/me').catch(() => {})`);
    assert.equal(signedOut.$('main-content').querySelectorAll('.session-expired-banner').length, 0);
    const wrong = page(() => [401, { error: 'invalid_login' }]);
    await wrong.run(`api('/api/auth/login', 'POST', {}).catch(() => {})`);
    assert.equal(wrong.run('sessionExpired'), false);
    const forbidden = page(() => [403, { error: 'repository_forbidden' }]);
    await forbidden.run(`api('/api/repositories/7').catch(() => {})`);
    assert.equal(forbidden.run('sessionExpired'), false);
    assert.equal(forbidden.run(`consoleState('读取失败', '403', { tone: 'error' })`).querySelector('h2').textContent, '读取失败');
  });

  test('重新登录 keeps the address for one boot and GitHub sign-in comes back to it', async () => {
    const p = page((method, path) => path === '/api/auth/github/status' ? [200, { enabled: true }] : [401, { error: 'login_required' }]);
    p.run(`globalThis.sessionStorage = { getItem: k => globalThis.__store.get(k) ?? null, setItem: (k, v) => globalThis.__store.set(k, v), removeItem: k => globalThis.__store.delete(k) };
      location.hash = '#/costs'; location.assign = url => { globalThis.__assigned = url; };`);
    p.run('globalThis.__store = new Map()');
    await p.run(`api('/api/costs').catch(() => {})`);
    await p.run('signInAgain()');
    assert.equal(p.run('globalThis.__assigned'), '/auth/github/start');
    assert.equal(p.run(`globalThis.__store.get('launchpad.session_return_hash')`), '#/costs');
    // The GitHub callback always lands on #/identity; the next boot puts the saved address back once.
    p.run(`location.hash = '#/identity'; location.search = '?github_auth=1'; history.replaceState = (s, t, url) => { globalThis.__replaced = url; };`);
    p.run('restoreSessionReturn()');
    assert.equal(p.run('globalThis.__replaced'), '/?github_auth=1#/costs');
    assert.equal(p.run(`globalThis.__store.has('launchpad.session_return_hash')`), false);
    p.run('clearSessionExpired()');
    assert.equal(p.$('main-content').querySelectorAll('.session-expired-banner').length, 0);
    assert.equal(p.run('sessionExpired'), false);
  });
});
