import { test, expect } from '@playwright/test';
import { identityFixture, openIdentityAdvanced } from '../../fixtures/identity-fixture.mjs';
import { rmSync } from 'node:fs';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';

import { seed } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';
import { choose } from '../helpers/segments.mjs';
// #237: the tenant member list carried principal, source, project and state only, while the same page already asked
// "最近核验 / 授权有效期" for the person's own grants and the API had always returned grantor_id, expires_at and
// verified_at. The organization block must answer the same questions: who granted it, when it was verified, when it
// expires. A raw row keeps the fixture to one organization member with one explicit delegation.
async function delegatedMember(f) {
  const grantor = copyGet(f.h.store, "SELECT id FROM users WHERE username='administrator'").id;
  await seed(f.h.store, "INSERT INTO users(id,username,password_hash,role) VALUES('member-237','team-member','x','project_admin')");
  // The user insert trigger creates the principal; only its tenant still has to be recorded.
  await seed(f.h.store, "UPDATE principals SET tenant_id='github.com:10' WHERE id='member-237'");
  await seed(f.h.store, `INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at,expires_at)
    VALUES('grant-237','member-237','github.com:10','101','project','delegated',?,'explicit_delegation',?,'independent','console delegation',?,?)`,
    JSON.stringify(['tasks.read']), grantor, Date.now() - 86_400_000, Date.now() + 7 * 86_400_000);
  return grantor;
}

test('授权列表把授权者 id 解析成可读名字，未记录授权者时明确说明', async () => {
  const f = await identityFixture();
  try {
    const grantor = await delegatedMember(f);
    const listing = await f.admin('/api/identity/grants?tenant_id=' + encodeURIComponent('github.com:10'));
    expect(listing.status).toBe(200);
    const granted = listing.value.grants.find(g => g.id === 'grant-237');
    expect(granted.grantor_id).toBe(grantor);
    // The wire carries the human's name, so the console never prints an internal id or guesses at one.
    expect(granted.grantor_name).toBe('administrator');
    // A grant with no recorded grantor stays null instead of borrowing the holder's name.
    for (const g of listing.value.grants) if (g.grantor_id == null) expect(g.grantor_name).toBeNull();
  } finally { await f.close(); }
});

