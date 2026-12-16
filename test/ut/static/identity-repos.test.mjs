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
