import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';

import { seed } from '../../fixtures/store.mjs';
async function fixture() {
  const manager = { call: async (_method, path) => ({ repository_id: path.split('/')[3], generation: 1, state: 'ready', desired: 'ready', revision: 1, computer: {} }) };
  const h = await harness(undefined, manager), { admin, password } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await repository(admin, a.id, '202');

  const store = h.store;
  const seedPr = async (repo, number, title, state = 'open', draft = 0, at = '2026-11-22T08:00:00.000Z') => {
    await seed(store,
      `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,title_at,state_at,draft_at,last_seen)
       VALUES(?,'pr',?,?,?,?,?,?,?,?)`,
      repo, number, title, state, draft, at, at, at, at,
    );
  };

  // #201: needs_attention — Bot PR linked to Issue #101, 1 CI pass + 1 CI fail, task failed
  await seedPr('101', 201, 'Fix retry queue lock timeout under burst traffic', 'open', 0, '2026-11-22T08:30:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at,updated_at)
     VALUES('t-src-101','101','development.issue','pr_opened','开发 Issue #101',101,'2026-11-22T07:00:00.000Z','2026-11-22T07:20:00.000Z')`,
  );
  await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
     VALUES('101',201,'pr-201','999','101','bot/issue-101','1111111111111111111111111111111111111111','t-src-101',1)`);
  await seed(store,
    `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at) VALUES
      ('101','1111111111111111111111111111111111111111','ci:unit','unit','completed','success','https://github.com/org/repo/runs/1','2026-11-22T08:25:00.000Z'),
      ('101','1111111111111111111111111111111111111111','ci:e2e','e2e','completed','failure','https://github.com/org/repo/runs/2','2026-11-22T08:26:00.000Z')`,
  );
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,error_code,object_number,head_sha,created_at,updated_at)
     VALUES('t-pr-201-rev','101','development.pr','waiting_permission','修订 PR #201','workflow_changes_not_confirmed',201,'1111111111111111111111111111111111111111','2026-11-22T08:20:00.000Z','2026-11-22T08:30:00.000Z')`,
  );

  // #202: revising — Bot PR linked to Issue #102, active revision task, CI running
  await seedPr('101', 202, 'Add bounded pagination to audit export endpoint', 'open', 0, '2026-11-22T08:20:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at,updated_at)
     VALUES('t-src-102','101','development.issue','pr_opened','开发 Issue #102',102,'2026-11-22T07:10:00.000Z','2026-11-22T07:30:00.000Z')`,
  );
  await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
     VALUES('101',202,'pr-202','999','101','bot/issue-102','2222222222222222222222222222222222222222','t-src-102',0)`);
  await seed(store,
    `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at)
     VALUES('101','2222222222222222222222222222222222222222','ci:build','build','in_progress',NULL,'https://github.com/org/repo/runs/3','2026-11-22T08:21:00.000Z')`,
  );
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,head_sha,created_at,updated_at)
     VALUES('t-pr-202-dev','101','task.request','implementing','修订 PR #202',?,202,'2222222222222222222222222222222222222222','2026-11-22T08:15:00.000Z','2026-11-22T08:20:00.000Z')`,
    JSON.stringify({ target: { type: 'pr', number: 202 }, executor_role: 'dev' }),
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-pr-202-dev', JSON.stringify(['pull_request']), '2026-11-22T08:15:00.000Z');

  // #203: reviewing — External PR currently under review
  await seedPr('101', 203, 'Refactor webhook signature verifier to timingSafeEqual', 'open', 0, '2026-11-22T08:15:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,head_sha,created_at,updated_at)
     VALUES('t-pr-203-rev','101','task.request','running','检视 PR #203',?,203,'3333333333333333333333333333333333333333','2026-11-22T08:10:00.000Z','2026-11-22T08:15:00.000Z')`,
    JSON.stringify({ target: { type: 'pr', number: 203 }, executor_role: 'reviewer' }),
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-pr-203-rev', JSON.stringify(['review']), '2026-11-22T08:10:00.000Z');

  // #204: reviewed — External PR reviewed cleanly + 22 dispatch events to verify truncation & expand toggle
  await seedPr('101', 204, 'Add PR progress view and retire legacy Kanban board', 'open', 0, '2026-11-22T08:10:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,head_sha,created_at,updated_at)
     VALUES('t-pr-204-rev','101','review.pr','succeeded','检视 PR #204',?,204,'4444444444444444444444444444444444444444','2026-11-22T08:00:00.000Z','2026-11-22T08:10:00.000Z')`,
    JSON.stringify({ conclusion: 'ready_for_development', recommendation: '逻辑清晰、索引命中良好，可以合入。' }),
  );
  await seed(store,
    `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at)
     VALUES('101','4444444444444444444444444444444444444444','ci:all','checks','completed','success','https://github.com/org/repo/runs/4','2026-11-22T08:11:00.000Z')`,
  );
  for (let i = 1; i <= 22; i++) {
    const sec = String(i).padStart(2, '0');
    const type = i === 22 ? 'review.published' : 'pull_request.synchronize';
    const decision = i === 22 ? 'ignore' : 'continue';
    await seed(store, `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,decision,reason,created_at,decided_at)
       VALUES(?,?,?,?,?,'pr',204,?,'{}','[]','101:pr:204','decided',?,?,?,?)`,
      `ev-pr-204-${i}`, '101', `k-pr-204-${i}`, type, i === 22 ? 'review' : 'github',
      `PR #204 分派记录 #${i}`, decision, i === 22 ? '检视已通过，无需额外修订' : `同步提交 #${i} 续接检视`,
      `2026-11-22T08:05:${sec}.000Z`, `2026-11-22T08:05:${sec}.500Z`,
    );
  }

  // #205: draft PR
  await seedPr('101', 205, 'WIP: prototype multi-region runner failover', 'open', 1, '2026-11-22T07:50:00.000Z');

  // #206: pending PR (open, no tasks)
  await seedPr('101', 206, 'Update contributor documentation links', 'open', 0, '2026-11-22T07:40:00.000Z');

  // #207: closed unmerged PR
  await seedPr('101', 207, 'Historical closed PR', 'closed', 0, '2026-11-22T06:00:00.000Z');
  await store.pg.sql`INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,title,state,is_draft,is_bot_pr,author_login,base_ref,head_ref,mergeable_state,created_at,merged_at,closed_at,updated_at)
    VALUES('101',207,'Historical closed PR','closed',0,0,'alice','main','feat/closed','clean','2026-11-21T06:00:00.000Z',NULL,'2026-11-22T06:00:00.000Z','2026-11-22T06:00:00.000Z')`;

  // #208: merged PR with an older human_decision_required review (must show 已合入, not 待检视/需人工处理)
  await seedPr('101', 208, 'Merged delivery PR', 'closed', 0, '2026-11-22T07:00:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,head_sha,created_at,updated_at)
     VALUES('t-pr-208-rev','101','review.pr','succeeded','review.pr #208',?,208,'5555555555555555555555555555555555555555','2026-11-21T08:00:00.000Z','2026-11-21T08:10:00.000Z')`,
    JSON.stringify({
      conclusion: 'human_decision_required',
      recommendation: 'Old pre-merge note.',
      findings: [{ id: 'F1', format: 'discussion', body: 'Old gate note', requires_human_decision: true, human_action: '旧提交上需要决定' }],
    }),
  );
  await store.pg.sql`INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,title,state,is_draft,is_bot_pr,author_login,base_ref,head_ref,head_sha,mergeable_state,created_at,merged_at,closed_at,updated_at)
    VALUES('101',208,'Merged delivery PR','merged',0,1,'bot','main','bot/issue-208','6666666666666666666666666666666666666666','clean','2026-11-21T07:00:00.000Z','2026-11-22T07:00:00.000Z','2026-11-22T07:00:00.000Z','2026-11-22T07:00:00.000Z')`;

  // Foreign repo #301
  await seedPr('202', 301, 'Secret repo PR', 'open', 0, '2026-11-22T08:00:00.000Z');

  return { h, admin, password };
}

async function login(page, h, password, username = 'administrator', hash = '#/projects') {
  await page.goto(h.admin + '/' + hash);
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('#workspace')).toBeVisible();
}

const row = (page, type, number) => page.locator(`.work-row[data-object-type="${type}"][data-object-number="${number}"]`);
const toggle = (page, type, number) => row(page, type, number).locator('.work-toggle');
const tabCount = (page, key) => page.locator(`[data-tab-count="${key}"]`);

test('任务 lists PRs with their stages, filters and history across desktop & mobile, and the retired board addresses lead away (#1222)', async ({ page, browser }) => {
  test.setTimeout(120000);
  const { h, admin, password } = await fixture();
  const memberPassword = testPassword();
  await admin('/api/users', 'POST', { username: 'proj-admin', password: memberPassword, repository_ids: ['101'] });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  try {
    // 1. All-projects shell: no "任务看板" on desktop sidebar or mobile bottom nav
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, h, password, 'administrator', '#/projects');
    await expect(page.locator('.project-list-row[data-repository-id="101"]')).toBeVisible();
    await expect(page.locator('#tabs').getByRole('link', { name: '任务看板', exact: true })).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#console-mobile-nav a')).toHaveText(['待处理', '项目', '任务', '助手']);
    await page.setViewportSize({ width: 1440, height: 900 });

    // Legacy global routes redirect cleanly to #/projects
    for (const legacy of ['#/board', '#/reviews', '#/developments']) {
      await page.goto(h.admin + '/' + legacy);
      await expect(page).toHaveURL(/#\/projects$/);
    }

    // 2. A saved overview/prs opens the whole list: 6 open things and 2 finished PRs.
    await page.goto(h.admin + '/#/projects/101/overview/prs');
    await expect(page).toHaveURL(/#\/projects\/101\/tasks\/all$/);
    await expect(page.locator('.work-row')).toHaveCount(8);
    await expect(tabCount(page, 'done')).toHaveText('2');
    // The bot's PRs #201 and #202 are on the rows of their Issues; a PR of a person is a row of its own.
    await expect(row(page, 'pr', 201)).toHaveCount(0);
    await expect(row(page, 'pr', 202)).toHaveCount(0);
    await expect(row(page, 'issue', 101)).toHaveAttribute('data-work-bucket', 'needs_human');
    await expect(row(page, 'issue', 102)).toHaveAttribute('data-work-bucket', 'bot_working');
    await expect(row(page, 'pr', 204).locator('.work-status')).toHaveText('等你检视与批准');
    // A draft has not reached the later stages.
    await expect(row(page, 'pr', 205).locator('.work-status')).toHaveText('草稿中（等作者转正）');

    // 3. The open row shows the delivery with its folded history, and keeps what the reader unfolded while a sibling
    // opens and while the list is read again (#625).
    await toggle(page, 'pr', 204).click();
    const chain204 = page.locator('[data-delivery-chain="pr:204"]');
    await expect(chain204).toBeVisible();
    await expect(chain204).not.toContainText('关联 PR（0）');
    await expect(chain204).not.toContainText('暂无关联 PR');
    await expect(chain204).toContainText('检视 PR #204');
    await expect(page.locator('[data-stage-state="not_started"]').first()).toBeVisible();
    const history = chain204.locator('[data-stage-history="review"]');
    await history.locator('summary').click();
    await expect(history).toContainText('检视已通过，无需额外修订');
    await toggle(page, 'pr', 205).click();
    await expect(page.locator('[data-delivery-chain="pr:205"]')).toBeVisible();
    await expect(page.locator('[data-delivery-chain="pr:205"] [data-stage-state="not_started"]')).toHaveCount(3);
    await expect(history).toHaveAttribute('open', '');
    await seed(h.store, "UPDATE board_objects SET title='Add PR progress view, second title' WHERE repository_id='101' AND object_type='pr' AND object_number=204");
    await expect(row(page, 'pr', 204).locator('.work-title')).toHaveText('Add PR progress view, second title', { timeout: 30000 });
    await expect(history).toHaveAttribute('open', '');
    await toggle(page, 'pr', 205).click();

    // The fixed delivery detail of PR #204
    await row(page, 'pr', 204).locator('.work-title').click();
    await expect(page).toHaveURL(/#\/projects\/101\/delivery\/pr\/204$/);
    await expect(page.getByTestId('delivery-mainline-detail')).toContainText('现在在做什么');
    await page.getByRole('link', { name: '← 返回任务', exact: true }).click();
    await expect(page).toHaveURL(/#\/projects\/101\/tasks$/);
    await expect(row(page, 'issue', 101)).toBeVisible();

    // 4. Filters: chosen in the panel, kept in the address, and taken off again above the list.
    await page.getByTestId('work-tab-all').click();
    await expect(page.locator('.work-row')).toHaveCount(8);
    const filter = page.locator('.work-filter-menu > summary');
    await filter.click();
    await page.locator('[data-work-filter="origin"][data-work-value="bot"]').click();
    await expect(page).toHaveURL(/#\/projects\/101\/tasks\/all\?origin=bot$/);
    await expect(row(page, 'issue', 101)).toBeVisible();
    await expect(row(page, 'issue', 102)).toBeVisible();
    await expect(row(page, 'pr', 204)).toHaveCount(0);
    await page.locator('[data-work-filter="origin"][data-work-value="human"]').click();
    await expect(row(page, 'pr', 204)).toBeVisible();
    await expect(row(page, 'issue', 101)).toHaveCount(0);
    await page.locator('[data-work-filter="type"][data-work-value="issue"]').click();
    await expect(page.locator('.work-row')).toHaveCount(0);
    await expect(page.locator('.work-rows')).toContainText('没有符合条件的任务');
    await page.keyboard.press('Escape');
    await page.reload();
    await expect(page.locator('.work-chip')).toHaveText(['Issue×', '人的 PR×']);
    await page.locator('.work-active').getByRole('button', { name: '清空筛选', exact: true }).click();
    await expect(page).toHaveURL(/#\/projects\/101\/tasks\/all$/);
    await expect(page.locator('.work-row')).toHaveCount(8);

    const search = page.getByLabel('标题或编号', { exact: true });
    await search.fill('#205');
    await expect(page.locator('.work-row')).toHaveCount(1);
    await expect(row(page, 'pr', 205)).toBeVisible();
    await search.fill('');
    await expect(page.locator('.work-row')).toHaveCount(8);

    // 5. Finished PRs stay in 已完成 and never count as waiting for a person (#608).
    await page.getByTestId('work-tab-done').click();
    await expect(page.locator('.work-row')).toHaveCount(2);
    await expect(row(page, 'pr', 207).locator('.work-status')).toHaveText('已结束');
    await expect(row(page, 'pr', 208).locator('.work-status')).toHaveText('已合入');
    await toggle(page, 'pr', 208).click();
    const chain208 = page.locator('[data-delivery-chain="pr:208"]');
    await expect(chain208).toContainText('旧版本结论');
    await expect(chain208).toContainText('当时指出：旧提交上需要决定');
    await expect(chain208).not.toContainText('需人工处理：旧提交上需要决定');
    await expect(chain208).toContainText('检视 PR #208');
    await expect(chain208).not.toContainText('review.pr #208');

    // 6. Phone widths: no horizontal overflow, 44px targets, and an open row fits.
    await page.getByTestId('work-tab-all').click();
    await expect(page.locator('.work-row')).toHaveCount(8);
    for (const width of [390, 320, 768]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#console-mobile-nav a')).toHaveText(['待处理', '项目', '任务', '助手']);
    for (const link of await page.locator('#console-mobile-nav a').all()) {
      const box = await link.boundingBox();
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.width).toBeGreaterThanOrEqual(44);
    }
    expect((await toggle(page, 'issue', 101).boundingBox()).height).toBeGreaterThanOrEqual(44);
    await toggle(page, 'pr', 204).click();
    await expect(page.locator('[data-delivery-chain="pr:204"]')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // 7. The fixed delivery detail keeps expanded folds across its 5 s polls (#625)
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.clock.install();
    let detailPolls = 0;
    const onDetailReq = req => {
      if (new URL(req.url()).pathname === '/api/board/delivery-progress/101/pr/204') detailPolls++;
    };
    // Counted when the answer has arrived: only then the next poll is scheduled.
    page.on('requestfinished', onDetailReq);
    await page.goto(h.admin + '/#/projects/101/delivery/pr/204');
    await expect(page.getByTestId('delivery-mainline-detail')).toContainText('现在在做什么');
    const detailReviewFold = page.locator('[data-stage-history="review"]');
    const detailChecksFold = page.locator('[data-other-checks-fold="204"]');
    await detailReviewFold.locator('summary').click();
    await detailChecksFold.locator('summary').click();
    await expect(detailReviewFold).toHaveAttribute('open', '');
    await expect(detailChecksFold).toHaveAttribute('open', '');
    const readsBeforePoll = detailPolls;
    await page.clock.runFor(5500);
    await expect.poll(() => detailPolls).toBeGreaterThan(readsBeforePoll);
    await expect(detailReviewFold).toHaveAttribute('open', '');
    await expect(detailChecksFold).toHaveAttribute('open', '');
    await seed(h.store, "UPDATE board_objects SET title='PR 204 live refreshed' WHERE repository_id='101' AND object_type='pr' AND object_number=204");
    // The next poll is scheduled only once the previous answer is drawn, so a single move of the clock can come too early.
    const refreshed = page.getByTestId('delivery-mainline-detail').getByText('PR 204 live refreshed');
    await expect.poll(async () => { if (!await refreshed.count()) await page.clock.runFor(5500); return refreshed.count(); }).toBeGreaterThan(0);
    await expect(detailReviewFold).toHaveAttribute('open', '');
    await expect(detailChecksFold).toHaveAttribute('open', '');
    page.off('requestfinished', onDetailReq);

    // 8. A project administrator sees the same list and nothing of another project.
    const memberCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const memberPage = await memberCtx.newPage();
    memberPage.on('pageerror', e => errors.push(e.message));
    try {
      await login(memberPage, h, memberPassword, 'proj-admin', '#/projects/101/overview/prs');
      await expect(memberPage).toHaveURL(/#\/projects\/101\/tasks\/all$/);
      await expect(memberPage.locator('.work-row')).toHaveCount(8);
      await expect(memberPage.locator('.work-rows')).not.toContainText('Secret repo PR');
      await memberPage.goto(h.admin + '/#/projects/202/tasks');
      await expect(memberPage.locator('#project-page')).toContainText('403');
    } finally {
      await memberCtx.close();
    }

    expect(errors).toEqual([]);
  } finally {
    await h.stop();
  }
});
