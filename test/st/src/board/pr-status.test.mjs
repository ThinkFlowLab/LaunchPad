import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { removeProjectRecords } from '../../../../dist/projects/removal.js';

import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
async function fixture(t) {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await repository(admin, a.id, '202');
  return { h, admin, a };
}

async function seedPr(store, repo, number, title, { state = 'open', draft = 0, lastSeen = '2026-11-20T10:00:00.000Z' } = {}) {
  await seed(store, `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,title_at,state_at,draft_at,last_seen)
     VALUES(?,'pr',?,?,?,?,?,?,?,?)
     ON CONFLICT(repository_id,object_type,object_number) DO UPDATE SET title=excluded.title,github_state=excluded.github_state,draft=excluded.draft,last_seen=excluded.last_seen`,
    repo, number, title, state, draft, lastSeen, lastSeen, lastSeen, lastSeen,
  );
}

test('board prs projects all 7 statuses including ready_for_human_review, Bot PR source Issue link, CI checks, filters, detail chain and scope isolation (#1222)', async t => {
  const { h, admin } = await fixture(t);
  const store = h.store;

  // #10: ready_for_human_review Bot PR with source Issue #1, diff stats, workflows_touched and passing CI
  await seedPr(store, '101', 10, 'Fix cache eviction crash', { lastSeen: '2026-11-20T11:30:00.000Z' });
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES('t-iss-1','101','development.issue','pr_opened','开发 Issue #1','{}',?,1,'2026-11-20T09:00:00.000Z','2026-11-20T09:30:00.000Z')`,
    JSON.stringify({ pr_number: 10, pr_url: 'https://github.com/org/repo/pull/10', diff_files_count: 3, workflows_touched: true }),
  );
  await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',10,'pr-10','999','101','bot/issue-1','1111111111111111111111111111111111111111','t-iss-1',1)`);
  await seed(store, `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at) VALUES('101','1111111111111111111111111111111111111111','ci:unit','unit','completed','success','https://github.com/org/repo/runs/1','2026-11-20T11:25:00.000Z')`,
  );
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,head_sha,created_at,updated_at) VALUES('t-pr-rev-10','101','task.request','succeeded','检视 PR #10',?,?,10,'1111111111111111111111111111111111111111','2026-11-20T11:00:00.000Z','2026-11-20T11:20:00.000Z')`,
    JSON.stringify({ target: { type: 'pr', number: 10 }, executor_role: 'reviewer', delivery: 'review' }),
    JSON.stringify({ review_delivery: { conclusion: 'ready_for_development', recommendation: 'LGTM, all checks green.' } }),
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-pr-rev-10', JSON.stringify(['review']), '2026-11-20T11:00:00.000Z');

  // #11: revising (Bot PR actively being revised)
  await seedPr(store, '101', 11, 'Add retry backoff option', { lastSeen: '2026-11-20T11:20:00.000Z' });
  await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',11,'pr-11','999','101','bot/issue-2','2222222222222222222222222222222222222222','t-iss-2',0)`);
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,created_at,updated_at) VALUES('t-pr-dev-11','101','task.request','implementing','跟进修改 PR #11',?,11,'2026-11-20T11:10:00.000Z','2026-11-20T11:20:00.000Z')`,
    JSON.stringify({ target: { type: 'pr', number: 11 }, executor_role: 'dev', intent: 'development' }),
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-pr-dev-11', JSON.stringify(['pull_request']), '2026-11-20T11:10:00.000Z');

  // #12: reviewing (external PR currently being reviewed)
  await seedPr(store, '101', 12, 'Refactor logging format', { lastSeen: '2026-11-20T11:15:00.000Z' });
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at,updated_at) VALUES('t-pr-rev-12','101','review.pr','running','检视 PR #12',12,'2026-11-20T11:10:00.000Z','2026-11-20T11:15:00.000Z')`,
  );

  // #13: needs_attention via failed CI on external PR
  await seedPr(store, '101', 13, 'Update dependencies', { lastSeen: '2026-11-20T11:10:00.000Z' });
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,head_sha,created_at,updated_at) VALUES('t-pr-rev-13','101','review.pr','succeeded','检视 PR #13',?,13,'3333333333333333333333333333333333333333','2026-11-20T11:00:00.000Z','2026-11-20T11:05:00.000Z')`,
    JSON.stringify({ conclusion: 'ready_for_development', recommendation: 'Code looks fine.' }),
  );
  await seed(store, `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at) VALUES('101','3333333333333333333333333333333333333333','ci:e2e','e2e','completed','failure','https://github.com/org/repo/runs/3','2026-11-20T11:10:00.000Z')`,
  );

  // #14: needs_attention via human_decision_required review (and later routine reviewer reply must NOT flip it)
  await seedPr(store, '101', 14, 'Change public API response', { lastSeen: '2026-11-20T11:05:00.000Z' });
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES('t-pr-rev-14','101','task.request','succeeded','检视 PR #14',?,?,14,'2026-11-20T10:40:00.000Z','2026-11-20T10:50:00.000Z')`,
    JSON.stringify({ target: { type: 'pr', number: 14 }, executor_role: 'reviewer', delivery: 'review' }),
    JSON.stringify({
      conclusion: 'human_decision_required',
      recommendation: 'Breaking schema change.',
      findings: [{ id: 'F1', format: 'discussion', body: 'Breaks v1', requires_human_decision: true, human_action: '请确认是否保留兼容字段' }],
    }),
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-pr-rev-14', JSON.stringify(['review']), '2026-11-20T10:40:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES('t-pr-reply-14','101','task.request','succeeded','回复 PR 评论',?,?,14,'2026-11-20T11:00:00.000Z','2026-11-20T11:05:00.000Z')`,
    JSON.stringify({ target: { type: 'pr', number: 14 }, executor_role: 'reviewer' }),
    JSON.stringify({ summary: 'Thanks.' }),
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-pr-reply-14', JSON.stringify(['github']), '2026-11-20T11:00:00.000Z');

  // #15: draft PR
  await seedPr(store, '101', 15, 'WIP experimental parser', { draft: 1, lastSeen: '2026-11-20T10:30:00.000Z' });

  // #16: pending PR (never reviewed)
  await seedPr(store, '101', 16, 'Add unit test for utils', { lastSeen: '2026-11-20T10:20:00.000Z' });

  // #18: reviewed human PR
  await seedPr(store, '101', 18, 'Human docs improvement', { lastSeen: '2026-11-20T10:25:00.000Z' });
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,created_at,updated_at) VALUES('t-pr-rev-18','101','review.pr','succeeded','检视 PR #18',?,18,'2026-11-20T10:20:00.000Z','2026-11-20T10:25:00.000Z')`,
    JSON.stringify({ conclusion: 'ready_for_development', recommendation: 'Docs look clean and clear.' }),
  );

  // #17: closed PR (excluded by default)
  await seedPr(store, '101', 17, 'Merged old PR', { state: 'closed', lastSeen: '2026-11-20T09:00:00.000Z' });

  // #20 on repo 202
  await seedPr(store, '202', 20, 'Foreign repo PR', { lastSeen: '2026-11-20T10:00:00.000Z' });

  const list = await admin('/api/board/prs?repository_id=101');
  assert.equal(list.status, 200);
  assert.deepEqual(list.value.counts, {
    all: 8,
    ready_for_human_review: 1,
    needs_attention: 2,
    revising: 1,
    reviewing: 1,
    reviewed: 1,
    draft: 1,
    pending: 1,
    merged: 0,
    closed_unmerged: 0,
    bot_pr: 2,
    high_risk_stale: 0,
    conflicted: 0,
  });

  const byNum = new Map(list.value.prs.map(p => [p.number, p]));
  assert.equal(byNum.get(10).status, 'ready_for_human_review');
  assert.equal(byNum.get(10).is_bot_pr, true);
  assert.equal(byNum.get(10).diff_files_count, 3);
  assert.equal(byNum.get(10).workflows_touched, true);
  assert.equal(byNum.get(10).bot_pr.source_issue_number, 1);
  assert.equal(byNum.get(10).checks.passed, 1);
  assert.equal(byNum.get(11).status, 'revising');
  assert.equal(byNum.get(11).is_bot_pr, true);
  assert.equal(byNum.get(12).status, 'reviewing');
  assert.equal(byNum.get(13).status, 'needs_attention');
  assert.match(byNum.get(13).reason, /1 项失败/);
  assert.match(byNum.get(13).reason, /e2e/);
  assert.deepEqual(byNum.get(13).checks.failed_names, ['e2e']);
  assert.equal(byNum.get(14).status, 'needs_attention');
  assert.match(byNum.get(14).reason, /保留兼容字段/);
  assert.equal(byNum.get(15).status, 'draft');
  assert.equal(byNum.get(16).status, 'pending');
  assert.equal(byNum.get(18).status, 'reviewed');

  // bot_only filter
  const botOnly = await admin('/api/board/prs?repository_id=101&bot_only=1');
  assert.equal(botOnly.status, 200);
  assert.deepEqual(botOnly.value.prs.map(p => p.number).sort((a, b) => a - b), [10, 11]);
  assert.equal(botOnly.value.counts.all, 2);

  // include_closed, status filter & search
  assert.equal((await admin('/api/board/prs?repository_id=101&include_closed=1')).value.counts.all, 9);
  assert.deepEqual((await admin('/api/board/prs?repository_id=101&status=ready_for_human_review')).value.prs.map(p => p.number), [10]);
  assert.deepEqual((await admin('/api/board/prs?repository_id=101&status=draft')).value.prs.map(p => p.number), [15]);
  assert.deepEqual((await admin('/api/board/prs?repository_id=101&q=%2314')).value.prs.map(p => p.number), [14]);
  assert.deepEqual((await admin('/api/board/prs?repository_id=101&q=eviction')).value.prs.map(p => p.number), [10]);

  // Detail chain
  const detail = await admin('/api/board/prs/101/14');
  assert.equal(detail.status, 200);
  assert.equal(detail.value.pr.status, 'needs_attention');
  assert.equal(detail.value.tasks_total, 2);
  assert.equal(detail.value.tasks_truncated, false);
  assert.equal(detail.value.dispatch_events_total, 0);
  assert.equal(detail.value.dispatch_events_truncated, false);

  // Invalid inputs
  assert.equal((await admin('/api/board/prs?status=bogus')).status, 400);
  assert.equal((await admin('/api/board/prs?bot_only=maybe')).status, 400);
  assert.equal((await admin('/api/board/prs/101/999')).status, 404);

  // Scope isolation & revocation
  const password = testPassword();
  const user = (await admin('/api/users', 'POST', { username: 'pr-member', password, repository_ids: ['101'] })).value.user;
  const member = h.client();
  await member('/api/auth/login', 'POST', { username: 'pr-member', password });
  assert.equal((await member('/api/board/prs?repository_id=101')).status, 200);
  assert.equal((await member('/api/board/prs?repository_id=202')).status, 403);
  assert.equal((await member('/api/board/prs/202/20')).status, 403);
  await admin('/api/project-admin-assignments', 'PUT', { user_id: user.id, repository_ids: [] });
  assert.equal((await member('/api/board/prs?repository_id=101')).status, 403);

  // Project deletion cleans up board_pr_tasks
  assert.ok(copyGet(store, "SELECT count(*) n FROM board_pr_tasks WHERE repository_id='101'").n > 0);
  await removeProjectRecords(store, '101', { files: false });
  assert.equal(copyGet(store, "SELECT count(*) n FROM board_pr_tasks WHERE repository_id='101'").n, 0);
});

