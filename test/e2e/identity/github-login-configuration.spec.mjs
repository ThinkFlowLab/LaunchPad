import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { identityFixture, openIdentityAdvanced } from '../../fixtures/identity-fixture.mjs';
import { harness, setup, account, testPassword } from '../../fixtures/helpers.mjs';
import { Onboarding } from '../../../dist/onboarding/service.js';
import { recordAccountActor } from '../../../dist/app/accounts.js';
import { seed } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';

async function localLogin(page, origin, password) {
  await page.goto(origin); await page.getByLabel('用户名', { exact: true }).fill('administrator');
  await page.getByLabel('密码', { exact: true }).fill(password); await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('#identity')).toBeVisible();
}
// Registers a login OAuth App through the guide beside the select; Enter in its last field runs 登记, not the login form's save.
async function addOAuthApp(scope, name, clientId, secret) {
  await scope.getByRole('button', { name: '添加 OAuth App', exact: true }).click();
  const editor = scope.getByRole('group', { name: '添加 OAuth App', exact: true });
  await editor.getByLabel('OAuth App 名称', { exact: true }).fill(name);
  await editor.getByLabel('OAuth App 的 Client ID', { exact: true }).fill(clientId);
  await editor.getByLabel('OAuth App 的 Client secret（只保存，不回读）', { exact: true }).fill(secret);
  await editor.getByLabel('OAuth App 的 Client secret（只保存，不回读）', { exact: true }).press('Enter');
  return editor;
}
const activeClient = async origin => new URL((await fetch(origin + '/auth/github/start', { redirect: 'manual' })).headers.get('location')).searchParams.get('client_id');

test('独立 OAuth App 登录指引与仓库 App 分开，登记 OAuth App 后启用，桌面和手机都能按顺序配置', async ({ page }) => {
  const h = await harness(), { password } = await setup(h), errors=[];
  page.on('pageerror', error=>errors.push(error.message));
  try {
    await h.store.settings.set('onboarding.app', {account_id:'legacy',app_id:'123',slug:'repository-app'});
    await localLogin(page,h.admin,password);await page.goto(h.admin+'/#/settings/onboarding/2');
    const panel=page.locator('#onboarding-panel'),picker=panel.locator('.login-oauth-apps');
    // Nothing registered yet: the row says so beside its add button, and the creation guide opens only from that button.
    await expect(picker.locator('.login-app-picker-row')).toContainText('还没有登记 OAuth App');await expect(panel.locator('.login-guide')).toHaveCount(0);
    await expect(page.getByLabel('Client ID',{exact:true})).toHaveCount(0);
    await expect(panel.getByRole('button',{name:'刷新 App 信息',exact:true})).toHaveCount(0);
    await picker.getByRole('button',{name:'添加 OAuth App',exact:true}).click();
    const guide=picker.getByRole('group',{name:'添加 OAuth App',exact:true}).locator('.login-guide');
    await expect(guide.locator(':scope > li > strong')).toHaveText(['创建独立 OAuth App','登记到这里']);
    await expect(guide.getByRole('link',{name:'在 GitHub 创建 OAuth App',exact:true})).toHaveAttribute('href','https://github.com/settings/applications/new');
    await expect(guide).toContainText('不申请额外 scope');await expect(guide).toContainText('不要复制第 2 步仓库 App 的凭据');
    await expect(guide.locator('.github-login-callback')).toHaveText(h.admin+'/auth/github/callback');
    // A repository App's Client ID never joins the list of login OAuth Apps.
    const editor=await addOAuthApp(picker,'Bot 登录','Iv1.repository-app',testPassword());
    await expect(editor).toContainText('这是 GitHub App 的 Client ID');
    await editor.getByLabel('OAuth App 的 Client ID',{exact:true}).fill('Ov23.login');await editor.getByRole('button',{name:'登记 OAuth App',exact:true}).click();
    await expect(picker).toContainText('已登记 OAuth App「Bot 登录」');await expect(editor).toHaveCount(0);
    await expect(page.getByTestId('github-login-oauth-app-select').locator('option:checked')).toHaveText('Bot 登录 · Ov23.login');
    // Registering alone changes nothing: the login is still off until it is saved.
    expect((await fetch(h.admin+'/auth/github/start',{redirect:'manual'})).status).toBe(503);
    await page.getByLabel('启用 GitHub 账号登录',{exact:true}).check();
    await page.getByRole('button',{name:'保存登录配置',exact:true}).click();
    await expect(page.locator('#message')).toContainText('GitHub 登录已启用（OAuth App：Bot 登录）');
    await expect(page.getByTestId('github-login-oauth-app-select').locator('option:checked')).toHaveText('Bot 登录 · Ov23.login · 登录正在使用');
    const redirect=new URL((await fetch(h.admin+'/auth/github/start',{redirect:'manual'})).headers.get('location'));
    expect(redirect.searchParams.get('client_id')).toBe('Ov23.login');expect(redirect.searchParams.get('scope')).toBe('');
    await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  }finally{await h.stop();rmSync(h.directory,{recursive:true,force:true});}
});

