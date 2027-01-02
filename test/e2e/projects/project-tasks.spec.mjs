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

  // 7. System blocker (a task that stopped)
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

const manager = { call: async (_m, p) => ({ repository_id: p.split('/')[3], generation: 1, state: 'ready', desired: 'ready', revision: 1, computer: {} }) };
async function login(page, h, password, username = 'administrator', hash = '#/projects/101/tasks') {
  await page.goto(h.admin + '/' + hash);
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('#access')).toBeHidden();
}
const row = (page, key) => page.locator(`.work-row[data-work-key="${key}"]`);
const fits = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

// 「等我处理」 has one definition: the sidebar, the tab, the rows and the API all say the same number.
async function expectWaiting(page, count) {
  await expect(page.getByTestId('work-tab-mine')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.work-row')).toHaveCount(count);
  await expect(page.locator('[data-tab-count=""]')).toHaveText(String(count));
  const entry = page.locator('#console-sidebar [data-console-nav="tasks"]');
  await expect(entry).toHaveAttribute('data-count', String(count));
  await expect(entry).toHaveAccessibleName(`任务，${count} 项等我处理`);
  const { totals, total } = await page.evaluate(async () => (await fetch('/api/board/delivery-progress?repository_id=101&bucket=needs_human')).json());
  expect([totals.needs_human, total]).toEqual([count, count]);
}

test('任务 answers what waits for me: one number everywhere, the question in the open row, a draft that survives, and the reply that continues the work', async ({ page }) => {
  test.setTimeout(120000);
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
    const viewerPw = testPassword();
    const viewerUser = (await admin('/api/users', 'POST', { username: 'wb-ro-viewer', password: viewerPw, repository_ids: ['101'] })).value.user;
    const viewerPrincipal = (await h.store.pg.sql`SELECT id FROM principals WHERE user_id=${viewerUser.id}`)[0];
    await seed(h.store, "UPDATE scoped_grants SET role='viewer',policy='explicit',capabilities=? WHERE principal_id=?", JSON.stringify(['tasks.read']), viewerPrincipal.id);

    // 1. Two questions, two PRs to look at and a task that stopped. The bot's PR #301 is on the row of its Issue.
    await page.setViewportSize({ width: 1440, height: 920 });
    await login(page, h, password);
    await expect(page.locator('.work-tabs, .project-subtabs')).toContainText(['等我处理']);
    await expectWaiting(page, 5);
    await expect(row(page, 'issue:101:101').locator('.work-status')).toHaveText('等你决定');
    await expect(row(page, 'issue:101:102').locator('.work-status')).toHaveText('等你决定');
    await expect(row(page, 'issue:101:88')).toContainText('改了 CI 配置');
    await expect(page.locator('.work-row[data-object-type="task"]')).toContainText('项目模型配置缺失');

    // 2. By keyboard: the row opens in place and the focus stays on its button.
    const question = row(page, 'issue:101:101'), toggle = question.locator('.work-toggle');
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle).toBeFocused();
    await expect(question).toContainText('密钥轮换期间是否允许新旧两个 Webhook Secret 同时生效 24 小时？');
    await expect(question).toContainText('支持 24 小时双密钥平滑过渡');
    await expect(question).toContainText('AI 推荐');

    // 3. 与助手讨论 fills in the assistant's input and sends nothing.
    let sent = 0;
    const trackSend = req => { if (req.method() === 'POST' && /\/api\/management\/conversations\/[^/]+\/messages/.test(new URL(req.url()).pathname)) sent++; };
    page.on('request', trackSend);
    await question.locator('[data-decision-discuss]').click();
    await expect(page).toHaveURL(/#\/projects\/101\/management$/);
    const composer = page.locator('#management-chat textarea');
    await expect(composer).toHaveValue(/密钥轮换期间/, { timeout: 15000 });
    await expect(composer).toHaveValue(/未经我确认不要直接发 GitHub 评论或修改代码/);
    expect(sent).toBe(0);
    page.off('request', trackSend);

    // 4. An unsent reply is still there after another page and after the list was read again.
    await page.locator('#tabs').getByRole('link', { name: /^任务/ }).click();
    const input = question.getByLabel('决策回复与补充说明', { exact: true });
    await input.fill('采用方案 A 并加审计日志');
    await page.locator('#tabs').getByRole('link', { name: 'AI 团队', exact: true }).click();
    await expect(page.locator('.ai-pool')).toBeVisible();
    await page.locator('#tabs').getByRole('link', { name: /^任务/ }).click();
    await expect(input).toHaveValue('采用方案 A 并加审计日志');
    await input.focus();
    await seed(h.store, "UPDATE board_objects SET title='优化队列查询的索引覆盖' WHERE repository_id='101' AND object_type='pr' AND object_number=302");
    await expect(row(page, 'pr:101:302').locator('.work-title')).toHaveText('优化队列查询的索引覆盖', { timeout: 30000 });
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('采用方案 A 并加审计日志');

    // 5. The reply continues the task, and the thing leaves 等我处理 everywhere.
    await question.getByRole('button', { name: '回复并继续执行', exact: true }).click();
    await expect.poll(async () => (await h.store.pg.sql`SELECT status FROM tasks WHERE id='t-wb-help'`)[0].status).toBe('queued');
    await expect(question).toHaveCount(0);
    await expectWaiting(page, 4);

    // 6. A stopped task says why it stopped.
    const stopped = page.locator('.work-row[data-object-type="task"]');
    await stopped.locator('.work-toggle').click();
    await expect(stopped.locator('.work-detail')).toContainText('检查项目的模型地址、模型名和 API Key');

    // 7. 进行中: what the role is doing now, the steps, and the place in the queue.
    await page.getByTestId('work-tab-running').click();
    await expect(page).toHaveURL(/#\/projects\/101\/tasks\/running$/);
    await expect(page.locator('.work-info')).toContainText('正在执行 1 个');
    const working = row(page, 'issue:101:105');
    await working.locator('.work-toggle').click();
    await expect(working.locator('.work-live')).toContainText('正在执行命令：npm test');
    await expect(working.locator('.wb-stepper .wb-step')).toHaveCount(5);
    await row(page, 'issue:101:106').locator('.work-toggle').click();
    await expect(row(page, 'issue:101:106').locator('.work-live')).toContainText(/排队第 \d+ 位/);

    // 8. No inline style, and nothing wider than the screen.
    expect(await page.locator('.work-page').evaluate(el => el.querySelectorAll('[style]').length)).toBe(0);
    for (const [width, height] of [[1920, 1080], [1440, 900], [1024, 800], [768, 900], [390, 844], [320, 844]]) {
      await page.setViewportSize({ width, height });
      expect(await fits(page), `${width}px`).toBe(true);
    }
    // On a phone every filter can be reached: none of them stays behind the header or the fixed bottom navigation.
    const filterMenu = page.locator('.work-filter-menu'), picks = filterMenu.locator('[data-work-filter]');
    const uncovered = pick => pick.evaluate(el => { const box = el.getBoundingClientRect(); return [box.top + 2, box.bottom - 2].every(y => el.contains(document.elementFromPoint(box.x + box.width / 2, y))); });
    for (const [width, height, scrolls] of [[390, 844, false], [320, 568, true]]) {
      await page.setViewportSize({ width, height });
      await filterMenu.locator('summary').click();
      for (const pick of [picks.first(), picks.last()]) {
        if (scrolls) await pick.scrollIntoViewIfNeeded();
        expect(await uncovered(pick), `${width}×${height}`).toBe(true);
      }
      await page.keyboard.press('Escape');
      await expect(picks.last()).toBeHidden();
    }
    await page.setViewportSize({ width: 1440, height: 920 });

    // 9. 自动化 → 运行记录 keeps the recent activity with its categories, skipped events included.
    await page.locator('#tabs').getByRole('link', { name: '自动化', exact: true }).click();
    await page.locator('.project-subtabs').getByRole('link', { name: '运行记录', exact: true }).click();
    await expect(page).toHaveURL(/#\/projects\/101\/activity$/);
    const skipped = page.locator('[data-activity-filter="skipped"]');
    await skipped.click();
    await expect(skipped).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-activity-item="dispatch:ev-wb-skip"]')).toContainText('已被维护者手动认领');

    expect(cspViolations).toEqual([]);

    // 10. 待处理 of all projects counts the same things: this project's number there is the one on its own page.
    const inboxRows = page.locator('.inbox-row'), total = page.getByTestId('inbox-tab-all').locator('.project-subtab-count'), project = page.getByTestId('inbox-project-filter');
    await page.goto(h.admin + '/#/inbox');
    await expect(inboxRows).toHaveCount(5); await expect(total).toHaveText('5');
    await expect(page.locator('#console-sidebar [data-console-nav="inbox"]')).toHaveAttribute('data-count', '5');
    await expect(project.locator('option')).toHaveText(['全部项目', 'fixture/project-101 (4)', 'fixture/project-202 (1)']);
    await project.selectOption('202');
    await expect(inboxRows).toHaveCount(1); await expect(total).toHaveText('1'); await expect(page.getByTestId('inbox-detail')).toContainText('项目 202 执行失败');
    await project.selectOption('101');
    await expect(inboxRows).toHaveCount(4); await expect(total).toHaveText('4');
    expect(await page.evaluate(async () => (await (await fetch('/api/board/attention')).json()).repositories.map(row => [row.id, row.total]))).toEqual([['101', 4], ['202', 1]]);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await fits(page)).toBe(true);

    // 11. Someone who may only read sees the same things without the reply, 新建任务 or the draft of another account.
    await seed(h.store, "UPDATE tasks SET status='needs_help' WHERE id='t-wb-help'");
    await page.setViewportSize({ width: 1440, height: 920 });
    await page.locator('#logout').click(); await expect(page.locator('#access')).toBeVisible();
    await login(page, h, viewerPw, 'wb-ro-viewer');
    await expectWaiting(page, 5);
    await expect(page.getByTestId('work-new-task')).toBeHidden();
    await toggle.click();
    await expect(question).toContainText('密钥轮换期间');
    await expect(question.locator('.wb-decision-card')).toBeVisible();
    await expect(question.locator('.wb-reply-form')).toHaveCount(0);
    await expect(question).not.toContainText('采用方案 A 并加审计日志');

    expect(errors).toEqual([]);
  } finally {
    setCurrentOperationForTest('t-wb-run', null);
    await h.stop();
  }
});

