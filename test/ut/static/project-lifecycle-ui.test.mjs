import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

// Issue #1: the menu of a line on 项目, the project overview header, the first-screen basic settings status row and the
// settings danger area all offer one super-administrator stop/start action. It must use the unified 停用/启用 wording,
// never show a control the server would refuse to a project administrator, and keep a failed page refresh after a
// successful write from reading as a failed stop/start.
const settle = () => new Promise(resolve => setTimeout(resolve, 25));
const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].filter(Boolean).join(' ');

function listPage({ enabled = true, registered = true, post = () => [200, {}] } = {}) {
  const row = { id: '101', full_name: 'fixture/project-101', owner_id: '10', installed: true, registered, enabled, model_id: 'm', access_gaps: [] };
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/workspace.js'], (method, path) =>
    method === 'POST' && /\/api\/installations\/101\/(disable|activate)$/.test(path) ? post(path) : [404, { error: 'not_found' }]);
  page.run(`var startCalls = 0; start = async () => { startCalls++; }; var projectRoute = () => null, consoleIcon = () => element('svg', '');
    me = { id: 'u1', role: 'super_admin', csrf_token: 'csrf' }; tab = 'projects'; location.hash = '#/projects';
    var listed = ${JSON.stringify(row)}, listedMenu = projectMenu(listed, projectListView());`);
  return page;
}
const actionsOf = page => page.run('listedMenu').querySelectorAll('button').filter(button => button.dataset.projectLifecycle);
const press = page => actionsOf(page)[0].listeners.click[0]();
const buttonNamed = (root, name) => root.querySelectorAll('button').find(button => button.textContent === name);

test('the menu of a project offers 停用 for an enabled project and 启用 for a stopped one, only to super administrators', () => {
  const offered = page => actionsOf(page).map(button => [button.textContent, button.dataset.projectLifecycle]);
  assert.deepEqual(offered(listPage({ enabled: true })), [['停用…', 'disable']]);
  assert.deepEqual(offered(listPage({ enabled: false })), [['启用…', 'activate']]);
  assert.deepEqual(offered(listPage({ registered: false, enabled: false })), [], 'a repository that was not started is started, not enabled');
  // A project administrator never receives the action: the disable/activate API is super-admin only.
  const member = listPage();
  member.run("me = { id: 'u2', role: 'project_admin', csrf_token: 'csrf' }; listedMenu = projectMenu(listed, projectListView());");
  assert.deepEqual(offered(member), []);
});

test('the lifecycle action confirms the shared copy, posts the matching endpoint and refreshes its own page', async () => {
  const page = listPage();
  press(page);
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
  press(page);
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
  page.run("notice('message', '旧错误：项目读取失败', '', 'alert')");
  const message = page.$('message');
  assert.match(textOf(message), /旧错误/);
  const open = () => {
    press(page);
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
  press(page);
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
  press(page);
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
  page.run("start = async () => { startCalls++; throw new Error('refresh_broke'); }");
  press(page);
  const view = page.run('confirmView');
  view.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  await settle();
  const message = textOf(page.$('message'));
  assert.match(message, /项目已停用，但页面刷新失败/, 'the write is reported as done');
  assert.match(message, /refresh_broke/);
  assert.equal(page.run('startCalls'), 1, 'the refresh was attempted');
  assert.equal(actionsOf(page)[0].disabled, false, 'the control does not stay stuck');
});

test('基本与自动化 says 已停用 in 项目概况 and keeps the 启用项目 action in the danger card', () => {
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
  const words = () => ['projects.tag_disabled', 'projects.disable', 'projects.enable', 'projects.list.disable', 'projects.list.enable', 'scope.disabled'].map(key => page.run(`t('${key}')`));
  assert.deepEqual(words(), ['已停用', '停用…', '启用…', '停用', '启用', '已停用']);
  assert.match(page.run("t('taskCreate.error.project_disabled')"), /^项目已停用/);
  assert.equal(page.run("deliveryCaption({ processing_result: 'project_disabled' })"), '项目已停用，仅归档');
  assert.deepEqual([...page.run("deliveryOutcome({ processing_result: 'project_disabled' })")], ['项目已停用，仅归档', '']);
  page.run("setLocale('en')");
  assert.deepEqual(words().slice(0, 5), ['Disabled', 'Disable…', 'Enable…', 'Disable', 'Enable']);
});
