import { seed } from '../../fixtures/store.mjs';
import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { setCurrentOperationForTest } from '../../../dist/agent/workspace.js';

async function seedCollaborationFixture(store) {
  const now = Date.now();
  const iso = msAgo => new Date(now - msAgo).toISOString();
  const seedObj = async (repo, type, num, title, { state = 'open', draft = null, at = iso(60 * 60_000) } = {}) => {
    await seed(store,
      `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,title_at,state_at,draft_at,last_seen)
       VALUES(?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(repository_id,object_type,object_number) DO UPDATE SET title=excluded.title,github_state=excluded.github_state,draft=excluded.draft,last_seen=excluded.last_seen`,
      repo, type, num, title, state, draft, at, at, at, at,
    );
  };

  // Repo 101:
  // 1. Decision card (needs_help) with structured options -> supports inline respond-decision
  await seedObj('101', 'issue', 101, '支持 webhook 签名多密钥平滑轮换', { at: iso(2 * 3600_000) });
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,priority,summary,input,result,object_number,created_at,updated_at)
     VALUES('t-wb-help','101','task.request','needs_help','P0','开发 Issue #101',?,?,101,?,?)`,
    JSON.stringify({ target: { type: 'issue', number: 101 }, intent: 'development' }),
    JSON.stringify({
      human_decision: {
        kind: 'decision',
        question: '密钥轮换期间是否允许新旧两个 Webhook Secret 同时生效 24 小时？',
        context: '单密钥切换会导致在途投递短暂 401；双密钥窗口需多保存一份密封密文。',
        options: [
          { id: 'A', title: '支持 24 小时双密钥平滑过渡', recommended: true, pros: '零中断切换', cons: '需记录过期时间' },
          { id: 'B', title: '立即单密钥硬切换', recommended: false, pros: '实现最简单', cons: '在途请求会重试' },
        ],
        resume_hint: '确认后继续修改验签器并补齐单测。',
      },
    }),
    iso(3 * 3600_000),
    iso(2 * 3600_000),
  );

  // 2. Decision card from Issue review (human_decision_required -> GitHub confirm / assistant discuss)
  await seedObj('101', 'issue', 102, '调整历史日志归档默认保留天数', { at: iso(5 * 3600_000) });
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,priority,summary,result,object_number,created_at,updated_at)
     VALUES('t-wb-rev-dec','101','review.issue','succeeded','P1','检视 Issue #102',?,102,?,?)`,
    JSON.stringify({
      conclusion: 'human_decision_required',
      recommendation: '需要产品确认默认保留周期（30 天 vs 90 天）。',
      human_action: '请确认日志默认保留周期为 30 天还是 90 天',
    }),
    iso(6 * 3600_000),
    iso(5 * 3600_000),
  );

  // 3. Bot PR ready for human review (workflows_touched + CI passed)
  const sha301 = 'a'.repeat(40);
  const sha302 = 'b'.repeat(40);
  await seedObj('101', 'pr', 301, '补齐夜间构建超时保护工作流', { draft: 0, at: iso(70 * 60_000) });
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,created_at,updated_at)
     VALUES('t-wb-botpr','101','development.issue','pr_opened','开发 Issue #88 并交付 PR #301',?,88,?,?)`,
    JSON.stringify({ pr_number: 301, pr_url: 'https://github.com/fixture/project-101/pull/301', diff_files_count: 3, workflows_touched: true }),
    iso(90 * 60_000),
    iso(70 * 60_000),
  );
  await seed(store,
    `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
     VALUES('101',301,'pr-301','999','101','bot/issue-88',?,'t-wb-botpr',0)`,
    sha301,
  );
  await seed(store,
    `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at)
     VALUES('101',?,'ci:unit','unit-tests','completed','success','',?)`,
    sha301, iso(65 * 60_000),
  );

  // 4. Human PR reviewed by AI
  await seedObj('101', 'pr', 302, '优化队列查询索引覆盖', { draft: 0, at: iso(40 * 60_000) });
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,head_sha,created_at,updated_at)
     VALUES('t-wb-humanpr','101','review.pr','succeeded','检视 PR #302',?,302,?,?,?)`,
    JSON.stringify({
      conclusion: 'ready_for_development',
      recommendation: '索引覆盖完整，无阻塞问题。',
      findings: [],
    }),
    sha302, iso(45 * 60_000), iso(40 * 60_000),
  );

  // 5. Running task with live operation + queued task
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,phase,priority,summary,object_number,created_at,updated_at)
     VALUES('t-wb-run','101','development.issue','implementing','implement','P1','修复并发重入锁竞态',105,?,?)`,
    iso(12 * 60_000), iso(20_000),
  );
  await seed(store,
    `INSERT INTO task_runs(id,task_id,kind,role,harness,attempt,revision,started_at,status,context_snapshot,config_snapshot,lease_scope)
     VALUES('run-wb-dev','t-wb-run','role','dev','pi',1,1,?,'running','{}','{}','scope-wb')`,
    iso(10 * 60_000),
  );
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,priority,queue_seq,summary,object_number,created_at,updated_at)
     VALUES('t-wb-queued','101','review.issue','queued','P2',1,'排队检视 Issue #106',106,?,?)`,
    iso(4 * 60_000), iso(4 * 60_000),
  );

  // 6. Ignored dispatch event for recent activity skipped filter
  await seed(store,
    `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,decision,reason,created_at,decided_at)
     VALUES('ev-wb-skip','101','k-wb-skip','issues.opened','github','issue',109,'Issue #109 opened','{}','[]','decided','ignore','已被维护者手动认领，跳过自动开发',?,?)`,
    iso(15 * 60_000), iso(15 * 60_000),
  );

  // 7. System blocker (separate collapsed fold on workbench; group 3 on #/inbox)
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,priority,summary,error_code,created_at,updated_at)
     VALUES('t-wb-blocker','101','review.issue','waiting_configuration','P1','项目模型配置缺失','model_not_configured',?,?)`,
    iso(90 * 60_000), iso(90 * 60_000),
  );

  // Repo 202: one blocker to test cross-project inbox filtering
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,priority,summary,error_code,created_at,updated_at)
     VALUES('t-wb-202-blk','202','review.issue','failed','P0','项目 202 执行失败','model_unavailable',?,?)`,
    iso(3 * 3600_000), iso(3 * 3600_000),
  );
}

