import { test, expect } from '@playwright/test';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { seed } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';

// #50 S3: the task collaboration page puts the readable process timeline, change scope/verification evidence and an
// always-available steering composer first; raw tool traces and run/retry details sit in a collapsed diagnostics drawer.
test('task collaboration view: timeline, evidence, steering, diagnostics drawer and responsive layout', async ({ page }) => {
  test.setTimeout(90000);
  const h = await harness(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    const now = '2026-12-19T07:00:00.000Z';
    await seed(h.store, `INSERT INTO tasks(id,repository_id,kind,status,summary,phase,attempt,created_at,updated_at)
      VALUES('collab-task','101','development.issue','running','重构任务协作页','model',1,?,?)`, now, now);
    const milestones = {
      start: { at: '2026-12-19T06:30:00.000Z', goal: '重构任务协作页', criteria: ['过程时间线清晰可读'] },
      plan: { at: '2026-12-19T06:35:00.000Z', conclusion: '先搭建协作视图结构，再接入指导与诊断抽屉', changes: ['拆分时间线与指导面板'], acceptance: ['保留既有任务详情能力'] },
    };
    await h.store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,pending,final,created_at,updated_at)
      VALUES('collab-task','101',50,'zh',${JSON.stringify(milestones)},0,1,${now},${now})`;
    const logs = [
      ['collab-steer-1', JSON.stringify({ type: 'steering', phase: 'submitted', instruction: '先补静态单测', actor: 'u-1', source: 'console', detail: '操作者提交运行中指导' }), '2026-12-19T06:50:00.000Z'],
      ['collab-steer-2', JSON.stringify({ type: 'steering', phase: 'absorbed', instruction: '先补静态单测', summary: '调整摘要：先补静态单测再继续', actor: 'role:dev', source: 'executing_role_reply' }), '2026-12-19T06:52:00.000Z'],
      ['collab-command', JSON.stringify({ type: 'command', command: 'npm run check', exit_code: 0, output: 'Runtime JavaScript syntax checks passed', detail: 'raw trace marker' }), '2026-12-19T06:58:00.000Z'],
    ];
    await seed(h.store, 'INSERT INTO task_logs(id,task_id,content,created_at) VALUES ' + logs.map(() => '(?,?,?,?)').join(','),
      ...logs.flatMap(([id, content, at]) => [id, 'collab-task', content, at]));

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(h.admin + '/#/tasks/collab-task');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();

    const view = page.locator('#task-view');
    await expect(page.locator('#task-collab')).toBeVisible();
    await expect(page.getByRole('heading', { name: '协作进展', exact: true })).toBeVisible();

    // Readable process timeline and the change-scope / verification evidence summary.
    const timeline = page.locator('#task-collab-timeline');
    for (const expected of ['开始', '方案', '先搭建协作视图结构，再接入指导与诊断抽屉', '拆分时间线与指导面板']) {
      await expect(timeline).toContainText(expected);
    }
    const evidence = page.locator('#task-delivery-summary');
    await expect(evidence).toBeVisible();
    await expect(evidence).toContainText('交付信任摘要');
    await expect(evidence).toContainText('重构任务协作页');
    await expect(evidence).toContainText('npm run check');

    // Always-available guidance panel; the retired plan-first checkpoint panel is not mounted.
    const guidance = page.locator('#task-guidance');
    await expect(guidance).toBeVisible();
    await expect(page.locator('#task-guidance-list')).toContainText('先补静态单测');
    await expect(page.locator('#task-guidance-list')).toContainText('调整摘要：先补静态单测再继续');
    await expect(page.locator('#task-plan-first')).toHaveCount(0);

    // Raw tool trace, run IDs and retry details are collapsed inside the diagnostics drawer by default.
    const diagnostics = page.locator('#task-diagnostics');
    await expect(diagnostics).not.toHaveAttribute('open', '');
    await expect(page.locator('#timeline')).toBeHidden();
    await expect(diagnostics.locator('#timeline .step')).not.toHaveCount(0);
    await page.locator('#task-diagnostics-summary').click();
    await expect(diagnostics).toHaveAttribute('open', '');
    await expect(page.locator('#timeline')).toBeVisible();
    await expect(page.locator('#timeline')).toContainText('npm run check');
    // Keyboard navigation: the drawer summary toggles with Enter and the composer has an accessible label.
    await page.locator('#task-diagnostics-summary').focus();
    await page.keyboard.press('Enter');
    await expect(diagnostics).not.toHaveAttribute('open', '');
    await page.keyboard.press('Enter');
    await expect(diagnostics).toHaveAttribute('open', '');
    await expect(page.getByLabel('运行中指导内容', { exact: true })).toBeVisible();

    // Send guidance from the collaboration panel: it posts to /api/tasks/:id/steering and shows the submitted entry.
    await page.getByLabel('运行中指导内容', { exact: true }).fill('请补一条 390px 的 E2E 断言');
    await page.getByRole('button', { name: '发送指导', exact: true }).click();
    await expect(page.locator('#task-guidance-status')).toContainText('指导已提交');
    await expect(page.getByLabel('运行中指导内容', { exact: true })).toHaveValue('');
    await expect(page.locator('#task-guidance-list')).toContainText('请补一条 390px 的 E2E 断言');
    await expect.poll(() => copyGet(h.store, "SELECT count(*) n FROM task_history WHERE task_id='collab-task' AND type='live_steering'").n).toBe(1);

    // 1440px and 390px must not overflow horizontally; at 390px the guidance panel stacks below the main column.
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(await view.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      await expect(guidance).toBeVisible();
      await expect(evidence).toBeVisible();
      await expect(timeline).toBeVisible();
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const guidanceBox = await guidance.boundingBox(), mainBox = await page.locator('#task-collab-main').boundingBox();
    expect(guidanceBox.y).toBeGreaterThanOrEqual(mainBox.y + mainBox.height - 1);
    // The open diagnostics drawer also stays within 390px.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await page.locator('#task-diagnostics').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});
