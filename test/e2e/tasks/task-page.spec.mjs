import { test, expect } from '@playwright/test';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { seed } from '../../fixtures/store.mjs';
import { taskTab, taskNow } from '../helpers/task-page.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';

// The task page tells in one time line what happened, keeps one box for more instructions at its foot and shows the
// changes and the records in panes of their own; the address keeps the pane.
test('the task page: one time line, one box for instructions, panes kept in the address, three window sizes', async ({ page }) => {
  test.setTimeout(90000);
  const h = await harness(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    const created = '2026-12-19T06:20:00.000Z', now = '2026-12-19T07:00:00.000Z';
    await seed(h.store, `INSERT INTO tasks(id,repository_id,kind,status,summary,phase,attempt,created_at,updated_at)
      VALUES('collab-task','101','development.issue','running','重构任务协作页','model',1,?,?)`, created, now);
    const milestones = {
      start: { at: '2026-12-19T06:30:00.000Z', goal: '重构任务协作页', criteria: ['过程时间线清晰可读'] },
      plan: { at: '2026-12-19T06:35:00.000Z', conclusion: '先搭建协作视图结构，再接入指导与诊断抽屉', changes: ['拆分时间线与指导面板'], acceptance: ['保留既有任务详情能力'] },
    };
    await h.store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,pending,final,created_at,updated_at)
      VALUES('collab-task','101',50,'zh',${JSON.stringify(milestones)},0,1,'2026-12-19T06:30:00.000Z',${now})`;
    const logs = [
      ['collab-command', JSON.stringify({ type: 'command', command: 'npm run check', exit_code: 0, output: 'Runtime JavaScript syntax checks passed', detail: 'raw trace marker' }), '2026-12-19T06:58:00.000Z'],
    ];
    await seed(h.store, 'INSERT INTO task_logs(id,task_id,content,created_at) VALUES ' + logs.map(() => '(?,?,?,?)').join(','),
      ...logs.flatMap(([id, content, at]) => [id, 'collab-task', content, at]));

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(h.admin + '/#/tasks/collab-task');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();

    const view = page.locator('#task-view'), line = page.locator('#role-runs-list');
    await expect(line.locator('.task-entry-title')).toHaveText(['任务已创建', '开始处理', '方案已定', '正在执行']);
    await expect(line).toContainText('先搭建协作视图结构，再接入指导与诊断抽屉');
    await expect(line).toContainText('改动：拆分时间线与指导面板');
    await expect(taskNow(page)).toContainText('当前动作：运行命令：npm run check');
    await expect(page.locator('#task-goal-box')).toContainText('重构任务协作页');

    // One box for more instructions: Enter in it is a new line, the button sends, and the message becomes an entry.
    await expect(view.locator('textarea')).toHaveCount(1);
    const input = page.getByLabel('补充要求', { exact: true }).and(page.locator('textarea'));
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('#task-guidance-status')).toHaveText('请先写下要补充的要求');
    await input.fill('请补一条 390px 的 E2E 断言');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('#task-guidance-status')).toHaveText('已发送');
    await expect(input).toHaveValue('');
    const message = line.locator('.task-entry').filter({ hasText: '你补充了要求' });
    await expect(message).toContainText('请补一条 390px 的 E2E 断言'); await expect(message).toContainText('还没有交给角色');
    await expect.poll(() => copyGet(h.store, "SELECT count(*) n FROM task_history WHERE task_id='collab-task' AND type='live_steering'").n).toBe(1);

    // The panes work with the keyboard, and a reload or a shared link opens the same one.
    await page.locator('#task-tabs').getByRole('button', { name: '改动与验证', exact: true }).focus(); await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/#\/tasks\/collab-task\?tab=changes$/);
    const changes = page.locator('#task-changes');
    await expect(changes.getByRole('heading', { level: 2 })).toHaveText(['验证']);
    await expect(changes).toContainText('npm run check'); await expect(line).toBeHidden();
    await page.reload(); await expect(changes).toContainText('npm run check');
    await taskTab(page, '记录'); await expect(page.locator('#task-side')).toContainText('原始数据'); await expect(changes).toBeHidden();
    await taskTab(page, '过程'); await expect(page).toHaveURL(/#\/tasks\/collab-task$/);

    for (const [width, height] of [[1920, 1080], [1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      for (const name of ['改动与验证', '记录', '过程']) {
        await taskTab(page, name);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width} ${name}`).toBe(true);
      }
      // The box stays in reach at the foot of the window; the facts are beside the time line, on a phone below it.
      await page.evaluate(() => scrollTo(0, 0)); await expect(input).toBeInViewport();
      const [main, aside] = await Promise.all([page.locator('#task-layout').boundingBox(), page.locator('#task-aside').boundingBox()]);
      if (width > 390) expect(aside.x).toBeGreaterThanOrEqual(main.x + main.width); else expect(aside.y).toBeGreaterThanOrEqual(main.y + main.height - 1);
    }
    // The English labels are longer: on a phone each one still fits into its own button.
    await page.evaluate(() => localStorage.setItem('launchpad.locale', 'en')); await page.reload();
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(page.locator('#task-tabs button:visible')).toHaveText(['Time line', 'Changes and checks', 'Records']);
      expect(await page.locator('#task-tabs').evaluate(tabs => [...tabs.querySelectorAll('button:not([hidden])')].filter(button => {
        const text = document.createRange(), box = button.getBoundingClientRect(); text.selectNodeContents(button);
        return [...text.getClientRects()].some(rect => rect.left < box.left || rect.right > box.right || rect.top < box.top || rect.bottom > box.bottom);
      }).map(button => button.textContent)), `${width}`).toEqual([]);
    }
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});