// 全部 → 每次执行一行: every run with its state, for somebody who looks for one run among many.
async function runsFixture() {
  const h = await harness(undefined, manager), { admin, password } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101'); await repository(admin, a.id, '202');
  const at = '2026-11-10T14:00:00Z';
  const insert = (id, status, repo = '101') => seed(h.store, 'INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)', id, repo, 'task.request', status,
    { active: '检查移动端导航与任务详情', publishing: '整理验证证据并准备回复', blocked: '补齐项目模型配置', failed: '检查验证失败的原因' }[id] || `项目工作 ${id}`, 1, at, at);
  for (const [id, status, repo] of [['active', 'running'], ['publishing', 'result_ready'], ['blocked', 'waiting_configuration'], ['failed', 'failed'], ['automatic', 'retry_wait'], ['foreign-private', 'failed', '202']]) await insert(id, status, repo);
  const rows = Array.from({ length: 97 }, (_, i) => [i < 22 ? 'queued-' + String(i).padStart(2, '0') : 'done-' + (i - 22), '101', 'task.request', i < 22 ? 'queued' : 'succeeded', `项目工作 ${i}`, 1, at, at]);
  await seed(h.store, 'INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at,updated_at) VALUES ' + rows.map(() => '(?,?,?,?,?,?,?,?)').join(','), ...rows.flat());
  return { h, admin, password, insert };
}
const group = (page, key) => page.locator(`[data-task-group=${key}]`), runs = page => page.locator('.work-rows [data-task-id]');

