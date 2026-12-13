import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

// Issue #1: the workspace project list, the project overview header, the first-screen basic settings status row and the
// settings danger area all offer one super-administrator stop/start action. It must use the unified 停用/启用 wording,
// never show a control the server would refuse to a project administrator, and keep a failed page refresh after a
// successful write from reading as a failed stop/start.
const settle = () => new Promise(resolve => setTimeout(resolve, 25));
const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].filter(Boolean).join(' ');

function listPage({ enabled = true, registered = true, post = () => [200, {}] } = {}) {
  const row = { id: '101', full_name: 'fixture/project-101', owner_id: '10', installed: true, registered, enabled,
    review_enabled: true, development_enabled: false, model_id: 'm', running_tasks: 0, queued_tasks: 0,
    permission: 'admin', permission_missing: [], permissions_stale: false, access_gaps: [] };
  const page = loadConsole(['static/app.js', 'static/views.js'], (method, path) => {
    if (path.startsWith('/api/integrations')) return [200, { integrations: [] }];
    if (method === 'GET' && path.startsWith('/api/installations')) return [200, { syncs: [], repositories: [row] }];
    if (method === 'POST' && /\/api\/installations\/101\/(disable|activate)$/.test(path)) return post(path);
    return [404, { error: 'not_found' }];
  });
  page.run(`var startCalls = 0; start = async () => { startCalls++; }; var projectRoute = () => null;
    me = { id: 'u1', role: 'super_admin', csrf_token: 'csrf' }; tab = 'projects'; offset = 0;`);
  return page;
}
const actionsOf = page => {
  const line = page.$('rows').querySelectorAll('.project-list-row')[0];
  return line.querySelectorAll('.project-cell').find(cell => cell.dataset.label === 'actions');
};
const buttonNamed = (root, name) => root.querySelectorAll('button').find(button => button.textContent === name);

test('workspace project rows offer 停用 for an enabled project and 启用 for a stopped one, only to super administrators', async () => {
  const enabledPage = listPage({ enabled: true });
  await enabledPage.run('render()');
  const enabledActions = actionsOf(enabledPage);
  assert.deepEqual(enabledActions.querySelectorAll('button').map(button => button.textContent), ['设置', '停用']);
  assert.equal(buttonNamed(enabledActions, '停用').dataset.projectLifecycle, 'disable');
  assert.equal(buttonNamed(enabledActions, '禁用'), undefined, 'the old term is gone from the row');

  const stoppedPage = listPage({ enabled: false });
  await stoppedPage.run('render()');
  const stoppedActions = actionsOf(stoppedPage);
  assert.deepEqual(stoppedActions.querySelectorAll('button').map(button => button.textContent), ['设置', '启用']);
  assert.equal(buttonNamed(stoppedActions, '启用').dataset.projectLifecycle, 'activate');

  // A project administrator never receives the action: the disable/activate API is super-admin only.
  const memberPage = listPage({ enabled: true });
  memberPage.run("me = { id: 'u2', role: 'project_admin', csrf_token: 'csrf' };");
  assert.equal(memberPage.run(`projectLifecycleControl(${JSON.stringify({ id: '101', full_name: 'fixture/project-101', registered: true, enabled: true })}, () => {})`), null);
});

test('the lifecycle action confirms the shared copy, posts the matching endpoint and refreshes its own page', async () => {
  const page = listPage();
  await page.run('render()');
  const disable = buttonNamed(actionsOf(page), '停用');
  disable.listeners.click[0]();
  const view = page.run('confirmView');
  assert.equal(view.open, true);
  assert.deepEqual(view.querySelectorAll('h2').map(node => node.textContent), ['停用 fixture/project-101？']);
  assert.ok(view.querySelectorAll('p').some(node => node.textContent.includes('新 Issue／PR 不再处理；正在执行的任务会中止，虚拟电脑停止，已有数据保留。')));
  assert.ok(view.querySelectorAll('p').some(node => node.textContent.includes('公开看板的可见性由「项目设置 → 接入与对外」独立控制。')));
  view.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  await settle();
  assert.equal(view.open, false);
  assert.ok(page.requests.includes('POST /api/installations/101/disable'));
  assert.equal(page.run('startCalls'), 1, 'the list refreshes only after the write succeeds');
});

