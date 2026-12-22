// The GitHub login form the wizard's third step and System Settings → GitHub 接入 share: in OAuth App mode it chooses
// a registered OAuth App by id and never sends a secret with the login; registering, renaming and re-keying go to the
// list's own endpoints from an editor whose Enter never submits the login form.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const oauthApp = (id, name, clientId, extra = {}) => ({
  id, name, client_id: clientId, secret_configured: true, selected: false,
  created_at: '2026-12-22T01:00:00.000Z', created_by_name: 'administrator', updated_at: '2026-12-22T01:00:00.000Z', updated_by_name: 'administrator', ...extra,
});
const loginView = (extra = {}) => ({
  enabled: true, client_id: 'Ov23.a', secret_configured: true, origin: 'https://bot.example.com', origin_source: 'public_address',
  callback_url: 'https://bot.example.com/auth/github/callback', application_type: 'oauth_app', account_id: null, account: null, available_apps: [],
  oauth_app_id: 'a1', oauth_apps: [oauthApp('a1', 'Login A', 'Ov23.a', { selected: true }), oauthApp('b2', 'Ov23.b', 'Ov23.b', { secret_configured: false })],
  legacy_unlinked: false, migration_required: false, source: 'wizard', ...extra,
});
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const text = node => [node.textContent, ...node.children.map(text)].join(' ');
const byTestId = (root, id) => root.querySelectorAll('select, button').find(node => node.dataset.testid === id);

function draw(respond, { locale = 'zh-CN', view = loginView() } = {}) {
  const sent = [];
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/settings.js', 'static/onboarding.js'], (method, path, body) => {
    if (method !== 'GET') sent.push([method, path, body]);
    return respond(method, path, body);
  });
  page.run(`setLocale(${JSON.stringify(locale)}); var savedLogins = [], changedLogins = [];
    var loginForm = githubLoginForm(${JSON.stringify(view)}, null, { context: 'settings',
      onSaved: (view, payload, message) => { savedLogins.push([payload, message]); }, onChanged: view => { changedLogins.push(view); } });`);
  return { page, sent, form: page.run('loginForm') };
}

test('OAuth App mode lists the registered Apps, keeps the one in use from deletion and saves the choice by id without a secret', async () => {
  const { page, sent, form } = draw(() => [200, { github_login: loginView({ oauth_app_id: 'b2' }) }]);
  const select = byTestId(form, 'github-login-oauth-app-select');
  assert.deepEqual(select.options.map(option => option.textContent), ['Login A · Ov23.a · 登录正在使用', 'Ov23.b（未保存 Client secret）']);
  assert.equal(select.value, 'a1');
  assert.equal(byTestId(form, 'github-login-oauth-delete').disabled, true);
  assert.match(text(form), /当前登录正在使用/);
  // The login form itself has no Client ID or secret field in this mode: the list holds them.
  assert.deepEqual(form.querySelectorAll('input').filter(node => ['client_id', 'client_secret'].includes(node.name)), []);

  select.value = 'b2'; select.listeners.change[0]();
  assert.equal(byTestId(form, 'github-login-oauth-delete').disabled, false);
  assert.match(text(form), /未保存：启用前请先「改名或更换 secret」补填/);
  await form.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  assert.deepEqual(sent, [['PUT', '/api/onboarding/github-login', { application_type: 'oauth_app', enabled: true, oauth_app_id: 'b2', revoke_secret: false }]]);
  assert.equal(page.run('savedLogins[0][1]'), 'GitHub 登录已启用（OAuth App：Ov23.b），用户可从登录页授权登录。');
});

test('a login on an OAuth App outside the list keeps it until an administrator chooses a listed App', async () => {
  const view = loginView({ source: 'deployment', client_id: 'Ov23.env', oauth_app_id: null, oauth_apps: [oauthApp('a1', 'Login A', 'Ov23.a')] });
  const { page, sent, form } = draw(() => [200, { github_login: view }], { view });
  const select = byTestId(form, 'github-login-oauth-app-select');
  assert.deepEqual(select.options.map(option => [option.value, option.textContent]),
    [['', '当前登录使用的 OAuth App（Client ID Ov23.env，不在列表中）'], ['a1', 'Login A · Ov23.a']]);
  assert.equal(select.value, '');
  assert.equal(byTestId(form, 'github-login-oauth-delete'), undefined);
  assert.match(text(form), /部署环境变量里的 OAuth App（Client ID Ov23\.env）/);
  const submit = () => form.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  // Saving without a choice names no App, so the server keeps the login on the one it has.
  await submit();
  assert.deepEqual(sent.pop(), ['PUT', '/api/onboarding/github-login', { application_type: 'oauth_app', enabled: true, oauth_app_id: null, revoke_secret: false }]);
  assert.equal(page.run('savedLogins[0][1]'), 'GitHub 登录已启用（OAuth App：Ov23.env），用户可从登录页授权登录。');
  select.value = 'a1'; select.listeners.change[0]();
  await submit();
  assert.deepEqual(sent.pop()[2].oauth_app_id, 'a1');
});

