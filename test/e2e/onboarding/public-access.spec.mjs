import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { harness, setup, account, testPassword, repository } from '../../fixtures/helpers.mjs';
import { recordAccountActor } from '../../../dist/app/accounts.js';
import { seed } from '../../fixtures/store.mjs';
import { openProjectMenu, projectRow } from '../helpers/project-list.mjs';

// 公网接入页：公网地址、它的检查结果、Tunnel 状态和 GitHub 登录配置要能同屏读完。登录配置在这里只读，
// 编辑在「GitHub 接入 → GitHub 登录」（与向导第 3 步共用一份表单），所以这一页不新增请求，也不出现能改配置的控件。
async function localLogin(page, origin, password) {
  await page.goto(origin);
  await page.getByLabel('用户名', { exact: true }).fill('administrator');
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('#identity')).toBeVisible();
}
// #1039: a settings card title is an h2 under the page h1 (sub-sections inside a card are h3).
const cards = page => page.locator('#settings-panel .side-card > h2').allInnerTexts();
const loginCard = page => page.locator('#settings-panel .side-card').filter({ has: page.getByRole('heading', { name: 'GitHub 登录（只读）', exact: true }) });

test('公网接入同屏显示地址、验证结果、Tunnel 与只读的 GitHub 登录配置，且不新增请求', async ({ page }) => {
  const h = await harness(), errors = [], reads = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { const url = new URL(request.url()); if (url.pathname.startsWith('/api/')) reads.push(url.pathname); });
  try {
    const { password } = await setup(h);
    await localLogin(page, h.admin, password);
    await page.waitForLoadState('networkidle'); reads.length = 0;
    await page.locator('.project-nav').getByRole('link', { name: '公网接入', exact: true }).click();
    await expect(page).toHaveURL(/#\/settings\/access$/);
    await expect(page.getByTestId('settings-rerun-onboarding')).toHaveAttribute('href', '#/settings/onboarding');
    // 同屏展示公网 HTTPS 地址、公开看板独立域名、项目周报封存与切周时间、Tunnel 状态与只读 GitHub 登录配置。
    await expect.poll(() => cards(page)).toEqual(['公网 HTTPS 地址', '公开看板独立域名', '项目周报封存与切周时间', 'Cloudflare Tunnel', 'GitHub 登录（只读）']);
    const card = loginCard(page);
    await expect(card).toContainText('未启用：只能用本地账号登录');
    // 没保存过配置就不点名任何 App：这里说「未配置」，与下一行的「Client ID 未填写」一致。
    await expect(card).toContainText(/认证方式\s*未配置/);
    await expect(card).not.toContainText('独立 OAuth App（仅用于登录）');
    await expect(card).toContainText('未填写');
    await expect(card).toContainText('未保存');
    await expect(card).toContainText(h.admin + '/auth/github/callback');
    // 只读：没有输入框、选择框或按钮，只有一条去「GitHub 接入」登录卡片的链接。
    await expect(card.locator('input, select, textarea, button')).toHaveCount(0);
    await expect(card.getByRole('link', { name: 'GitHub 接入 → GitHub 登录', exact: true })).toHaveAttribute('href', '#/settings/github');
    await expect(card).toContainText('切换认证方式、更换 GitHub App 或改用另一个 OAuth App 后，现有 GitHub 会话将失效');
    await expect(page.locator('#settings-panel')).toContainText('还没有验证过的公网地址');
    // 这一页沿用打开控制台时已经发出的请求：只读登录配置不再多读一次接口。
    expect(reads.filter(path => path === '/api/onboarding')).toHaveLength(1);
    expect(reads.filter(path => path.includes('github-login'))).toEqual([]);
    expect(errors).toEqual([]);
  } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
});