test('board prs reflects newer completed revision as pending re-review and selects CI checks from the newest head SHA (#1222)', async t => {
  const { h, admin } = await fixture(t);
  const store = h.store;

  // #30: review finished with human_decision_required at 09:10, then revision task succeeded at 09:40 -> pending re-review
  await seedPr(store, '101', 30, 'Fix race after review feedback', { lastSeen: '2026-11-20T09:40:00.000Z' });
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,head_sha,created_at,updated_at)
     VALUES('t-pr-30-rev','101','review.pr','succeeded','检视 PR #30',?,30,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','2026-11-20T09:00:00.000Z','2026-11-20T09:10:00.000Z')`,
    JSON.stringify({ conclusion: 'human_decision_required', recommendation: 'Needs changes.' }),
  );
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,created_at,updated_at)
     VALUES('t-pr-30-dev','101','development.pr','succeeded','修订 PR #30',30,'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','2026-11-20T09:20:00.000Z','2026-11-20T09:40:00.000Z')`,
  );

  // #31: older development.pr failed CI on head cccc..., newer review.pr succeeded on head dddd... with green CI -> reviewed, passed=1
  await seedPr(store, '101', 31, 'Adopt latest head checks on re-review', { lastSeen: '2026-11-20T10:30:00.000Z' });
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,created_at,updated_at)
     VALUES('t-pr-31-dev','101','development.pr','succeeded','修订 PR #31',31,'cccccccccccccccccccccccccccccccccccccccc','2026-11-20T10:00:00.000Z','2026-11-20T10:10:00.000Z')`,
  );
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,head_sha,created_at,updated_at)
     VALUES('t-pr-31-rev','101','review.pr','succeeded','检视 PR #31',?,31,'dddddddddddddddddddddddddddddddddddddddd','2026-11-20T10:20:00.000Z','2026-11-20T10:30:00.000Z')`,
    JSON.stringify({ conclusion: 'ready_for_development', recommendation: 'Looks good on latest head.' }),
  );
  await seed(store, `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at) VALUES
      ('101','cccccccccccccccccccccccccccccccccccccccc','ci:unit','unit','completed','failure','https://github.com/org/repo/runs/10','2026-11-20T10:11:00.000Z'),
      ('101','dddddddddddddddddddddddddddddddddddddddd','ci:unit','unit','completed','success','https://github.com/org/repo/runs/11','2026-11-20T10:31:00.000Z')`,
  );

  const list = await admin('/api/board/prs?repository_id=101');
  assert.equal(list.status, 200);
  const byNum = new Map(list.value.prs.map(p => [p.number, p]));

  assert.equal(byNum.get(30).status, 'pending');
  assert.match(byNum.get(30).reason, /等待重新检视/);

  assert.equal(byNum.get(31).status, 'reviewed');
  assert.equal(byNum.get(31).checks.failed, 0);
  assert.equal(byNum.get(31).checks.passed, 1);
  assert.match(byNum.get(31).reason, /Looks good on latest head/);
});

test('board prs links Bot PR source_task_id into status and detail chain and lists failed check names', async t => {
  const { h, admin } = await fixture(t);
  const store = h.store;
  const sha2152 = '5'.repeat(40);
  const sha2153 = '6'.repeat(40);
  const sha2154 = '7'.repeat(40);
  const sha2155 = '8'.repeat(40);

  // #2152: Bot PR opened by Issue #2142 task.request that is still active (retry_wait / manager_deferred) with 0 board_pr_tasks rows and 3 failed checks
  await seedPr(store, '101', 2152, 'Fix benchmark prompt loader', { lastSeen: '2026-11-20T12:00:00.000Z' });
  await seed(
    store,
    `INSERT INTO tasks(id,repository_id,kind,status,error_code,summary,input,result,object_number,created_at,updated_at)
     VALUES('t-iss-2142','101','task.request','retry_wait','manager_deferred','处理 Issue #2142 并跟进 PR #2152',?,?,2142,'2026-11-20T10:00:00.000Z','2026-11-20T12:05:00.000Z')`,
    JSON.stringify({ target: { type: 'issue', number: 2142 }, intent: 'development' }),
    JSON.stringify({ pr_number: 2152, pr_url: 'https://github.com/org/repo/pull/2152' }),
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-iss-2142', JSON.stringify(['pull_request']), '2026-11-20T10:00:00.000Z');
  await seed(
    store,
    `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
     VALUES('101',2152,'pr-2152','999','101','bot/issue-2142',?,'t-iss-2142',0)`,
    sha2152,
  );
  await seed(
    store,
    `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at) VALUES
      ('101',?,'ci:build','build','completed','success','https://github.com/org/repo/runs/100','2026-11-20T12:01:00.000Z'),
      ('101',?,'ci:l1','L1 (static checks)','completed','failure','https://github.com/org/repo/runs/101','2026-11-20T12:01:00.000Z'),
      ('101',?,'ci:gate','merge-gate','completed','failure','https://github.com/org/repo/runs/102','2026-11-20T12:01:00.000Z'),
      ('101',?,'ci:main','CI','completed','failure','https://github.com/org/repo/runs/103','2026-11-20T12:01:00.000Z')`,
    sha2152, sha2152, sha2152, sha2152,
  );
  await seed(
    store,
    `INSERT INTO dispatch_threads(thread_key,repository_id,object_type,object_number,messages,summary,active_task_id,updated_at)
     VALUES('101:issue:2142','101','issue',2142,'[]','Issue #2142 与 PR #2152 正在第 2 轮跟进','t-iss-2142','2026-11-20T12:05:00.000Z')`,
  );

  // #2153: freshly opened Bot PR (pr_opened, revisions=0, green CI, no review, no filter) -> pending with accurate initial-PR copy
  await seedPr(store, '101', 2153, 'Add telemetry metrics', { lastSeen: '2026-11-20T11:50:00.000Z' });
  await seed(
    store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,created_at,updated_at)
     VALUES('t-iss-2143','101','development.issue','pr_opened','开发 Issue #2143',?,2143,'2026-11-20T11:30:00.000Z','2026-11-20T11:50:00.000Z')`,
    JSON.stringify({ pr_number: 2153 }),
  );
  await seed(
    store,
    `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
     VALUES('101',2153,'pr-2153','999','101','bot/issue-2143',?,'t-iss-2143',0)`,
    sha2153,
  );
  await seed(
    store,
    `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at)
     VALUES('101',?,'ci:unit','unit','completed','success','https://github.com/org/repo/runs/110','2026-11-20T11:51:00.000Z')`,
    sha2153,
  );

  // #2154: freshly opened Bot PR with filtered intake dispatch -> preserves filter reason
  await seedPr(store, '101', 2154, 'Filtered initial bot PR', { lastSeen: '2026-11-20T11:40:00.000Z' });
  await seed(
    store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,created_at,updated_at)
     VALUES('t-iss-2144','101','development.issue','pr_opened','开发 Issue #2144',?,2144,'2026-11-20T11:20:00.000Z','2026-11-20T11:40:00.000Z')`,
    JSON.stringify({ pr_number: 2154 }),
  );
  await seed(
    store,
    `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
     VALUES('101',2154,'pr-2154','999','101','bot/issue-2144',?,'t-iss-2144',0)`,
    sha2154,
  );
  await seed(
    store,
    `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,decision,reason,created_at,decided_at)
     VALUES('ev-2154','101','k-2154','pull_request.opened','github','pr',2154,'PR #2154 opened','{}','[]','filtered','ignore','规则跳过自动检视','2026-11-20T11:41:00.000Z','2026-11-20T11:41:00.000Z')`,
  );

  // #2155: standalone/scheduled Bot PR whose source_task_id is NOT in board_issue_tasks
  await seedPr(store, '101', 2155, 'Nightly dependency bump', { lastSeen: '2026-11-20T11:30:00.000Z' });
  await seed(
    store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,created_at,updated_at)
     VALUES('t-sched-2155','101','task.request','implementing','定时修复依赖 PR #2155',?,'2026-11-20T11:00:00.000Z','2026-11-20T12:04:00.000Z')`,
    JSON.stringify({ request: 'Nightly fix' }),
  );
  await seed(
    store,
    `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
     VALUES('101',2155,'pr-2155','999','101','bot/nightly-2155',?,'t-sched-2155',0)`,
    sha2155,
  );
  await seed(
    store,
    `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at)
     VALUES('101',?,'ci:lint','lint','completed','failure','https://github.com/org/repo/runs/120','2026-11-20T12:02:00.000Z')`,
    sha2155,
  );

  const list1 = await admin('/api/board/prs?repository_id=101');
  assert.equal(list1.status, 200);
  const byNum1 = new Map(list1.value.prs.map(p => [p.number, p]));

  assert.equal(byNum1.get(2152).status, 'revising');
  assert.equal(byNum1.get(2152).development.task_id, 't-iss-2142');
  assert.equal(byNum1.get(2152).development.status, 'retry_wait');
  assert.match(byNum1.get(2152).reason, /正在跟进修改 PR.*CI 3 项失败/);
  assert.deepEqual(byNum1.get(2152).checks.failed_names, ['CI', 'L1 (static checks)', 'merge-gate']);
  assert.equal(list1.value.counts.revising, 2);
  assert.equal(list1.value.counts.needs_attention, 0);

  assert.equal(byNum1.get(2153).status, 'ready_for_human_review');
  assert.match(byNum1.get(2153).reason, /已由 bot 交付，待人工检视与合入（CI 1\/1 通过）/);
  assert.equal(byNum1.get(2154).status, 'ready_for_human_review');
  assert.match(byNum1.get(2154).reason, /规则跳过自动检视/);

  assert.equal(byNum1.get(2155).status, 'revising');
  assert.equal(byNum1.get(2155).development.task_id, 't-sched-2155');
  assert.match(byNum1.get(2155).reason, /正在跟进修改 PR.*CI 1 项失败/);

  // Detail chain for #2152 includes Issue source_task_id and falls back to Issue dispatch thread summary
  const detail2152 = await admin('/api/board/prs/101/2152');
  assert.equal(detail2152.status, 200);
  assert.equal(detail2152.value.pr.status, 'revising');
  assert.equal(detail2152.value.tasks_total, 1);
  assert.equal(detail2152.value.tasks_truncated, false);
  assert.equal(detail2152.value.tasks[0].id, 't-iss-2142');
  assert.equal(detail2152.value.tasks[0].role_kind, 'development');
  assert.equal(detail2152.value.thread_summary, 'Issue #2142 与 PR #2152 正在第 2 轮跟进');

  // Detail chain for standalone/scheduled #2155 also includes its source_task_id
  const detail2155 = await admin('/api/board/prs/101/2155');
  assert.equal(detail2155.status, 200);
  assert.equal(detail2155.value.tasks_total, 1);
  assert.equal(detail2155.value.tasks[0].id, 't-sched-2155');
  assert.equal(detail2155.value.tasks[0].role_kind, 'development');

  // Transition #2152 source task to blocked (needs_help) -> needs_attention with task failure cause (not generic CI fallback)
  await seed(
    store,
    `UPDATE tasks SET status='needs_help', error_code='manager_needs_help', updated_at='2026-11-20T12:10:00.000Z' WHERE id='t-iss-2142'`,
  );
  const list2 = await admin('/api/board/prs?repository_id=101');
  const pr2152Blocked = list2.value.prs.find(p => p.number === 2152);
  assert.equal(pr2152Blocked.status, 'needs_attention');
  assert.equal(pr2152Blocked.development.status, 'needs_help');
  assert.doesNotMatch(pr2152Blocked.reason, /必需检查存在/);

  // Transition #2152 source task back to pr_opened while 4 checks remain failed -> needs_attention naming top 3 checks + "等"
  await seed(
    store,
    `UPDATE tasks SET status='pr_opened', error_code=NULL, updated_at='2026-11-20T12:15:00.000Z' WHERE id='t-iss-2142'`,
  );
  await seed(
    store,
    `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at)
     VALUES('101',?,'ci:zlint','z-lint','completed','failure','https://github.com/org/repo/runs/104','2026-11-20T12:15:00.000Z')`,
    sha2152,
  );
  const list3 = await admin('/api/board/prs?repository_id=101');
  const pr2152CiFail = list3.value.prs.find(p => p.number === 2152);
  assert.equal(pr2152CiFail.status, 'needs_attention');
  assert.equal(pr2152CiFail.checks.failed, 4);
  assert.deepEqual(pr2152CiFail.checks.failed_names, ['CI', 'L1 (static checks)', 'merge-gate', 'z-lint']);
  assert.match(pr2152CiFail.reason, /必需检查存在 4 项失败（共 5 项）：CI、L1 \(static checks\)、merge-gate 等/);
});

