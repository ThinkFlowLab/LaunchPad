import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { seed } from '../../fixtures/store.mjs';
import { switchConsoleProject } from '../helpers/console-scope-picker.mjs';
import { consoleSave } from '../helpers/console-save.mjs';
import { clickAccountMenuEntry, selectLocale } from '../helpers/console-navigation.mjs';
import { openProjectMenu, openProjectSettings, projectRow } from '../helpers/project-list.mjs';

async function login(page, h, username, secret, hash = '#/projects') {
  await page.goto(h.admin + '/' + hash);
  await page.getByLabel('用户名', { exact: true }).fill(username); await page.getByLabel('密码', { exact: true }).fill(secret);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('#workspace')).toBeVisible();
}
const now = () => new Date().toISOString();
async function project(h, admin, accountId, [id, owner, name, ownerLogin]) {
  await repository(admin, accountId, id);
  await seed(h.store, 'UPDATE repositories SET full_name=?,owner_id=? WHERE id=?', name, owner, id);
  await seed(h.store, 'UPDATE installed_repositories SET full_name=?,owner_id=?,owner_login=?,permissions_at=? WHERE repository_id=?', name, owner, ownerLogin, now(), id);
}
const installedOnly = (h, accountId, [id, owner, name, ownerLogin], hidden = 0) => seed(h.store,
  'INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,installed,hidden,synced_at) VALUES(?,?,?,?,?,1,?,?)', accountId, id, name, owner, ownerLogin, hidden, now());
const rows = page => page.locator('.project-list-row'), groups = page => page.locator('.project-group');
const groupedIds = page => groups(page).evaluateAll(nodes => nodes.map(group => [group.dataset.ownerId, [...group.querySelectorAll('.project-list-row')].map(line => line.dataset.repositoryId)]));
const chooseFilter = async (page, name, value) => {
  const menu = page.locator('.work-filter-menu'); if (!await menu.evaluate(box => box.open)) await menu.locator('summary').click();
  await menu.locator(`select[data-project-filter="${name}"]`).selectOption(value); await page.keyboard.press('Escape');
};
// Nothing leaves the width of the page, no cell is cut, and no control of a line covers another part of it.
const layout = page => page.evaluate(() => {
  const width = innerWidth, wrong = [];
  if (document.documentElement.scrollWidth > width) wrong.push('the page is wider than the screen');
  for (const line of document.querySelectorAll('.project-list-row')) {
    const id = line.dataset.repositoryId, box = line.getBoundingClientRect(), parts = [line.querySelector('.project-thing'), ...line.querySelectorAll('.project-column'), line.querySelector('.project-actions')].filter(Boolean).map(node => node.getBoundingClientRect()).filter(part => part.width);
    if (box.left < 0 || box.right > width) wrong.push(id + ' leaves the page');
    for (const part of parts) if (part.left < box.left - 1 || part.right > box.right + 1) wrong.push(id + ' has a part outside');
    parts.forEach((one, i) => { for (const other of parts.slice(i + 1)) if (one.left < other.right - 1 && other.left < one.right - 1 && one.top < other.bottom - 1 && other.top < one.bottom - 1) wrong.push(id + ' has parts over each other'); });
  }
  return wrong;
});