test('a failed lifecycle write is reported with readErrorText and leaves the page in place', async () => {
  const page = listPage({ post: () => [503, { error: 'disable_unavailable' }] });
  await page.run('render()');
  buttonNamed(actionsOf(page), '停用').listeners.click[0]();
  const view = page.run('confirmView');
  view.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  await settle();
  const message = page.$('message');
  assert.match(textOf(message), /disable_unavailable/);
  assert.doesNotMatch(textOf(message), /刷新失败/, 'a failed write is not reported as a refresh failure');
  assert.equal(page.run('startCalls'), 0);
});

test('an older shared-strip error cannot swallow a lifecycle failure, and a successful retry clears it', async () => {
  let attempts = 0;
  const page = listPage({ post: () => (++attempts === 1 ? [503, { error: 'disable_unavailable' }] : [200, {}]) });
  await page.run('render()');
  page.run("notice('message', '旧错误：项目读取失败', '', 'alert')");
  const message = page.$('message');
  assert.match(textOf(message), /旧错误/);
  const open = () => {
    buttonNamed(actionsOf(page), '停用').listeners.click[0]();
    page.run("confirmView.querySelector('form').listeners.submit[0]({ preventDefault() {} })");
  };
  open(); await settle();
  assert.match(textOf(message), /disable_unavailable/);
  assert.doesNotMatch(textOf(message), /旧错误/);
  assert.equal(page.run('startCalls'), 0);
  open(); await settle();
  assert.equal(page.run('startCalls'), 1, 'the retry succeeds and refreshes');
  assert.equal(textOf(message), '', 'a successful retry leaves neither the old error nor the failed attempt behind');
});

test('a lifecycle answer that arrives after navigation refreshes neither the new page nor the old list', async () => {
  let release; const held = new Promise(resolve => { release = resolve; });
  const page = listPage({ post: () => held.then(() => [200, {}]) });
  await page.run('render()');
  buttonNamed(actionsOf(page), '停用').listeners.click[0]();
  const view = page.run('confirmView');
  view.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  await settle();
  assert.ok(page.requests.includes('POST /api/installations/101/disable'), 'the confirmed write still goes out');
  page.run("location.hash = '#/projects/202/basic'");
  release();
  await settle();
  assert.equal(page.run('startCalls'), 0, 'the old list cannot redraw the page the reader moved to');
});

test('a rebuilt session object for the same user does not orphan the refresh', async () => {
  // #1557 review: the ownership guard compares the stable user id, not the session object identity — the console
  // rebuilds `me` on background refreshes, and a fresh object for the same user is still the reader who confirmed.
  let release; const held = new Promise(resolve => { release = resolve; });
  const page = listPage({ post: () => held.then(() => [200, {}]) });
  await page.run('render()');
  buttonNamed(actionsOf(page), '停用').listeners.click[0]();
  const view = page.run('confirmView');
  view.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  await settle();
  page.run("me = { id: 'u1', role: 'super_admin', csrf_token: 'renewed' }");
  release();
  await settle();
  assert.equal(page.run('startCalls'), 1, 'the same user (new session object) still gets the refresh');
});

test('a failed refresh after a successful write reads as a refresh failure, not a failed stop/start', async () => {
  const page = listPage();
  await page.run("start = async () => { startCalls++; throw new Error('refresh_broke'); }");
  await page.run('render()');
  buttonNamed(actionsOf(page), '停用').listeners.click[0]();
  const view = page.run('confirmView');
  view.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  await settle();
  const message = textOf(page.$('message'));
  assert.match(message, /项目已停用，但页面刷新失败/, 'the write is reported as done');
  assert.match(message, /refresh_broke/);
  assert.equal(page.run('startCalls'), 1, 'the refresh was attempted');
  assert.equal(buttonNamed(actionsOf(page), '停用').disabled, false, 'the control does not stay stuck');
});

