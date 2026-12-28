import { test, expect } from '@playwright/test';
import { identityFixture } from '../../fixtures/identity-fixture.mjs';
import { testPassword, harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { consoleSave } from '../helpers/console-save.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { seed, seed as seedTable } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';
import { createConsoleSkill } from '../../../dist/roles/skill-library.js';
import { createSkillCandidate, recordSkillCandidateEvent, recordSkillCandidateTransition } from '../../../dist/roles/skill-candidates.js';

async function login(page, f, path, username = 'administrator', password = f.password) {
  await page.goto(f.h.admin + path);
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}

test('settings preserve a draft across refresh and save errors, with separate confirmed lifecycle actions', async ({ page }) => {
  const f = await identityFixture(), errors = []; page.on('pageerror', err => errors.push(err.message));
  try {
    await seed(f.h.store, "UPDATE installed_repositories SET private=1 WHERE repository_id='101'");
    await login(page, f, '/#/projects/101/basic');
    const branch = page.getByLabel('基准分支', { exact: true });
    await branch.fill('release/next');
    await expect(page.locator('.project-settings-layout')).toContainText('有未保存的更改');
    // The initial event card's /manager response can arrive during refresh. Wait for the actual form replacement
    // so a failed save cannot put its alert on the form about to be removed.
    const previousBranch = await branch.elementHandle();
    await page.getByRole('button', { name: '刷新项目设置', exact: true }).click();
    await expect.poll(() => previousBranch.evaluate(input => input.isConnected)).toBe(false);
    await expect(branch).toHaveValue('release/next');
    const group = branch.locator('xpath=ancestor::form');
    await page.route('**/api/repositories/101/policy', route => route.fulfill({ status: 503, json: { error: 'save_unavailable' } }));
    await consoleSave(page).click();
    await expect(group.getByRole('alert')).toContainText('save_unavailable'); await expect(branch).toHaveValue('release/next');
    await page.unroute('**/api/repositories/101/policy');
    await consoleSave(page).click();
    await expect(page.locator('#project-page .flash')).toHaveText('已保存');
    expect(copyGet(f.h.store, "SELECT base_branch FROM policies WHERE repository_id='101'").base_branch).toBe('release/next');
    for (const width of [320, 390, 768, 1024, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => scrollTo(0, 0));
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    // No duplicate inline stop button in 项目概况; danger zone lives cleanly at the bottom of 基本与自动化.
    await expect(page.locator('.project-overview-strip').getByRole('button', { name: '停用', exact: true })).toHaveCount(0);
    const danger = page.locator('.project-danger');
    await danger.getByRole('button', { name: '停用项目', exact: true }).click();
    const dialog = page.getByRole('dialog'); await expect(dialog).toContainText('正在执行的任务会中止'); await expect(dialog).toContainText('公开看板');
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    expect(copyGet(f.h.store, "SELECT enabled FROM policies WHERE repository_id='101'").enabled).toBe(1);
    await page.route('**/api/installations/101/disable', route => route.fulfill({ status: 503, json: { error: 'disable_unavailable' } }));
    await danger.getByRole('button', { name: '停用项目', exact: true }).click();
    await dialog.getByRole('button', { name: '停用', exact: true }).click();
    await expect(danger.getByRole('alert')).toContainText('disable_unavailable');
    await expect(danger.getByRole('button', { name: '停用项目', exact: true })).toBeEnabled();
    // Public board visibility controls live in 接入与对外 → 公开看板 (#/projects/101/integrations?tab=board).
    await page.getByTestId('project-nav-integrations').click();
    await page.getByTestId('integrations-tab-board').click();
    await expect(page).toHaveURL(/#\/projects\/101\/integrations\?tab=board$/);
    const visibility = page.getByTestId('project-board-visibility');
    const publish = visibility.getByRole('button', { name: '开启公开看板', exact: true });
    // Without an independent public-board origin, enabling the board stays disabled.
    await expect(publish).toBeDisabled();
    await f.h.store.settings.set('public_board.origin', { origin: 'https://boards.example.test', checked_at: new Date().toISOString() });
    await page.getByRole('button', { name: '刷新项目设置', exact: true }).click();
    await expect(publish).toBeEnabled();
    await publish.click(); await expect(dialog).toContainText('私有仓');
    await dialog.getByRole('button', { name: '取消', exact: true }).click(); await expect(publish).toBeVisible();
    await publish.click(); await dialog.getByRole('button', { name: '开启公开看板', exact: true }).click();
    await expect(visibility.getByRole('button', { name: '关闭公开看板', exact: true })).toBeVisible();
    expect(copyGet(f.h.store, "SELECT enabled FROM public_board_settings WHERE repository_id='101'").enabled).toBe(1);
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

test('a delayed settings receipt cannot replace the next project or its unsaved draft', async ({ page }) => {
  const f = await identityFixture(); let release = () => {};
  try {
    const otherBranch = copyGet(f.h.store, "SELECT base_branch FROM policies WHERE repository_id='201'").base_branch;
    await login(page, f, '/#/projects/101/basic');
    await page.getByLabel('基准分支', { exact: true }).fill('old-project-branch');
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/repositories/101/policy', async route => { await gate; await route.continue(); });
    await consoleSave(page).click();
    await page.evaluate(() => { location.hash = '#/projects/201/basic'; });
    await expect(page.locator('#project-page .project-head h1')).toHaveText('基本与自动化');
    await expect(page.locator('#project-page .project-head .project-head-scope')).toHaveText('other / project-201');
    await expect(page.getByLabel('基准分支', { exact: true })).toHaveValue(otherBranch);
    await page.getByLabel('基准分支', { exact: true }).fill('new-project-draft');
    release(); await page.unrouteAll({ behavior: 'wait' });
    await expect(page).toHaveURL(/#\/projects\/201\/basic$/);
    await expect(page.getByLabel('基准分支', { exact: true })).toHaveValue('new-project-draft');
    await expect.poll(async () => (await f.h.store.pg.sql`SELECT base_branch FROM policies WHERE repository_id='101'`)[0].base_branch).toBe('old-project-branch');
    expect(copyGet(f.h.store, "SELECT base_branch FROM policies WHERE repository_id='201'").base_branch).toBe(otherBranch);
  } finally { release(); await f.close(); }
});

test('project members show inherited and explicit sources, and removing a local assignment preserves inheritance', async ({ page }) => {
  const f = await identityFixture(), errors = []; page.on('pageerror', err => errors.push(err.message));
  try {
    const password = testPassword();
    const created = await f.admin('/api/users', 'POST', { username: 'inherited-member', password, repository_ids: ['101'], organization_ids: ['10'] });
    const user = created.value.user;
    await login(page, f, '/#/projects/101/members');
    await expect(page.locator('.project-member-list')).toContainText('来自组织授权（继承）');
    await expect(page.locator('.project-member-list')).toContainText('本项目手动分配');
    for (const width of [320, 390, 768, 1024, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => scrollTo(0, 0));
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    // Legacy super-admin project administrator assignment card lives on the same 成员与权限 page.
    const assignment = page.getByTestId('project-legacy-members').locator('.history li').filter({ hasText: 'inherited-member' });
    await assignment.getByRole('button', { name: '移除', exact: true }).click();
    const dialog = page.getByRole('dialog'); await expect(dialog).toContainText('来自组织和 GitHub 的权限');
    await dialog.getByRole('button', { name: '移除分配', exact: true }).click();
    await expect(assignment.getByRole('button', { name: '移除', exact: true })).toHaveCount(0);
    expect(copyGet(f.h.store, 'SELECT 1 FROM project_admin_assignments WHERE user_id=? AND repository_id=?', user.id, '101')).toBeUndefined();
    expect(copyGet(f.h.store, 'SELECT 1 FROM project_admin_organizations WHERE user_id=?', user.id)).toBeTruthy();
    await expect(page.locator('.project-member-list')).toContainText('来自组织授权（继承）');
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

test('member read failures replace previous grants, and a project administrator delegates and revokes by GitHub login (#847)', async ({ page, browser }) => {
  const f = await identityFixture(); let blocked = false;
  try {
    // Someone who signed in with GitHub once, without any permission on the repository.
    Object.assign(f.state, { id: 43, login: 'helper', owner: false, permission: 'none' }); await f.login();
    const password = testPassword(); await f.admin('/api/users', 'POST', { username: 'project-member', password, repository_ids: ['101'] });
    await login(page, f, '/#/projects/101/members');
    await expect(page.locator('.project-member-list')).toContainText('project-member');
    await page.route('**/api/repositories/101/members', route => blocked ? route.fulfill({ status: 403, json: { error: 'capability_forbidden' } }) : route.continue());
    blocked = true; await page.getByRole('button', { name: '刷新成员权限', exact: true }).click();
    await expect(page.getByRole('heading', { name: '成员权限读取失败' })).toBeVisible();
    await expect(page.locator('.project-member-list')).toHaveCount(0);
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } }), member = await context.newPage();
    try {
      await login(member, f, '/#/projects/101/members', 'project-member', password);
      await expect(member.locator('.project-nav a')).toHaveCount(7);
      await expect(member.locator('.project-nav a[href="#/projects/101/roles"]')).toHaveCount(0);
      await expect(member.locator('.project-nav a[href="#/projects/101/members"]')).toHaveCount(1);
      await expect(member.locator('.project-nav a[href="#/projects/101/admin"]')).toHaveCount(0);
      await expect(member.locator('.project-nav [aria-current=page]')).toHaveText('成员与权限');
      await expect(member.getByLabel('当前页面',{exact:true})).toHaveValue('#/projects/101/members');
      await expect(member.locator('.project-member-list')).toContainText('project-member');
      await expect(member.getByLabel('添加项目管理员', { exact: true })).toHaveCount(0);
      // #847: a project administrator delegates inside the project, by GitHub login, and revokes it again.
      await expect(member.getByRole('heading', { name: '授权成员', exact: true })).toBeVisible();
      const githubLogin = member.getByLabel('被授权人的 GitHub 用户名', { exact: true });
      await githubLogin.fill('nobody-here'); await member.getByRole('button', { name: '授权', exact: true }).click();
      await expect(member.getByText('没有找到用这个 GitHub 用户名登录过本平台的账号。')).toBeVisible();
      await githubLogin.fill('helper');
      await member.getByRole('group', { name: '授权级别', exact: true }).getByLabel('成员', { exact: true }).check();
      await member.getByRole('button', { name: '授权', exact: true }).click();
      const delegated = member.locator('.project-member', { hasText: 'helper' });
      await expect(delegated).toContainText('项目管理员 project-member 授予');
      await expect(githubLogin).toHaveValue('');
      await delegated.getByRole('button', { name: '撤销这条授权', exact: true }).click();
      await member.getByRole('dialog').getByRole('button', { name: '撤销', exact: true }).click();
      await expect(member.locator('.project-member', { hasText: 'helper' })).toContainText('已撤销');
      await expect(member.locator('.project-member', { hasText: 'helper' }).getByRole('button', { name: '撤销这条授权' })).toHaveCount(0);
      // #1555: the legacy super-admin assignment card is absent from ordinary members page; grants span full width.
      await expect(member.locator('.members-layout-single > *')).toHaveCount(1);
      await member.setViewportSize({ width: 1440, height: 900 });
      const widths = await member.locator('.members-layout').evaluate(grid => ({ grid: grid.getBoundingClientRect().width,
        card: [...grid.children].find(child => !child.hidden).getBoundingClientRect().width }));
      expect(Math.abs(widths.card - widths.grid)).toBeLessThanOrEqual(1);
      await member.setViewportSize({ width: 390, height: 844 });
      expect(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally { await context.close(); }
  } finally { await f.close(); }
});

test('a late successful member read cannot replace a newer permission error', async ({ page }) => {
  const f = await identityFixture(); let release = () => {}, count = 0;
  try {
    await login(page, f, '/#/projects/101/members');
    await expect(page.getByRole('button', { name: '刷新成员权限', exact: true })).toBeVisible();
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/repositories/101/members', async route => {
      if (++count > 1) return route.fulfill({ status: 403, json: { error: 'capability_forbidden' } });
      const response = await route.fetch(); await gate; await route.fulfill({ response });
    });
    await page.getByRole('button', { name: '刷新成员权限', exact: true }).click();
    await expect.poll(() => count).toBe(1);
    await page.getByRole('button', { name: '刷新成员权限', exact: true }).click();
    await expect(page.getByRole('heading', { name: '成员权限读取失败' })).toBeVisible();
    release(); await page.unrouteAll({ behavior: 'wait' });
    await expect(page.getByRole('heading', { name: '成员权限读取失败' })).toBeVisible();
    await expect(page.locator('.project-member-list')).toHaveCount(0);
  } finally { release(); await f.close(); }
});

test.describe('basic-layering', () => {
  async function loginBasic(page, h, password) {
    await page.goto(h.admin + '/#/projects/101/basic');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByLabel('基准分支', { exact: true })).toBeVisible();
  }

  test('基本与自动化统一收口常用策略、事件开关、折叠技术信息与底部危险操作', async ({ page }) => {
    test.setTimeout(90000);
    const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
    try {
      const { admin, password } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');

      await page.setViewportSize({ width: 1440, height: 900 });
      await loginBasic(page, h, password);
      await expect(page.locator('.project-head h1')).toHaveText('基本与自动化');
      await expect(page.getByLabel('只读', { exact: true })).toBeVisible();
      await expect(page.getByLabel('可开 PR', { exact: true })).toBeVisible();
      await expect(page.getByLabel('基准分支', { exact: true })).toBeVisible();
      await expect(page.getByTestId('basic-automation-rules-callout')).toBeVisible();
      await expect(page.getByTestId('basic-automation-rules-link')).toHaveAttribute('href', '#/projects/101/automation');
      // Labels stay first-screen settings; retired rule sources and overview summary card are absent.
      await expect(page.getByLabel('检视标签', { exact: true })).toHaveValue('bot-reviewed');
      await expect(page.getByLabel('开发标签', { exact: true })).toHaveValue('bot-develop');
      await expect(page.getByLabel('开发中标签', { exact: true })).toHaveValue('bot-developing');
      await expect(page.locator('#project-page')).not.toContainText('当前配置一览');
      await expect(page.locator('#project-page')).not.toContainText('规则来源');
      // Technical IDs stay folded by default; danger controls live cleanly at the bottom without duplicate overview stop buttons.
      await expect(page.locator('.project-overview-strip').getByRole('button', { name: '停用', exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: '停用项目', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '删除项目', exact: true })).toBeVisible();
      const techFold = page.getByTestId('project-tech-info');
      await expect(techFold).not.toHaveAttribute('open', /.+/);
      await expect(page.getByText('仓库 ID', { exact: true })).toBeHidden();
      await techFold.locator('summary').click();
      await expect(page.getByText('仓库 ID', { exact: true })).toBeVisible();
      await expect(page.locator('#project-page')).toContainText('处理账号');

      // Narrow mobile layout stays clean without horizontal overflow.
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBeLessThanOrEqual(390);
      await expect(page.getByLabel('基准分支', { exact: true })).toBeVisible();
    } finally { await h.stop(); }
  });
});

test.describe('project-danger-tasks', () => {
  // #226 项目设置 · 危险区: before disabling a project an administrator can see how much work is in flight
  // right now, and a failed count never degrades into "nothing is running".
  const seed = async (f, rows) => { for (const [id, status] of rows) await seedTable(f.h.store, `INSERT INTO tasks(id,repository_id,object_number,kind,status,summary,input,result,created_at,updated_at)
     VALUES(?,'101',1,'review.issue',?,?,'{}',NULL,'2026-11-11T12:00:00.000Z','2026-11-11T12:00:00.000Z')`,
    id, status, id); };

  test('the danger zone states how many tasks a disable would stop, and never reports an unreadable count as zero', async ({ page }) => {
    const f = await identityFixture(), errors = [];
    page.on('pageerror', err => errors.push(err.message));
    try {
      await seed(f, [['danger-run-a', 'running'], ['danger-run-b', 'implementing'], ['danger-run-c', 'succeeded']]);
      // The legacy single-project settings address redirects to the one project editor (#480); there the refresh action is
      // named 刷新项目设置, and the danger zone it re-reads is unchanged.
      await page.goto(f.h.admin + '/#/settings/projects/101');
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(f.password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page).toHaveURL(/#\/projects\/101\/basic$/);
      const impact = page.locator('[data-project-danger-tasks]');
      await expect(impact).toBeVisible();
      await expect(impact).toContainText('当前 2 项任务在推进中');
      await expect(page.locator('.project-danger a[href="#/projects/101/overview/active"]')).toHaveText(/查看推进中的任务/);

      // A count that cannot be read is not zero: the line says so and offers the existing refresh.
      await page.route('**/api/tasks?**', route => route.fulfill({ status: 503, json: { error: 'tasks_unavailable' } }));
      await page.getByRole('button', { name: '刷新项目设置', exact: true }).click();
      await expect(impact).toContainText('暂时无法读取推进中的任务数');
      await expect(impact).toContainText('不按零处理');
      await page.unroute('**/api/tasks?**');

      // No work in flight is stated as such instead of leaving the previous count behind.
      await seedTable(f.h.store, "DELETE FROM tasks WHERE id LIKE 'danger-%'");
      await page.getByRole('button', { name: '刷新项目设置', exact: true }).click();
      await expect(impact).toContainText('当前没有推进中的任务');
      await expect(impact).not.toContainText('项任务在推进中');
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });
});

test.describe('eval-task-bank-ui', () => {
  // #83 评测题库界面：默认关闭的实验性功能。关闭时超管设置页与开启前完全一致（零布局差异、零新请求），
  // 开关卡片是唯一新增物；开启后出现「评测题库」页签，走真实 /api/eval 消费链路。
  const evalRequests = page => {
    const paths = [];
    page.on('request', request => { if (request.url().includes('/api/eval')) paths.push(request.url()); });
    return paths;
  };

  test('the default-off flag leaves 角色与工作流 without an eval tab and issues zero eval API calls', async ({ page }) => {
    const f = await identityFixture(), errors = []; page.on('pageerror', err => errors.push(err.message));
    try {
      const evalPaths = evalRequests(page);
      await login(page, f, '/#/projects/101/roles?tab=library');
      // Experimental flags sit in the collapsed fold at the bottom of 技能 tab.
      const fold = page.getByTestId('roles-experimental-flags');
      await expect(fold).toBeVisible();
      await fold.locator('summary').click();
      const flagCard = page.getByTestId('admin-eval-bank-flag');
      await expect(flagCard).toContainText('实验性 · 未正式发布');
      await expect(flagCard).toContainText('已关闭（默认关闭）');
      // No eval tab in the roles sub-navigation, and no eval bank content anywhere.
      const tabs = page.getByRole('navigation', { name: '角色与工作流页签' });
      await expect(tabs.getByRole('link')).toHaveText(['团队角色', '技能']);
      await expect(page.getByTestId('admin-eval-bank')).toHaveCount(0);
      // A stale ?tab=eval address (or legacy admin?tab=eval) falls back safely instead of rendering eval content.
      await page.goto(f.h.admin + '/#/projects/101/admin?tab=eval');
      await expect(page).toHaveURL(/#\/projects\/101\/roles\?tab=eval$/);
      await expect(tabs.locator('[aria-current=page]')).toHaveText('团队角色');
      await expect(page.getByTestId('admin-eval-bank')).toHaveCount(0);
      // Red line: with the flag off the console never asks the eval API at all.
      expect(evalPaths).toEqual([]);
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });

  test('enabling the flag reveals the experimental tab: create set, create task, edit expected in detail, import, retire', async ({ page }) => {
    const f = await identityFixture(), errors = []; page.on('pageerror', err => errors.push(err.message));
    try {
      // A finished task in the project history becomes an importable benchmark candidate.
      await seed(f.h.store,
        `INSERT INTO tasks(id,repository_id,object_number,kind,status,summary,input,result,created_at,updated_at)
         VALUES('import-src-1','101',1,'review.issue','succeeded','修复登录超时','{}',NULL,'2026-11-11T12:00:00.000Z','2026-11-11T12:00:00.000Z')`);
      await login(page, f, '/#/projects/101/roles?tab=library');
      await page.getByTestId('roles-experimental-flags').locator('summary').click();
      await page.getByTestId('admin-eval-bank-flag').getByRole('button', { name: '开启评测题库界面', exact: true }).click();
      // The toggle persists and the roles page re-renders with the experimental tab.
      await expect(page.getByTestId('roles-tab-eval')).toBeVisible();
      // A platform setting in PostgreSQL, saved as a boolean.
      expect((await f.h.store.pg.sql`SELECT value FROM settings WHERE key='eval.task_bank_ui'`)[0]?.value).toBe(true);
      await page.getByTestId('roles-tab-eval').click();
      await expect(page).toHaveURL(/#\/projects\/101\/roles\?tab=eval$/);
      await expect(page.getByTestId('admin-eval-bank')).toContainText('实验性 · 未正式发布');

      // Create a set; the list shows it with its counts.
      await page.getByRole('button', { name: '新建题集', exact: true }).click();
      await page.getByLabel('名称（必填，不超过 120 字符）', { exact: true }).fill('冒烟题集');
      await page.getByRole('button', { name: '保存题集', exact: true }).click();
      await expect(page.getByTestId('admin-eval-sets')).toContainText('题集已创建。');
      await expect(page.getByTestId('admin-eval-sets')).toContainText('冒烟题集');

      // Manage its tasks: the create form has no expected editor (the answer is completed in detail).
      await page.getByRole('button', { name: '管理题目', exact: true }).click();
      await expect(page.getByTestId('admin-eval-tasks')).toContainText('评测题目 — 冒烟题集');
      await page.getByRole('button', { name: '新建题目', exact: true }).click();
      await expect(page.getByTestId('admin-eval-task-create')).toBeVisible();
      await expect(page.getByTestId('admin-eval-task-create').getByLabel(/expected（期望答案/)).toHaveCount(0);
      await page.getByLabel('标题（必填，不超过 200 字符）', { exact: true }).fill('修复登录超时');
      await page.getByLabel('题面（必填，不超过 60000 字符）', { exact: true }).fill('登录 30 秒后掉线，请定位会话过期处理。');
      await page.getByRole('button', { name: '保存题目', exact: true }).click();
      await expect(page.getByTestId('admin-eval-tasks')).toContainText('题目已创建。期望答案请在题目详情中补充。');

      // Import from task history: only "what happened"; the answer still needs a human in detail.
      await page.getByTestId('admin-eval-import').getByLabel('任务 ID（必填）', { exact: true }).fill('import-src-1');
      await page.getByRole('button', { name: '导入这道任务', exact: true }).click();
      await expect(page.getByTestId('admin-eval-import')).toContainText('已导入。期望答案请在题目详情中补充。');

      // The detail view is the only surface that shows and edits the benchmark-private answer.
      await expect(page.getByTestId('admin-eval-tasks')).toContainText('修复登录超时');
      await expect(page.getByTestId('admin-eval-tasks')).not.toContainText('"verdict":"complete"');
      await page.getByRole('button', { name: '详情', exact: true }).first().click();
      const expectedEditor = page.getByLabel('expected（期望答案，仅此处可见与编辑）');
      await expect(expectedEditor).toHaveValue('{}');
      await expectedEditor.fill('{"verdict":"complete","checks":[{"id":"session","kind":"regex","value":"token 刷新"}]}');
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await expect(page.getByTestId('admin-eval-tasks')).toContainText('题目已保存。');
      const stored = copyGet(f.h.store, "SELECT expected FROM eval_tasks WHERE source='manual'");
      expect(JSON.parse(stored.expected).verdict).toBe('complete');

      // Back on the list the answer stays server-side only; retiring needs a confirmation.
      await expect(page.getByTestId('admin-eval-tasks')).not.toContainText('"verdict":"complete"');
      await page.getByRole('button', { name: '退役', exact: true }).first().click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText('退役这道题目？');
      await expect(dialog).toContainText('不能恢复为活跃');
      await dialog.getByRole('button', { name: '退役', exact: true }).click();
      await expect(page.getByTestId('admin-eval-tasks')).toContainText('题目已退役。');
      await expect(page.getByTestId('admin-eval-tasks')).toContainText('已退役');
      expect(copyGet(f.h.store, "SELECT COUNT(*) AS n FROM eval_tasks WHERE status='retired'").n).toBe(1);
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });

  test('RSI console sub-tabs: replay visibility, project opt-in, read-only history and rollback confirmation', async ({ page }) => {
    const f = await identityFixture(), errors = []; page.on('pageerror', err => errors.push(err.message));
    try {
      await f.h.store.settings.set('eval.task_bank_ui', true, 'admin');
      await f.h.store.settings.set('eval.skill_candidates_ui', true, 'admin');
      await f.h.store.settings.set('eval.skill_promotion', true, 'admin');
      const created = await createConsoleSkill(f.h.store, '101', { slug: 'deploy-ops', files: [{ path: 'SKILL.md', content: '---\nname: deploy-ops\ndescription: Deploy runbook.\n---\n\n# Body\n' }] }, 'seeder');
      const candidate = await createSkillCandidate(f.h.store, '101', created.skill.id, { files: [{ path: '.agents/skills/deploy-ops/SKILL.md', content: '---\nname: deploy-ops\ndescription: Proposed runbook update.\n---\n\n# Body\n' }] }, 'seeder');
      await f.h.store.pg.sql`UPDATE skill_candidates SET status='promoted' WHERE id=${candidate.id}`;
      await recordSkillCandidateTransition(f.h.store, candidate.id, 'promoted', 'evaluating', 'promoted', { version: 2, previous_version: 1, eval_id: 'eval-rsi-1', gate: { verdict: 'promote' } }, 'admin-1');
      await recordSkillCandidateEvent(f.h.store, candidate.id, 'rolled_back', 'promoted', {
        target: { skill_id: created.skill.id, candidate_id: candidate.id, base_version: 1 },
        from_version: 2, to_version: 1, reason: '回归问题', eval_id: 'eval-rsi-1', decision: { verdict: 'promote' },
        actor: 'admin-1', rolled_back_at: '2026-12-19T09:00:00.000Z',
      }, 'admin-1');
      f.h.store.audit('admin-1', 'skill_candidate.promoted', candidate.id, '101');
      f.h.store.audit('admin-1', 'skill_candidate.rolled_back', candidate.id, '101');
      await f.h.store.auditWritten();

      await login(page, f, '/#/projects/101/roles?tab=eval');
      await expect(page.getByTestId('admin-eval-bank')).toBeVisible();
      const nav = page.getByTestId('admin-eval-subtabs');
      await expect(nav.getByRole('button')).toHaveText(['题库', '配对对比', '晋升门禁', '回滚']);
      await page.getByTestId('admin-eval-subtab-rollback').click();
      const optIn = page.getByTestId('rsi-console-optin');
      await expect(optIn).toContainText('已关闭（默认关闭）');
      await page.getByTestId('rsi-console-optin-toggle').click();
      await expect(optIn).toContainText('已开启');
      expect((await f.h.store.pg.sql`SELECT value FROM settings WHERE key='rsi_console.opt_in:101'`)[0]?.value?.enabled).toBe(true);
      const history = page.getByTestId('rsi-console-history');
      await expect(history).toContainText('回归问题');
      await expect(history).toContainText('v2 → v1');
      await expect(history).toContainText('eval-rsi-1');
      await expect(history.getByTestId('rsi-console-audit')).toContainText('开启 RSI 控制台试点');

      const target = page.getByTestId('rsi-rollback-target');
      await expect(target).toContainText('v2 → v1');
      await page.getByTestId('rsi-rollback-reason').fill('线上回归，回滚恢复');
      await page.getByTestId('rsi-rollback-open').click();
      const dialog = page.getByTestId('rsi-rollback-dialog');
      await expect(dialog).toContainText('deploy-ops');
      await expect(dialog).toContainText('v2 → v1');
      await expect(dialog).toContainText('线上回归，回滚恢复');
      await expect(dialog).toContainText('eval-rsi-1');
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(history).toContainText('回归问题');

      await page.goto(f.h.admin + '/#/projects/101/activity');
      await expect(page.getByTestId('rsi-console-history')).toContainText('回归问题');
      await expect(page.getByTestId('rsi-console-history').getByTestId('rsi-console-audit')).toContainText('开启 RSI 控制台试点');

      await f.h.store.settings.set('eval.pr_replay', true, 'admin');
      await page.goto(f.h.admin + '/#/projects/101/roles?tab=eval');
      // This hash change starts an async route. Reload the session flags only once the bank replaced activity.
      await expect(page.getByTestId('admin-eval-bank')).toBeVisible();
      await page.reload();
      await expect(nav.getByRole('button')).toHaveText(['题库', '回放运行', '配对对比', '晋升门禁', '回滚']);
      await page.getByTestId('admin-eval-subtab-replay').click();
      await expect(page.getByTestId('rsi-replay')).toBeVisible();
      await expect(page.getByTestId('rsi-replay-set')).toBeVisible();
      await expect(page.getByTestId('rsi-replay-create')).toBeVisible();
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });
});

test.describe('flatten-settings-nav', () => {
  const projectSettings = [['基本与自动化','basic'],['自动化规则','automation'],['模型','model'],['运行环境','machine'],['定时与通知','schedules'],['成员与权限','members'],['接入与对外','integrations']];
  const manager = { call: async (_method, path) => ({ repository_id: path.split('/')[3], generation: 1, state: 'ready', desired: 'ready', revision: 1, computer: {} }) };

  test('project settings expose 7 role-uniform business categories and share the phone picker', async ({ page, browser }) => {
    test.setTimeout(120000);
    const h = await harness(undefined, manager, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), errors=[];
    page.on('pageerror', e=>errors.push(e.message));
    try {
      const { admin, password }=await setup(h), a=await account(admin); await repository(admin,a.id,'101');
      const memberPassword = testPassword();
      await admin('/api/users', 'POST', { username: 'nav-member', password: memberPassword, role: 'project_admin', repository_ids: ['101'] });

      await page.goto(h.admin+'/#/projects/101/basic');
      await page.getByLabel('用户名',{exact:true}).fill('administrator'); await page.getByLabel('密码',{exact:true}).fill(password);
      await page.getByRole('button',{name:'登录',exact:true}).click();
      const categories=page.getByRole('navigation',{name:'项目设置类别',includeHidden:true}), picker=page.getByLabel('当前页面',{exact:true});
      for(const width of [1440,768,390]) {
        await page.setViewportSize({width,height:1000});
        for(const [caption,key] of projectSettings) {
          if(width>=768) await categories.getByRole('link',{name:caption,exact:true}).click();
          else await picker.selectOption('#/projects/101/'+key);
          await expect(page).toHaveURL(new RegExp('#/projects/101/'+key+'$'));
          await expect(page.locator('#project-page .project-head h1')).toHaveText(caption);
          await expect(page.locator('#project-page .project-content > .console-state-loading')).toHaveCount(0);
          await expect(categories.getByRole('link',{includeHidden:true})).toHaveText(projectSettings.map(([name])=>name));
          await expect(categories.locator('[aria-current=page]')).toHaveText(caption);
          await expect(picker).toHaveValue('#/projects/101/'+key);
          expect(await picker.locator('optgroup[label="设置"] option').evaluateAll(nodes=>nodes.map(n=>n.value))).toEqual(projectSettings.map(([,id])=>'#/projects/101/'+id));
          await expect(picker.locator('optgroup[label="超管管控"]')).toHaveCount(0);
          if(width>=768) {
            await expect(page.locator('#tabs [aria-current=page]')).toHaveText('项目设置');
            for(const item of await categories.getByRole('link',{includeHidden:true}).all()) await expect(item).toBeInViewport({ratio:1});
          } else await expect(categories).toBeHidden();
          expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
        }
      }
      await page.reload(); await expect(categories.locator('[aria-current=page]')).toHaveText('接入与对外');

      // Non-super-admin project_admin sees the exact same 6 business categories, and legacy #/projects/101/admin redirects to basic.
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } }), member = await ctx.newPage();
      try {
        await member.goto(h.admin + '/#/projects/101/basic');
        await member.getByLabel('用户名', { exact: true }).fill('nav-member');
        await member.getByLabel('密码', { exact: true }).fill(memberPassword);
        await member.getByRole('button', { name: '登录', exact: true }).click();
        const memberNav = member.getByRole('navigation', { name: '项目设置类别', includeHidden: true });
        const memberPicker = member.getByLabel('当前页面', { exact: true });
        await expect(memberNav.getByRole('link', { includeHidden: true })).toHaveText(projectSettings.map(([name]) => name));
        await expect(memberPicker.locator('optgroup[label="超管管控"]')).toHaveCount(0);
        await member.goto(h.admin + '/#/projects/101/admin');
        await expect(member).toHaveURL(/#\/projects\/101\/basic$/);
        await expect(member.getByTestId('project-danger-readonly')).toBeVisible();
      } finally { await ctx.close(); }
      expect(errors).toEqual([]);
    } finally {await h.stop();}
  });
});
