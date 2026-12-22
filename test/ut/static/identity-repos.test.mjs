// #825: the connected identity overview lists started, openable repositories by name, and keeps
// pending installations in a separate list so "可在项目列表中打开这些仓库" is not attached to them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const identityPayload = (connection) => ({
  scopes: [],
  tenants: [],
  identities: [],
  actor: { tenant_id: null, authorization_revision: 1 },
  github_connection: connection,
});

function load(connection, { githubEnabled } = {}) {
  const data = identityPayload(connection);
  return loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/identity.js'], (method, path) => {
    if (path === '/api/identity') return [200, data];
    if (path === '/api/auth/github/status' && githubEnabled !== undefined) return [200, { enabled: githubEnabled }];
    return [200, {}];
  });
}

async function draw(page) {
  page.run(`var projectRoute = () => null; me = { role: 'project_admin', github_verification: null }; tab = 'identity'; location.hash = '#/identity';`);
  await page.run('render()');
  return page.$('identity-panel');
}

test('connected identity lists started repositories and separates pending ones', async () => {
  const page = load({
    state: 'connected',
    repository_count: 1,
    repositories: [{ id: '101', full_name: 'open-x-agents/Douya' }],
    pending_repositories: [{ id: '202', full_name: 'ThinkFlowLab/FlyBot' }],
  });
  const panel = await draw(page);
  assert.equal(panel.querySelector('.identity-connection-status').textContent, '已连接 GitHub，可访问 1 个仓库');
  const next = [...panel.querySelectorAll('p, .note, .muted')].map(node => node.textContent).join('\n');
  assert.match(next, /可在项目列表中打开这些仓库/);
  assert.match(next, /另有 1 个仓库已安装，等待超级管理员启动/);
  const openable = panel.querySelector('.identity-openable-repos a');
  assert.equal(openable.textContent, 'open-x-agents/Douya');
  assert.equal(openable.href, '#/projects/101/overview');
  const pending = panel.querySelector('.identity-pending-repos');
  assert.equal(pending.querySelector('strong').textContent, 'ThinkFlowLab/FlyBot');
  assert.equal(pending.querySelector('.status').textContent, '启动需超级管理员同意');
  // #934, #1133: each pending repository opens the management assistant with a prefilled onboarding prompt.
  assert.equal(pending.querySelector('a').href, '#/management');
  assert.equal(pending.querySelector('a').textContent, '开始接入');
  assert.equal(panel.querySelector('.identity-openable-repos .status'), null);
});

test('pending-only identity keeps pending_activation copy and does not say the repos are openable', async () => {
  const page = load({
    state: 'pending_activation',
    repository_count: 0,
    repositories: [],
    pending_repositories: [{ id: '202', full_name: 'ThinkFlowLab/FlyBot' }],
  });
  const panel = await draw(page);
  assert.match(panel.querySelector('.identity-connection-status').textContent, /已安装但还没有被超级管理员启动/);
  const texts = [...panel.querySelectorAll('p, .note, .muted, li, .status')].map(node => node.textContent).join('\n');
  assert.equal(texts.includes('可在项目列表中打开这些仓库'), false);
  assert.equal(panel.querySelector('.identity-openable-repos'), null);
  assert.equal(panel.querySelector('.identity-pending-repos strong').textContent, 'ThinkFlowLab/FlyBot');
  assert.equal(panel.querySelector('.identity-pending-repos .status').textContent, '启动需超级管理员同意');
});

test('disconnected identity does not list started repositories even when the payload still carries them', async () => {
  const page = load({
    state: 'disconnected',
    repository_count: 1,
    repositories: [{ id: '101', full_name: 'open-x-agents/Douya' }],
    pending_repositories: [{ id: '202', full_name: 'ThinkFlowLab/FlyBot' }],
  });
  const panel = await draw(page);
  assert.equal(panel.querySelector('.identity-openable-repos'), null);
  const texts = [...panel.querySelectorAll('p, .note, .muted, li, a')].map(node => node.textContent).join('\n');
  assert.equal(texts.includes('另有'), false);
  assert.equal(texts.includes('open-x-agents/Douya'), false);
});