test('组织成员授权展示授权者、最近核验与授权有效期', async ({ page }) => {
  const f = await identityFixture(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await delegatedMember(f);
    await page.goto(f.h.admin);
    await page.getByRole('link', { name: '使用 GitHub 登录' }).click();
    await expect(page.getByRole('heading', { name: '我的 GitHub 连接' })).toBeVisible();
    await openIdentityAdvanced(page);
    await expect(page.getByRole('heading', { name: '当前角色与授权来源' })).toBeVisible();
    await page.getByLabel('当前租户').selectOption('github.com:10');
    const switched=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/identity/tenant'&&response.request().method()==='POST');
    await page.getByRole('button', { name: '切换组织' }).click();
    await switched;
    await expect(page.locator('.identity-scope-form select')).toBeEnabled();
    await expect(page.getByLabel('当前租户')).toHaveValue('github.com:10');
    await page.goto(f.h.admin + '/#/identity');
    await openIdentityAdvanced(page);
    await expect(page.getByRole('heading', { name: '组织成员授权' })).toBeVisible();
    const row = page.locator('#identity-panel .row').filter({ hasText: 'team-member' });
    await expect(row).toContainText('项目 fixture/project-101');
    await expect(row).toContainText('授权者');
    await expect(row).toContainText('administrator');
    await expect(row).toContainText('最近核验');
    await expect(row).toContainText('授权有效期');
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

test('身份页按浏览器时区显示时间，有效期写成还剩多少分钟', async ({ page }) => {
  const f = await identityFixture(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    await page.goto(f.h.admin);
    await page.getByRole('link', { name: '使用 GitHub 登录' }).click();
    await expect(page.getByRole('heading', { name: '我的 GitHub 连接' })).toBeVisible();
    const principalId = copyGet(f.h.store, "SELECT principal_id FROM external_identities WHERE provider='github' AND external_actor='42'").principal_id;
    const grantor = copyGet(f.h.store, "SELECT id FROM users WHERE username='administrator'").id;
    await seed(f.h.store, `INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at,expires_at)
      VALUES('grant-518',?,'github.com:10','101','project','delegated',?,'explicit_delegation',?,'independent','timed delegation',?,?)`,
      principalId, JSON.stringify(['tasks.read']), grantor, Date.now() - 60_000, Date.now() + 25 * 60_000);
    await page.reload();
    await expect(page.getByRole('heading', { name: '我的 GitHub 连接' })).toBeVisible();
    await openIdentityAdvanced(page);
    const panel = page.locator('#identity-panel');
    await expect(panel).toContainText(/UTC[+-]\d/);
    await expect(panel).toContainText(/还剩 \d+ 分钟/);
    await expect(panel.getByText('本页读取时间', { exact: true })).toBeVisible();
    const body = await panel.innerText();
    expect(body).toMatch(/还剩 \d+ 分钟（\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}（UTC[+-]\d/);
    const { mkdirSync } = await import('node:fs');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

test.describe('admin-grants', () => {
  test('超级管理员按组织分组选择项目管理员的仓库，并在用户列表里看到和修改', async ({ page }) => {
    const h = await harness(), errors = []; page.on('pageerror', error => errors.push(error.message));
    try {
      const { admin, password } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');
      for (const [id, name, owner, login] of [['102', 'fixture/project-102', '10', 'fixture'], ['201', 'other/app', '20', 'other']])
        await seed(h.store, `INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,synced_at) VALUES(?,?,?,?,?,0,1,?)`,
          a.id, id, name, owner, login, new Date().toISOString());
      await page.goto(h.admin);
      await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await page.getByRole('link', { name: '系统设置', exact: true }).click(); await page.locator('.project-nav').getByRole('link', { name: '组织与用户', exact: true }).click(); await page.getByTestId('settings-tab-organizations-users').click();
      await page.getByRole('button', { name: '新增用户', exact: true }).click();
      // One group per organization; its first option is the whole organization, and repositories not enabled yet are listed too.
      const editor = page.locator('#editor'), picker = editor.getByLabel('仓库权限');
      expect(await picker.evaluate(select => [...select.querySelectorAll('optgroup')].map(group => [group.label, ...[...group.children].map(option => option.textContent)]))).toEqual([
        ['fixture', '整个组织 fixture（含以后启用的仓库）', 'fixture/project-101', 'fixture/project-102（未启动）'], ['other', '整个组织 other（含以后启用的仓库）', 'other/app（未启动）']]);
      // A super administrator sees every project, so the choice is not offered.
      await choose(editor.locator('[data-ladder="role"]'), 'super_admin'); await expect(picker).toBeHidden();
      await choose(editor.locator('[data-ladder="role"]'), 'project_admin');
      await editor.getByLabel('用户名', { exact: true }).fill('member'); await editor.getByLabel('初始密码（至少 12 位）', { exact: true }).fill(testPassword());
      await picker.selectOption(['organization:10', 'repository:201']); await page.getByRole('button', { name: '保存', exact: true }).click();
      const row = page.locator('#settings-panel .users-table tbody tr', { hasText: 'member' });
      await expect(row).toContainText('整个组织：fixture · 仓库：other/app（未启动）');
      // The same list edits the grants later, starting from what is held now.
      await row.getByRole('button', { name: '修改仓库权限', exact: true }).click();
      await expect(page.getByRole('heading', { name: '修改 member 的仓库权限' })).toBeVisible();
      expect(await picker.evaluate(select => [...select.selectedOptions].map(option => option.value))).toEqual(['organization:10', 'repository:201']);
      await picker.selectOption(['repository:101']); await page.getByRole('button', { name: '保存', exact: true }).click();
      await expect(row).toContainText('仓库：fixture/project-101'); await expect(row).not.toContainText('整个组织');
      const { assignments, organization_assignments } = (await admin('/api/project-admin-assignments')).value;
      expect([assignments.map(r => r.repository_id), organization_assignments]).toEqual([['101'], []]);
      expect(errors).toEqual([]);
    } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
  });
});