test('board prs distinguishes merged and closed_unmerged terminal states, excludes them from open queues, and marks stale reviews (#608)', async t => {
  const { h, admin } = await fixture(t);
  const store = h.store;
  const shaOld = 'a'.repeat(40);
  const shaNew = 'b'.repeat(40);

  // #40: merged PR with an older human_decision_required review -> status=merged (never pending / needs_attention), human_decision=null
  await seedPr(store, '101', 40, 'Merged bot delivery PR', { state: 'closed', lastSeen: '2026-11-20T11:00:00.000Z' });
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,head_sha,created_at,updated_at)
     VALUES('t-pr-40-rev','101','review.pr','succeeded','review.pr #40',?,40,?,'2026-11-20T09:00:00.000Z','2026-11-20T09:10:00.000Z')`,
    JSON.stringify({
      conclusion: 'human_decision_required',
      recommendation: 'Old blocker before merge.',
      findings: [{ id: 'F1', format: 'discussion', body: 'Old gate concern', requires_human_decision: true, human_action: '请决定是否放行 gate 检查' }],
    }),
    shaOld,
  );
  await store.pg.sql`INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,title,state,is_draft,is_bot_pr,author_login,base_ref,head_ref,head_sha,mergeable_state,created_at,merged_at,closed_at,updated_at)
    VALUES('101',40,'Merged bot delivery PR','merged',0,1,'bot','main','bot/issue-4',${shaNew},'clean','2026-11-20T08:00:00.000Z','2026-11-20T12:00:00.000Z','2026-11-20T12:00:00.000Z','2026-11-20T12:00:00.000Z')`;

  // #41: closed without merge -> status=closed_unmerged (never pending / needs_attention)
  await seedPr(store, '101', 41, 'Abandoned PR closed unmerged', { state: 'closed', lastSeen: '2026-11-20T10:00:00.000Z' });
  await store.pg.sql`INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,title,state,is_draft,is_bot_pr,author_login,base_ref,head_ref,head_sha,mergeable_state,created_at,merged_at,closed_at,updated_at)
    VALUES('101',41,'Abandoned PR closed unmerged','closed',0,0,'alice','main','feat/abandoned',${shaOld},'clean','2026-11-20T08:00:00.000Z',NULL,'2026-11-20T10:30:00.000Z','2026-11-20T10:30:00.000Z')`;

  // #42: board_objects still says 'open', but pr_lifecycle_metrics knows it is merged -> hidden when include_closed=0, merged when include_closed=1
  await seedPr(store, '101', 42, 'Stale board_objects merged PR', { state: 'open', lastSeen: '2026-11-20T11:30:00.000Z' });
  await store.pg.sql`INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,title,state,is_draft,is_bot_pr,author_login,base_ref,head_ref,head_sha,mergeable_state,created_at,merged_at,closed_at,updated_at)
    VALUES('101',42,'Stale board_objects merged PR','merged',0,0,'bob','main','feat/stale',${shaNew},'clean','2026-11-20T08:00:00.000Z','2026-11-20T11:45:00.000Z','2026-11-20T11:45:00.000Z','2026-11-20T11:45:00.000Z')`;

  // #43: open Bot PR whose old review (shaOld) asked for human action, then dev finished on shaNew with passing CI -> ready_for_human_review & review.stale=true
  await seedPr(store, '101', 43, 'Bot PR revised after old review', { state: 'open', lastSeen: '2026-11-20T11:20:00.000Z' });
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at,updated_at)
     VALUES('t-iss-43','101','development.issue','pr_opened','开发 Issue #3',3,'2026-11-20T08:00:00.000Z','2026-11-20T11:10:00.000Z')`);
  await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
     VALUES('101',43,'pr-43','999','101','bot/issue-3',?,'t-iss-43',2)`, shaNew);
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,head_sha,created_at,updated_at)
     VALUES('t-pr-43-rev','101','review.pr','succeeded','review.pr #43',?,43,?,'2026-11-20T09:00:00.000Z','2026-11-20T09:10:00.000Z')`,
    JSON.stringify({
      conclusion: 'human_decision_required',
      recommendation: 'Gate failed on first commit.',
      findings: [{ id: 'F1', format: 'discussion', body: 'Gate check', requires_human_decision: true, human_action: '请决定如何处理 gate 检查' }],
    }),
    shaOld,
  );
  await seed(store, `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at)
     VALUES('101',?,'status:gate','gate','completed','success','https://github.com/org/repo/runs/43','2026-11-20T11:15:00.000Z')`, shaNew);

  // #44: open human PR with old review on shaOld and newer head shaNew in pr_lifecycle_metrics -> pending re-review & review.stale=true
  await seedPr(store, '101', 44, 'Human PR pushed new commit', { state: 'open', lastSeen: '2026-11-20T11:25:00.000Z' });
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,head_sha,created_at,updated_at)
     VALUES('t-pr-44-rev','101','review.pr','succeeded','review.pr #44',?,44,?,'2026-11-20T09:00:00.000Z','2026-11-20T09:10:00.000Z')`,
    JSON.stringify({
      conclusion: 'human_decision_required',
      recommendation: 'Old review comment.',
      findings: [{ id: 'F1', format: 'discussion', body: 'Old issue', requires_human_decision: true, human_action: '旧提交上需要决定' }],
    }),
    shaOld,
  );
  await store.pg.sql`INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,title,state,is_draft,is_bot_pr,author_login,base_ref,head_ref,head_sha,mergeable_state,created_at,updated_at)
    VALUES('101',44,'Human PR pushed new commit','open',0,0,'alice','main','feat/new-commit',${shaNew},'clean','2026-11-20T08:00:00.000Z','2026-11-20T11:25:00.000Z')`;

  // Default open view excludes #40, #41, #42 (including stale board_objects #42)
  const openList = await admin('/api/board/prs?repository_id=101');
  assert.equal(openList.status, 200);
  assert.deepEqual(openList.value.prs.map(p => p.number).sort((a, b) => a - b), [43, 44]);
  assert.equal(openList.value.counts.merged, 0);
  assert.equal(openList.value.counts.closed_unmerged, 0);
  assert.equal(openList.value.counts.needs_attention, 0);
  assert.equal(openList.value.counts.ready_for_human_review, 1);
  assert.equal(openList.value.counts.pending, 1);

  const openByNum = new Map(openList.value.prs.map(p => [p.number, p]));
  assert.equal(openByNum.get(43).status, 'ready_for_human_review');
  assert.equal(openByNum.get(43).review.stale, true);
  assert.equal(openByNum.get(43).review.stale_reason, 'newer_commit');
  assert.equal(openByNum.get(43).review.head_sha, shaOld);
  assert.equal(openByNum.get(43).review.current_head_sha, shaNew);
  assert.equal(openByNum.get(43).human_decision, null);

  assert.equal(openByNum.get(44).status, 'pending');
  assert.match(openByNum.get(44).reason, /已推送新提交（bbbbbbb），等待重新检视/);
  assert.equal(openByNum.get(44).review.stale, true);
  assert.equal(openByNum.get(44).review.stale_reason, 'newer_commit');
  assert.equal(openByNum.get(44).human_decision, null);

  // include_closed=1 classifies #40 & #42 as merged and #41 as closed_unmerged, without polluting pending/needs_attention
  const allList = await admin('/api/board/prs?repository_id=101&include_closed=1');
  assert.equal(allList.status, 200);
  assert.equal(allList.value.counts.all, 5);
  assert.equal(allList.value.counts.merged, 2);
  assert.equal(allList.value.counts.closed_unmerged, 1);
  assert.equal(allList.value.counts.pending, 1);
  assert.equal(allList.value.counts.needs_attention, 0);
  assert.equal(allList.value.counts.ready_for_human_review, 1);

  const allByNum = new Map(allList.value.prs.map(p => [p.number, p]));
  assert.equal(allByNum.get(40).status, 'merged');
  assert.equal(allByNum.get(40).merged, true);
  assert.equal(allByNum.get(40).merged_at, '2026-11-20T12:00:00.000Z');
  assert.equal(allByNum.get(40).human_decision, null);
  assert.equal(allByNum.get(40).review.stale, true);
  assert.equal(allByNum.get(40).review.stale_reason, 'pr_closed');

  assert.equal(allByNum.get(41).status, 'closed_unmerged');
  assert.equal(allByNum.get(41).merged, false);
  assert.equal(allByNum.get(41).closed_at, '2026-11-20T10:30:00.000Z');

  assert.deepEqual((await admin('/api/board/prs?repository_id=101&include_closed=1&status=merged')).value.prs.map(p => p.number).sort((a, b) => a - b), [40, 42]);
  assert.deepEqual((await admin('/api/board/prs?repository_id=101&include_closed=1&status=closed_unmerged')).value.prs.map(p => p.number), [41]);
  assert.deepEqual((await admin('/api/board/prs?repository_id=101&include_closed=1&status=needs_attention')).value.prs, []);
  assert.deepEqual((await admin('/api/board/prs?repository_id=101&include_closed=1&status=pending')).value.prs.map(p => p.number), [44]);

  // PR detail returns merged status, stale review metadata, head_sha on tasks, and linked_issues (never linked_pull_requests)
  const detail43 = await admin('/api/board/prs/101/43');
  assert.equal(detail43.status, 200);
  assert.equal(detail43.value.pr.review.stale, true);
  assert.equal(detail43.value.linked_pull_requests, undefined);
  assert.deepEqual(detail43.value.linked_issues.map(i => [i.number, i.linked_by]), [[3, 'bot_source_issue']]);
  assert.equal(detail43.value.tasks.find(tk => tk.id === 't-pr-43-rev').head_sha, shaOld);

  const detail40 = await admin('/api/board/prs/101/40');
  assert.equal(detail40.status, 200);
  assert.equal(detail40.value.pr.status, 'merged');
  assert.equal(detail40.value.pr.merged_at, '2026-11-20T12:00:00.000Z');

  // #45: closed-then-reopened PR keeps historical closed_at in pr_lifecycle_metrics while state='open' -> stays open, never closed_unmerged
  await seedPr(store, '101', 45, 'Reopened PR with historical closed_at', { state: 'open', lastSeen: '2026-11-20T12:10:00.000Z' });
  await store.pg.sql`INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,title,state,is_draft,is_bot_pr,author_login,base_ref,head_ref,head_sha,mergeable_state,created_at,merged_at,closed_at,updated_at)
    VALUES('101',45,'Reopened PR with historical closed_at','open',0,0,'alice','main','feat/reopened',${shaNew},'clean','2026-11-19T08:00:00.000Z',NULL,'2026-11-19T12:00:00.000Z','2026-11-20T12:10:00.000Z')`;
  const openAfterReopen = await admin('/api/board/prs?repository_id=101');
  const reopened = openAfterReopen.value.prs.find(p => p.number === 45);
  assert.ok(reopened, 'reopened PR must stay visible in default open PR list');
  assert.equal(reopened.status, 'pending');
  assert.equal(reopened.github_state, 'open');
  assert.equal(reopened.closed_at, null);
  assert.equal(openAfterReopen.value.counts.closed_unmerged, 0);
});

test('real pull_request webhooks preserve reopened PRs and keep draft bot PR latest review and CI fresh (#608)', async t => {
  const { h, admin, a } = await fixture(t);
  const store = h.store;
  const shaOld = 'a'.repeat(40);
  const shaNew = 'b'.repeat(40);
  const prHeaders = { 'X-GitHub-Event': 'pull_request' };
  const hook = (delivery, payload) => h.hook(a.path, a.secret, delivery, {
    repository: { id: 101, full_name: 'acme/widgets' },
    ...payload,
  }, prHeaders);

  // 1. Real opened -> closed (unmerged) -> reopened webhooks: historical closed_at must not hide reopened PR
  const pr50 = (overrides = {}) => ({
    number: 50,
    title: 'Reopened via real webhooks',
    state: 'open',
    draft: false,
    merged: false,
    merged_at: null,
    closed_at: null,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    user: { login: 'alice' },
    head: { sha: shaOld, ref: 'feat/reopen' },
    base: { ref: 'main' },
    html_url: 'https://github.com/acme/widgets/pull/50',
    ...overrides,
  });
  await hook('pr-50-open', { action: 'opened', pull_request: pr50() });
  await hook('pr-50-close', {
    action: 'closed',
    pull_request: pr50({ state: 'closed', closed_at: '2026-12-02T00:00:00Z', updated_at: '2026-12-02T00:00:00Z' }),
  });
  await hook('pr-50-reopen', {
    action: 'reopened',
    pull_request: pr50({ state: 'open', closed_at: null, updated_at: '2026-12-03T00:00:00Z' }),
  });

  // Verify the metric row really retained historical closed_at while state returned to 'open'
  const [m50] = await store.pg.sql`SELECT state, closed_at FROM pr_lifecycle_metrics WHERE repository_id='101' AND pr_number=50`;
  assert.equal(m50.state, 'open');
  assert.ok(m50.closed_at, 'historical closed_at is retained on reopen');

  const listAfterReopen = await admin('/api/board/prs?repository_id=101');
  assert.equal(listAfterReopen.status, 200);
  const row50 = listAfterReopen.value.prs.find(p => p.number === 50);
  assert.ok(row50, 'reopened PR must remain in default open PR list');
  assert.equal(row50.status, 'pending');
  assert.equal(row50.github_state, 'open');
  assert.equal(row50.closed_at, null);
  const detail50 = await admin('/api/board/prs/101/50');
  assert.equal(detail50.status, 200);
  assert.equal(detail50.value.pr.status, 'pending');
  assert.equal(detail50.value.pr.closed_at, null);

  // Reopened PR #50 with a human_decision_required review also stays in the collaboration workbench decision queue
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,head_sha,created_at,updated_at)
    VALUES('t-pr-50-rev','101','review.pr','succeeded','检视 PR #50',?,50,?,'2026-12-03T01:00:00Z','2026-12-03T01:05:00Z')`,
    JSON.stringify({
      conclusion: 'human_decision_required',
      recommendation: 'Confirm rollback plan.',
      findings: [{ id: 'F1', format: 'discussion', body: 'Migration change', requires_human_decision: true, human_action: '请确认回滚方案' }],
    }),
    shaOld,
  );
  const wbReopened = await admin('/api/repositories/101/workbench');
  assert.equal(wbReopened.status, 200);
  assert.ok(wbReopened.value.decisions.some(d => d.source_type === 'pr' && d.object_number === 50), 'reopened PR must stay in workbench decision queue');

  // 2. Real draft bot PR opened at shaOld -> synchronize to shaNew -> human_decision_required review on shaNew
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at,updated_at)
    VALUES('t-iss-51','101','development.issue','pr_opened','开发 Issue #51',51,'2026-12-01T00:00:00Z','2026-12-01T00:05:00Z')`);
  await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
    VALUES('101',51,'pr-51','999','101','bot/issue-51',?,'t-iss-51',0)`, shaOld);
  const pr51 = (overrides = {}) => ({
    number: 51,
    title: 'Draft bot PR pushed new commit',
    state: 'open',
    draft: true,
    merged: false,
    merged_at: null,
    closed_at: null,
    created_at: '2026-12-01T00:05:00Z',
    updated_at: '2026-12-01T00:05:00Z',
    user: { login: 'launchpad-bot[bot]' },
    head: { sha: shaOld, ref: 'bot/issue-51' },
    base: { ref: 'main' },
    html_url: 'https://github.com/acme/widgets/pull/51',
    ...overrides,
  });
  await hook('pr-51-open', { action: 'opened', pull_request: pr51() });
  await hook('pr-51-sync', {
    action: 'synchronize',
    pull_request: pr51({ head: { sha: shaNew, ref: 'bot/issue-51' }, updated_at: '2026-12-02T01:00:00Z' }),
  });

  // Confirm bot_pull_requests.sha remained shaOld while observed head advanced to shaNew
  const [bp51] = await store.pg.sql`SELECT sha FROM bot_pull_requests WHERE repository_id='101' AND number=51`;
  assert.equal(bp51.sha, shaOld);

  // Add failing check on stale shaOld and passing check on current shaNew
  await seed(store, `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at)
    VALUES('101',?,'check:unit','unit','completed','failure',NULL,'2026-12-01T00:10:00Z')`, shaOld);
  await seed(store, `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at)
    VALUES('101',?,'check:unit','unit','completed','success',NULL,'2026-12-02T01:05:00Z')`, shaNew);

  // Latest review covers shaNew and asks for a human decision
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,head_sha,created_at,updated_at)
    VALUES('t-pr-51-rev','101','review.pr','succeeded','检视 PR #51',?,51,?,'2026-12-02T01:10:00Z','2026-12-02T01:15:00Z')`,
    JSON.stringify({
      conclusion: 'human_decision_required',
      recommendation: 'Need confirmation on API compatibility.',
      findings: [{ id: 'F1', format: 'discussion', body: 'Schema change', requires_human_decision: true, human_action: '请确认是否保留旧字段' }],
    }),
    shaNew,
  );

  const listDraft = await admin('/api/board/prs?repository_id=101');
  assert.equal(listDraft.status, 200);
  const row51 = listDraft.value.prs.find(p => p.number === 51);
  assert.ok(row51, 'draft bot PR must appear in PR list');
  assert.equal(row51.status, 'needs_attention');
  assert.equal(row51.head_sha, shaNew);
  assert.equal(row51.review.stale, false);
  assert.equal(row51.review.stale_reason, null);
  assert.equal(row51.review.current_head_sha, shaNew);
  assert.ok(row51.human_decision, 'pending human decision on latest draft commit must remain visible');
  assert.deepEqual(row51.checks, { total: 1, passed: 1, failed: 0, running: 0, failed_names: [] });

  const detail51 = await admin('/api/board/prs/101/51');
  assert.equal(detail51.status, 200);
  assert.equal(detail51.value.pr.status, 'needs_attention');
  assert.equal(detail51.value.pr.review.stale, false);
  assert.ok(detail51.value.pr.human_decision);
  assert.deepEqual(detail51.value.pr.checks, { total: 1, passed: 1, failed: 0, running: 0, failed_names: [] });
});
