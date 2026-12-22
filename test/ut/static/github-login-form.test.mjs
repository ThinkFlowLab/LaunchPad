// The GitHub login form the wizard's third step and System Settings → GitHub 接入 share. Both modes choose an App the same
// way: a select of that kind of App with an add button beside it, whose guide opens only when asked for. In OAuth App mode
// the login names a registered OAuth App by id and never sends a secret; registering, renaming and re-keying go to the
// list's own endpoints from an editor whose Enter never submits the login form. In GitHub App mode adding an App prepares a
// login manifest, and the App GitHub creates comes back chosen.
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

const workApp = (id, name, extra = {}) => ({
  id, name, app_id: '9', app_slug: 'work-app', credentials_configured: true, oauth_client_id: 'Iv1.work', oauth_secret_configured: true,
  settings_url: 'https://github.com/organizations/fixture/settings/apps/work-app', ...extra,
});
const inputs = (root, name) => root.querySelectorAll('input').filter(node => node.name === name);
const chooseGithubApp = form => {
  const radio = form.querySelectorAll('input').find(node => node.dataset.testid === 'github-login-mode-github-app');
  radio.checked = true; radio.listeners.change[0]();
};

function draw(respond, { locale = 'zh-CN', view = loginView(), before = '' } = {}) {
  const sent = [];
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/settings.js', 'static/onboarding.js'], (method, path, body) => {
    if (method !== 'GET') sent.push([method, path, body]);
    return respond(method, path, body);
  });
  page.run(`setLocale(${JSON.stringify(locale)}); var savedLogins = [], changedLogins = []; ${before}
    var loginForm = githubLoginForm(${JSON.stringify(view)}, null, { context: 'settings',
      onSaved: (view, payload, message) => { savedLogins.push([payload, message]); }, onChanged: view => { changedLogins.push(view); } });`);
  return { page, sent, form: page.run('loginForm') };
}

test('OAuth App mode lists the registered Apps, keeps the one in use from deletion and saves the choice by id without a secret', async () => {
  const { page, sent, form } = draw(() => [200, { github_login: loginView({ oauth_app_id: 'b2' }) }]);
  const select = byTestId(form, 'github-login-oauth-app-select');
  assert.deepEqual(select.options.map(option => option.textContent), ['Login A · Ov23.a · 登录正在使用', 'Ov23.b（未保存 Client secret）']);
  assert.equal(select.value, 'a1');
  // The select and the button that adds another OAuth App sit in one row; the creation guide stays closed until asked for.
  assert.deepEqual(form.querySelector('.login-oauth-apps .login-app-picker-row').children.map(node => node.tagName), ['LABEL', 'BUTTON']);
  assert.equal(form.querySelector('.github-login-callback'), null);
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
  const editor = form.querySelector('.login-app-editor');
  // The guide: create the App on GitHub with this callback, then register it here.
  assert.deepEqual(editor.querySelectorAll('.login-guide > li > strong').map(node => node.textContent), ['创建独立 OAuth App', '登记到这里']);
  assert.equal(editor.querySelector('.github-login-callback').textContent, 'https://bot.example.com/auth/github/callback');
  assert.equal(byTestId(form, 'github-login-oauth-add').getAttribute('aria-expanded'), 'true');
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
  assert.equal(form.querySelector('.login-app-editor'), null);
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
  const editor = form.querySelector('.login-app-editor'), [name, key] = editor.querySelectorAll('input');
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
  const editor = form.querySelector('.login-app-editor'), fields = editor.querySelectorAll('input');
  [fields[0].value, fields[1].value, fields[2].value] = ['Repo App', 'Iv1.repo', 'pasted-secret'];
  editor.querySelectorAll('button').find(node => node.textContent === 'Register OAuth App').click(); await settle(); await settle();
  assert.match(text(editor), /This is a GitHub App Client ID/);
  assert.deepEqual(cjk(form), []);
  chooseGithubApp(form);
  assert.equal(byTestId(form, 'github-login-app-add').textContent, 'Add GitHub App');
  byTestId(form, 'github-login-app-add').click();
  assert.match(text(form.querySelector('.login-work-apps .login-app-editor')), /Verify the address under “Public & external access”/);
  assert.deepEqual(cjk(form), []);
});

test('GitHub App mode chooses a work App the same way, and asks only for the OAuth credentials the App has not saved', async () => {
  const view = loginView({ available_apps: [workApp('w1', 'Work App'), workApp('w2', 'Manual App', { app_slug: null, oauth_client_id: null, oauth_secret_configured: false, settings_url: null })] });
  const { sent, form } = draw(() => [200, { github_login: loginView({ application_type: 'github_app', account_id: 'w1' }) }], { view });
  chooseGithubApp(form);
  const panel = form.querySelector('.login-work-apps'), select = byTestId(form, 'github-login-app-select');
  assert.deepEqual(panel.querySelector('.login-app-picker-row').children.map(node => node.tagName), ['LABEL', 'BUTTON']);
  assert.equal(byTestId(form, 'github-login-app-add').textContent, '添加 GitHub App');
  assert.equal(select.value, 'w1');
  // A manifest App saved its credentials: the Client ID is a fact, and the secret field waits behind 更换 Client secret.
  assert.deepEqual(inputs(form, 'client_id'), []);
  assert.match(text(panel), /Client ID Iv1\.work/);
  assert.match(text(panel), /已保存，选中即可启用/);
  const fold = panel.querySelectorAll('details').find(node => text(node).includes('更换 Client secret'));
  assert.equal(inputs(fold, 'client_secret').length, 1);
  assert.equal(panel.querySelector('.github-login-callback').textContent, 'https://bot.example.com/auth/github/callback');
  const submit = () => form.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  await submit();
  assert.deepEqual(sent.pop(), ['PUT', '/api/onboarding/github-login', { application_type: 'github_app', enabled: true, account_id: 'w1', client_id: 'Iv1.work', client_secret: '', revoke_secret: false }]);

  // An App registered by hand asks for both, in the open.
  select.value = 'w2'; select.listeners.change[0]();
  const [client] = inputs(form, 'client_id'), [secret] = inputs(form, 'client_secret');
  assert.equal(client.readOnly, false); assert.equal(client.value, '');
  assert.equal(panel.querySelectorAll('details').some(node => node.contains(secret)), false);
  assert.match(text(panel), /尚未保存可用的 Client secret/);
  client.value = 'Iv1.manual'; client.listeners.input[0](); secret.value = 'manual-secret';
  await submit();
  assert.deepEqual(sent.pop()[2], { application_type: 'github_app', enabled: true, account_id: 'w2', client_id: 'Iv1.manual', client_secret: 'manual-secret', revoke_secret: false });
});