test('旧 GitHub App 未关联账号登录提示重新关联或切换，登记新的 OAuth App 后切换',async({page})=>{
  const h=await harness(),{password}=await setup(h);
  try{
    await h.store.settings.set('identity.github_login',h.store.secrets.seal({enabled:true,client_id:'Iv1.legacy',client_secret:testPassword(),admin_origin:h.admin,account_id:'repository-app'},'identity.github_login'));
    await localLogin(page,h.admin,password);await page.goto(h.admin+'/#/settings/onboarding/2');
    await expect(page.locator('#onboarding-panel')).toContainText('当前登录仍使用历史遗留的 GitHub App 凭据');
    await expect(page.getByTestId('github-login-mode-oauth-app')).toBeChecked();await expect(page.getByLabel('启用 GitHub 账号登录',{exact:true})).toBeChecked();
    const active=()=>activeClient(h.admin);
    // The legacy App's credentials never become an OAuth App: nothing is registered until the administrator adds one.
    expect(await active()).toBe('Iv1.legacy');await page.getByRole('button',{name:'保存登录配置',exact:true}).click();
    await expect(page.locator('#onboarding-panel')).toContainText('请先选择或添加一个 OAuth App');
    expect(await active()).toBe('Iv1.legacy');await addOAuthApp(page.locator('.login-oauth-apps'),'迁移后的登录','Ov23.migrated',testPassword());
    await expect(page.locator('.login-oauth-apps')).toContainText('已登记 OAuth App「迁移后的登录」');
    await page.getByRole('button',{name:'保存登录配置',exact:true}).click();await expect(page.locator('#message')).toContainText('GitHub 登录已启用');
    expect(await active()).toBe('Ov23.migrated');await expect(page.locator('#onboarding-panel')).not.toContainText('当前登录仍使用历史遗留的 GitHub App 凭据');
  }finally{await h.stop();rmSync(h.directory,{recursive:true,force:true});}
});