// #979: dozens of pending installations fold behind a count so the identity actions below stay in view.
test('a long pending list on the identity page folds behind a count with a name filter', async () => {
  const page = load({
    state: 'pending_activation',
    repository_count: 0,
    repositories: [],
    pending_repositories: Array.from({ length: 11 }, (_, i) => ({ id: String(300 + i), full_name: `fixture/pending-${i}` })),
  });
  const panel = await draw(page);
  const fold = panel.querySelector('[data-testid=pending-repo-fold]');
  assert.ok(fold);
  assert.ok(!fold.open);
  assert.equal(fold.querySelector('summary').textContent, '查看 11 个待接入仓库');
  assert.equal(fold.querySelectorAll('.identity-pending-repos li').length, 11);
  const input = fold.querySelector('[data-testid=pending-repo-search]');
  input.value = 'pending-10'; input.listeners.input[0]();
  assert.deepEqual(fold.querySelectorAll('.identity-pending-repos li').filter(item => !item.hidden).map(item => item.dataset.name), ['fixture/pending-10']);
});

// The GitHub bindings card is a top-level card beside the Feishu one, so binding needs no trip into 高级／诊断.
// Sitting right under the overview, it never repeats the overview's button, and "GitHub sign-in is off" is said once.
test('GitHub bindings sit beside the Feishu card outside 高级／诊断 without repeating the overview action', async () => {
  const visible = node => !node || (!node.hidden && visible(node.parentElement));
  const shownNotes = panel => panel.querySelectorAll('p').filter(node => node.textContent.includes('GitHub 登录尚未启用') && visible(node));
  const labels = node => node.querySelectorAll('button').map(button => button.textContent);
  for (const [connection, overviewButtons, cardButtons] of [
    [{ state: 'disconnected', action: 'connect' }, ['连接 GitHub'], []],
    [{ state: 'reauthorization_required', action: 'reconnect' }, ['重新连接'], ['重新验证 GitHub 权限']],
    [{ state: 'pending_verification', action: 'reverify' }, ['重新验证 GitHub 权限'], ['绑定 GitHub 账号']],
    [{ state: 'connected', action: null }, [], ['绑定 GitHub 账号', '重新验证 GitHub 权限']],
  ]) {
    const panel = await draw(load({ repository_count: 0, repositories: [], pending_repositories: [], ...connection }, { githubEnabled: false }));
    const layout = panel.querySelector('.identity-layout');
    assert.deepEqual(layout.children.map(child => child.className.split(' ').find(name => name.startsWith('identity-'))),
      ['identity-overview', 'identity-github-bindings', 'identity-feishu', 'identity-advanced']);
    const bindings = layout.querySelector('.identity-github-bindings');
    assert.equal(bindings.closest('details'), null);
    assert.equal(bindings.querySelector('h3').textContent, 'GitHub 身份与绑定');
    assert.deepEqual(labels(panel.querySelector('.identity-overview')), overviewButtons, connection.state);
    assert.deepEqual(labels(bindings), cardButtons, connection.state);
    assert.ok(bindings.querySelectorAll('button').every(button => button.disabled));
    assert.equal(bindings.querySelectorAll('p').some(node => node.textContent.includes('还没有绑定 GitHub 账号')), connection.action === 'connect');
    // The note shows once: under the overview button when there is one, otherwise inside the bindings card.
    const notes = shownNotes(panel);
    assert.equal(notes.length, 1, connection.state);
    assert.equal(bindings.contains(notes[0]), overviewButtons.length === 0, connection.state);
  }
});

test('a short pending list on the identity page stays open', async () => {
  const page = load({ state: 'pending_activation', repository_count: 0, repositories: [], pending_repositories: [{ id: '202', full_name: 'ThinkFlowLab/FlyBot' }] });
  const panel = await draw(page);
  assert.equal(panel.querySelector('[data-testid=pending-repo-fold]'), null);
  assert.equal(panel.querySelector('.identity-pending-repos strong').textContent, 'ThinkFlowLab/FlyBot');
});