test('已启用独立 OAuth App 时只读页显示生效值，且不回显 Client secret', async ({ page }) => {
  const h = await harness(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), secret = testPassword();
    const saved = await admin('/api/onboarding/github-login', 'PUT', { enabled: true, client_id: 'Ov23.login', client_secret: secret });
    expect(saved.status).toBe(200);
    await localLogin(page, h.admin, password);
    await page.goto(h.admin + '/#/settings/access');
    const card = loginCard(page);
    await expect(card).toContainText('已启用：用户可以用 GitHub 账号登录');
    await expect(card).toContainText('Client ID');
    await expect(card).toContainText('Ov23.login');
    await expect(card).toContainText('已保存（接口不回读）');
    await expect(card).toContainText('控制台保存');
    // 按 Client ID 保存的登录也登记进了 OAuth App 列表，只读卡写出它的名称。
    await expect(card).toContainText(/使用的 OAuth App\s*Ov23\.login/);
    await expect(card).toContainText(h.admin + '/auth/github/callback');
    await expect(card).not.toContainText('仍复用仓库 GitHub App');
    // secret 不回读：整页文本里不能出现刚保存的那个值。
    expect(await page.locator('#settings-panel').innerText()).not.toContain(secret);
    // 390px 下同屏可读，没有横向滚动。
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(loginCard(page)).toContainText('Ov23.login');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
});