test('human-AI collaboration workbench renders 4 sections + collapsed blockers, supports inline decision response, 3-tab/legacy routes, global inbox groups, viewer boundary, and 1440/390 layouts', async ({ page }) => {
  test.setTimeout(120000);
  const manager = { call: async (_m, p) => ({ repository_id: p.split('/')[3], generation: 1, state: 'ready', desired: 'ready', revision: 1, computer: {} }) };
  const h = await harness(undefined, manager);
  const errors = [], cspViolations = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => { if (msg.type() === 'error' && /Content Security Policy/i.test(msg.text())) cspViolations.push(msg.text()); });

  try {
    const { admin, password } = await setup(h);
    const acc = await account(admin);
    await repository(admin, acc.id, '101');
    await repository(admin, acc.id, '202');
    await h.store.pg.transaction(() => seedCollaborationFixture(h.store));
    setCurrentOperationForTest('t-wb-run', { id: 'op-e2e-1', request: { type: 'workspace_command', command: 'npm test -- test/ut/lock.test.mjs' } });

    // Read-only viewer for boundary verification
    const viewerPw = testPassword();
    const viewerUser = (await admin('/api/users', 'POST', { username: 'wb-ro-viewer', password: viewerPw, repository_ids: ['101'] })).value.user;
    const viewerPrincipal = (await h.store.pg.sql`SELECT id FROM principals WHERE user_id=${viewerUser.id}`)[0];
    await seed(h.store, "UPDATE scoped_grants SET role='viewer',policy='explicit',capabilities=? WHERE principal_id=?", JSON.stringify(['tasks.read']), viewerPrincipal.id);

    await page.setViewportSize({ width: 1440, height: 920 });
    await page.goto(h.admin + '/#/projects/101/overview');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();

    // 1. Default view is the 4-tab Collaboration Workbench (协作看板, Issue 与 PR, 交付指标, 项目体检; Role View merged into AI 团队 -> 角色池)
    await expect(page.locator('.workbench-tabs [data-workbench-view]')).toHaveCount(4);
    await expect(page.locator('.workbench-tabs')).not.toContainText('现网指标');
    await expect(page.locator('.workbench-tabs')).not.toContainText('角色视图');
    await expect(page.locator('[data-workbench-view="health"]')).toContainText('项目体检');
    await expect(page.locator('[data-workbench-view="health"]')).not.toContainText('AI 评估与路线图');
    await expect(page.locator('[data-workbench-view="workbench"]')).toHaveAttribute('aria-current', 'page');
    const wb = page.getByTestId('project-collaboration-workbench');
    await expect(wb).toBeVisible();

    // Status strip shows accurate counts
    const strip = wb.getByTestId('workbench-status-strip');
    await expect(strip).toContainText('待我决定');
    await expect(strip).toContainText('待我检视 PR');

    // ① Decisions section shows structured options & AI recommendation
    const decSec = wb.getByTestId('workbench-section-decisions');
    await expect(decSec.locator('.wb-decision-card')).toHaveCount(2);
    await expect(decSec).toContainText('支持 24 小时双密钥平滑过渡');
    await expect(decSec).toContainText('AI 推荐');
    await expect(decSec).toContainText('请确认日志默认保留周期为 30 天还是 90 天');

    // ② Human Review section splits Bot PR (with workflows_touched warning + diff count) & Human PR
    const revSec = wb.getByTestId('workbench-section-reviews');
    await expect(revSec).toContainText('Bot 已交付 PR');
    await expect(revSec).toContainText('PR #301');
    await expect(revSec).toContainText('含 CI 改动 · 须人工合入');
    await expect(revSec).toContainText('改 3 个文件');
    await expect(revSec).toContainText('人类 PR · AI 已检视');
    await expect(revSec).toContainText('PR #302');

    // ③ AI Now Running shows translated live operation, 5-step stepper, and queued task wait reason
    const runSec = wb.getByTestId('workbench-section-running');
    await expect(runSec.locator('[data-running-task="t-wb-run"]')).toContainText('正在执行命令：npm test');
    await expect(runSec.locator('.wb-stepper .wb-step')).toHaveCount(5);
    await expect(runSec.locator('[data-queued-task="t-wb-queued"]')).toContainText('等项目并发名额');

    // ④ Recent Activity supports category filtering including skipped dispatch events
    const actSec = wb.getByTestId('workbench-section-activity');
    const skippedFilter = actSec.locator('[data-activity-filter="skipped"]');
    await skippedFilter.click();
    // The unfiltered list already contains this event. Wait for the new view before clicking the fold.
    await expect(skippedFilter).toHaveAttribute('aria-pressed', 'true');
    await expect(actSec.locator('[data-activity-item="dispatch:ev-wb-skip"]')).toContainText('已被维护者手动认领');

    // ⑤ System Blockers fold is collapsed by default when business decisions exist, and expands on click
    const blockersFold = wb.getByTestId('workbench-section-blockers');
    await expect(blockersFold).not.toHaveAttribute('open', '');
    await blockersFold.locator('summary').click();
    await expect(blockersFold).toHaveAttribute('open', '');
    await expect(blockersFold).toContainText('项目模型配置缺失');

    // Strict CSP (zero inline styles) & zero horizontal overflow at 1440px and 390px
    expect(await page.locator('.workspace-overview').evaluate(el => el.querySelectorAll('[style]').length)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 920 });

    // 2. "与助手讨论" prefills management assistant without auto-sending
    let autoSendCount = 0;
    const trackSend = req => {
      if (req.method() === 'POST' && /\/api\/management\/conversations\/[^/]+\/messages/.test(new URL(req.url()).pathname)) autoSendCount++;
    };
    page.on('request', trackSend);
    await decSec.locator('[data-decision-discuss]').first().click();
    await expect(page).toHaveURL(/#\/projects\/101\/management$/);
    const composer = page.locator('#management-chat textarea');
    await expect(composer).toBeVisible({ timeout: 15000 });
    await expect(composer).toHaveValue(/密钥轮换期间/);
    await expect(composer).toHaveValue(/未经我确认不要直接发 GitHub 评论或修改代码/);
    expect(autoSendCount).toBe(0);
    page.off('request', trackSend);

    // 3. Inline "直接回复续跑" submits POST /api/tasks/:id/respond-decision and re-queues task
    await page.goto(h.admin + '/#/projects/101/overview');
    await expect(wb).toBeVisible();
    await decSec.locator('[data-decision-respond-trigger="t-wb-help"]').click();
    const replyForm = decSec.locator('[data-decision-reply-form="t-wb-help"]');
    await expect(replyForm).toBeVisible();
    await replyForm.locator('textarea').fill('采用方案 A 并加审计日志');
    await replyForm.getByRole('button', { name: '回复并继续执行', exact: true }).click();
    await expect.poll(async () => {
      const [task] = await h.store.pg.sql`SELECT status FROM tasks WHERE id='t-wb-help'`;
      return task.status;
    }).toBe('queued');
    await expect(decSec.locator('[data-task-id="t-wb-help"]')).toHaveCount(0);

    // 4. Drill-down from "AI 正在干什么" to AI 团队 -> 角色池 (concurrency board) & overview tab switching (Issue 与 PR, 交付指标, 项目体检)
    await wb.getByRole('link', { name: '角色并发详情 →', exact: true }).click();
    await expect(page).toHaveURL(/#\/projects\/101\/ai\/roles\?view=board$/);
    await expect(page.locator('#console-sidebar [aria-current=page]')).toHaveText('角色池');
    await expect(page.getByTestId('project-role-board')).toBeVisible();

    await page.goto(h.admin + '/#/projects/101/overview');
    await page.locator('[data-workbench-view="objects"]').click();
    await expect(page).toHaveURL(/#\/projects\/101\/overview\/objects$/);
    await page.locator('[data-workbench-subview="prs"]').click();
    await expect(page.locator('[data-pr-group="ready_for_human_review"] strong')).toHaveText('1');
    await expect(page.locator('[data-pr-number="301"]')).toContainText('待人工检视');

    await page.locator('[data-workbench-view="delivery"]').click();
    await expect(page).toHaveURL(/#\/projects\/101\/overview\/delivery$/);
    await expect(page.locator('[data-workbench-view="delivery"]')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('delivery-health-dashboard')).toBeVisible();

    await page.goto(h.admin + '/#/projects/101/overview/summary');
    await expect(page.getByTestId('project-caretaking-overview')).toBeVisible();
    await expect(page.locator('[data-workbench-view="health"]')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('delivery-health-dashboard')).toHaveCount(0);

    // 5. Global #/inbox renders the reviews and blockers groups + project filter + sidebar badge without changing link
    // text. 「待我决定」 now reads the personal queue (/api/decisions/mine) and this fixture never runs the projection, so
    // it holds no durable item: that queue has a spec of its own (decision-queue.spec.mjs).
    await page.goto(h.admin + '/#/inbox');
    await expect(page.getByTestId('inbox-group-decisions')).toHaveCount(0);
    await expect(page.getByTestId('inbox-group-reviews')).toBeVisible();
    await expect(page.getByTestId('inbox-group-blockers')).toBeVisible();
    await expect(page.locator('.console-primary-nav').getByRole('link',{name:'工作台',exact:true})).toBeVisible();
    // Filter inbox by repo 202 -> shows only 202 blocker
    await page.getByTestId('inbox-project-filter').selectOption('202');
    await expect(page.getByTestId('inbox-group-decisions')).toHaveCount(0);
    await expect(page.getByTestId('inbox-group-blockers')).toContainText('项目 202 执行失败');
    await page.getByTestId('inbox-project-filter').selectOption('');
    await expect(page.getByTestId('inbox-group-reviews')).toBeVisible();

    // Check 390px overflow on global #/inbox
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // 6. Read-only viewer sees decisions & PRs cleanly but no direct-respond button or + 新建任务
    // Re-seed one needs_help task so we verify viewer cannot see respond button on it
    await seed(h.store, "UPDATE tasks SET status='needs_help' WHERE id='t-wb-help'");
    await page.setViewportSize({ width: 1440, height: 920 });
    await page.locator('#logout').click();
    await page.getByLabel('用户名', { exact: true }).fill('wb-ro-viewer');
    await page.getByLabel('密码', { exact: true }).fill(viewerPw);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.goto(h.admin + '/#/projects/101/overview');
    await expect(wb).toBeVisible();
    await expect(wb.getByTestId('workbench-section-decisions')).toContainText('密钥轮换期间');
    await expect(wb.locator('[data-decision-respond-trigger]')).toHaveCount(0);
    await expect(page.locator('.workbench-new-task')).toBeHidden();

    expect(errors).toEqual([]);
    expect(cspViolations).toEqual([]);
  } finally {
    setCurrentOperationForTest('t-wb-run', null);
    await h.stop();
  }
});