test('向导里登记 OAuth App 后切到工作 GitHub App 并完成登录，再从列表选回原 OAuth App，不必重新粘贴 secret', async ({ page }) => {
  const f = await identityFixture(undefined, { wizardOnly: true }), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const appSecret = testPassword();
    // Enrich f.a as a manifest-created platform-shared App with saved OAuth credentials & settings URL.
    const baseCreds = f.h.store.secrets.open(copyGet(f.h.store, 'SELECT credentials FROM accounts WHERE id=?', f.a.id).credentials, `account:${f.a.id}`);
    await seed(f.h.store, 'UPDATE accounts SET name=?,credentials=? WHERE id=?',
      'Platform Work App',
      f.h.store.secrets.seal({ ...baseCreds, oauth_client_id: 'Iv1.platform-work', oauth_client_secret: appSecret }, `account:${f.a.id}`),
      f.a.id);
    await recordAccountActor(f.h.store, f.a.id, 'platform-work-app[bot]');
    // The App's settings page, a platform setting in PostgreSQL.
    await f.h.store.settings.set(`github_app.settings:${f.a.id}`,
      { slug: 'platform-work-app', html_url: 'https://github.com/apps/platform-work-app', owner: { login: 'fixture', type: 'Organization' } });
    // Add a manual platform-shared App (no OAuth credentials yet) and an org-scoped App (must stay hidden).
    const manualApp = await account(f.admin, { name: 'Manual Work App', type: 'github_app', app_id: '456', token: undefined, private_key: pem });
    await seed(f.h.store,
      "INSERT INTO accounts(id,name,type,app_id,credentials,created_at,scope_owner_id) VALUES('org-app-1','Org Private App','github_app','789',?,?,'10')",
      f.h.store.secrets.seal({ private_key: pem, oauth_client_id: 'Iv1.org-private', oauth_client_secret: testPassword() }, 'account:org-app-1'),
      new Date().toISOString(),
    );

    await page.setViewportSize({ width: 1440, height: 900 });
    await localLogin(page, f.h.admin, f.password);
    await page.goto(f.h.admin + '/#/settings/onboarding/2');

    const panel = page.locator('#onboarding-panel');
    await expect(page.getByTestId('github-login-mode-oauth-app')).toBeChecked();
    // Start on a registered OAuth App.
    await addOAuthApp(panel.locator('.login-oauth-apps'), 'Login A', 'Ov23.login-a', testPassword());
    await page.getByLabel('启用 GitHub 账号登录', { exact: true }).check();
    await page.getByRole('button', { name: '保存登录配置', exact: true }).click();
    await expect(page.locator('#message')).toContainText('GitHub 登录已启用（OAuth App：Login A）');
    expect(await activeClient(f.h.admin)).toBe('Ov23.login-a');
    await page.getByTestId('github-login-mode-github-app').check();

    const select = page.getByTestId('github-login-app-select');
    await expect(select).toBeVisible();
    await expect(select).toContainText('Platform Work App');
    await expect(select).toContainText('Manual Work App');
    await expect(select).not.toContainText('Org Private App');
    await select.selectOption(f.a.id);

    // The same shape as OAuth App mode: the select with 添加 GitHub App beside it, then the chosen App; no step list.
    const appPicker = panel.locator('.login-work-apps');
    await expect(appPicker.locator('.login-app-picker-row').getByRole('button', { name: '添加 GitHub App', exact: true })).toBeVisible();
    await expect(panel.locator('.login-guide')).toHaveCount(0);
    await expect(panel.getByRole('link', { name: '打开该 GitHub App 设置页', exact: true }))
      .toHaveAttribute('href', 'https://github.com/organizations/fixture/settings/apps/platform-work-app');
    await expect(panel.locator('.github-login-callback')).toHaveText(f.h.admin + '/auth/github/callback');
    // Its manifest saved the OAuth credentials, so there is nothing to fill in.
    await expect(page.getByLabel('Client ID', { exact: true })).toHaveCount(0);
    await expect(appPicker).toContainText('Iv1.platform-work');
    await expect(appPicker).toContainText('已保存，选中即可启用');
    await expect(page.getByLabel('Client secret（只保存，不回读）', { exact: true })).toBeHidden();

    // Enable directly reusing manifest OAuth credentials (leave Client secret blank).
    await page.getByLabel('启用 GitHub 账号登录', { exact: true }).check();
    await page.getByRole('button', { name: '保存登录配置', exact: true }).click();
    await expect(page.locator('#message')).toContainText('GitHub 登录已启用（工作 GitHub App：Platform Work App）');
    expect(await panel.innerText()).not.toContain(appSecret);

    // Reload stays in github_app mode with Platform Work App selected.
    await page.reload();
    await expect(page.getByTestId('github-login-mode-github-app')).toBeChecked();
    await expect(page.getByTestId('github-login-app-select')).toHaveValue(f.a.id);
    await expect(appPicker).toContainText('Iv1.platform-work');

    const redirect = new URL((await fetch(f.h.admin + '/auth/github/start', { redirect: 'manual' })).headers.get('location'));
    expect(redirect.searchParams.get('client_id')).toBe('Iv1.platform-work');

    // Desktop & mobile zero horizontal overflow check.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await page.locator('.github-login-callback').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);

    // Switch to manual App -> editable Client ID & required Client secret.
    await page.getByTestId('github-login-app-select').selectOption(manualApp.id);
    await expect(page.getByLabel('Client ID', { exact: true })).toHaveValue('');
    await expect(page.getByLabel('Client ID', { exact: true })).not.toHaveAttribute('readonly', '');
    await page.getByLabel('Client ID', { exact: true }).fill('Iv1.manual-work');
    await page.getByLabel('Client secret（只保存，不回读）', { exact: true }).fill('manual-secret-123');
    await page.getByRole('button', { name: '保存登录配置', exact: true }).click();
    await expect(page.locator('#message')).toContainText('GitHub 登录已启用（工作 GitHub App：Manual Work App）');

    // Verify real OAuth sign-in flow works in github_app mode.
    await page.locator('#console-account').click();
    await page.locator('#console-account-menu').getByRole('button', { name: '退出登录', exact: true }).click();
    await page.getByRole('link', { name: '使用 GitHub 登录', exact: true }).click();
    await expect(page.getByRole('heading', { name: '我的 GitHub 连接', exact: true })).toBeVisible();

    // Sign back in as local super admin and switch back to independent OAuth App cleanly.
    await page.locator('#console-account').click();
    await page.locator('#console-account-menu').getByRole('button', { name: '退出登录', exact: true }).click();
    await page.setViewportSize({ width: 1440, height: 900 });
    await localLogin(page, f.h.admin, f.password);
    await page.goto(f.h.admin + '/#/settings/onboarding/2');
    // Back to OAuth App mode: Login A is still in the list with its secret, so choosing it is all it takes.
    await page.getByTestId('github-login-mode-oauth-app').check();
    await expect(page.getByTestId('github-login-oauth-app-select').locator('option:checked')).toHaveText('Login A · Ov23.login-a');
    await expect(panel.locator('.login-oauth-apps')).toContainText('已保存（不回读）');
    await page.getByRole('button', { name: '保存登录配置', exact: true }).click();
    await expect(page.locator('#message')).toContainText('GitHub 登录已启用（OAuth App：Login A）');
    expect(await activeClient(f.h.admin)).toBe('Ov23.login-a');
    await page.reload();
    await expect(page.getByTestId('github-login-mode-oauth-app')).toBeChecked();
    await expect(page.getByTestId('github-login-oauth-app-select').locator('option:checked')).toHaveText('Login A · Ov23.login-a · 登录正在使用');
    expect(errors).toEqual([]);
  } finally {
    await f.close();
    rmSync(f.h.directory, { recursive: true, force: true });
  }
});

