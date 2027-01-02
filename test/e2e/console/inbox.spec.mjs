import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { seed } from '../../fixtures/store.mjs';

async function signIn(page, h, password, { hash = '', username = 'administrator' } = {}) {
  await page.goto(h.admin + '/' + hash);
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('#workspace')).toBeVisible();
}
const rows = page => page.locator('.inbox-row'), detail = page => page.getByTestId('inbox-detail');
const fits = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

// Two questions and a running task in one project, a failed task in the other.
async function fixture() {
  const h = await harness(), { admin, password } = await setup(h), acc = await account(admin);
  await repository(admin, acc.id, '101'); await repository(admin, acc.id, '202');
  const at = hours => new Date(Date.now() - hours * 3600_000).toISOString();
  const insert = (id, repo, kind, status, priority, summary, number, time, more = {}) => seed(h.store,
    'INSERT INTO tasks(id,repository_id,kind,status,priority,summary,input,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    id, repo, kind, status, priority, summary, JSON.stringify(more.input || {}), more.result ? JSON.stringify(more.result) : null, number, time, time);
  const ask = async (id, number, title, priority, question, option, time) => {
    await seed(h.store, "INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,title_at,state_at,last_seen) VALUES('101','issue',?,?,'open',?,?,?)", number, title, time, time, time);
    await insert(id, '101', 'task.request', 'needs_help', priority, '开发 Issue #' + number, number, time, { input: { target: { type: 'issue', number }, intent: 'development' },
      result: { human_decision: { kind: 'decision', question, options: [{ id: 'A', title: option, recommended: true }, { id: 'B', title: '保持现状' }] } } });
  };
  await ask('ask-cache', 11, '更换缓存层', 'P0', '缓存层换成哪一种？', '换成内存缓存', at(30));
  await ask('ask-limit', 12, '限流策略', 'P1', '按租户还是按全局限流？', '按租户限流', at(5));
  await insert('broken', '202', 'task.request', 'failed', 'P2', '同步失败的任务', null, at(2));
  await insert('running', '101', 'development.issue', 'implementing', 'P1', '实现待处理页', 50, at(1));
  return { h, admin, password };
}

test('待处理是默认首页：左边选、右边处理，答完一件接着下一件，各处数字一致', async ({ page }) => {
  test.setTimeout(90000);
  const { h, admin, password } = await fixture(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // The sidebar, the tab and the rows say the same number.
  const waiting = async count => {
    await expect(rows(page)).toHaveCount(count); await expect(page.getByTestId('inbox-tab-all').locator('.project-subtab-count')).toHaveText(String(count));
    await expect(page.locator('#console-sidebar [data-console-nav="inbox"]')).toHaveAccessibleName(`待处理，${count} 项`);
  };
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, h, password);
    await expect(page).toHaveURL(/#\/inbox$/); await expect(page).toHaveTitle('待处理 · launchpad 管理');
    await waiting(3);
    await expect(page.locator('#console-sidebar [data-console-nav="inbox"]')).toHaveAttribute('aria-current', 'page');

    // The most urgent thing is open at once, with its whole question; nothing has to be unfolded.
    await expect(rows(page).first()).toHaveAttribute('aria-current', 'true');
    await expect(detail(page)).toContainText('缓存层换成哪一种？');

    // By keyboard through the list; the address names what is open, so it can be sent to somebody.
    await rows(page).first().focus(); await page.keyboard.press('ArrowDown');
    await expect(rows(page).nth(1)).toBeFocused(); await expect(detail(page)).toContainText('按租户还是按全局限流？');
    await expect(page).toHaveURL(/#\/inbox\?item=/); await page.reload();
    await expect(rows(page).nth(1)).toHaveAttribute('aria-current', 'true'); await expect(detail(page)).toContainText('按租户还是按全局限流？');

    // An answer continues the task, and the next thing takes its place.
    await detail(page).getByRole('button', { name: '回复并继续执行', exact: true }).click();
    await expect.poll(async () => (await h.store.pg.sql`SELECT status FROM tasks WHERE id='ask-limit'`)[0].status).toBe('queued');
    await waiting(2); await expect(rows(page).nth(1)).toHaveAttribute('aria-current', 'true');
    await expect(detail(page)).toContainText('同步失败的任务'); await expect(detail(page).getByRole('button', { name: '查看任务', exact: true })).toBeVisible();

    // Per kind and per project. The choice of projects carries each project's number, and that is what the project itself says.
    await page.getByTestId('inbox-tab-stopped').click(); await expect(rows(page)).toHaveCount(1);
    await page.getByTestId('inbox-tab-all').click();
    const project = page.getByTestId('inbox-project-filter');
    await expect(project.locator('option')).toHaveText(['全部项目', 'fixture/project-101 (1)', 'fixture/project-202 (1)']);
    await project.selectOption('101'); await expect(rows(page)).toHaveCount(1); await expect(page.getByTestId('inbox-tab-all')).toContainText('1');
    await detail(page).getByRole('link', { name: 'fixture/project-101', exact: true }).click();
    await expect(page).toHaveURL(/#\/projects\/101\/tasks$/); await expect(page.locator('[data-tab-count=""]')).toHaveText('1');

    // What nobody has to handle is under 任务, for all projects too.
    await page.goto(h.admin + '/#/tasks'); await expect(page.locator('.work-row')).toHaveCount(2);
    await expect(page.locator('.work-row[data-task-id="running"]')).toContainText('project-101'); await expect(page.locator('.work-page')).not.toContainText('等我处理');

    // A request to start a repository is decided in 待处理, so its row in 任务 opens it there.
    await h.store.pg.sql`INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,installed,synced_at) SELECT id,'303','fixture/asked','10',true,now() FROM accounts LIMIT 1`;
    await h.store.pg.sql`INSERT INTO onboarding_requests(id,repository_id,requested_by,requested_at,state,updated_at) SELECT 'r-1','303',id,now(),'pending',now() FROM users LIMIT 1`;
    await page.goto(h.admin + '/#/tasks?tab=all'); await page.locator('.work-row[data-object-type=request] .work-status').click();
    await expect(page).toHaveURL(/#\/inbox\?item=request%3Ar-1$/); await expect(detail(page)).toContainText('fixture/asked');
    await expect(detail(page).getByRole('button', { name: '同意…', exact: true })).toBeVisible();

    // Old addresses lead here.
    for (const old of ['#/workbench', '#/inbox/all', '#/more', '#/efficiency?window=30d']) { await page.goto(h.admin + '/' + old); await expect(page, old).toHaveURL(h.admin + '/#/inbox'); }
    for (const [width, height] of [[1920, 1080], [1440, 900], [1100, 800], [1024, 768], [768, 900], [390, 844], [320, 568]]) {
      await page.setViewportSize({ width, height }); expect(await fits(page), `${width}px`).toBe(true);
    }

    // Somebody who may only read one project sees its things and its number, without the reply.
    await page.setViewportSize({ width: 1440, height: 900 });
    const readerPassword = testPassword(), reader = (await admin('/api/users', 'POST', { username: 'reader', password: readerPassword, repository_ids: ['101'] })).value.user;
    const principal = (await h.store.pg.sql`SELECT id FROM principals WHERE user_id=${reader.id}`)[0];
    await seed(h.store, "UPDATE scoped_grants SET role='viewer',policy='explicit',capabilities=? WHERE principal_id=?", JSON.stringify(['tasks.read']), principal.id);
    await page.locator('#logout').click(); await expect(page.locator('#access')).toBeVisible();
    await signIn(page, h, readerPassword, { username: 'reader' });
    await waiting(1); await expect(detail(page)).toContainText('缓存层换成哪一种？');
    await expect(detail(page).locator('.wb-reply-form')).toHaveCount(0); await expect(page.getByTestId('inbox-project-filter')).toBeHidden();
    await page.locator('[data-console-nav=tasks]').click(); await expect(page.getByTestId('project-tasks')).toBeVisible();
    await expect(page.getByTestId('work-new-task')).toBeHidden();
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test('手机上先看列表，点开是单独一屏，后退回到原来的位置', async ({ page }) => {
  const { h, password } = await fixture(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page, h, password);
    await expect(rows(page)).toHaveCount(3); await expect(detail(page)).toBeHidden();
    await expect(page.locator('#console-mobile-nav a')).toHaveText(['待处理', '项目', '任务', '助手']);
    await rows(page).nth(1).click();
    await expect(detail(page)).toContainText('按租户还是按全局限流？'); await expect(rows(page).first()).toBeHidden();
    await expect(detail(page).getByRole('heading', { level: 2 })).toBeFocused();
    await page.goBack(); await expect(page).toHaveURL(/#\/inbox$/); await expect(rows(page)).toHaveCount(3); await expect(detail(page)).toBeHidden();
    await expect(rows(page).nth(1)).toBeFocused();
    await rows(page).nth(1).click(); await detail(page).getByRole('link', { name: '← 返回待处理', exact: true }).click();
    await expect(rows(page).first()).toBeVisible();

    // A reply leads back to the list, which no longer has it.
    await rows(page).nth(1).click(); await detail(page).getByRole('button', { name: '回复并继续执行', exact: true }).click();
    await expect(rows(page)).toHaveCount(2); await expect(detail(page)).toBeHidden(); await expect(page).toHaveURL(/#\/inbox$/);
    // A link to something that is gone says so and still leads somewhere.
    await page.goto(h.admin + '/#/inbox?item=task%3Arunning');
    await expect(detail(page)).toContainText('这件事不在列表里了'); await expect(detail(page).getByRole('link', { name: '打开它', exact: true })).toHaveAttribute('href', '#/tasks/running');
    expect(await fits(page)).toBe(true); expect(errors).toEqual([]);
  } finally { await h.stop(); }
});