test('项目按组织分组，筛选和分页写在地址里，隐藏的仓库单独列出并可恢复，各种宽度都不溢出', async ({ page, browser }) => {
  const h = await harness(), { admin, password } = await setup(h), a = await account(admin), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const longOwner = 'organization-with-a-very-long-owner-name';
  try {
    for (const row of [['101', '20', 'a-old/project-with-a-long-unbroken-name-for-narrow-screen-checks', ''], ['202', '10', 'b-owner/second', 'b-owner'], ['303', '20', 'z-renamed/third', longOwner]]) await project(h, admin, a.id, row);
    for (const row of [['401', '20', 'a-old/hidden-first', longOwner], ['402', '10', 'b-owner/hidden-second', 'b-owner']]) await installedOnly(h, a.id, row, 1);
    await login(page, h, 'administrator', password);
    await expect(groups(page).locator('h2')).toHaveText([/^\s*a-old\s*2\s*$/, /^\s*b-owner\s*1\s*$/]);
    expect(await groupedIds(page)).toEqual([['20', ['101', '303']], ['10', ['202']]]);
    for (const [width, height] of [[1920, 1080], [1440, 900], [1024, 900], [768, 900], [390, 844], [320, 700]]) {
      await page.setViewportSize({ width, height }); expect(await layout(page), `${width}px`).toEqual([]);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    // The heads name the columns and every line uses the same ones, in every group.
    await expect(page.locator('.project-heads > span')).toHaveText(['项目', '等我处理', '进行中', '默认分支检查', 'Bot 权限', '健康', '']);
    const lefts = selector => page.locator(selector).evaluateAll(cells => cells.map(cell => Math.round(cell.getBoundingClientRect().left)));
    const columns = (await lefts('.project-heads > span')).slice(1, 6);
    for (const id of ['101', '202', '303']) expect(await lefts(`.project-list-row[data-repository-id="${id}"] .project-column`), id).toEqual(columns);

    await chooseFilter(page, 'owner', '10');
    await expect(page).toHaveURL(/#\/projects\?owner=10$/); await expect(rows(page)).toHaveCount(1); await expect(groups(page)).toHaveCount(0);
    await page.reload(); await expect(projectRow(page, '202')).toBeVisible(); await expect(rows(page)).toHaveCount(1);
    await page.getByRole('searchbox', { name: '项目名称' }).fill('missing');
    await expect(page.locator('.projects-page')).toContainText('没有符合条件的项目');
    await page.locator('.project-rows').getByRole('button', { name: '清空筛选' }).click();
    await expect(page).toHaveURL(/#\/projects$/); await expect(rows(page)).toHaveCount(3);

    // Hidden repositories are a list of their own.
    await page.locator('.work-filter-menu summary').click(); await page.getByRole('button', { name: '已隐藏的仓库', exact: true }).click();
    await expect(page).toHaveURL(/hidden=1/); await expect(rows(page)).toHaveCount(2); await expect(projectRow(page, '401')).toContainText('hidden-first');
    await projectRow(page, '401').getByRole('button', { name: '恢复 a-old/hidden-first' }).click();
    await expect(rows(page)).toHaveCount(1);
    await page.goto(h.admin + '/#/projects'); await expect(projectRow(page, '401').getByRole('button', { name: '启动 a-old/hidden-first' })).toBeVisible();
    // A repository nobody started has no page of its own and no figures; its menu takes it off the list again.
    await expect(projectRow(page, '401').locator('.project-thing a, .project-column')).toHaveCount(0);
    await (await openProjectMenu(page, '401')).getByRole('button', { name: '隐藏…', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '隐藏', exact: true }).click();
    await expect(projectRow(page, '401')).toHaveCount(0);

    const memberPassword = testPassword();
    await admin('/api/users', 'POST', { username: 'group-member', password: memberPassword, repository_ids: ['101', '202', '303'] });
    const context = await browser.newContext(), member = await context.newPage();
    try {
      await login(member, h, 'group-member', memberPassword);
      await expect(rows(member)).toHaveCount(3); await expect(projectRow(member, '101')).toContainText('项目管理员');
      for (const [width, height] of [[1440, 900], [390, 844]]) { await member.setViewportSize({ width, height }); expect(await layout(member), `member ${width}px`).toEqual([]); }
      await expect(member.getByRole('button', { name: '同步安装列表' })).toHaveCount(0);
    } finally { await context.close(); }

    // More than one page: each project stands on exactly one of them.
    await h.store.pg.sql`INSERT INTO repositories ${h.store.pg.sql(Array.from({ length: 51 }, (_, i) => ({ id: String(1000 + i), full_name: `extra/project-${1000 + i}`, owner_id: i % 2 ? '20' : '10', account_id: a.id })))}`;
    await h.store.pg.sql`INSERT INTO policies ${h.store.pg.sql(Array.from({ length: 51 }, (_, i) => ({ repository_id: String(1000 + i) })))}`;
    await h.store.directory.refresh();
    const all = (await admin('/api/installations')).value.repositories.map(item => item.id);
    expect(all).toHaveLength(54);
    await page.getByRole('button', { name: '刷新', exact: true }).click(); await expect(rows(page)).toHaveCount(50);
    const shown = () => rows(page).evaluateAll(lines => lines.map(line => line.dataset.repositoryId)), first = await shown();
    const paging = page.getByRole('navigation', { name: '项目分页' });
    await paging.getByRole('link', { name: '下一页' }).click();
    await expect(page).toHaveURL(/#\/projects\?offset=50$/); await expect(rows(page)).toHaveCount(4);
    expect([...first, ...await shown()].sort()).toEqual([...all].sort()); await expect(paging.getByRole('link', { name: '下一页' })).toHaveCount(0);
    await page.goBack(); await expect(rows(page)).toHaveCount(50);
    expect(errors).toEqual([]);
  } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
});

test('行尾菜单停用并重新启用项目，项目管理员没有这一项，只改自己项目的设置', async ({ page, browser }) => {
  const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), { admin, password } = await setup(h), a = await account(admin);
  try {
    for (const id of ['101', '202']) await repository(admin, a.id, id);
    await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES('active','101','review.issue','running','Review in progress')");
    await login(page, h, 'administrator', password);
    const row = projectRow(page, '101'), dialog = page.getByRole('dialog');
    await expect(row.locator('[data-column="running"]')).toContainText('1'); await expect(row.locator('.project-name .status')).toHaveText(['没有默认模型']);
    await (await openProjectMenu(page, '101')).getByRole('button', { name: '停用…', exact: true }).click();
    await expect(dialog).toContainText('新 Issue／PR 不再处理；正在执行的任务会中止'); await expect(dialog).toContainText('公开看板');
    // The dialog gives the focus back to the button of the menu it was opened from.
    await dialog.getByRole('button', { name: '取消', exact: true }).click(); await expect(row.locator('.project-menu summary')).toBeFocused();
    const write = name => page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/api/installations/101/' + name));
    await (await openProjectMenu(page, '101')).getByRole('button', { name: '停用…', exact: true }).click();
    await Promise.all([write('disable'), dialog.getByRole('button', { name: '停用', exact: true }).click()]);
    await expect(row.locator('.project-name')).toContainText('已停用'); await expect(row.locator('[data-column="health"]')).toContainText('—');
    await (await openProjectMenu(page, '101')).getByRole('button', { name: '启用…', exact: true }).click();
    await expect(dialog).toContainText('恢复按当前自动化与模型配置处理任务');
    await Promise.all([write('activate'), dialog.getByRole('button', { name: '启用', exact: true }).click()]);
    await expect(row.locator('.project-name .status')).toHaveText(['没有默认模型']);
    // Inside the project the same action is in the danger card of its settings.
    await openProjectSettings(page, '101'); await expect(page).toHaveURL(/#\/projects\/101\/basic$/);
    await expect(page.locator('.project-danger').getByRole('button', { name: '停用项目', exact: true })).toBeVisible();
    await switchConsoleProject(page, ''); await expect(page).toHaveURL(/#\/projects$/);

    const memberPassword = testPassword(); await admin('/api/users', 'POST', { username: 'project-admin', password: memberPassword, repository_ids: ['101'] });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } }), member = await context.newPage();
    try {
      await login(member, h, 'project-admin', memberPassword);
      await expect(rows(member)).toHaveCount(1);
      const menu = await openProjectMenu(member, '101'); await expect(menu.getByRole('button')).toHaveCount(0);
      await menu.getByRole('link', { name: '项目设置', exact: true }).click();
      await member.getByLabel('可开 PR', { exact: true }).check(); await consoleSave(member).click();
      await expect(member.locator('#project-page .flash')).toContainText('已保存');
      const { policy } = (await admin('/api/repositories/101')).value; expect([policy.development_enabled, policy.capability_ceiling]).toEqual([1, 'develop']);
    } finally { await context.close(); }
  } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
});

test('列表自己跟进进行中的数量，组织可用键盘折叠，数字和名称直达项目内页面', async ({ page }) => {
  const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), { admin, password } = await setup(h), a = await account(admin), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    for (const row of [['101', '20', 'alpha/one', 'alpha'], ['202', '10', 'beta/two', 'beta'], ['303', '20', 'alpha/three', 'alpha']]) await project(h, admin, a.id, row);
    await page.clock.install(); await page.setViewportSize({ width: 1440, height: 900 }); await login(page, h, 'administrator', password);
    const running = projectRow(page, '101').locator('[data-column="running"]'); await expect(running).toHaveText(/0$/);
    await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES('active','101','review.issue','running','Review in progress')");
    const count = page.waitForResponse(response => new URL(response.url()).pathname === '/api/repositories'); await page.clock.runFor(5100); await count;
    await expect(running).toHaveText(/1$/);
    await running.getByRole('link').click(); await expect(page).toHaveURL(/#\/projects\/101\/tasks\/running$/);
    await page.goBack(); await projectRow(page, '303').getByRole('link', { name: 'alpha/three' }).click(); await expect(page).toHaveURL(/#\/projects\/303\/tasks$/);
    await page.goBack();
    const toggle = groups(page).filter({ hasText: 'alpha' }).locator('h2 button');
    await toggle.focus(); await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false'); await expect(projectRow(page, '101')).toBeHidden(); await expect(projectRow(page, '202')).toBeVisible();
    await page.getByRole('button', { name: '刷新', exact: true }).click(); await expect(toggle).toHaveAttribute('aria-expanded', 'false'); await expect(projectRow(page, '101')).toBeHidden();
    await toggle.click(); await expect(projectRow(page, '101')).toBeVisible();
    // The menu answers to the keyboard and gives the focus back.
    const menu = projectRow(page, '202').locator('.project-menu'); await menu.locator('summary').focus(); await page.keyboard.press('Enter');
    await expect(menu.getByRole('link', { name: '项目设置', exact: true })).toBeVisible(); await page.keyboard.press('Escape');
    await expect(menu.locator('.console-menu')).toBeHidden(); await expect(menu.locator('summary')).toBeFocused();
    expect(errors).toEqual([]);
  } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
});

test('English 界面：项目页的每种内容都不再出现中文', async ({ page }) => {
  const h = await harness(), { admin, password } = await setup(h), a = await account(admin), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    // The third repository has neither an owner login nor a name with an owner, so its heading is the number of its owner.
    for (const row of [['101', '20', 'alpha/one', 'org-20'], ['202', '10', 'beta/two', 'org-10'], ['303', '30', 'gamma', '']]) await project(h, admin, a.id, row);
    await seed(h.store, "UPDATE installed_repositories SET permissions=? WHERE repository_id='101'", JSON.stringify({ admin: false, maintain: false, push: false, triage: false, pull: true }));
    await installedOnly(h, a.id, ['404', '10', 'beta/new', 'org-10']); await installedOnly(h, a.id, ['505', '10', 'beta/hidden', 'org-10'], 1);
    await login(page, h, 'administrator', password); await selectLocale(page, 'English');
    await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible(); await expect(rows(page)).toHaveCount(4);
    await expect(page.locator('.project-summary')).toContainText('Projects: 3'); await expect(page.locator('.project-summary')).not.toContainText('Working out');
    await expect(page.locator('.project-heads > span')).toHaveText(['Project', 'Waiting for me', 'In progress', 'Branch checks', 'Bot access', 'Health', '']);
    await expect(groups(page).last().locator('h2')).toContainText('Owner 30');
    await expect(projectRow(page, '101')).toContainText('Bot account lacks access');
    const chinese = async where => expect((await page.locator('.projects-page').evaluate(root => [root.innerText, ...[...root.querySelectorAll('[title], [aria-label], [placeholder]')].flatMap(node => ['title', 'aria-label', 'placeholder'].map(name => node.getAttribute(name) || ''))].join('\n'))).match(/\S*(?:[\u4e00-\u9fff]|projects\.\w)\S*/g) || [], where).toEqual([]);
    await projectRow(page, '202').getByRole('button', { name: 'Show the figures of beta/two' }).click(); await expect(projectRow(page, '202').locator('.project-figures')).toBeVisible();
    for (const [width, height] of [[1440, 900], [768, 1024], [390, 844]]) { await page.setViewportSize({ width, height }); await chinese(`${width}px`); expect(await layout(page), `${width}px`).toEqual([]); }
    await page.setViewportSize({ width: 1440, height: 900 });
    await openProjectMenu(page, '202'); await chinese('the menu of a project'); await page.keyboard.press('Escape');
    await openProjectMenu(page, '404'); await chinese('the menu of a repository that was not started'); await page.keyboard.press('Escape');
    await page.locator('.work-filter-menu summary').click(); await chinese('the filters');
    await page.getByRole('button', { name: 'Hidden repositories', exact: true }).click(); await expect(projectRow(page, '505').getByRole('button', { name: 'Restore beta/hidden' })).toBeVisible(); await chinese('the hidden repositories');
    await page.goto(h.admin + '/#/projects'); await selectLocale(page, '中文');
    await expect(page.getByRole('heading', { name: '项目', exact: true })).toBeVisible(); await expect(projectRow(page, '101')).toContainText('机器人账号权限不足');

    // Repositories that wait to be started, as somebody sees them who cannot start them from the list.
    const memberPassword = testPassword(); await admin('/api/users', 'POST', { username: 'project-admin', password: memberPassword, repository_ids: ['101'] });
    await page.route('**/api/identity', async route => {
      const response = await route.fetch(), body = await response.json();
      body.github_connection = { ...body.github_connection, pending_repositories: Array.from({ length: 12 }, (_, i) => ({ id: String(700 + i), full_name: `pending/repo-${i + 1}`, self_start: false })) };
      await route.fulfill({ response, json: body });
    });
    await page.getByRole('button', { name: '退出登录' }).click(); await expect(page.getByLabel('用户名', { exact: true })).toBeVisible();
    await login(page, h, 'project-admin', memberPassword); await selectLocale(page, 'English');
    const group = page.locator('.project-pending-group'); await group.locator('summary').click(); await expect(group.locator('.project-pending-row')).toHaveCount(12);
    await expect(page.locator('.project-summary')).toContainText('Not started: 12'); await chinese('the repositories that wait to be started');
    await group.getByLabel('Find by name').fill('missing'); await expect(group.locator('.pending-repo-empty')).toHaveText('No repository waiting to be set up has "missing" in its name');
    expect(errors).toEqual([]);
  } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
});

test('hidden repositories can be restored from System Settings -> 组织与用户 and hidden again from the Projects list',async({page})=>{
  const h=await harness(),{admin,password}=await setup(h),a=await account(admin);
  try{
    await seed(h.store, "INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,installed,hidden,synced_at) VALUES(?,'401','fixture/hidden','10','fixture',1,1,?)",a.id,new Date().toISOString());
    await page.goto(h.admin+'/#/settings/projects/hidden.0');await page.getByLabel('用户名',{exact:true}).fill('administrator');await page.getByLabel('密码',{exact:true}).fill(password);await page.getByRole('button',{name:'登录',exact:true}).click();
    await expect(page).toHaveURL(/#\/settings\/organizations\?hidden=1$/);
    const fold = page.getByTestId('settings-hidden-repos');
    await expect(fold).toHaveAttribute('open', '');
    await expect(fold).toContainText('fixture/hidden');
    await fold.getByRole('button',{name:'恢复到项目列表',exact:true}).click();
    await expect(fold).toContainText('当前没有已隐藏的未启动仓库');
    await page.getByTestId('settings-organizations-projects-strip').getByRole('link',{name:/前往项目列表/}).click();
    await expect(page).toHaveURL(/#\/projects$/);
    await expect(projectRow(page,'401')).toBeVisible();
    await (await openProjectMenu(page,'401')).getByRole('button',{name:'隐藏…',exact:true}).click();
    await page.getByRole('dialog').getByRole('button',{name:'隐藏',exact:true}).click();
    await expect(projectRow(page,'401')).toHaveCount(0);
    await page.goto(h.admin+'/#/settings/organizations?hidden=1');
    await expect(page.getByTestId('settings-hidden-repos')).toContainText('fixture/hidden');
  }finally{await h.stop();rmSync(h.directory,{recursive:true,force:true});}
});

test('系统设置「组织与用户」移除重复项目大表，提供项目列表快捷入口与已隐藏仓库折叠恢复', async ({page}) => {
  const h = await harness(), {admin, password} = await setup(h), a = await account(admin), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await repository(admin, a.id, '101');
    for (const id of ['601', '602']) await seed(h.store, `INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,hidden,synced_at)
      VALUES(?,?,?,?,?,0,1,1,?)`, a.id, id, `fixture/hidden-${id}`, '10', 'fixture', new Date().toISOString());
    await page.goto(h.admin + '/#/settings/projects');
    await page.getByLabel('用户名', {exact: true}).fill('administrator'); await page.getByLabel('密码', {exact: true}).fill(password);
    await page.getByRole('button', {name: '登录', exact: true}).click();
    await expect(page).toHaveURL(/#\/settings\/organizations$/);
    await expect(page.locator('.global-project-table')).toHaveCount(0);
    await expect(page.getByTestId('settings-organizations-projects-strip')).toBeVisible();
    await expect(page.getByRole('heading', {name: '受信任的组织', exact: true})).toBeVisible();
    const fold = page.getByTestId('settings-hidden-repos');
    await expect(fold).toBeVisible();
    await fold.locator('summary').click();
    await expect(fold).toContainText('fixture/hidden-601');
    await expect(fold).toContainText('fixture/hidden-602');
    for (const [width, height] of [[1440, 900], [1024, 900], [390, 844], [320, 700]]) {
      await page.setViewportSize({width, height});
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), String(width)).toBe(true);
    }
    // The pages of the old project table lead here as well.
    await page.goto(h.admin + '/#/settings/projects/list.0'); await expect(page).toHaveURL(/#\/settings\/organizations$/);
    await page.goto(h.admin + '/#/projects');
    await page.setViewportSize({width: 390, height: 844});
    await clickAccountMenuEntry(page, '系统设置', ['个人画像', 'Agent API 与 Skill', '个人设置', '系统设置', '用量', '飞书会话']);
    await page.getByLabel('当前页面', {exact: true}).selectOption('#/settings/organizations');
    await expect(page.getByTestId('settings-organizations-projects-strip')).toBeVisible();
    expect(errors).toEqual([]);
  } finally { await h.stop(); rmSync(h.directory, {recursive: true, force: true}); }
});