test('每次执行一行 counts and pages runs, keeps the focus and the last reading when a read fails, and is emptied when access ends', async ({ page }) => {
  test.setTimeout(90000);
  const { h, admin, password: adminPassword, insert } = await runsFixture(), password = testPassword(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await admin('/api/users', 'POST', { username: 'overview-member', password, repository_ids: ['101'] });
  await page.clock.install();
  // The page asks every five seconds whether something changed. The next question is scheduled once the last one is answered.
  const until = check => expect(async () => { await page.clock.runFor(5200); await check(); }).toPass({ timeout: 30000 });
  try {
    // The saved address of the old table, the switch on the page and a group all lead to the same list.
    await login(page, h, adminPassword, 'administrator', '#/projects/101/overview/tasks');
    await expect(page).toHaveURL(/#\/projects\/101\/tasks\/all\?each=1$/);
    for (const [key, count] of [['all', 102], ['active', 2], ['queued', 22], ['attention', 2], ['completed', 75]]) await expect(group(page, key).locator('strong')).toHaveText(String(count));
    await page.locator('[data-work-mode="things"]').click();
    await expect(page).toHaveURL(/#\/projects\/101\/tasks\/all$/);
    await page.locator('[data-work-mode="runs"]').click();
    await group(page, 'active').click();
    await expect(runs(page)).toHaveCount(2);
    await group(page, 'queued').click();
    await expect(runs(page)).toHaveCount(20);

    // A new run changes the number and leaves the focus where it was.
    const next = page.getByRole('navigation', { name: '任务分页' }).getByRole('link', { name: '下一页' });
    await next.focus(); await insert('queued-fresh', 'queued');
    await until(() => expect(group(page, 'queued').locator('strong')).toHaveText('23', { timeout: 1000 }));
    await expect(next).toBeFocused();
    await next.click();
    await expect(page).toHaveURL(/group=queued&offset=20$/);
    await expect(runs(page)).toHaveCount(3);
    await page.reload();
    await expect(page.locator('.work-paging')).toContainText('第 21–23 项，共 23 项');

    // A failed read says so and keeps the last list; the next one recovers.
    await page.goto(h.admin + '/#/projects/101/overview/active');
    await expect(runs(page)).toHaveCount(2);
    const focus = page.locator('[data-task-id=active] button').first(); await focus.focus();
    await seed(h.store, "UPDATE tasks SET summary='检查桌面端导航与任务详情' WHERE id='active'");
    await until(() => expect(page.locator('[data-task-id=active]')).toContainText('检查桌面端导航与任务详情', { timeout: 1000 }));
    await expect(focus).toBeFocused();
    await page.route('**/api/tasks?*', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"tasks_unavailable"}' }));
    await insert('another', 'queued');
    await until(() => expect(page.locator('.work-page > .view-error')).toContainText('的数据', { timeout: 1000 }));
    await expect(runs(page)).toHaveCount(2);
    await page.unroute('**/api/tasks?*');
    await insert('one-more', 'queued');
    await until(() => expect(page.locator('.work-page > .view-error')).toBeHidden({ timeout: 1000 }));

    // A project administrator on a phone: nothing of another project, and back from a task to the same row.
    await page.locator('#logout').click(); await expect(page.locator('#access')).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await login(page, h, password, 'overview-member', '#/projects/101/overview/attention');
    await expect(runs(page)).toHaveCount(2);
    await expect(page.locator('.work-rows')).not.toContainText('foreign-private');
    expect(await fits(page)).toBe(true);
    const open = page.locator('[data-task-id=blocked] button').first();
    await open.click(); await expect(page.locator('#task-view')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(open).toBeFocused();
    await page.goto(h.admin + '/#/projects/202/tasks');
    await expect(page.locator('#project-page')).toContainText('403');
    await page.goto(h.admin + '/#/projects/101/tasks/all?each=1');
    await expect(runs(page)).toHaveCount(20);
    const user = (await h.store.pg.sql`SELECT id FROM users WHERE username='overview-member'`)[0];
    await admin('/api/project-admin-assignments', 'PUT', { user_id: user.id, repository_ids: [] });
    await until(() => expect(page.locator('#project-page')).toContainText('项目访问已变化', { timeout: 1000 }));
    await expect(runs(page)).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});