test('已启用现有工作 GitHub App 时只读页展示关联 App 与回调地址，不出现强迫迁移提示且不新增请求', async ({ page }) => {
  const h = await harness(), errors = [], reads = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { const url = new URL(request.url()); if (url.pathname.startsWith('/api/')) reads.push(url.pathname); });
  try {
    const { admin, password } = await setup(h), secret = testPassword();
    const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const app = await account(admin, { name: 'Launchpad Work App', type: 'github_app', app_id: '555', token: undefined, private_key: pem });
    await seed(h.store, 'UPDATE accounts SET credentials=? WHERE id=?',
      h.store.secrets.seal({ private_key: pem, oauth_client_id: 'Iv1.work-555', oauth_client_secret: secret }, `account:${app.id}`), app.id);
    await recordAccountActor(h.store, app.id, 'launchpad-work[bot]');
    const saved = await admin('/api/onboarding/github-login', 'PUT', { enabled: true, application_type: 'github_app', account_id: app.id });
    expect(saved.status).toBe(200);
    await localLogin(page, h.admin, password);
    await page.waitForLoadState('networkidle'); reads.length = 0;
    await page.getByRole('link', { name: '系统设置', exact: true }).click();
    await expect(page).toHaveURL(/#\/settings\/access$/);
    const card = loginCard(page);
    await expect(card).toContainText('已启用：用户可以用 GitHub 账号登录');
    await expect(card).toContainText('现有工作 GitHub App');
    await expect(card).toContainText('Launchpad Work App（launchpad-work） · App ID 555');
    await expect(card).toContainText('Iv1.work-555');
    await expect(card).toContainText('已保存（接口不回读）');
    await expect(card).toContainText(h.admin + '/auth/github/callback');
    await expect(card).not.toContainText('仍复用仓库 GitHub App');
    await expect(card).not.toContainText('历史遗留');
    await expect(card.locator('input, select, textarea, button')).toHaveCount(0);
    expect(await page.locator('#settings-panel').innerText()).not.toContain(secret);
    expect(reads.filter(path => path === '/api/onboarding')).toHaveLength(1);
    expect(reads.filter(path => path.includes('github-login'))).toEqual([]);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
});

test('登录仍使用历史未关联 GitHub App 时只读页提示重新关联或切换，并保留旧回调地址的提醒', async ({ page }) => {
  const h = await harness(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { password } = await setup(h);
    // 入口改成新地址，登录配置却还是旧地址保存的：回调留在旧域名上。
    await h.store.settings.set('onboarding.public', { origin: 'https://bot.example.com', checked_at: new Date().toISOString() });
    await h.store.settings.set('identity.github_login', h.store.secrets.seal({ enabled: true, client_id: 'Iv1.legacy', client_secret: testPassword(), admin_origin: 'https://old.example.com', account_id: 'repository-app' }, 'identity.github_login'));
    await localLogin(page, h.admin, password);
    await page.goto(h.admin + '/#/settings/access');
    const card = loginCard(page);
    await expect(card).toContainText('历史 GitHub App（未关联已登记账号）');
    await expect(card).toContainText('当前登录仍使用历史遗留的 GitHub App 凭据');
    await expect(card).toContainText('登录 Callback URL');
    await expect(card).toContainText('https://bot.example.com/auth/github/callback');
    await expect(card).toContainText('https://old.example.com/auth/github/callback');
    await expect(card).toContainText('请在该 GitHub App 设置的 Callback URL 中补充或更新为上面的登录 Callback URL');
    // 已验证的公网地址与登录回调同屏，读的人能直接对照。
    await expect(page.locator('#settings-panel')).toContainText('https://bot.example.com');
    expect(errors).toEqual([]);
  } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
});

test.describe('unstarted-project', () => {
  // An installed repository that nobody has started has no project page. The console must not link to one, and an address
  // that still points there must explain it and offer 启动, not show the server's error code.
  test('未启动的仓库不提供项目设置入口，直接打开其项目地址时说明尚未启动并可就地启动', async ({page}) => {
    const h = await harness(), {admin, password} = await setup(h), a = await account(admin), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await repository(admin, a.id, '101');
      for (const id of ['501', '502']) await seed(h.store, `INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,synced_at)
        VALUES(?,?,?,?,?,0,1,?)`, a.id, id, `fixture/unstarted-${id}`, '10', 'fixture', new Date().toISOString());
      await page.goto(h.admin + '/#/projects');
      await page.getByLabel('用户名', {exact: true}).fill('administrator'); await page.getByLabel('密码', {exact: true}).fill(password);
      await page.getByRole('button', {name: '登录', exact: true}).click();
      const row = id => projectRow(page, id), start = id => row(id).getByRole('button', {name: `启动 fixture/unstarted-${id}`, exact: true});
      await expect((await openProjectMenu(page, '101')).getByRole('link', {name: '项目设置', exact: true})).toHaveAttribute('href', '#/projects/101/basic');
      await expect(start('501')).toBeVisible();
      await expect(row('501').locator('a[href^="#/projects/"]')).toHaveCount(0);

      // A bookmarked or shared address of the repository explains that it is not started yet and starts it in place.
      await page.goto(h.admin + '/#/projects/501/basic');
      const state = page.locator('#project-page .console-state');
      await expect(state.getByRole('heading', {name: 'fixture/unstarted-501 还没有启动', exact: true})).toBeVisible();
      await expect(page.locator('#project-page')).not.toContainText('tenant_forbidden');
      await expect(page.locator('#project-page')).not.toContainText('repository_not_found');
      await expect(state.getByRole('link', {name: /前往项目列表/})).toHaveAttribute('href', '#/projects');
      await state.getByRole('button', {name: '启动', exact: true}).click();
      await page.locator('#activation-view').getByRole('button', {name: '启动', exact: true}).click();
      await expect(page.locator('#project-page .project-head h1')).toHaveText('基本与自动化');
      await expect(page).toHaveURL(/#\/projects\/501\/basic$/);
      await expect(page.locator('#console-project')).toContainText('unstarted-501');

      // Once started, the line of the repository leads to its pages; the other one still offers only its start.
      await page.goto(h.admin + '/#/projects');
      await expect(row('501').getByRole('link', {name: 'fixture/unstarted-501', exact: true})).toHaveAttribute('href', '#/projects/501/tasks');
      await expect(start('502')).toBeVisible(); await expect(start('501')).toHaveCount(0);
      await expect(row('502').locator('a[href^="#/projects/"]')).toHaveCount(0);
      expect(errors).toEqual([]);
    } finally { await h.stop(); rmSync(h.directory, {recursive: true, force: true}); }
  });
});