test('registering an OAuth App posts to the list, selects the new App and leaves the login form unsubmitted; refusals stay in the editor', async () => {
  let refuse = true;
  const { page, sent, form } = draw((method, path) => {
    if (method === 'POST' && path === '/api/onboarding/github-login/oauth-apps') {
      if (refuse) return [409, { error: 'github_login_oauth_app_exists' }];
      return [200, { oauth_app_id: 'c3', github_login: loginView({ oauth_apps: [...loginView().oauth_apps, oauthApp('c3', 'Login C', 'Ov23.c')] }) }];
    }
    return [500, { error: 'unexpected' }];
  });
  form.querySelectorAll('button').find(node => node.textContent === '添加 OAuth App').click();
  const editor = form.querySelector('.login-oauth-editor');
  const fields = editor.querySelectorAll('input');
  // Nameless, so the login form's data never carries them.
  assert.deepEqual(fields.map(node => node.name), ['', '', '']);
  [fields[0].value, fields[1].value, fields[2].value] = ['Login C', 'Ov23.c', 'pasted-secret'];
  const enter = () => { let prevented = false; editor.listeners.keydown[0]({ key: 'Enter', target: fields[2], preventDefault() { prevented = true; } }); return prevented; };

  assert.equal(enter(), true); await settle(); await settle();
  assert.match(text(editor), /这个 Client ID 已经登记过，请在下拉框中直接选择它/);
  assert.equal(fields[2].value, 'pasted-secret');

  refuse = false;
  enter(); await settle(); await settle();
  assert.deepEqual(sent.map(([method, path]) => `${method} ${path}`), ['POST /api/onboarding/github-login/oauth-apps', 'POST /api/onboarding/github-login/oauth-apps']);
  assert.deepEqual(sent[1][2], { name: 'Login C', client_id: 'Ov23.c', client_secret: 'pasted-secret' });
  assert.equal(fields[2].value, '');
  assert.equal(form.querySelector('.login-oauth-editor'), null);
  assert.equal(byTestId(form, 'github-login-oauth-app-select').value, 'c3');
  assert.match(text(form.querySelector('.login-oauth-apps')), /已登记 OAuth App「Login C」并在下拉框中选中；保存登录配置后，登录才会改用它/);
  assert.equal(page.run('changedLogins.length'), 1);
  assert.equal(page.run('savedLogins.length'), 0);
});

test('renaming sends only what changed, and a new secret goes to the App without the login form', async () => {
  const { sent, form } = draw((method, path, body) => method === 'PATCH' && path === '/api/onboarding/github-login/oauth-apps/a1'
    ? [200, { github_login: loginView({ oauth_apps: [oauthApp('a1', body.name || 'Login A', 'Ov23.a', { selected: true }), loginView().oauth_apps[1]] }) }]
    : [500, { error: 'unexpected' }]);
  byTestId(form, 'github-login-oauth-edit').click();
  const editor = form.querySelector('.login-oauth-editor'), [name, key] = editor.querySelectorAll('input');
  assert.equal(name.value, 'Login A');
  const save = () => editor.querySelectorAll('button').find(node => node.textContent === '保存修改').click();
  save(); await settle();
  assert.match(text(editor), /没有要保存的修改/); assert.deepEqual(sent, []);
  key.value = 'rotated-secret'; save(); await settle(); await settle();
  assert.deepEqual(sent, [['PATCH', '/api/onboarding/github-login/oauth-apps/a1', { client_secret: 'rotated-secret' }]]);
  assert.match(text(form.querySelector('.login-oauth-apps')), /已更新 OAuth App「Login A」/);
});

test('the form follows the console language: an English console shows both modes, the list and its refusals without Chinese', async () => {
  const cjk = node => text(node).match(/[^\s]*[\u4e00-\u9fff][^\s]*/g) || [];
  const workApp = { id: 'w1', name: 'Work App', app_id: '9', app_slug: 'work-app', credentials_configured: true, oauth_client_id: 'Iv1.work', oauth_secret_configured: true };
  const { form } = draw(() => [409, { error: 'github_login_oauth_app_required' }], { locale: 'en', view: loginView({ available_apps: [workApp], origin_source: 'local' }) });
  assert.deepEqual(cjk(form), []);
  assert.deepEqual(byTestId(form, 'github-login-oauth-app-select').options.map(option => option.textContent), ['Login A · Ov23.a · used for sign-in', 'Ov23.b (no Client secret saved)']);
  form.querySelectorAll('button').find(node => node.textContent === 'Add OAuth App').click();
  const editor = form.querySelector('.login-oauth-editor'), fields = editor.querySelectorAll('input');
  [fields[0].value, fields[1].value, fields[2].value] = ['Repo App', 'Iv1.repo', 'pasted-secret'];
  editor.querySelectorAll('button').find(node => node.textContent === 'Register OAuth App').click(); await settle(); await settle();
  assert.match(text(editor), /This is a GitHub App Client ID/);
  assert.deepEqual(cjk(form), []);
  const githubApp = form.querySelectorAll('input').find(node => node.dataset.testid === 'github-login-mode-github-app');
  githubApp.checked = true; githubApp.listeners.change[0]();
  assert.match(text(form), /Choose an existing work GitHub App/);
  assert.deepEqual(cjk(form), []);
});
