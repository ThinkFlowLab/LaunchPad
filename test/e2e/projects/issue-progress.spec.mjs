import { test, expect } from '@playwright/test';
import { oldSql } from '../../../dist/db/old-sql.js';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { consoleSave } from '../helpers/console-save.mjs';

import { seed } from '../../fixtures/store.mjs';
async function fixture() {
  const manager = { call: async (_method, path) => ({ repository_id: path.split('/')[3], generation: 1, state: 'ready', desired: 'ready', revision: 1, computer: {} }) };
  const h = await harness(undefined, manager), { admin, password } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await repository(admin, a.id, '202');
  await admin('/api/repositories/101/policy', 'PATCH', { capability_ceiling: 'develop' });

  const store = h.store;
  const seedIssue = async (repo, number, title, state = 'open', at = '2026-11-20T10:00:00.000Z') => {
    await seed(store,
      `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,title_at,state_at,draft_at,last_seen)
       VALUES(?,'issue',?,?,?,0,?,?,?,?)`,
      repo, number, title, state, at, at, at, at,
    );
  };
  // #54: internal Issue/PR daily flow facts (same UTC-day contract as the public board).
  const flowDaysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
  const control = oldSql(h.store.pg);
  await control.run(
    `INSERT INTO issue_lifecycle_metrics(repository_id,issue_number,title,state,author_login,created_at,closed_at,updated_at)
     VALUES('101',501,'Flow issue open','open','flow',?,NULL,?)`,
    flowDaysAgo(2), flowDaysAgo(0),
  );
  await control.run(
    `INSERT INTO issue_lifecycle_metrics(repository_id,issue_number,title,state,author_login,created_at,closed_at,updated_at)
     VALUES('101',502,'Flow issue closed','closed','flow',?,?,?)`,
    flowDaysAgo(3), flowDaysAgo(1), flowDaysAgo(1),
  );
  await control.run(
    `INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,title,state,is_draft,is_bot_pr,author_login,base_ref,head_ref,mergeable_state,created_at,merged_at,closed_at,updated_at)
     VALUES('101',601,'Flow PR merged','merged',0,0,'flow','main','flow/a','clean',?,?,?,?)`,
    flowDaysAgo(2), flowDaysAgo(1), flowDaysAgo(1), flowDaysAgo(1),
  );
  await control.run(
    `INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,title,state,is_draft,is_bot_pr,author_login,base_ref,head_ref,mergeable_state,created_at,closed_at,updated_at)
     VALUES('101',602,'Flow PR closed','closed',0,0,'flow','main','flow/b','clean',?,?,?)`,
    flowDaysAgo(3), flowDaysAgo(1), flowDaysAgo(1),
  );
  await control.run(
    `INSERT INTO pr_metrics_backfill_jobs(repository_id,status,lookback_days,next_run_at,updated_at)
     VALUES('101','completed',180,0,?)`,
    flowDaysAgo(0),
  );

  // #101: pr_opened
  await seedIssue('101', 101, 'Fix webhook retry backoff overflow', 'open', '2026-11-20T11:30:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    't-issue-101-dev', '101', 'task.request', 'pr_opened', '开发 Issue #101',
    JSON.stringify({ target: { type: 'issue', number: 101 }, executor_role: 'dev' }),
    JSON.stringify({ pr_number: 205, pr_url: 'https://github.com/org/repo/pull/205' }),
    101, '2026-11-20T11:00:00.000Z', '2026-11-20T11:30:00.000Z',
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-issue-101-dev', JSON.stringify(['pull_request']), '2026-11-20T11:00:00.000Z');
  await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',205,'pr-205','999','101','bot/issue-101','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','t-issue-101-dev',0)`);
  await seed(store,
    `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at) VALUES('101','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','ci:unit','unit','completed','success','https://github.com/org/repo/runs/1','2026-11-20T11:31:00.000Z')`,
  );
  await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,closing_keyword_pr,closing_keyword_ok,closing_keyword_checked_at,created_at,updated_at)
    VALUES('t-issue-101-dev','101',101,'zh',${JSON.stringify({ completed: { changes: ['Fix retry overflow'], tests: ['npm test'], delivery_status: 'complete' } })},205,1,'2026-11-20T11:30:00.000Z','2026-11-20T11:00:00.000Z','2026-11-20T11:30:00.000Z')`;

  // #108: complete PR missing closing keyword (待补关单关键词)
  await seedIssue('101', 108, 'Complete delivery missing closing keyword', 'open', '2026-11-20T11:42:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    't-issue-108-dev', '101', 'task.request', 'pr_opened', '开发 Issue #108',
    JSON.stringify({ target: { type: 'issue', number: 108 }, executor_role: 'dev' }),
    JSON.stringify({ pr_number: 206, pr_url: 'https://github.com/org/repo/pull/206' }),
    108, '2026-11-20T11:35:00.000Z', '2026-11-20T11:45:00.000Z',
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-issue-108-dev', JSON.stringify(['pull_request']), '2026-11-20T11:35:00.000Z');
  await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',206,'pr-206','999','101','bot/issue-108','cccccccccccccccccccccccccccccccccccccccc','t-issue-108-dev',0)`);
  await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,closing_keyword_pr,closing_keyword_ok,closing_keyword_checked_at,created_at,updated_at)
    VALUES('t-issue-108-dev','101',108,'zh',${JSON.stringify({ completed: { changes: ['Fix retry cache'], tests: ['npm test'], delivery_status: 'complete' } })},206,0,'2026-11-20T11:45:00.000Z','2026-11-20T11:35:00.000Z','2026-11-20T11:45:00.000Z')`;

  // #109: declared partial delivery with remaining items and a blocking dependency
  await seedIssue('101', 109, 'Split session reload into two delivery steps', 'open', '2026-11-20T11:47:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    't-issue-109-dev', '101', 'task.request', 'pr_opened', '开发 Issue #109',
    JSON.stringify({ target: { type: 'issue', number: 109 }, executor_role: 'dev' }),
    JSON.stringify({ pr_number: 207, pr_url: 'https://github.com/org/repo/pull/207' }),
    109, '2026-11-20T11:40:00.000Z', '2026-11-20T11:50:00.000Z',
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-issue-109-dev', JSON.stringify(['pull_request']), '2026-11-20T11:40:00.000Z');
  await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',207,'pr-207','999','101','bot/issue-109','dddddddddddddddddddddddddddddddddddddddd','t-issue-109-dev',0)`);
  await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,closing_keyword_pr,closing_keyword_ok,closing_keyword_checked_at,created_at,updated_at)
    VALUES('t-issue-109-dev','101',109,'zh',${JSON.stringify({ completed: { changes: ['Stage one'], tests: ['npm test'], delivery_status: 'partial', remaining_items: ['Wire session reload', 'Add retry backoff'], blocked_by: ['#77'] } })},NULL,0,'2026-11-20T11:50:00.000Z','2026-11-20T11:40:00.000Z','2026-11-20T11:50:00.000Z')`;

  // #110: legacy PR with no delivery declaration (fail-safe undeclared completeness)
  await seedIssue('101', 110, 'Legacy PR without delivery declaration', 'open', '2026-11-20T11:52:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    't-issue-110-dev', '101', 'task.request', 'pr_opened', '开发 Issue #110',
    JSON.stringify({ target: { type: 'issue', number: 110 }, executor_role: 'dev' }),
    JSON.stringify({ pr_number: 208, pr_url: 'https://github.com/org/repo/pull/208' }),
    110, '2026-11-20T11:45:00.000Z', '2026-11-20T11:55:00.000Z',
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-issue-110-dev', JSON.stringify(['pull_request']), '2026-11-20T11:45:00.000Z');
  await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',208,'pr-208','999','101','bot/issue-110','eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee','t-issue-110-dev',0)`);
  await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,closing_keyword_pr,closing_keyword_ok,closing_keyword_checked_at,created_at,updated_at)
    VALUES('t-issue-110-dev','101',110,'zh',${JSON.stringify({ completed: { changes: ['Legacy change'], tests: ['npm test'] } })},NULL,0,'2026-11-20T11:55:00.000Z','2026-11-20T11:45:00.000Z','2026-11-20T11:55:00.000Z')`;

  // #102: developing
  await seedIssue('101', 102, 'Support custom timeout in runner config', 'open', '2026-11-20T11:20:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
    't-issue-102-dev', '101', 'task.request', 'implementing', '开发 Issue #102',
    JSON.stringify({ target: { type: 'issue', number: 102 }, executor_role: 'dev' }),
    102, '2026-11-20T11:10:00.000Z', '2026-11-20T11:20:00.000Z',
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-issue-102-dev', JSON.stringify(['pull_request']), '2026-11-20T11:10:00.000Z');

  // #103: needs_information
  await seedIssue('101', 103, 'Login page intermittently shows blank card', 'open', '2026-11-20T11:15:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    't-issue-103-rev', '101', 'task.request', 'succeeded', '检视 Issue #103',
    JSON.stringify({ target: { type: 'issue', number: 103 }, executor_role: 'reviewer' }),
    JSON.stringify({
      conclusion: 'needs_information',
      recommendation: '无法根据描述复现，需要浏览器控制台报错与复现账号角色。',
      findings: [{ id: 'F1', format: 'discussion', body: '缺复现步骤', requires_human_decision: true, human_action: '请补充浏览器报错日志和具体账号角色' }],
    }),
    103, '2026-11-20T11:05:00.000Z', '2026-11-20T11:15:00.000Z',
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-issue-103-rev', JSON.stringify(['review']), '2026-11-20T11:05:00.000Z');

  // #104: human_decision_required
  await seedIssue('101', 104, 'Migrate auth tokens to short-lived sessions', 'open', '2026-11-20T11:10:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
    't-issue-104-rev', '101', 'review.issue', 'succeeded', '检视 Issue #104',
    JSON.stringify({
      conclusion: 'human_decision_required',
      recommendation: '涉及认证架构变更，建议维护者先确认兼容策略。',
      findings: [{ id: 'F1', format: 'discussion', body: '架构调整', requires_human_decision: true, human_action: '决定是否保留旧长期令牌兼容期（方案 A/B）' }],
    }),
    104, '2026-11-20T11:00:00.000Z', '2026-11-20T11:10:00.000Z',
  );
  await seed(store, `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,decision,reason,created_at,decided_at)
     VALUES('ev-104','101','k-104','review.published','review','issue',104,'Issue 检视已发布，结论为需要人决定：#104','{}','[]','101:issue:104','decided','ignore','检视结论为需要人决定，等待维护者确认方案后再开发','2026-11-20T11:10:00.000Z','2026-11-20T11:10:05.000Z')`,
  );

  // #105: blocked
  await seedIssue('101', 105, 'Adjust CI release workflow trigger', 'open', '2026-11-20T11:05:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,error_code,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
    't-issue-105-dev', '101', 'development.issue', 'waiting_permission', '开发 Issue #105', 'workflow_changes_not_confirmed',
    105, '2026-11-20T10:55:00.000Z', '2026-11-20T11:05:00.000Z',
  );

  // #106: skipped
  await seedIssue('101', 106, 'Question about local compose ports', 'open', '2026-11-20T11:00:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
    't-issue-106-rev', '101', 'review.issue', 'succeeded', '检视 Issue #106',
    JSON.stringify({ conclusion: 'no_code_change', recommendation: '文档已说明端口配置，无需修改代码。' }),
    106, '2026-11-20T10:50:00.000Z', '2026-11-20T11:00:00.000Z',
  );

  // #107: closed
  await seedIssue('101', 107, 'Closed historical issue', 'closed', '2026-11-20T08:00:00.000Z');

  // Foreign repo #201
  await seedIssue('202', 201, 'Secret repo issue', 'open', '2026-11-20T11:00:00.000Z');

  return { h, admin, password };
}

async function login(page, h, password, username = 'administrator', hash = '#/projects/101/overview/issues') {
  await page.goto(h.admin + '/' + hash);
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('.workspace-overview')).toBeVisible();
}

test('Issue Progress view displays clear auto-dev statuses, filters, expandable chain and works across desktop & mobile', async ({ page, browser }) => {
  const { h, admin, password } = await fixture();
  const memberPassword = testPassword();
  await admin('/api/users', 'POST', { username: 'proj-admin', password: memberPassword, repository_ids: ['101'] });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, h, password);

    // Tab active and counts accurate
    await expect(page.locator('[data-workbench-view="objects"]')).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('[data-workbench-subview="issues"]')).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('[data-workbench-subview="issues"] .workbench-tab-count')).toHaveText('9');
    await expect(page.locator('[data-issue-group="all"] strong')).toHaveText('9');
    await expect(page.locator('[data-issue-group="pr_opened"] strong')).toHaveText('2');
    await expect(page.locator('[data-issue-group="developing"] strong')).toHaveText('3');
    await expect(page.locator('[data-issue-group="needs_human"] strong')).toHaveText('3');
    await expect(page.locator('[data-issue-group="skipped"] strong')).toHaveText('1');
    await expect(page.locator('.workbench-issue-row')).toHaveCount(9);
    const flow = page.locator('[data-testid="objects-flow-stats"]');
    await expect(flow).toBeVisible();
    await expect(flow.locator('[data-flow-stat="issues:opened"]')).toHaveText('2');
    await expect(flow.locator('[data-flow-stat="issues:closed"]')).toHaveText('1');
    await expect(flow.locator('[data-flow-stat="issues:open"]')).toHaveText('1');
    await expect(flow.locator('[data-flow-stat="prs:opened"]')).toHaveText('2');
    await expect(flow.locator('[data-flow-stat="prs:merged"]')).toHaveText('1');
    await expect(flow.locator('[data-flow-stat="prs:closed_unmerged"]')).toHaveText('1');
    await expect(flow.locator('[data-flow-stat="prs:open"]')).toHaveText('0');
    await expect(flow).toContainText('历史数据已回填');
    await flow.locator('[data-flow-window="7d"]').click();
    await expect(flow.locator('[data-flow-window="7d"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(flow.locator('[data-flow-stat="issues:opened"]')).toHaveText('2');
    await expect(page.locator('.workspace-issue-status')).toContainText('9 个 Issue · 已完整开 PR 2 · 部分交付 1 · 需人工 3');
    const completeRow = page.locator('[data-issue-number="101"]');
    await expect(completeRow).toContainText('→ PR #205');
    await expect(completeRow).toContainText('已完整开 PR');
    await expect(completeRow).toContainText('已完整开出 PR #205（合入关单');
    await expect(completeRow).toContainText('下一步：PR 合入后自动关闭本 Issue');
    const missingKeywordRow = page.locator('[data-issue-number="108"]');
    await expect(missingKeywordRow).toHaveAttribute('data-issue-status', 'pr_opened');
    await expect(missingKeywordRow).toContainText('待补关单关键词');
    await expect(missingKeywordRow).toContainText('→ PR #206');
    await expect(missingKeywordRow).toContainText('缺少 Closes #108');
    await expect(missingKeywordRow).toContainText('下一步：在 PR 正文补充 Closes #108');
    const partialRow = page.locator('[data-issue-number="109"]');
    await expect(partialRow).toHaveAttribute('data-issue-status', 'developing');
    await expect(partialRow).toContainText('已开部分 PR');
    await expect(partialRow).toContainText('→ 部分 PR #207');
    await expect(partialRow).toContainText('剩余项：Wire session reload；Add retry backoff');
    await expect(partialRow).toContainText('阻塞依赖：#77');
    await expect(partialRow).toContainText('下一步：等待前置 #77 合入后继续剩余开发');
    const undeclaredRow = page.locator('[data-issue-number="110"]');
    await expect(undeclaredRow).toHaveAttribute('data-issue-status', 'developing');
    await expect(undeclaredRow).toContainText('未声明交付完整度');
    await expect(undeclaredRow).toContainText('→ PR #208');
    await expect(undeclaredRow).not.toContainText('→ 部分 PR');
    await expect(undeclaredRow).not.toContainText('Refs #110');
    await expect(undeclaredRow).toContainText('已开出 PR #208（未声明交付完整度，按不完整处理');
    await expect(undeclaredRow).toContainText('下一步：请确认该 PR 是否完整解决本 Issue');
    await expect(undeclaredRow).not.toContainText('delivery_status');
    await expect(undeclaredRow).not.toContainText('remaining_items');
    // Expanding Issue #101 shows its bot PR #205 even without a closing-keyword webhook row (#608)
    await page.locator('[data-issue-toggle="101"]').click();
    await expect(page.locator('[data-issue-chain="101"]')).toContainText('关联 PR（1）');
    await expect(page.locator('[data-issue-chain="101"]')).toContainText('#205');
    await page.locator('[data-issue-toggle="101"]').click();
    await expect(page.locator('[data-issue-number="103"]')).toContainText('请补充浏览器报错日志');
    await expect(page.locator('[data-issue-number="104"]')).toContainText('决定是否保留旧长期令牌');

    // Desktop 1440x900 and mobile 390x844 must render all four delivery states without horizontal overflow.
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await expect(page.locator('[data-issue-number="108"]')).toBeVisible();
      await expect(page.locator('[data-issue-number="109"]')).toBeVisible();
      await expect(page.locator('[data-issue-number="110"]')).toBeVisible();
    }
    await page.setViewportSize({ width: 1440, height: 900 });


    // Filter to "开发不了 · 需人工" and check sub-pills + expand chain
    await page.locator('[data-issue-group="needs_human"]').click();
    await expect(page).toHaveURL(/overview\/issues\.needs_human$/);
    await expect(page.locator('.workbench-issue-row')).toHaveCount(3);
    const subPills = page.locator('.workbench-issue-subpills');
    await expect(subPills).toBeVisible();
    const needsInformation = subPills.getByRole('link', { name: /^需补充信息/ });
    await expect(needsInformation).toHaveCSS('border-top-style', 'solid');
    await expect(needsInformation).toHaveCSS('text-decoration-line', 'none');
    const unselectedBackground = await needsInformation.evaluate(link => getComputedStyle(link).backgroundColor);
    await expect(page.locator('[data-issue-group="needs_information"] strong')).toHaveText('1');
    await expect(page.locator('[data-issue-group="human_decision_required"] strong')).toHaveText('1');
    await expect(page.locator('[data-issue-group="blocked"] strong')).toHaveText('1');

    // Expand chain on Issue #104
    await page.locator('[data-issue-toggle="104"]').click();
    await expect(page.locator('[data-issue-chain="104"]')).toBeVisible();
    await expect(page.locator('[data-issue-chain="104"]')).toContainText('检视结论为需要人决定');
    await expect(page.locator('[data-issue-chain="104"]')).toContainText('检视 Issue #104');

    // Sub-filter to needs_information
    await needsInformation.click();
    await expect(page).toHaveURL(/overview\/issues\.needs_information$/);
    await expect(page.locator('.workbench-issue-row')).toHaveCount(1);
    await expect(page.locator('[data-issue-number="103"]')).toBeVisible();
    await expect(needsInformation).toHaveAttribute('aria-current', 'page');
    await expect(needsInformation).not.toHaveCSS('background-color', unselectedBackground);
    await page.setViewportSize({ width: 390, height: 640 });
    await expect(needsInformation).toBeVisible();
    await expect(needsInformation).not.toHaveCSS('background-color', unselectedBackground);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });

    // Return to all, test search & include_closed
    await page.locator('[data-issue-group="all"]').click();
    await expect(page.locator('.workbench-issue-row')).toHaveCount(9);
    const search = page.getByLabel('搜索 Issue');
    await search.fill('#101');
    await expect(page.locator('.workbench-issue-row')).toHaveCount(1);
    await search.fill('');
    await expect(page.locator('.workbench-issue-row')).toHaveCount(9);
    await page.getByLabel('含已关闭').check();
    await expect(page.locator('.workbench-issue-row')).toHaveCount(10);
    await expect(page.locator('[data-issue-number="107"]')).toContainText('已关闭');
    await page.getByLabel('含已关闭').uncheck();
    await expect(page.locator('.workbench-issue-row')).toHaveCount(9);

    // Desktop 1440px, mobile 390px and narrow 320/768px: no horizontal overflow
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 844 }, { width: 768, height: 844 }]) {
      await page.setViewportSize(viewport);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }

    // Basic settings needs_human_label field saves cleanly
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(h.admin + '/#/projects/101/basic');
    const nhInput = page.getByLabel('需人工标签');
    await expect(nhInput).toHaveValue('bot-needs-human');
    await nhInput.fill('triage-human');
    await consoleSave(page).click();
    await expect.poll(async () => (await admin('/api/repositories/101/policy')).value.policy.needs_human_label).toBe('triage-human');

    // The saved label is visible after reloading on mobile.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(nhInput).toBeVisible();
    await expect(nhInput).toHaveValue('triage-human');

    // Verify project_admin role view & scope isolation (cannot see repo 202) in an isolated context
    const memberCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const memberPage = await memberCtx.newPage();
    memberPage.on('pageerror', e => errors.push(e.message));
    try {
      await login(memberPage, h, memberPassword, 'proj-admin', '#/projects/101/overview/issues');
      await expect(memberPage.locator('.workbench-issue-row')).toHaveCount(9);
      await expect(memberPage.locator('.workspace-issue-rows')).not.toContainText('Secret repo issue');
      await memberPage.goto(h.admin + '/#/projects/202/overview/issues');
      await expect(memberPage.locator('#project-page')).toContainText('403');
    } finally {
      await memberCtx.close();
    }

    expect(errors).toEqual([]);
  } finally {
    await h.stop();
  }
});
