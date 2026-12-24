import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { seed } from '../../fixtures/store.mjs';
import {
  CARETAKING_DIMENSIONS,
  CARETAKING_RUN_SCHEMA,
  commitCaretakingRunSucceeded,
  createCaretakingGoal,
  ensureRunForTask,
  saveCaretakingSettings,
} from '../../../dist/caretaking/index.js';
import { copyGet } from '../../fixtures/identity-copies.mjs';
import { expectChosen, segments } from '../helpers/segments.mjs';

async function seedOverviewFixture(store, repoId) {
  const { goal: milestone } = await createCaretakingGoal(store, repoId, 'user:1', {
    kind: 'milestone',
    title: '完成公开看板与仓库概览一期落地',
    description: '建设默认仓库概览首页、六维健康雷达与统一目标追踪。',
    criteria: ['实现六维原生 SVG 健康雷达', '支持预填管理助手创建 Issue'],
    target_date: '2026-12-31',
    pinned_links: [{ object_type: 'issue', object_ref: '1541', relation_note: '主追踪 Issue' }],
  });
  await seed(store,
    `UPDATE project_caretaking_goal_links SET object_state='open',object_title='公开看板主追踪' WHERE goal_id=? AND object_ref='1541'`,
    milestone.id,
  );

  const seedRun = async (taskId, evaluatedAt, overallScore, docsScore) => {
    await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,created_at,updated_at)
       VALUES(?,?,'task.request','succeeded','仓库概览评估','{}',1,?,?)`,
      taskId,
      repoId,
      evaluatedAt,
      evaluatedAt,
    );
    const run = await ensureRunForTask(store, repoId, taskId, {
      triggerSource: 'schedule',
      status: 'running',
      baseBranch: 'main',
      headSha: 'a'.repeat(40),
    });
    const dimensions = CARETAKING_DIMENSIONS.map(d => {
      if (d.key === 'ci_delivery') {
        return {
          key: d.key,
          name: d.name,
          score: null,
          level: null,
          target_score: 80,
          previous_score: null,
          delta: null,
          delta_reason: null,
          summary: '近 30 天缺少 GitHub Actions 运行记录，当前无法评分。',
          evidence: [],
        };
      }
      const s = d.key === 'docs' ? docsScore : 80;
      return {
        key: d.key,
        name: d.name,
        score: s,
        level: s >= 85 ? 5 : 4,
        target_score: 80,
        previous_score: null,
        delta: d.key === 'docs' ? 4 : 0,
        delta_reason: d.key === 'docs' ? '同步更新了功能与设计文档' : '保持稳定',
        summary: `${d.name} 表现稳健。`,
        evidence: [{ kind: 'file', ref: 'README.md:1-20', note: '已核对文档入口' }],
      };
    });
    return commitCaretakingRunSucceeded(store, repoId, run.id, {
      schema: CARETAKING_RUN_SCHEMA,
      run_id: run.id,
      repository_id: repoId,
      repository_full_name: `fixture/project-${repoId}`,
      task_id: taskId,
      trigger_source: 'schedule',
      base_branch: 'main',
      head_sha: 'a'.repeat(40),
      previous_run_id: null,
      evaluated_at: evaluatedAt,
      overall_score: overallScore,
      overall_summary: '整体工程健康度稳健，CI 信号暂缺（显示为未知），测试热点与文档示例存在两项可改进建议。',
      objective_signals: {
        commits_since_last: 12,
        hotspots_30d: [{ path: 'src/tasks/request.ts', commits: 10, lines: 2400 }],
        ci_30d: null,
        open_issues: 9,
        open_prs: 3,
        stale_issues_30d: 1,
      },
      dimensions,
      findings: [
        {
          id: `fd_test_${taskId}`,
          fingerprint: 'testing:hotspot-low-coverage:src/tasks/request.ts',
          primary_ref: 'src/tasks/request.ts',
          dimension: 'testing',
          severity: 'high',
          title: '热点调度文件缺少边界单测',
          detail: '近 30 天改动频繁，异常回退分支缺少隔离单元测试。',
          suggestion: '针对续接轮次补充隔离边界单测。',
          evidence: [{ kind: 'git_metric', ref: 'src/tasks/request.ts', note: '30 天改动 10 次' }],
          escalated: false,
        },
        {
          id: `fd_docs_${taskId}`,
          fingerprint: 'docs:stale-example:docs/README.md',
          primary_ref: 'docs/README.md',
          dimension: 'docs',
          severity: 'medium',
          title: '文档索引缺少仓库概览入口说明',
          detail: 'docs/README.md 尚未补充仓库概览与看护页面的导航链接。',
          suggestion: '在功能与设计索引中补充仓库概览章节。',
          evidence: [{ kind: 'file', ref: 'docs/README.md:1-30', note: '未列仓库概览入口' }],
          escalated: false,
        },
      ],
      goal_assessments: [
        {
          goal_id: milestone.id,
          progress_pct: 70,
          health_state: 'on_track',
          summary: '后端引擎与 API 已落地，待完成控制台概览页收口。',
          completed_items: ['存储分层与引擎（PR #1567）'],
          remaining_gaps: ['待补齐默认概览视图与文档'],
          detected_links: [{ object_type: 'issue', object_number: 1541, state: 'open', relation: '主追踪 Issue' }],
        },
      ],
    });
  };

  await seedRun('t_care_1', '2026-12-03T02:00:00.000Z', 78, 80);
  await seedRun('t_care_2', '2026-12-04T02:00:00.000Z', 81, 84);
  return { milestone };
}

async function loginPage(page, h, username, password, hash = '#/projects/101/overview/health') {
  await page.goto(h.admin + '/' + hash);
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}

test('repository overview renders 6-dim SVG radar with unknown axis, supports goal/finding actions, #1123 prefill without auto-send, 5s status-only polling, schedule template, and viewer boundaries', async ({ page }) => {
  test.setTimeout(90000);
  const manager = { call: async (_m, path) => ({ repository_id: path.split('/')[3], generation: 1, state: 'ready', desired: 'ready', revision: 1, computer: {} }) };
  const h = await harness(undefined, manager);
  const errors = [];
  const cspViolations = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => { if (msg.type() === 'error' && /Content Security Policy/i.test(msg.text())) cspViolations.push(msg.text()); });

  try {
    const { admin, password } = await setup(h);
    const acc = await account(admin);
    await repository(admin, acc.id, '101');
    await repository(admin, acc.id, '102');
    const { milestone } = await seedOverviewFixture(h.store, '101');

    // Seed one pre-existing general management conversation in project:101 to verify that
    // clicking "与助手聊一聊" defaults to a dedicated new conversation rather than reusing an unrelated one.
    const existingGeneralConvId = (await admin('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;

    // Read-only viewer (`tasks.read` only)
    const viewerPw = testPassword();
    const viewerUser = (await admin('/api/users', 'POST', { username: 'ov-ro-viewer', password: viewerPw, repository_ids: ['101'] })).value.user;
    const viewerPrincipal = copyGet(h.store, 'SELECT id FROM principals WHERE user_id=?', viewerUser.id);
    await seed(h.store, "UPDATE scoped_grants SET role='viewer',policy='explicit',capabilities=? WHERE principal_id=?", JSON.stringify(['tasks.read']), viewerPrincipal.id);

    await page.setViewportSize({ width: 1440, height: 920 });
    await loginPage(page, h, 'administrator', password);

    // 1. Project Checkup tab (formerly Health & Roadmap) renders SVG radar + unknown ci_delivery dimension + trend
    await expect(page.locator('[data-workbench-view="health"]')).toHaveAttribute('aria-current', 'page');
    const overviewRoot = page.getByTestId('project-caretaking-overview');
    await expect(overviewRoot).toBeVisible();
    await expect(page.getByTestId('caretaking-overall-score')).toHaveText('81 分');
    const radar = page.getByTestId('caretaking-health-radar');
    await expect(radar).toBeVisible();
    await expect(radar.locator('[data-radar-dimension="ci_delivery"][data-radar-unknown="1"]')).toHaveCount(1);
    await expect(overviewRoot.locator('[data-dimension-card="ci_delivery"]')).toContainText('未知');
    await expect(page.getByTestId('caretaking-health-trend')).toBeVisible();
    // Strict CSP: zero inline style attributes anywhere in .workspace-overview
    expect(await page.locator('.workspace-overview').evaluate(el => el.querySelectorAll('[style]').length)).toBe(0);

    // 2. Interactive dimension filtering filters findings list cleanly
    const findingsCard = page.getByTestId('caretaking-findings-card');
    await expect(findingsCard.locator('[data-finding-fingerprint]')).toHaveCount(2);
    await overviewRoot.locator('[data-dimension-card="testing"]').click();
    await expect(findingsCard.locator('[data-finding-fingerprint]')).toHaveCount(1);
    await expect(findingsCard).toContainText('热点调度文件缺少边界单测');
    await expect(page.getByTestId('caretaking-selected-dimension-detail')).toBeVisible();
    await page.getByTestId('caretaking-clear-dim-filter').click();
    await expect(findingsCard.locator('[data-finding-fingerprint]')).toHaveCount(2);

    // 2b. Finding "与助手聊一聊": defaults to creating a dedicated NEW conversation per finding (never clobbering
    // the pre-existing general conversation), prefills multi-angle discussion prompt, NEVER triggers POST /overview/goals
    // or auto-sends a message (#1123), and resumes the same conversation when previously discussed.
    await expect(findingsCard.locator('[data-action="finding-create-issue"]')).toHaveCount(0);
    await expect(findingsCard.locator('[data-action="finding-chat-assistant"]')).toHaveCount(2);
    const testingFindingBefore = findingsCard.locator('[data-finding-fingerprint="testing:hotspot-low-coverage:src/tasks/request.ts"]');
    await expect(testingFindingBefore.locator('[data-action="finding-chat-assistant"]')).toHaveText('与助手聊一聊');

    let autoAdoptGoalCount = 0;
    let autoSentDiscussionCount = 0;
    const trackFindingChat = req => {
      const path = new URL(req.url()).pathname;
      if (req.method() === 'POST' && path === '/api/repositories/101/overview/goals') {
        autoAdoptGoalCount++;
      }
      if (req.method() === 'POST' && /\/api\/management\/conversations\/[^/]+\/messages/.test(path)) {
        autoSentDiscussionCount++;
      }
    };
    page.on('request', trackFindingChat);
    await testingFindingBefore.locator('[data-action="finding-chat-assistant"]').click();
    await expect(page).toHaveURL(/#\/projects\/101\/management$/);
    const findingComposer = page.locator('#management-chat textarea');
    await expect(findingComposer).toBeVisible({ timeout: 15000 });
    const activeConvBtn = page.locator('.management-conversation[aria-current="true"]');
    await expect(activeConvBtn).toBeVisible();
    const testingConvId = await activeConvBtn.getAttribute('data-conversation-id');
    expect(testingConvId).toBeTruthy();
    expect(testingConvId).not.toBe(existingGeneralConvId);
    await expect(activeConvBtn).toContainText('热点调度文件缺少边界单测');
    await expect(page.locator('.management-conversation')).toHaveCount(2);
    await expect(findingComposer).toHaveValue(/热点调度文件缺少边界单测/);
    await expect(findingComposer).toHaveValue(/testing:hotspot-low-coverage:src\/tasks\/request\.ts/);
    await expect(findingComposer).toHaveValue(/src\/tasks\/request\.ts/);
    await expect(findingComposer).toHaveValue(/测试完备度/);
    await expect(findingComposer).toHaveValue(/暂未采纳为内部目标/);
    await expect(findingComposer).toHaveValue(/不要擅自创建 Issue/);
    expect(autoAdoptGoalCount).toBe(0);
    expect(autoSentDiscussionCount).toBe(0);

    // Return to overview and verify the finding remained unadopted (open) and no goal was created
    await page.goto(h.admin + '/#/projects/101/overview/health');
    await expect(findingsCard).toBeVisible();
    await expect(findingsCard.locator('[data-finding-fingerprint="testing:hotspot-low-coverage:src/tasks/request.ts"]')).toHaveCount(1);
    await expect(page.getByTestId('caretaking-goals-card')).not.toContainText('热点调度文件缺少边界单测');

    // Clicking "与助手聊一聊" on a DIFFERENT finding opens another brand-new dedicated conversation
    const docsFindingBefore = findingsCard.locator('[data-finding-fingerprint="docs:stale-example:docs/README.md"]');
    await docsFindingBefore.locator('[data-action="finding-chat-assistant"]').click();
    await expect(page).toHaveURL(/#\/projects\/101\/management$/);
    await expect(activeConvBtn).toContainText('文档索引缺少仓库概览入口说明');
    const docsConvId = await activeConvBtn.getAttribute('data-conversation-id');
    expect(docsConvId).toBeTruthy();
    expect(docsConvId).not.toBe(testingConvId);
    expect(docsConvId).not.toBe(existingGeneralConvId);
    await expect(page.locator('.management-conversation')).toHaveCount(3);
    await expect(findingComposer).toHaveValue(/文档索引缺少仓库概览入口说明/);
    await expect(findingComposer).toHaveValue(/docs:stale-example:docs\/README\.md/);

    // Seed a completed previous discussion turn in testingConvId to verify resume behavior; the page is reloaded below.
    const adminPrincipal = copyGet(h.store, "SELECT p.id,p.authorization_revision FROM principals p JOIN users u ON u.id=p.user_id WHERE u.username='administrator'");
    const chattedAt = '2026-12-06T08:00:00.000Z';
    await seed(h.store,
      'INSERT INTO management_messages(id,conversation_id,source_message,input,state,authorization_revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
      'msg-finding-chat-1',
      testingConvId,
      'src-finding-chat-1',
      JSON.stringify({ content: '之前针对热点调度文件单测发起的讨论' }),
      'completed',
      adminPrincipal.authorization_revision,
      chattedAt,
      chattedAt,
    );
    await seed(h.store,
      'INSERT INTO management_events(message_id,type,data,created_at) VALUES(?,?,?,?)',
      'msg-finding-chat-1',
      'reply',
      JSON.stringify({ text: '已核对 src/tasks/request.ts，建议先补续接回退分支单测再决定是否建 Issue。' }),
      chattedAt,
    );
    await seed(h.store,
      'INSERT INTO management_events(message_id,type,data,created_at) VALUES(?,?,?,?)',
      'msg-finding-chat-1',
      'done',
      JSON.stringify({ state: 'completed' }),
      chattedAt,
    );

    // Clicking "与助手聊一聊" on the previously discussed finding resumes THAT session without duplicating or overwriting composer
    await page.goto(h.admin + '/#/projects/101/overview/health');
    await expect(findingsCard).toBeVisible();
    await findingsCard.locator('[data-finding-fingerprint="testing:hotspot-low-coverage:src/tasks/request.ts"] [data-action="finding-chat-assistant"]').click();
    await expect(page).toHaveURL(/#\/projects\/101\/management$/);
    await expect(activeConvBtn).toHaveAttribute('data-conversation-id', testingConvId);
    await expect(page.locator('.management-conversation')).toHaveCount(3);
    const chatFeed = page.getByRole('log', { name: '管理会话记录' });
    await expect(chatFeed).toContainText('之前针对热点调度文件单测发起的讨论');
    await expect(chatFeed).toContainText('已核对 src/tasks/request.ts，建议先补续接回退分支单测再决定是否建 Issue。');
    await expect(findingComposer).toHaveValue('');

    // Clicking an un-messaged finding again reuses its empty session without creating duplicates and keeps the prefilled prompt
    await page.goto(h.admin + '/#/projects/101/overview/health');
    await expect(findingsCard).toBeVisible();
    await findingsCard.locator('[data-finding-fingerprint="docs:stale-example:docs/README.md"] [data-action="finding-chat-assistant"]').click();
    await expect(page).toHaveURL(/#\/projects\/101\/management$/);
    await expect(activeConvBtn).toHaveAttribute('data-conversation-id', docsConvId);
    await expect(page.locator('.management-conversation')).toHaveCount(3);
    await expect(findingComposer).toHaveValue(/文档索引缺少仓库概览入口说明/);
    expect(autoAdoptGoalCount).toBe(0);
    expect(autoSentDiscussionCount).toBe(0);
    page.off('request', trackFindingChat);

    // Return to overview for subsequent adopt/dismiss/goal checks
    await page.goto(h.admin + '/#/projects/101/overview/health');
    await expect(findingsCard).toBeVisible();

    // 3. Finding adopt -> goal appears; finding dismiss -> suppressed; milestone goal detail & link pin/exclude
    const docsFinding = findingsCard.locator('[data-finding-fingerprint="docs:stale-example:docs/README.md"]');
    await docsFinding.locator('[data-action="adopt-finding"]').click();
    const goalsCard = page.getByTestId('caretaking-goals-card');
    await expect(goalsCard).toContainText('文档索引缺少仓库概览入口说明');

    const testingFinding = findingsCard.locator('[data-finding-fingerprint="testing:hotspot-low-coverage:src/tasks/request.ts"]');
    await testingFinding.locator('[data-action="dismiss-finding"]').click();
    await testingFinding.getByRole('button', { name: '确认忽略', exact: true }).click();
    await expect(findingsCard.locator('[data-finding-fingerprint]')).toHaveCount(0);

    // Create a new milestone goal
    await page.getByTestId('caretaking-new-goal-btn').click();
    const newForm = page.getByTestId('caretaking-new-goal-form');
    await newForm.getByLabel('目标标题', { exact: true }).fill('二期跨仓趋势对比');
    await newForm.getByRole('button', { name: '创建目标', exact: true }).click();
    await expect(goalsCard).toContainText('二期跨仓趋势对比');

    // Expand existing milestone goal -> verify open Issue CTA & pin/exclude links
    const milestoneCard = goalsCard.locator(`[data-goal-id="${milestone.id}"]`);
    await expect(milestoneCard.getByTestId(`goal-linked-issue-${milestone.id}`)).toContainText('查看已关联 Issue #1541');
    await milestoneCard.locator('[data-action="goal-detail"]').click();
    const drawer = milestoneCard.locator(`[data-goal-detail="${milestone.id}"]`);
    await expect(drawer).toContainText('实现六维原生 SVG 健康雷达');
    await drawer.getByLabel('关联操作', { exact: true }).selectOption('exclude');
    await drawer.getByLabel('对象类型', { exact: true }).selectOption('pr');
    await drawer.getByLabel('对象编号或链接', { exact: true }).fill('#888');
    await drawer.getByRole('button', { name: '提交关联', exact: true }).click();
    await expect(drawer).toContainText('已排除关联：PR #888');

    // 4. #1123 Prefill management assistant WITHOUT auto-sending!
    let autoSentMessageCount = 0;
    const trackSend = req => {
      if (req.method() === 'POST' && /\/api\/management\/conversations\/[^/]+\/messages/.test(req.url())) {
        autoSentMessageCount++;
      }
    };
    page.on('request', trackSend);
    const adoptedGoalCard = goalsCard.locator('.overview-goal-card', { hasText: '文档索引缺少仓库概览入口说明' });
    const adoptedGoalId = await adoptedGoalCard.getAttribute('data-goal-id');
    await adoptedGoalCard.locator('[data-action="goal-create-issue"]').click();
    await expect(page).toHaveURL(/#\/projects\/101\/management$/);
    const composer = page.locator('#management-chat textarea');
    await expect(composer).toBeVisible({ timeout: 15000 });
    await expect(composer).toHaveValue(new RegExp(adoptedGoalId));
    await expect(composer).toHaveValue(/overview\.goal_link/);
    expect(autoSentMessageCount).toBe(0);
    page.off('request', trackSend);

    // 5. 5-second background polling isolation in summary mode via Playwright clock
    await page.clock.install();
    await page.goto(h.admin + '/#/projects/101/overview/health');
    await expect(page.getByTestId('caretaking-overall-score')).toHaveText('81 分');
    // Wait for the entire initial update() batch (including board/roles/env) to finish and re-enable refresh,
    // guaranteeing the first 5s setTimeout(poll, 5000) is armed before advancing the fake clock.
    const refreshBtn = page.getByRole('button', { name: '刷新总览', exact: true });
    await expect(refreshBtn).toBeEnabled();
    const pollUrls = [];
    const onReq = req => {
      const path = new URL(req.url()).pathname;
      if (path.startsWith('/api/')) pollUrls.push(path);
    };
    page.on('request', onReq);
    // Each poll sets its 5-second timer once its answer arrived, in real time: the clock goes on a second at a time until
    // the next request has gone out, rather than by a fixed step the timer may not have been set within.
    const advanceUntil = done => expect.poll(async () => { if (!done()) await page.clock.runFor(1000); return done(); }, { intervals: [100] }).toBe(true);
    await advanceUntil(() => pollUrls.length >= 1);
    await advanceUntil(() => pollUrls.length >= 2);
    expect(pollUrls.every(p => p === '/api/repositories/101/overview/status')).toBe(true);

    // Bump the settings revision -> next 5s poll detects change and reloads /overview once!
    await saveCaretakingSettings(h.store, '101', 'user:1', { target_scores: { docs: 90 } });
    await advanceUntil(() => pollUrls.includes('/api/repositories/101/overview'));
    page.off('request', onReq);
    await page.clock.resume();

    // 6. Narrow 390px responsive layout check (zero horizontal overflow & zero inline styles, with finding cards visible)
    await findingsCard.locator('[data-finding-filter="all"]').click();
    await expect(findingsCard.locator('[data-action="finding-chat-assistant"]')).toHaveCount(2);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await page.locator('.workspace-overview').evaluate(el => el.querySelectorAll('[style]').length)).toBe(0);

    // 7. Schedules page quick template for overview_caretaking
    await page.setViewportSize({ width: 1440, height: 920 });
    await page.goto(h.admin + '/#/projects/101/schedules');
    await page.getByRole('button', { name:'新建计划', exact:true }).click();
    await expect(page.getByTestId('schedule-templates')).toBeVisible();
    await page.getByRole('button', { name: '使用仓库概览看护模板', exact: true }).click();
    await expectChosen(segments(page, '执行模式'), 'overview_caretaking');
    await expect(page.getByLabel('Cron（分 时 日 月 周）', { exact: true }).or(page.getByLabel('Cron 表达式', { exact: true }))).toHaveValue('0 2 * * *');

    // 7b. Brand-new repository (settings.revision === 0) can save target scores from UI without 400
    await page.goto(h.admin + '/#/projects/102/overview/health');
    await expect(page.getByTestId('caretaking-settings-toggle')).toBeVisible();
    await page.getByTestId('caretaking-settings-toggle').click();
    await page.getByTestId('caretaking-settings-form').getByRole('button', { name: '保存设置', exact: true }).click();
    await expect(page.locator('.overview-status-banner')).toContainText('已保存仓库概览目标分与看护设置');

    // 8. Read-only viewer boundary: can read overview/radar and start read-only discussion with assistant,
    // cannot see any write buttons (evaluate, settings, goals, adopt/snooze/dismiss/reopen, create Issue).
    await page.locator('#logout').click();
    await page.getByLabel('用户名', { exact: true }).fill('ov-ro-viewer');
    await page.getByLabel('密码', { exact: true }).fill(viewerPw);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.goto(h.admin + '/#/projects/101/overview/health');
    await expect(page.getByTestId('project-caretaking-overview')).toBeVisible();
    await expect(page.getByTestId('caretaking-health-radar')).toBeVisible();
    await expect(page.getByTestId('caretaking-evaluate-now')).toHaveCount(0);
    await expect(page.getByTestId('caretaking-settings-toggle')).toHaveCount(0);
    await expect(page.getByTestId('caretaking-new-goal-btn')).toHaveCount(0);
    await expect(page.locator('[data-action="goal-create-issue"]')).toHaveCount(0);

    await page.getByRole('region', { name: '公开看板', exact: true })
      .getByRole('link', { name: '查看看板设置', exact: true }).click();
    await expect(page).toHaveURL(/#\/projects\/101\/integrations\?tab=board$/);
    await expect(page.getByRole('heading', { name: '基础看板配置', exact: true })).toBeVisible();
    await expect(page.getByLabel('看板副标题 / 部署标签', { exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: /^(开启|关闭)公开看板$/ })).toHaveCount(0);
    await page.goBack();

    const viewerFindingsCard = page.getByTestId('caretaking-findings-card');
    await viewerFindingsCard.locator('[data-finding-filter="all"]').click();
    await expect(viewerFindingsCard.locator('[data-action="adopt-finding"]')).toHaveCount(0);
    await expect(viewerFindingsCard.locator('[data-action="snooze-finding"]')).toHaveCount(0);
    await expect(viewerFindingsCard.locator('[data-action="dismiss-finding"]')).toHaveCount(0);
    await expect(viewerFindingsCard.locator('[data-action="reopen-finding"]')).toHaveCount(0);
    await expect(viewerFindingsCard.locator('[data-action="finding-create-issue"]')).toHaveCount(0);
    await expect(viewerFindingsCard.locator('[data-action="finding-chat-assistant"]')).toHaveCount(2);

    // Viewer clicking "与助手聊一聊" on an adopted finding lands on management assistant with goal_id context and zero writes
    let viewerWriteCount = 0;
    const trackViewerChat = req => {
      const path = new URL(req.url()).pathname;
      if (req.method() === 'POST' && (path === '/api/repositories/101/overview/goals' || /\/api\/management\/conversations\/[^/]+\/messages/.test(path))) {
        viewerWriteCount++;
      }
    };
    page.on('request', trackViewerChat);
    await viewerFindingsCard
      .locator('[data-finding-fingerprint="docs:stale-example:docs/README.md"] [data-action="finding-chat-assistant"]')
      .click();
    await expect(page).toHaveURL(/#\/projects\/101\/management$/);
    const viewerComposer = page.locator('#management-chat textarea');
    await expect(viewerComposer).toBeVisible({ timeout: 15000 });
    const viewerConvId = await page.locator('.management-conversation[aria-current="true"]').getAttribute('data-conversation-id');
    expect(viewerConvId).toBeTruthy();
    expect(viewerConvId).not.toBe(docsConvId);
    await expect(viewerComposer).toHaveValue(/文档索引缺少仓库概览入口说明/);
    await expect(viewerComposer).toHaveValue(new RegExp(adoptedGoalId));
    await expect(viewerComposer).toHaveValue(/不要擅自创建 Issue/);
    expect(viewerWriteCount).toBe(0);
    page.off('request', trackViewerChat);

    expect(errors).toEqual([]);
    expect(cspViolations).toEqual([]);
  } finally {
    await h.stop();
  }
});
