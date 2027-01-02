import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { seed } from '../../fixtures/store.mjs';

async function checkDesktopWidths(page) {
  for (const width of [1024, 768, 1440]) {
    await page.setViewportSize({ width, height: 960 });
    await expect(page.locator('.ai-page')).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
      { message: 'overflows at ' + width + 'px' }).toBeLessThanOrEqual(0);
  }
}

test('AI 团队 shows who works on what, edits skills in place and leads to the configuration; the views that became 任务 redirect there', async ({ page }) => {
  test.setTimeout(60000);
  const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    const { admin, password } = await setup(h);
    await repository(admin, (await account(admin)).id, '101');
    const actor = (await admin('/api/users')).value.users.find(u => u.username === 'administrator');
    const stamp = new Date(Date.now() - 720000).toISOString();
    for (const [id, status, summary, result] of [
      ['choice', 'needs_help', '确认导入失败时的重试策略'],
      ['scope', 'needs_replan', '确认批量导出的数据范围'],
      ['work', 'implementing', '为项目列表添加按名称搜索'],
      ['queue', 'queued', '整理新成员的项目接入文档'],
      ['blocked', 'waiting_permission', '同步仓库的只读访问权限'],
      ['done', 'completed', '修复项目切换后筛选条件丢失的问题', '已保留筛选条件，回归测试通过。'],
      ['issue', 'failed', '更新项目依赖并执行集成测试', '集成测试未通过，已保留失败日志。'],
      ['report', 'succeeded', '汇总本周合并记录', '已生成项目周报。'],
      ['replaced', 'superseded', '检查已被新版本接替的导入任务'],
    ]) {
      await seed(h.store, 'INSERT INTO tasks(id,repository_id,kind,status,summary,created_at,updated_at,result) VALUES(?,?,?,?,?,?,?,?)',
        id, '101', 'development.issue', status, summary, stamp, stamp, result ? JSON.stringify({ summary: result }) : null);
    }
    for (const id of ['choice', 'scope']) await seed(h.store, `INSERT INTO task_origins(task_id,source_kind,project_id,principal_id,owner_key,config_revision,created_at)
      VALUES(?,'operator','101',?,'user',0,?)`, id, actor.id, stamp);
    for (const [task, role] of [['work', 'dev'], ['done', 'dev'], ['issue', 'dev'], ['report', 'manager']]) {
      await seed(h.store, `INSERT INTO task_runs(id,task_id,kind,role,harness,attempt,revision,started_at,status,context_snapshot,config_snapshot)
        VALUES(?,?,'role',?,'pi',1,1,?,?,'{}','{}')`, 'run-' + task, task, role, stamp, task === 'work' ? 'running' : task === 'issue' ? 'failed' : 'succeeded');
    }
    await page.setViewportSize({ width: 1440, height: 960 });
    // 我的决定: the same list with the filter 我发起的.
    await page.goto(h.admin + '/#/projects/101/ai/decisions');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page).toHaveURL(/#\/projects\/101\/tasks\?mine=1$/);
    await expect(page.locator('.work-chip')).toHaveText(['我发起的×']);
    await expect(page.locator('.work-row')).toHaveCount(2);
    // 正在处理 with its search, and 历史记录 with its filters.
    await page.goto(h.admin + '/#/projects/101/ai/running?group=all&q=' + encodeURIComponent('接入文档'));
    await expect(page).toHaveURL(h.admin + '/#/projects/101/tasks/running?q=' + encodeURIComponent('接入文档'));
    await expect(page.locator('.work-row')).toHaveCount(1);
    await expect(page.locator('.work-row')).toContainText('整理新成员的项目接入文档');
    await page.goto(h.admin + '/#/projects/101/ai/history?role=dev&days=all');
    const runs = page.locator('.work-rows [data-task-id]');
    await expect(runs).toHaveCount(2);
    await expect(page.getByLabel('角色', { exact: true })).toHaveValue('dev');
    await expect(page.getByLabel('创建时间', { exact: true })).toHaveValue('all');
    await page.getByLabel('结果', { exact: true }).selectOption('completed');
    await expect(runs).toHaveCount(1);
    await expect(runs).toContainText('修复项目切换后');
    await runs.locator('[data-attention-task]').first().click();
    await expect(page.locator('#task-title')).toContainText('切换后');
    await page.goBack();
    await expect(runs).toHaveCount(1);
    await expect(page.getByLabel('结果', { exact: true })).toHaveValue('completed');
    await page.getByLabel('角色', { exact: true }).selectOption('');
    await page.getByLabel('结果', { exact: true }).selectOption('superseded');
    await expect(runs).toHaveCount(1);
    await expect(runs).toContainText('已被新版本接替');

    await page.locator('#tabs').getByRole('link', { name: 'AI 团队', exact: true }).click();
    const body = page.locator('.ai-page');
    await expect(page.getByTestId('roles-tab-pool')).toHaveAttribute('aria-current', 'page');
    await expect(body.locator('.ai-pool-summary')).toContainText('项目并发名额');
    await expect(body.locator('.workspace-role-status')).toContainText('共启用 6 个项目角色');
    await expect(body.locator('.ai-pane')).toContainText('项目列表');
    await expect(body.locator('.ai-properties')).toContainText('并发容量');
    // Bound skills are visible directly in Role Pool detail pane and editable inline without leaving the page.
    const skillsSection = body.getByTestId('ai-role-skills-section');
    await expect(skillsSection).toBeVisible();
    await expect(skillsSection.getByTestId('ai-role-skill-chips')).toContainText('test-driven-development');
    await checkDesktopWidths(page, 'roles');
    await skillsSection.getByTestId('ai-role-edit-skills').click();
    const inlineEditor = body.getByTestId('ai-role-skill-editor');
    await expect(inlineEditor).toBeVisible();
    await inlineEditor.locator('input[data-skill-id="builtin:roadmap-decomposition"]').check();
    await inlineEditor.getByTestId('ai-role-save-skills').click();
    await expect(body.getByTestId('ai-role-skill-editor')).toHaveCount(0);
    await expect(body.getByTestId('ai-role-skills-notice')).toContainText('已保存');
    await expect(body.getByTestId('ai-role-skill-chips')).toContainText('roadmap-decomposition');
    await body.locator('[data-role="manager"]').click();
    await expect(page).toHaveURL(/ai\/roles\?role=manager$/);
    await expect(body.locator('.ai-pane')).toContainText('汇总本周合并记录');
    await expect(body.getByTestId('ai-role-skill-chips')).toContainText('project-cognition');
    await page.reload();
    await expect(body.locator('[data-role=manager]')).toHaveAttribute('aria-pressed', 'true');
    await body.locator('[data-role="dev"]').click();
    await expect(body.getByTestId('ai-role-skill-chips')).toContainText('roadmap-decomposition');
    await body.locator('.ai-tabs').getByText('执行中 1').click();
    await expect(page).toHaveURL(/ai\/roles\?group=running$/);
    await expect(body.locator('[data-role=dev]')).toHaveAttribute('aria-pressed', 'true');
    await page.reload();
    await expect(body.locator('[data-role=dev]')).toHaveAttribute('aria-pressed', 'true');
    await body.getByText('有排队 1').click();
    await expect(body.locator('[data-role=manager]')).toHaveAttribute('aria-pressed', 'true');
    await expect(body.locator('.ai-choice')).toHaveCount(1);
    // 全部记录 of a role: its runs of all time.
    await body.getByRole('link', { name: '全部记录', exact: true }).click();
    await expect(page.getByLabel('角色', { exact: true })).toHaveValue('manager');
    await expect(runs).toHaveCount(1);

    // The other tabs of AI 团队 are the configuration of the same roles.
    await page.goto(h.admin + '/#/projects/101/ai/roles');
    await page.getByTestId('roles-tab-library').click();
    await expect(page).toHaveURL(/#\/projects\/101\/roles\?tab=library$/);
    await page.getByTestId('roles-tab-team').click();
    await expect(page).toHaveURL(/#\/projects\/101\/roles$/);
    await page.getByTestId('roles-tab-pool').click();
    await body.getByTestId('ai-pool-add-bot').click();
    await expect(page.locator('input[name=new_role]')).toBeVisible();
    await expect(page.locator('#console-sidebar [aria-current=page]')).toHaveText('AI 团队');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByLabel('当前页面', { exact: true }).selectOption('#/projects/101/ai/roles');
    await expect(page).toHaveURL(/#\/projects\/101\/ai\/roles$/);
    await expect(page.getByLabel('当前页面', { exact: true })).toHaveValue('#/projects/101/ai/roles');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test('a read-only project grant exposes the pool without role or release controls', async ({ page }) => {
  const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
  try {
    const { admin } = await setup(h);
    await repository(admin, (await account(admin)).id, '101');
    const password = testPassword();
    const viewer = (await admin('/api/users', 'POST', { username: 'ai-viewer', password })).value.user;
    const grant = await admin('/api/identity/grants', 'POST', {
      principal_id: viewer.id, tenant_id: 'github.com:10', project_id: '101', capabilities: ['tasks.read', 'knowledge.read'],
    });
    expect(grant.status).toBe(201);
    await page.goto(h.admin + '/#/projects/101/ai/roles');
    await page.getByLabel('用户名', { exact: true }).fill('ai-viewer');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('.ai-pool')).toContainText('Manager');
    await expect(page.getByTestId('ai-role-skills-section')).toBeVisible();
    await expect(page.getByTestId('ai-role-skill-chips')).toContainText('roadmap-decomposition');
    // Mutating controls stay hidden without roles.edit, while read-only browsing links remain reachable.
    await expect(page.getByTestId('ai-role-edit-skills')).toHaveCount(0);
    await expect(page.getByRole('link', { name: '新增角色', exact: true })).toHaveCount(0);
    await expect(page.getByRole('link', { name: '配置角色', exact: true })).toHaveCount(0);
    await expect(page.locator('.ai-page a[href="#/projects/101/roles?new=1"]')).toHaveCount(0);
    await expect(page.locator('#tabs [data-console-nav=release]')).toHaveCount(0);
    await page.getByTestId('roles-tab-team').click();
    await expect(page).toHaveURL(/#\/projects\/101\/roles$/);
    await expect(page.locator('[data-role-version]').first()).toBeVisible();
    await expect(page.locator('input[name=new_role], .role-save')).toHaveCount(0);
    await page.getByTestId('roles-tab-pool').click();
    await expect(page).toHaveURL(/#\/projects\/101\/ai\/roles$/);
    await page.locator('#tabs').getByRole('link', { name: '自动化', exact: true }).click();
    await expect(page).toHaveURL(/#\/projects\/101\/automation$/);
    await expect(page.getByTestId('automation-permission-banner')).toBeVisible();
    await page.locator('#tabs').getByRole('link', { name: 'AI 团队', exact: true }).click();
    await page.getByTestId('roles-tab-library').click();
    await expect(page).toHaveURL(/#\/projects\/101\/roles\?tab=library$/);
    await expect(page.getByLabel('搜索技能库')).toBeEditable();
    await page.goto(h.admin + '/#/projects/101/roles?new=1');
    await expect(page.locator('[data-role-version]').first()).toBeVisible();
    await expect(page.locator('input[name=new_role], .role-save')).toHaveCount(0);
    await page.getByTestId('roles-tab-team').click();
    for (const role of ['manager', 'dev']) {
      await page.getByTestId('role-list-' + role).click();
      await expect(page).toHaveURL(new RegExp('/roles/' + role + '$'));
      await expect(page.getByTestId('role-list-link')).toBeVisible();
      await expect(page.locator('.role-editor-fields input:enabled, .role-editor-fields textarea:enabled, .role-save')).toHaveCount(0);
      await page.getByTestId('role-list-link').click();
    }
  } finally { await h.stop(); }
});

test('inline skill save in Role Pool preserves customized role settings (disabled state, name, duty, model, budget)', async ({ page }) => {
  test.setTimeout(60000);
  const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    const { admin, password } = await setup(h);
    await repository(admin, (await account(admin)).id, '101');
    const createdModel = await admin('/api/models', 'POST', {
      repository_id: '101',
      model_name: 'custom-ux-model',
      api_url: 'https://model.invalid/v1',
      api_key: testPassword(),
    });
    expect(createdModel.status).toBe(201);
    const modelId = createdModel.value.model.id;

    const before = (await admin('/api/repositories/101/roles')).value;
    const uxRole = before.configuration.roles.find(r => r.role_id === 'ux');
    const customized = await admin('/api/repositories/101/roles', 'PUT', {
      expected_revision: before.configuration.revision,
      controller: { role: 'manager' },
      roles: [{
        role_id: 'ux',
        enabled: false,
        name: '体验审计专员',
        responsibility: '只在需要时人工开启的定制体验审计。',
        persona_prompt: uxRole.persona_prompt + '\nCustom UX note.',
        model_profile_ref: { model_id: modelId },
        skill_refs: uxRole.skill_refs.map(ref => ({ skill_id: ref.skill_id, version: ref.version })),
        harness_ref: { id: uxRole.harness_ref.id },
        permissions: uxRole.permissions,
        budget_policy_ref: { id: 'bounded', max_turns: 18, max_output_tokens: 4096 },
      }],
    });
    expect(customized.status).toBe(200);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(h.admin + '/#/projects/101/ai/roles?role=ux');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('.ai-pane')).toContainText('体验审计专员');
    await expect(page.locator('.ai-pane')).toContainText('已停用');

    await page.getByTestId('ai-role-edit-skills').click();
    const editor = page.getByTestId('ai-role-skill-editor');
    await expect(editor).toBeVisible();
    await editor.locator('input[data-skill-id="builtin:roadmap-decomposition"]').check();
    await editor.getByTestId('ai-role-save-skills').click();
    await expect(page.getByTestId('ai-role-skill-editor')).toHaveCount(0);
    await expect(page.getByTestId('ai-role-skills-notice')).toContainText('已保存');
    await expect(page.getByTestId('ai-role-skill-chips')).toContainText('roadmap-decomposition');

    const after = (await admin('/api/repositories/101/roles')).value.configuration.roles.find(r => r.role_id === 'ux');
    expect(after.enabled).toBe(false);
    expect(after.name).toBe('体验审计专员');
    expect(after.responsibility).toBe('只在需要时人工开启的定制体验审计。');
    expect(after.persona_prompt).toContain('Custom UX note.');
    expect(after.model_profile_ref?.model_id).toBe(modelId);
    expect(after.budget_policy_ref.id).toBe('bounded');
    expect(after.budget_policy_ref.max_turns).toBe(18);
    expect(after.skill_refs.some(ref => ref.skill_id === 'builtin:roadmap-decomposition')).toBe(true);
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});