test('切换或新建仓库 App 不会改动独立 OAuth 登录配置；登录卡片「添加 GitHub App」新建的 App 回到卡片并选中，不替换仓库默认 App',async({page})=>{
  const pem=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'});let onboarding,created=0;
  // Each manifest conversion returns a new App: the first is the repository App, the second the one the sign-in card adds.
  const converted=()=>{created+=1;const slug=created===1?'new-repository-app':'login-work-app';return new Response(JSON.stringify({id:122+created,slug,name:slug,pem,webhook_secret:testPassword(),client_id:created===1?'Iv1.repository':'Iv1.login-work',client_secret:testPassword()}));};
  const h=await harness(undefined,undefined,store=>({onboarding:onboarding=new Onboarding(store,{fetcher:async()=>converted()})}));
  try{
    const{admin,password}=await setup(h);await onboarding.save('public',{origin:'https://bot.invalid'});
    const saved=await admin('/api/onboarding/github-login','PUT',{enabled:true,client_id:'Ov23.existing-login',client_secret:testPassword()});expect(saved.status).toBe(200);
    const manifest=await admin('/api/onboarding/manifest','POST',{organization:'fixture',name:'new-repository-app'});
    expect(manifest.value.manifest.callback_urls).toEqual(['https://bot.invalid/auth/github/callback']);
    await localLogin(page,h.admin,password);await page.goto(h.admin+'/onboarding/github/callback?code=manifest-code&state='+new URL(manifest.value.create_url).searchParams.get('state'));
    await expect(page.getByTestId('github-login-oauth-app-select')).toHaveValue(saved.value.github_login.oauth_app_id);await expect(page.getByLabel('启用 GitHub 账号登录',{exact:true})).toBeChecked();
    await expect(page.locator('#onboarding-panel')).toContainText('更换第 2 步的仓库默认 App 不会自动更改此处的登录配置');
    expect(await activeClient(h.admin)).toBe('Ov23.existing-login');

    // From the sign-in card: the guide prepares a manifest, which goes to GitHub in a new tab from the click.
    await page.goto(h.admin+'/#/settings/github');
    const card=page.getByTestId('settings-github-login');
    await card.getByTestId('github-login-mode-github-app').check();
    await card.getByTestId('github-login-app-add').click();
    const adder=card.getByRole('group',{name:'添加 GitHub App',exact:true});
    await adder.getByLabel('App 所属组织',{exact:true}).fill('fixture');await adder.getByLabel('App 名称',{exact:true}).fill('login-work-app');
    await adder.getByRole('button',{name:'准备 GitHub 确认页',exact:true}).click();
    const posted=[];
    await page.context().route('https://github.com/**',route=>{posted.push({method:route.request().method(),url:route.request().url(),body:route.request().postData()||''});return route.fulfill({status:200,contentType:'text/html',body:'<p>GitHub</p>'});});
    const [github]=await Promise.all([page.context().waitForEvent('page'),adder.getByRole('button',{name:'前往 GitHub 确认创建',exact:true}).click()]);
    await github.waitForLoadState();await github.close();
    expect(posted).toHaveLength(1);expect(posted[0].method).toBe('POST');
    const createUrl=new URL(posted[0].url);expect(createUrl.pathname).toBe('/organizations/fixture/settings/apps/new');
    expect(JSON.parse(new URLSearchParams(posted[0].body).get('manifest')).callback_urls).toEqual(['https://bot.invalid/auth/github/callback']);
    // GitHub confirms: the card comes back with the new App chosen, and the address no longer names it.
    await page.goto(h.admin+'/onboarding/github/callback?code=manifest-code&state='+createUrl.searchParams.get('state'));
    await expect(card.getByTestId('github-login-mode-github-app')).toBeChecked();
    await expect(card.getByTestId('github-login-app-select').locator('option:checked')).toContainText('login-work-app');
    await expect(card.locator('.login-work-apps')).toContainText('已创建 GitHub App「login-work-app」并在下拉框中选中');
    await expect.poll(()=>new URL(page.url()).search).toBe('');expect(new URL(page.url()).hash).toBe('#/settings/github');
    // Nothing changed until saving: the repository App and the sign-in stay as they were.
    expect((await admin('/api/onboarding')).value.app.slug).toBe('new-repository-app');
    expect(await activeClient(h.admin)).toBe('Ov23.existing-login');
    await card.getByRole('button',{name:'保存登录配置',exact:true}).click();
    await expect(card.locator('.flash')).toContainText('GitHub 登录已启用（工作 GitHub App：login-work-app）');
    expect(await activeClient(h.admin)).toBe('Iv1.login-work');
  }finally{await h.stop();rmSync(h.directory,{recursive:true,force:true});}
});

