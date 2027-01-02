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
  await expect(page.locator('.work-page')).toBeVisible();
}
const issueRow = (page, number) => page.locator(`.work-row[data-object-type="issue"][data-object-number="${number}"]`);
const tabCount = (page, key) => page.locator(`[data-tab-count="${key}"]`);

test('任务 keeps an Issue, its PR and its tasks on one row with five stages, opens the delivery detail, and links to the required checks', async ({ page, browser }) => {
  test.setTimeout(90000);
  const { h, admin, password } = await fixture();
  const memberPassword = testPassword();
  await admin('/api/users', 'POST', { username: 'proj-admin', password: memberPassword, repository_ids: ['101'] });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    // A saved #/projects/101/overview/issues opens the whole list: 8 open things and the 4 finished ones.
    await login(page, h, password);
    await expect(page).toHaveURL(/#\/projects\/101\/tasks\/all$/);
    await expect(page.getByTestId('work-tab-all')).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('.work-row')).toHaveCount(12);
    await expect(tabCount(page, 'done')).toHaveText('4');
    expect(await Promise.all(['', 'running', 'checks'].map(async key => Number(await tabCount(page, key).textContent())))
      .then(numbers => numbers.reduce((sum, number) => sum + number))).toBe(8);

    // Each row: five stages, and what it waits for in a few words.
    await expect(issueRow(page, 101).locator('.work-segment')).toHaveCount(5);
    await expect(issueRow(page, 107)).toHaveAttribute('data-work-bucket', 'done');
    await expect(issueRow(page, 108)).toHaveAttribute('data-work-bucket', 'needs_human');
    await expect(issueRow(page, 108).locator('.work-status')).toHaveText('等你检视与批准');
    await expect(issueRow(page, 103).locator('.work-status')).toHaveText('等你补充信息');
    await expect(issueRow(page, 104).locator('.work-status')).toHaveText('等你决定');
    await expect(issueRow(page, 103).locator('.work-segment.is-done')).toHaveCount(0);

    // The details are in the open row, without any internal field name.
    const openRow = async number => { await issueRow(page, number).locator('.work-toggle').click(); return issueRow(page, number).locator('.work-detail'); };
    const complete = await openRow(101);
    await expect(complete.locator('[data-delivery-chain="issue:101"]')).toContainText('关联 PR（1）');
    await expect(complete.locator('[data-delivery-chain="issue:101"]')).toContainText('PR #205');
    await issueRow(page, 101).locator('.work-toggle').click();
    await expect(complete).toHaveCount(0);
    await expect(await openRow(108)).toContainText('Closes #108');
    const partial = await openRow(109);
    await expect(partial).toContainText('部分交付');
    await expect(partial).toContainText('PR #207');
    const undeclared = await openRow(110);
    await expect(undeclared).toContainText('完整度待确认');
    await expect(undeclared).toContainText('PR #208');
    await expect(undeclared).not.toContainText('delivery_status');
    await expect(undeclared).not.toContainText('remaining_items');
    await expect(await openRow(103)).toContainText('请补充浏览器报错日志');
    await expect(await openRow(104)).toContainText('决定是否保留旧长期令牌');

    // The fixed delivery detail (#/projects/101/delivery/issue/109) goes back to 任务.
    await issueRow(page, 109).locator('.work-title').click();
    await expect(page).toHaveURL(/#\/projects\/101\/delivery\/issue\/109$/);
    await expect(page.getByTestId('delivery-mainline-detail')).toContainText('Wire session reload');
    await expect(page.getByTestId('delivery-mainline-detail')).toContainText('#77');
    await page.getByRole('link', { name: '← 返回任务', exact: true }).click();
    await expect(page).toHaveURL(/#\/projects\/101\/tasks$/);

    // 等我处理 holds exactly what a person has to do; the search finds an Issue by the number of its PR.
    await expect(page.getByTestId('work-tab-mine')).toHaveAttribute('aria-current', 'page');
    for (const number of [103, 104, 105, 108]) await expect(issueRow(page, number)).toBeVisible();
    await expect(issueRow(page, 102)).toHaveCount(0);
    await page.getByTestId('work-tab-all').click();
    await expect(page.locator('.work-row')).toHaveCount(12);
    const search = page.getByLabel('标题或编号', { exact: true });
    await search.fill('#205');
    await expect(page.locator('.work-row')).toHaveCount(1);
    await expect(issueRow(page, 101)).toBeVisible();
    await search.fill('');
    await expect(page.locator('.work-row')).toHaveCount(12);

    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 844 }, { width: 768, height: 844 }]) {
      await page.setViewportSize(viewport);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }

    // Without required checks the server cannot tell whether a PR passed: 等检查 says so and links to the setting.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByTestId('work-tab-checks').click();
    const notice = page.locator('.work-notice', { hasText: '还没有设置必需检查' });
    await notice.getByRole('link', { name: '去设置', exact: true }).click();
    const reqCard = page.getByTestId('project-required-checks-card');
    await expect(reqCard).toBeVisible();
    await reqCard.getByTestId('required-checks-custom-input').fill('status:Gate / L1');
    await reqCard.getByTestId('required-checks-add-btn').click();
    await reqCard.getByTestId('required-checks-save-btn').click();
    await expect(reqCard).toContainText('已保存 1 项手动必需检查');

    const nhInput = page.getByLabel('需人工标签');
    await expect(nhInput).toHaveValue('bot-needs-human');
    await nhInput.fill('triage-human');
    await consoleSave(page).click();
    await expect.poll(async () => (await admin('/api/repositories/101/policy')).value.policy.needs_human_label).toBe('triage-human');
    await page.goto(h.admin + '/#/projects/101/tasks/checks');
    await expect(page.locator('.work-page')).toBeVisible();
    await expect(page.locator('.work-rows .console-state-loading')).toHaveCount(0);
    await expect(notice).toHaveCount(0);

    // The saved label is visible after reloading on mobile.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(h.admin + '/#/projects/101/basic');
    await expect(nhInput).toBeVisible();
    await expect(nhInput).toHaveValue('triage-human');

    // 项目体检 keeps the Issue and PR trend, closed until somebody opens it.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(h.admin + '/#/projects/101/overview/health');
    await expect(page).toHaveURL(/#\/projects\/101\/health$/);
    const flowFold = page.getByTestId('objects-flow-fold');
    await expect(flowFold).not.toHaveAttribute('open', '');
    await flowFold.locator('summary').click();
    const flow = page.locator('[data-testid="objects-flow-stats"]');
    for (const [key, number] of [['issues:opened', 2], ['issues:closed', 1], ['issues:open', 1], ['prs:opened', 2], ['prs:merged', 1], ['prs:closed_unmerged', 1], ['prs:open', 0]])
      await expect(flow.locator(`[data-flow-stat="${key}"]`)).toHaveText(String(number));
    await expect(flow).toContainText('历史数据已回填');
    await flow.locator('[data-flow-window="7d"]').click();
    await expect(flow.locator('[data-flow-window="7d"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(flow.locator('[data-flow-stat="issues:opened"]')).toHaveText('2');

    // A project administrator sees the same list and nothing of another project.
    const memberCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const memberPage = await memberCtx.newPage();
    memberPage.on('pageerror', e => errors.push(e.message));
    try {
      await login(memberPage, h, memberPassword, 'proj-admin', '#/projects/101/tasks/all');
      await expect(memberPage.locator('.work-row')).toHaveCount(12);
      await expect(memberPage.locator('.work-rows')).not.toContainText('Secret repo issue');
      await memberPage.goto(h.admin + '/#/projects/202/overview/delivery-progress');
      await expect(memberPage.locator('#project-page')).toContainText('403');
    } finally {
      await memberCtx.close();
    }

    expect(errors).toEqual([]);
  } finally {
    await h.stop();
  }
});