test('untracked setup returns and setup_error callbacks show clear localized notices without firing /api/identity/refresh', async () => {
  for (const [search, expectedClass, expectedRole, expectedPattern] of [
    ['?github_setup=untracked', 'view-success', 'status', /Webhook 自动同步/],
    ['?github_setup=untracked_request', 'view-success', 'status', /安装申请已提交/],
    ['?github_setup=waiting_approval_identity', 'view-success', 'status', /等待管理员批准/],
    ['?setup_error=invalid_installation_state', 'view-error', 'alert', /安装回调状态无效或已过期/],
    ['?setup_error=installation_forbidden', 'view-error', 'alert', /未能验证该安装的访问权限/],
    ['?setup_error=installation_callback_conflict', 'view-error', 'alert', /已关联其他 GitHub 安装记录/],
    ['?setup_error=invalid_setup_action', 'view-error', 'alert', /未能识别本次操作类型/],
    ['?setup_error=invalid_installation_id', 'view-error', 'alert', /缺少有效的安装编号/],
    ['?setup_error=totally_unknown_raw_code', 'view-error', 'alert', /安装回调未能完成校验/],
  ]) {
    const page = load({ state: 'connected', repository_count: 0, repositories: [], pending_repositories: [] });
    page.run(`
      location.search = ${JSON.stringify(search)};
      location.hash = '#/identity';
      location.href = 'https://console.invalid/' + location.search + location.hash;
      history.replaceState = (_state, _title, next) => {
        const parsed = new URL(next, 'https://console.invalid');
        location.pathname = parsed.pathname;
        location.search = parsed.search;
        location.hash = parsed.hash;
        location.href = parsed.href;
      };
    `);
    const panel = await draw(page);
    const feedback = panel.querySelector('.identity-overview .' + expectedClass);
    assert.ok(feedback, search);
    assert.equal(feedback.getAttribute('role'), expectedRole, search);
    assert.match(feedback.textContent, expectedPattern, search);
    assert.equal(feedback.textContent.includes('totally_unknown_raw_code'), false, search);
    assert.equal(page.run('location.search'), '', search);
    assert.equal(page.requests.some(req => req.startsWith('POST /api/identity/refresh')), false, search);
  }
  const enPage = load({ state: 'connected', repository_count: 0, repositories: [], pending_repositories: [] });
  enPage.run("applyLocale('en', { persist: false, notify: false });");
  assert.match(enPage.run("githubReturnMessage('untracked', null)"), /sync it automatically via webhook/);
  assert.match(enPage.run("setupReturnError('invalid_installation_state')"), /setup state is invalid or has expired/);
  assert.equal(enPage.run("setupReturnError('raw_secret_code')").includes('raw_secret_code'), false);
});

test('onboarding step 4 choose-account link mints a setup state with sync popup, same-tab fallback, and error cleanup', async () => {
  let failMint = false;
  const mintedUrl = 'https://github.com/apps/fixture-app/installations/select_target?state=' + 'a'.repeat(48);
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/onboarding.js'], (method, path) => {
    if (method === 'GET' && path === '/api/onboarding') {
      return [200, {
        public_address: { origin: 'https://hooks.invalid', checked_at: '2026-01-01T00:00:00Z' },
        tunnel: { token_configured: false, state: 'waiting_token', origin: 'http://webhook:8791', routes: [] },
        app: { account_id: 'acc-1', app_id: '123', slug: 'fixture-app', install_url: 'https://github.com/apps/fixture-app/installations/select_target' },
        readiness: { public_address: true, app: true, installation: false, installation_count: 0, model: false, can_complete: false },
        defaults: {},
      }];
    }
    if (method === 'GET' && path === '/api/models') return [200, { models: [] }];
    if (method === 'POST' && path === '/api/identity/github/install') {
      return failMint ? [500, { error: 'setup_unavailable' }] : [201, { url: mintedUrl }];
    }
    return [200, {}];
  });
  page.run(`
    me = { role: 'super_admin' };
    accounts = [];
    location.hash = '#/settings/onboarding/3';
    accountInstallationForm = () => element('div', '');
    window.__assigned = [];
    location.assign = url => window.__assigned.push(url);
    window.__popups = [];
    window.__allowPopup = true;
    window.open = (url, target) => {
      if (!window.__allowPopup) return null;
      const p = { openedWith: [url, target], opener: window, closed: false, replaced: null, location: { replace(next) { p.replaced = next; } }, close() { p.closed = true; } };
      window.__popups.push(p);
      return p;
    };
  `);
  await page.run("renderOnboarding(renderVersion, $('onboarding-panel'))");
  const choose = page.$('onboarding-panel').querySelectorAll('a').find(a => a.textContent === '在 GitHub 选择账号');
  assert.ok(choose);
  assert.equal(choose.href, 'https://github.com/apps/fixture-app/installations/select_target');
  let prevented = false;
  await choose.listeners.click[0]({ button: 0, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.ok(page.requests.includes('POST /api/identity/github/install'));
  assert.deepEqual([...page.run('window.__popups[0].openedWith')], ['about:blank', '_blank']);
  assert.equal(page.run('window.__popups[0].opener'), null);
  assert.equal(page.run('window.__popups[0].replaced'), mintedUrl);
  assert.equal(page.run('window.__popups[0].closed'), false);
  // Popup blocked -> falls back to navigating current tab instead of silently doing nothing.
  page.run('window.__allowPopup = false;');
  await choose.listeners.click[0]({ button: 0, preventDefault() {} });
  assert.deepEqual([...page.run('window.__assigned')], [mintedUrl]);
  // Mint failure -> closes placeholder popup so no blank tab lingers.
  page.run('window.__allowPopup = true;');
  failMint = true;
  await choose.listeners.click[0]({ button: 0, preventDefault() {} });
  assert.equal(page.run('window.__popups[1].closed'), true);
});