test('the project overview badge and the basic 项目概况 row use 已停用 with a short 启用 action', () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js'], (method, path) => {
    if (method === 'GET' && path.startsWith('/api/tasks')) return [200, { summary: { active: 0 } }];
    return [200, {}];
  });
  page.run(`
    me = { id: 'u1', role: 'super_admin', csrf_token: 'csrf' };
    current = {
      id: '101', repository: { id: '101', full_name: 'fixture/project-101' },
      policy: { enabled: false, base_branch: 'main', capability_ceiling: 'read', review_enabled: false, development_enabled: false,
        model_id: null, review_label: 'bot-reviewed', development_label: 'bot-develop', developing_label: 'bot-developing', needs_human_label: 'bot-needs-human' },
      installed: { installed: true, private: false, owner_login: 'fixture', owner_id: '10', account_name: 'fixture' },
      environment: null, canConfigure: false, rules: null, models: [], section: 'overview', flash: null
    };
  `);
  // The sandbox DOM has no form.elements; basicSection draws the full permissions form, whose radio hint reads
  // form.elements.capability_ceiling. Answer it the way a browser would: named access over the form's controls.
  page.run(`
    const nativeCreateElement = document.createElement;
    document.createElement = tag => {
      const el = nativeCreateElement(tag);
      if (el.tagName === 'FORM') Object.defineProperty(el, 'elements', { get() {
        const controls = el.querySelectorAll('input, select, textarea').filter(control => control.name);
        const named = Object.assign([...controls], {});
        for (const name of new Set(controls.map(control => control.name))) {
          const radios = controls.filter(control => control.name === name && control.type === 'radio');
          named[name] = radios.length ? { value: (radios.find(radio => radio.checked) || {}).value || '' } : controls.find(control => control.name === name);
        }
        return named;
      } });
      return el;
    };
  `);
  const status = page.run('projectStatus()');
  assert.equal(status[0].textContent, '已停用');
  const headerAction = status.find(node => node.dataset?.projectLifecycle === 'activate');
  assert.ok(headerAction, 'the overview header carries the action beside its status badge');
  assert.equal(headerAction.textContent, '启用');

  const [layout] = page.run('basicSection()');
  const info = layout.querySelectorAll('.project-overview-strip')[0], facts = info.querySelectorAll('.facts');
  const statusFact = facts.find(list => list.children.some(node => node.textContent === '项目状态'));
  assert.ok(statusFact, '项目概况 keeps its 项目状态 row on the first screen');
  assert.match(textOf(statusFact), /已停用/);
  assert.equal(statusFact.querySelectorAll('button').length, 0, 'basic 项目概况 does not duplicate the lifecycle button beside the bottom danger card');

  const danger = page.run('projectDangerCard()');
  assert.match(textOf(danger), /停用会停止接收新任务/);
  const dangerAction = buttonNamed(danger, '启用项目');
  assert.equal(dangerAction.dataset.projectLifecycle, 'activate', 'the danger card carries the full 启用项目 action on basic');

  // Non-super-admins see a clear read-only notice on the danger card instead of interactive stop/delete buttons.
  page.run("me = { id: 'u2', role: 'project_admin', csrf_token: 'csrf' };");
  const readonlyDanger = page.run('projectDangerCard()');
  assert.match(textOf(readonlyDanger), /仅由超级管理员执行/);
  assert.equal(readonlyDanger.querySelectorAll('button').length, 0);
});

test('project lifecycle wording is 停用 across the console dictionaries and archived delivery outcomes', () => {
  const page = loadConsole(['static/app.js', 'static/views.js'], async () => [200, {}]);
  assert.equal(page.run("t('projects.list.state_disabled')"), '已停用');
  assert.equal(page.run("t('projects.list.disable')"), '停用');
  assert.equal(page.run("t('projects.list.enable')"), '启用');
  assert.equal(page.run("t('scope.disabled')"), '已停用');
  assert.match(page.run("t('projects.list.project_disabled')"), /^项目已停用/);
  assert.match(page.run("t('projects.list.still_disabled')"), /项目仍已停用/);
  assert.match(page.run("t('taskCreate.error.project_disabled')"), /^项目已停用/);
  assert.equal(page.run("deliveryCaption({ processing_result: 'project_disabled' })"), '项目已停用，仅归档');
  assert.deepEqual([...page.run("deliveryOutcome({ processing_result: 'project_disabled' })")], ['项目已停用，仅归档', '']);
  page.run("setLocale('en')");
  assert.equal(page.run("t('projects.list.disable')"), 'Disable');
  assert.equal(page.run("t('projects.list.enable')"), 'Enable');
  assert.equal(page.run("t('projects.list.state_disabled')"), 'Disabled');
});