test('系统设置「GitHub 接入」直接配置 GitHub 登录：登记 A 启用、登记 B 切到 B、切到工作 GitHub App、再选回 A，密钥不回显，普通用户看不到入口', async ({ page, browser }) => {
  const f = await identityFixture(undefined, { wizardOnly: true }), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    // f.a is a platform-shared working GitHub App whose OAuth credentials came with its manifest.
    const baseCreds = f.h.store.secrets.open(copyGet(f.h.store, 'SELECT credentials FROM accounts WHERE id=?', f.a.id).credentials, `account:${f.a.id}`);
    await seed(f.h.store, 'UPDATE accounts SET name=?,credentials=? WHERE id=?', 'Platform Work App',
      f.h.store.secrets.seal({ ...baseCreds, oauth_client_id: 'Iv1.platform-work', oauth_client_secret: testPassword() }, `account:${f.a.id}`), f.a.id);
    const secretA = testPassword(), secretB = testPassword();
    expect((await f.admin('/api/auth/github/status')).value.enabled).toBe(false);
    await page.setViewportSize({ width: 1440, height: 900 });
    await localLogin(page, f.h.admin, f.password);
    await page.getByRole('link', { name: '系统设置', exact: true }).click();
    await page.locator('.project-nav').getByRole('link', { name: 'GitHub 接入', exact: true }).click();
    await expect(page).toHaveURL(/#\/settings\/github$/);
    const card = page.getByTestId('settings-github-login'), select = card.getByTestId('github-login-oauth-app-select');
    const option = () => select.locator('option:checked');
    const save = () => card.getByRole('button', { name: '保存登录配置', exact: true }).click();
    await expect(card.getByRole('heading', { name: 'GitHub 登录', exact: true })).toBeVisible();
    // Without a verified public address the callback the add guide gives stays on this console, and the card says it only suits local testing.
    await card.getByTestId('github-login-oauth-add').click();
    await expect(card.locator('.github-login-callback')).toHaveText(f.h.admin + '/auth/github/callback');
    await expect(card).toContainText('只适合在本机测试');

    // A, registered and enabled here: no trip to the wizard.
    await addOAuthApp(card, 'Login A', 'Ov23.login-a', secretA);
    await expect(option()).toHaveText('Login A · Ov23.login-a');
    await card.getByLabel('启用 GitHub 账号登录', { exact: true }).check();
    await save();
    await expect(card.locator('.flash')).toContainText('GitHub 登录已启用（OAuth App：Login A）');
    expect(await activeClient(f.h.admin)).toBe('Ov23.login-a');

    // B joins and becomes the login; A, in use until now, could not be deleted.
    await expect(card.getByTestId('github-login-oauth-delete')).toBeDisabled();
    await addOAuthApp(card, 'Login B', 'Ov23.login-b', secretB);
    await expect(option()).toHaveText('Login B · Ov23.login-b');
    await save();
    await expect(card.locator('.flash')).toContainText('GitHub 登录已启用（OAuth App：Login B）');
    expect(await activeClient(f.h.admin)).toBe('Ov23.login-b');

    // The working GitHub App, reusing the OAuth credentials its manifest saved.
    await card.getByTestId('github-login-mode-github-app').check();
    await card.getByTestId('github-login-app-select').selectOption(f.a.id);
    await save();
    await expect(card.locator('.flash')).toContainText('GitHub 登录已启用（工作 GitHub App：Platform Work App）');
    expect(await activeClient(f.h.admin)).toBe('Iv1.platform-work');

    // Back to A from the list: no secret pasted, and the page never shows one.
    await card.getByTestId('github-login-mode-oauth-app').check();
    await select.selectOption({ label: 'Login A · Ov23.login-a' });
    await expect(card.locator('.login-oauth-apps')).toContainText('已保存（不回读）');
    await save();
    await expect(card.locator('.flash')).toContainText('GitHub 登录已启用（OAuth App：Login A）');
    expect(await activeClient(f.h.admin)).toBe('Ov23.login-a');
    const text = await page.locator('#settings-panel').innerText();
    expect(text).not.toContain(secretA); expect(text).not.toContain(secretB);
    await page.reload();
    await expect(option()).toHaveText('Login A · Ov23.login-a · 登录正在使用');
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // On a phone the add button wraps under the select, and its guide fits the screen.
    await card.getByTestId('github-login-oauth-add').click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await card.locator('.github-login-callback').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await card.getByRole('group', { name: '添加 OAuth App', exact: true }).getByRole('button', { name: '取消', exact: true }).click();

    // B is not in use any more: it can be deleted after confirming.
    await select.selectOption({ label: 'Login B · Ov23.login-b' });
    await card.getByTestId('github-login-oauth-delete').click();
    await page.locator('dialog.confirm-dialog').getByRole('button', { name: '删除', exact: true }).click();
    await expect(card.locator('.login-oauth-apps')).toContainText('已删除 OAuth App「Login B」');
    await expect(select.locator('option')).toHaveText(['Login A · Ov23.login-a · 登录正在使用']);

    // A GitHub sign-in works, and the GitHub user without platform authority sees no login settings at all.
    await page.locator('#console-account').click(); await page.locator('#console-account-menu').getByRole('button', { name: '退出登录', exact: true }).click();
    await page.getByRole('link', { name: '使用 GitHub 登录', exact: true }).click();
    await expect(page.getByRole('heading', { name: '我的 GitHub 连接', exact: true })).toBeVisible();
    // Whatever of GitHub 接入 this user may open (at most an organization's own Apps), the login card is not part of it.
    await page.goto(f.h.admin + '/#/settings/github');
    await expect(page.getByTestId('settings-forbidden').or(page.locator('#settings-panel .side-card').first())).toBeVisible();
    await expect(page.getByTestId('settings-github-login')).toHaveCount(0);
    await page.goto(f.h.admin + '/#/settings/onboarding/2');
    await expect(page.getByTestId('settings-forbidden')).toBeVisible();
    await expect(page.locator('#onboarding-panel')).toBeHidden();
    expect(await page.evaluate(async () => (await fetch('/api/onboarding')).status)).toBe(403);
    // A separately delegated local project/organization administrator is equally unable to configure OAuth.
    const memberPassword = testPassword(); await f.admin('/api/users', 'POST', { username: 'scoped-admin', password: memberPassword, organization_ids: ['10'] });
    const context = await browser.newContext(), member = await context.newPage();
    await member.goto(f.h.admin + '/#/settings/onboarding/2'); await member.getByLabel('用户名', { exact: true }).fill('scoped-admin');
    await member.getByLabel('密码', { exact: true }).fill(memberPassword); await member.getByRole('button', { name: '登录', exact: true }).click();
    await expect(member.getByTestId('settings-forbidden')).toBeVisible();
    await expect(member.locator('#onboarding-panel')).toBeHidden(); await context.close();

    // Clearing the secret disables the login at once; the local administrator still signs in.
    await page.locator('#console-account').click(); await page.locator('#console-account-menu').getByRole('button', { name: '退出登录', exact: true }).click();
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password); await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.goto(f.h.admin + '/#/settings/github');
    await card.getByLabel('清除登录 Client secret，并停用 GitHub 登录', { exact: true }).check();
    await save();
    await expect(card.locator('.flash')).toContainText('当前使用本地账号登录');
    expect((await f.admin('/api/onboarding')).value.github_login.secret_configured).toBe(false);
    await expect(option()).toHaveText('Login A · Ov23.login-a（未保存 Client secret） · 登录配置已选用');
    await page.locator('#console-account').click(); await page.locator('#console-account-menu').getByRole('button', { name: '退出登录', exact: true }).click();
    await expect(page.getByRole('link', { name: '使用 GitHub 登录', exact: true })).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});