test('adding a work GitHub App prepares a login manifest and submits it to GitHub from the click; without a verified address it points to where one is verified', async () => {
  let refuse = true;
  const prepared = { manifest: { name: 'Login App', callback_urls: ['https://bot.example.com/auth/github/callback'] }, create_url: 'https://github.com/organizations/fixture/settings/apps/new?state=s1', expires_in: 900 };
  const { page, sent, form } = draw((method, path) => method === 'POST' && path === '/api/onboarding/manifest'
    ? (refuse ? [400, { error: 'invalid_organization' }] : [200, prepared]) : [500, { error: 'unexpected' }], { view: loginView({ available_apps: [] }) });
  chooseGithubApp(form);
  // No work App yet: the row says so and keeps the add button beside it.
  const row = form.querySelector('.login-work-apps .login-app-picker-row');
  assert.deepEqual(row.children.map(node => node.tagName), ['P', 'BUTTON']);
  assert.match(text(row), /还没有平台共享的工作 GitHub App/);
  byTestId(form, 'github-login-app-add').click();
  const editor = form.querySelector('.login-work-apps .login-app-editor');
  assert.deepEqual(editor.querySelectorAll('.login-guide > li > strong').map(node => node.textContent), ['填写新 App 的信息', '在 GitHub 确认创建']);
  const [organization, name, visibility] = editor.querySelectorAll('input');
  organization.value = 'fixture'; name.value = 'Login App'; visibility.checked = true;
  const prepare = editor.querySelectorAll('button').find(node => node.textContent === '准备 GitHub 确认页');
  prepare.click(); await settle(); await settle();
  assert.match(text(editor), /组织名无效/);
  refuse = false;
  prepare.click(); await settle(); await settle();
  assert.deepEqual(sent.map(entry => entry.slice(0, 2)), [['POST', '/api/onboarding/manifest'], ['POST', '/api/onboarding/manifest']]);
  assert.deepEqual(sent[1][2], { organization: 'fixture', name: 'Login App', public: true, for_login: 'settings' });
  // The manifest goes to GitHub in a form of its own, posted inside the click and gone afterwards.
  page.run('var posted = [], postedForms = []; Node.prototype.submit = function () { postedForms.push(this); posted.push({ method: this.method, action: this.action, target: this.target, manifest: this.children[0].value, attached: document.body.contains(this) }); };');
  byTestId(form, 'github-login-app-manifest-go').click();
  assert.deepEqual(JSON.parse(JSON.stringify(page.run('posted'))), [{ method: 'POST', action: prepared.create_url, target: '_blank', manifest: JSON.stringify(prepared.manifest), attached: true }]);
  assert.equal(page.run('postedForms[0].parentElement'), null);
  assert.equal(form.contains(page.run('postedForms[0]')), false);
  assert.equal(page.run('savedLogins.length'), 0);

  const local = draw(() => [500, { error: 'unexpected' }], { view: loginView({ origin_source: 'local' }) });
  chooseGithubApp(local.form);
  byTestId(local.form, 'github-login-app-add').click();
  const blocked = local.form.querySelector('.login-work-apps .login-app-editor');
  assert.match(text(blocked), /创建 GitHub App 需要先验证公网 HTTPS 地址/);
  assert.equal(blocked.querySelector('a').href, '#/settings/access');
  assert.equal(blocked.querySelectorAll('button').find(node => node.textContent === '准备 GitHub 确认页').disabled, true);
  assert.deepEqual(local.sent, []);
});

test('the work GitHub App GitHub just created comes back chosen in GitHub App mode, and the address forgets it', () => {
  const view = loginView({ available_apps: [workApp('w1', 'Work App'), workApp('w9', 'New Login App', { oauth_client_id: 'Iv1.new' })] });
  const { page, form } = draw(() => [500, { error: 'unexpected' }], { view,
    before: "location.search = '?github_login_app=w9&tab=x'; location.hash = '#/settings/github'; var replaced = []; history.replaceState = (state, title, url) => replaced.push(url);" });
  assert.equal(form.querySelectorAll('input').find(node => node.dataset.testid === 'github-login-mode-github-app').checked, true);
  assert.equal(byTestId(form, 'github-login-app-select').value, 'w9');
  assert.match(text(form.querySelector('.login-work-apps')), /已创建 GitHub App「New Login App」并在下拉框中选中；勾选启用并保存登录配置后，登录才会改用它/);
  assert.deepEqual(JSON.parse(JSON.stringify(page.run('replaced'))), ['/?tab=x#/settings/github']);
});
