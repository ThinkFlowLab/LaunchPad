import { test, expect } from '@playwright/test';
import { identityFixture } from '../../fixtures/identity-fixture.mjs';
import { rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { harness, setup, account } from '../../fixtures/helpers.mjs';
import { InstallationSync } from '../../../dist/app/installations.js';
import { appBucket, installationBucket, observe, refused } from '../../../dist/github/rate-limits.js';
import { classifyGithubRequest, storeGithubPacer } from '../../../dist/github/pacer.js';
import { seed } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';

// #356 片 A: the account detail page names the installations this credential actually reaches and what each one is short
// of. Everything comes from the account view the page already reads (no extra request); an installation GitHub removed
// stays as history, an unread grant is stated as unread instead of "no gaps", and a bot account says it has none at all.
async function login(page, f, hash) {
  await page.goto(f.h.admin + hash);
  await page.getByLabel('用户名', { exact: true }).fill('administrator');
  await page.getByLabel('密码', { exact: true }).fill(f.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}
// Installation sync records which installation listed each repository; the console-side fixture starts without that.
const bound = async (f, installed = 1) => await seed(f.h.store, "UPDATE installed_repositories SET installation_id='77', installed=? WHERE account_id=? AND repository_id='101'", installed, f.a.id);

test('an account detail page names its installation and reaches the archive without a new request', async ({ page }) => {
  const f = await identityFixture(), errors = [], reads = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { const url = new URL(request.url()); if (url.pathname.startsWith('/api/')) reads.push(url.pathname); });
  try {
    await bound(f);
    await login(page, f, '/#/settings/accounts/' + encodeURIComponent(f.a.id));
    const panel = page.locator('#settings-panel');
    // The project count is the server's own count, and the installation is named with the account it was installed on.
    await expect(panel).toContainText('使用项目（2）');
    await expect(panel).toContainText('关联安装（1）');
    const row = panel.locator('tr', { has: page.getByRole('link', { name: '安装 77', exact: true }) });
    await expect(row).toContainText('fixture');
    await expect(row).toContainText('仍在安装里');
    await expect(row).toContainText('1 个');
    // A grant that was never read is not the same as a clean one: the cell says so instead of "no gaps".
    await expect(row).toContainText('授权未读取，缺什么无法判断');
    await expect(row).toContainText('不知道');
    await expect(panel).toContainText('还没有读到授权');
    // The way from the account to that installation's archive is a link, not an address to type.
    await expect(row.getByRole('link', { name: '安装 77', exact: true })).toHaveAttribute('href', '#/settings/installations/github.com/123/77');
    // Everything on this page comes from the requests it already made: no archive read, no second account read.
    expect(reads.filter(path => path === '/api/accounts/' + f.a.id)).toHaveLength(1);
    expect(reads.filter(path => path.startsWith('/api/installations/archive'))).toEqual([]);
    // The table scrolls inside its own container on a phone: the page itself never grows wider than the screen.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(panel.locator('tr', { has: page.getByRole('link', { name: '安装 77', exact: true }) })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

test('an installation GitHub no longer lists stays on the account as history', async ({ page }) => {
  const f = await identityFixture(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await bound(f, 0);
    await login(page, f, '/#/settings/accounts/' + encodeURIComponent(f.a.id));
    const panel = page.locator('#settings-panel');
    const row = panel.locator('tr', { has: page.getByRole('link', { name: '安装 77', exact: true }) });
    await expect(panel).toContainText('关联安装（1）');
    await expect(row).toContainText('GitHub 已移除，保留为历史');
    await expect(row).toContainText('0 个');
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

test('a user token account states that it has no installation at all', async ({ page }) => {
  const f = await identityFixture(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const created = await f.admin('/api/accounts', 'POST', { name: 'Token account', type: 'bot_account', token: 'fixture-token-value', webhook_secret: 'fixture-secret-value' });
    expect(created.status).toBe(201);
    const bot = created.value.account;
    await login(page, f, '/#/settings/accounts/' + encodeURIComponent(bot.id));
    const panel = page.locator('#settings-panel');
    // An empty list is drawn, not omitted: "no data" must not read as "nothing to see here".
    await expect(panel).toContainText('关联安装（0）');
    await expect(panel).toContainText('用户 Token 账号按 Token 所属用户的仓库权限访问，没有 GitHub 安装');
    await expect(panel).toContainText('使用项目（0）');
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

test('a grant read without the event table says which half of the gap is missing', async ({ page }) => {
  const f = await identityFixture();
  try {
    await bound(f);
    // The sync recorded the grant but never read the event table: the gap cannot be judged yet, and the page says which
    // half is missing instead of calling a grant it did read "unread".
    await seed(f.h.store, "UPDATE installed_repositories SET permissions=?, permissions_at=? WHERE account_id=? AND repository_id='101'",
      JSON.stringify({ metadata: 'read', contents: 'read' }), new Date().toISOString(), f.a.id);
    await login(page, f, '/#/settings/accounts/' + encodeURIComponent(f.a.id));
    const panel = page.locator('#settings-panel');
    const row = panel.locator('tr', { has: page.getByRole('link', { name: '安装 77', exact: true }) });
    await expect(row).toContainText('授权已读，事件表还没读，缺什么无法判断');
    await expect(row).not.toContainText('授权未读取');
    await expect(panel).toContainText('那一次没有读到事件表');
    await expect(panel).not.toContainText('之后可能在 GitHub 上改过');
  } finally { await f.close(); }
});

test.describe('account-detail', () => {
  // #237 T2-A: one registered account at its own address, with what the API already offers — read-only facts, a rename,
  // a credential rotation and the removal — and nothing that only looks like a change. The list keeps making no request of
  // its own; every fetch lives on this page. Also covers the two non-blocking findings of the #344 review: a failed
  // re-sync must not wear the success tone, and at 320px the tables scroll inside their container instead of the page.
  async function login(page, f, hash) {
    await page.goto(f.h.admin + hash);
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }

  test('an account detail page shows the account, its projects and the changes it really makes', async ({ page }) => {
    const f = await identityFixture(), errors = []; page.on('pageerror', error => errors.push(error.message));
    try {
      await login(page, f, '/#/settings/accounts');
      const panel = page.locator('#settings-panel'), row = panel.locator('tr.gh-account-row', { hasText: 'Test account' });
      // Expanding the account row reveals its credential source, while the detail link stays reachable directly on the row.
      await row.locator('.gh-tree-toggle').click();
      await expect(panel.locator('.gh-account-drawer').getByText('凭据来源')).toBeVisible();
      const detail = row.getByRole('link', { name: '详情', exact: true });
      await expect(detail).toHaveAttribute('href', '#/settings/accounts/' + encodeURIComponent(f.a.id));
      await detail.click();
      // The address reaches one account, not the list, with a way back.
      await expect(page).toHaveURL(new RegExp('#/settings/accounts/' + encodeURIComponent(f.a.id) + '$'));
      await expect(panel).toContainText('账号详情');
      await expect(page.getByRole('link', { name: '返回 GitHub 接入' })).toBeVisible();
      await expect(panel).toContainText('Test account');
      await expect(panel).toContainText('GitHub App · App ID 123');
      await expect(panel).toContainText('凭据已配置');
      // Every registered project of this account is counted and named, without a new request on the list page.
      await expect(panel).toContainText('使用项目（2）');
      await expect(panel).toContainText('fixture/project-101');
      await expect(panel).toContainText('other/project-201');
      // Its webhook entry is shown with the path GitHub posts to.
      await expect(panel).toContainText('/hooks/github/' + f.a.id);

      // A rename is written through to the account, and the page says so only after the server agreed.
      await panel.getByLabel('账号名称').fill('Renamed account');
      await panel.getByRole('button', { name: '保存名称', exact: true }).click();
      await expect(panel).toContainText('名称已保存');
      expect(copyGet(f.h.store, 'SELECT name FROM accounts WHERE id=?', f.a.id).name).toBe('Renamed account');

      // An empty field never reaches the server: the API ignores an empty credential and answers 200 with the account
      // unchanged, so letting it through would report a rotation that did not happen.
      const writes = []; page.on('request', request => { if (request.method() === 'PATCH' && request.url().includes('/api/accounts/' + f.a.id)) writes.push(request.url()); });
      await panel.getByRole('button', { name: '保存凭据', exact: true }).click();
      await expect(panel.locator('p.view-error')).toContainText('留空不会替换');
      expect(writes).toEqual([]);

      // A refused credential is explained in words, not as a bare server code, and the old credential stays configured.
      await panel.getByLabel('新私钥（PEM）').fill('not a private key');
      await panel.getByRole('button', { name: '保存凭据', exact: true }).click();
      await expect(panel.locator('p.view-error')).toContainText('私钥');
      await expect(panel).toContainText('凭据已配置');

      // Removing the account is refused while its project is still registered: the dialog keeps the server's reason.
      await panel.getByRole('button', { name: '删除账号', exact: true }).click();
      const dialog = page.locator('dialog.confirm-dialog');
      await dialog.getByRole('button', { name: '删除', exact: true }).click();
      await expect(dialog.locator('.confirm-status')).toContainText('项目');
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      expect(copyGet(f.h.store, 'SELECT count(*) AS c FROM accounts WHERE id=?', f.a.id).c).toBe(1);

      // #344 non-blocking: the re-sync failure is reported in the error tone, not the success tone.
      await page.route('**/api/installations/archive/**/sync', route => route.fulfill({ status: 503, json: { error: 'sync_unavailable' } }));
      await page.goto(f.h.admin + '/#/settings/installations/github.com/123/77');
      await panel.getByRole('button', { name: '重新同步', exact: true }).click();
      await expect(panel.locator('p.view-error', { hasText: '重新同步失败' })).toHaveCount(1);
      await expect(panel.locator('p.view-success', { hasText: '重新同步失败' })).toHaveCount(0);

      // #344 non-blocking: at 320px the tables scroll inside their container, and the page itself does not.
      await page.goto(f.h.admin + '/#/settings/installations/github.com/123/77');
      await page.setViewportSize({ width: 320, height: 800 });
      await panel.getByRole('heading', { name: /最近安装事件/ }).waitFor();
      const wrap = panel.locator('.rule-table-wrap').first();
      expect(await wrap.evaluate(node => getComputedStyle(node).overflowX)).toBe('auto');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      // The account page is readable at the same width.
      await page.goto(f.h.admin + '/#/settings/accounts/' + encodeURIComponent(f.a.id));
      await expect(panel).toContainText('账号详情');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });
});

test.describe('settings-account-name', () => {
  // #890: #/settings/accounts lists one row per account, and the #561 contract (docs/design/console-and-api.md) ellipsizes the
  // row heading so a long name never collides with the actions — but `settingsRow` only ever put the full text on the
  // subtitle. A long account name therefore showed its first characters with no way to read the rest short of opening the
  // detail page, which is exactly the row's job (choose or delete the right account). The fix keeps the single line and
  // the list density untouched and carries the full name on the heading's title, where the desktop hover shows it. The
  // text itself is never shortened, so assistive technology already reads the whole name and needs no second copy.
  const longName = '测试账号名称很长很长用来验证列表和表格的换行与截断行为是否正确';

  async function login(page, f) {
    await page.goto(f.h.admin + '/#/settings/accounts');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }

  test('#890 长账号名被省略号截断时，标题仍然带着完整名称', async ({ page }) => {
    test.setTimeout(120000);
    const f = await identityFixture(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const renamed = await f.admin('/api/accounts/' + f.a.id, 'PATCH', { name: longName });
      expect(renamed.status).toBe(200);
      await login(page, f);
      const panel = page.locator('#settings-panel'), row = panel.locator('tr.gh-account-row', { hasText: longName });
      await expect(row).toBeVisible();
      const heading = row.locator('.gh-account-name').first();
      await expect(heading).toHaveText(longName);

      for (const width of [390, 768, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(row).toBeVisible();
        const line = await heading.evaluate(el => ({
          title: el.title, text: el.textContent, truncated: el.scrollWidth > el.clientWidth + 1,
          whiteSpace: getComputedStyle(el).whiteSpace, visibleWidth: el.clientWidth, fullWidth: el.scrollWidth,
        }));
        // The visible text stays the whole name; only the paint narrows it.
        expect(line.text).toBe(longName);
        // The full name rides on the heading, whatever the viewport does to it.
        expect(line.title).toBe(longName);
        // #561's density contract is untouched: still one line, no reflow, no taller list.
        expect(line.whiteSpace).toBe('nowrap');
        // Below the desktop width the row content column cannot hold the name, so the ellipsis is what the reader sees.
        if (width < 1440) expect(line.truncated, `${width}: ${line.visibleWidth}/${line.fullWidth}`).toBe(true);
        // Truncating is a paint decision; it must not push the page sideways.
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      }
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });
});

test.describe('github-rate-limits', () => {
  test('全局设置按账号、App 和组织显示平台排队限流状态（数值与图表）及 GitHub 请求额度，「探测」与「刷新状态」正常生效', async ({ page }) => {
    const reset = Date.now() + 30 * 60_000, seconds = ms => String(Math.floor(ms / 1000));
    // GitHub answers the Token account's GET /user and GET /rate_limit; nothing else is needed for a probe.
    let githubHits = 0;
    const github = createServer((req, res) => {
      githubHits += 1;
      const value = req.url === '/user' ? { id: 900, login: 'dept-bot' }
        : req.url === '/rate_limit' ? { resources: { core: { limit: 5000, remaining: 4321, used: 679, reset: Number(seconds(reset)) }, graphql: { limit: 5000, remaining: 5000, used: 0, reset: Number(seconds(reset)) } } } : null;
      res.writeHead(value ? 200 : 404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value || {}));
    });
    github.listen(0, '127.0.0.1'); await once(github, 'listening');
    const h = await harness(undefined, undefined, store => ({ installations: new InstallationSync(store, 'http://127.0.0.1:' + github.address().port) })), errors = [];
    page.on('pageerror', e => errors.push(e.message));
    try {
      const { admin, password } = await setup(h), bot = await account(admin, { name: '部门机器人' });
      const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
      const app = await account(admin, { name: 'agent-ci-infra-bot', type: 'github_app', app_id: '123', private_key: privateKey, token: undefined });
      const headers = remaining => new Headers({ 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-used': String(5000 - remaining), 'x-ratelimit-reset': seconds(reset), 'x-ratelimit-resource': 'core' });
      const instOk = installationBucket(app.id, '175700149', 'openJiuwen-ai');
      const instBlocked = installationBucket(app.id, '175700150', 'example-org');
      await observe(h.store, appBucket(app.id), headers(4990));
      await observe(h.store, instOk, headers(300));
      await refused(h.store, instBlocked, headers(0));
      // Record live pacer activity on the installation buckets so both numeric KPIs and SVG charts render real values.
      const pacer = storeGithubPacer(h.store);
      await pacer.run(instOk, classifyGithubRequest('POST', '/repos/openJiuwen-ai/demo/issues/1/comments'), async () => ({ ok: true }));
      await pacer.run(instOk, classifyGithubRequest('GET', '/repos/openJiuwen-ai/demo/pulls/1'), async () => ({ ok: true }));
      pacer.recordBlocked(instBlocked);

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(h.admin + '/#/settings/accounts'); await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(password); await page.getByRole('button', { name: '登录', exact: true }).click();

      // 1. Platform pacing & queue status card (numeric KPIs, 60-minute SVG timeline chart, and per-bucket water-level meters).
      const pacingCard = page.locator('.side-card').filter({ has: page.getByRole('heading', { name: '平台排队限流状态' }) });
      await expect(pacingCard).toBeVisible();
      await expect(pacingCard).toContainText('6 积分');
      await expect(pacingCard).toContainText('写入 1 · 读取 1');
      await expect(pacingCard).toContainText('1 次写入');
      await expect(pacingCard).toContainText('受限桶 1 · 等待任务 0');
      await expect(pacingCard.locator('svg.pacing-timeline-svg')).toBeVisible();
      await expect(pacingCard.locator('.pacing-bar-write')).toHaveCount(1);
      await expect(pacingCard.locator('.pacing-bar-read')).toHaveCount(1);
      await expect(pacingCard.locator('.pacing-bar-throttle')).toHaveCount(1);
      await expect(pacingCard.locator('.pacing-bucket-card')).toHaveCount(3);
      await expect(pacingCard.locator('svg.pacing-meter-svg')).toHaveCount(12);
      // Refresh status reads local telemetry without spending GitHub API calls.
      const hitsBeforeRefresh = githubHits;
      await pacingCard.getByRole('button', { name: '刷新状态', exact: true }).click();
      await expect(pacingCard).toContainText('已刷新平台排队限流状态');
      expect(githubHits).toBe(hitsBeforeRefresh);

      // 2. Existing GitHub API rate limits card remains intact.
      const card = page.locator('.side-card').filter({ has: page.getByRole('heading', { name: 'GitHub 请求额度' }) });
      const rows = card.locator('tbody tr');
      await expect(rows).toHaveCount(3);
      await expect(rows.nth(0)).toContainText('App 自身（JWT） · REST'); await expect(rows.nth(0)).toContainText('正常');
      // Installations follow the App's own window, by organization name.
      await expect(rows.nth(1)).toContainText('example-org 上的 App 安装（175700150）'); await expect(rows.nth(1)).toContainText(/流控中，\d\d:\d\d:\d\d 后继续/);
      await expect(rows.nth(2)).toContainText('openJiuwen-ai 上的 App 安装（175700149） · REST'); await expect(rows.nth(2)).toContainText('将用完');
      await expect(card).toContainText('部门机器人（Token 账号）'); await expect(card).toContainText('还没有记录，点「探测」读取。');
      // Probing the bot account reads its windows now and refreshes both cards.
      const section = card.locator('.settings-list-head').filter({ hasText: '部门机器人' });
      await section.getByRole('button', { name: '探测', exact: true }).click();
      await expect(card).toContainText('已读取 部门机器人 的请求额度');
      await expect(rows).toHaveCount(5); await expect(card).toContainText('Token 用户 dept-bot · REST'); await expect(card).toContainText('4321');
      await expect(pacingCard.locator('.pacing-bucket-card')).toHaveCount(4);
      expect(copyGet(h.store, "SELECT remaining FROM github_rate_limits WHERE bucket=?", 'user:' + bot.id).remaining).toBe(4321);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

      // 3. Mobile 390x844 layout stays clean with zero horizontal overflow.
      await page.setViewportSize({ width: 390, height: 844 }); await page.reload(); await expect(rows).toHaveCount(5);
      await expect(pacingCard.locator('svg.pacing-timeline-svg')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(errors).toEqual([]);
    } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); await new Promise(resolve => github.close(resolve)); }
  });
});