test('identity page omits revoked GitHub bindings and shows clear unlink confirmation copy for local vs external-only accounts', async () => {
  const runCase = async ({ localLogin, locale }) => {
    const confirmed = [];
    const data = {
      scopes: [],
      tenants: [],
      local_login: localLogin,
      identities: [
        { id: 'gh-active', provider: 'github', host: 'github.com', display_name: 'octocat', status: 'active', verified_at: Date.now() },
        { id: 'gh-old', provider: 'github', host: 'github.com', display_name: 'stale-old-login', status: 'revoked', verified_at: Date.now() - 10_000 },
      ],
      actor: { tenant_id: null, authorization_revision: 1 },
      github_connection: { state: 'connected', repository_count: 0, repositories: [], pending_repositories: [], action: null },
    };
    const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/identity.js'], (method, path) => {
      if (path === '/api/identity') return [200, data];
      if (path === '/api/auth/github/status') return [200, { enabled: true }];
      if (method === 'DELETE' && path === '/api/identity/bindings/gh-active') return [200, { ok: true }];
      return [200, {}];
    });
    page.run(`
      var projectRoute = () => null;
      me = { role: 'project_admin', github_verification: null };
      tab = 'identity';
      location.hash = '#/identity';
      applyLocale(${JSON.stringify(locale)}, { persist: false, notify: false });
      confirm = msg => { window.__lastConfirm = msg; return false; };
    `);
    await page.run('render()');
    const panel = page.$('identity-panel');
    const bindings = panel.querySelectorAll('.identity-binding');
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0].querySelector('strong').textContent, 'octocat');
    assert.equal(panel.textContent.includes('stale-old-login'), false);
    const unbindBtn = bindings[0].querySelector('button');
    await unbindBtn.listeners.click[0]();
    confirmed.push(page.run('window.__lastConfirm'));
    return confirmed[0];
  };

  const zhLocal = await runCase({ localLogin: true, locale: 'zh-CN' });
  assert.match(zhLocal, /彻底断开关联/);
  assert.match(zhLocal, /个人代理授权/);
  assert.match(zhLocal, /独立账号/);
  assert.doesNotMatch(zhLocal, /没有本地密码/);

  const zhExternal = await runCase({ localLogin: false, locale: 'zh-CN' });
  assert.match(zhExternal, /没有本地密码/);
  assert.match(zhExternal, /立即退出当前会话/);
  assert.match(zhExternal, /新的独立账号/);

  const enLocal = await runCase({ localLogin: true, locale: 'en' });
  assert.match(enLocal, /completely disconnected/);
  assert.match(enLocal, /personal GitHub delegations/);

  const enExternal = await runCase({ localLogin: false, locale: 'en' });
  assert.match(enExternal, /no local password/);
  assert.match(enExternal, /signs you out immediately/);
  assert.match(enExternal, /new separate account/);
});
