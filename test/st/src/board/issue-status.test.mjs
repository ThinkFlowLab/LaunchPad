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
  await admin('/api/repositories/101/policy', 'PATCH', { capability_ceiling: 'develop' });
  await admin('/api/repositories/202/policy', 'PATCH', { capability_ceiling: 'comment' });
  return { h, admin, a };
}

async function seedIssue(store, repo, number, title, state = 'open', lastSeen = '2026-11-20T10:00:00.000Z') {
  await seed(store, `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,title_at,state_at,draft_at,last_seen)
     VALUES(?,'issue',?,?,?,0,?,?,?,?)
     ON CONFLICT(repository_id,object_type,object_number) DO UPDATE SET title=excluded.title,github_state=excluded.github_state,last_seen=excluded.last_seen`,
    repo, number, title, state, lastSeen, lastSeen, lastSeen, lastSeen,
  );
}

test('board issues projects all 7 statuses across legacy tasks and #1122 task.request, with counts, filters and detail chain', async t => {
  const { h, admin } = await fixture(t);
  const store = h.store;

  // #1: pr_opened via #1122 task.request + pull_request grant + bot_pull_requests + commit_checks
  await seedIssue(store, '101', 1, 'Fix cache eviction crash', 'open', '2026-11-20T11:00:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    't-rev-1', '101', 'task.request', 'succeeded', '检视 Issue #1',
    JSON.stringify({ target: { type: 'issue', number: 1 }, executor_role: 'reviewer' }),
    JSON.stringify({ review_delivery: { conclusion: 'ready_for_development', recommendation: 'Clear bug with bounded fix.' } }),
    1, '2026-11-20T10:00:00.000Z', '2026-11-20T10:05:00.000Z',
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-rev-1', JSON.stringify(['review']), '2026-11-20T10:00:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    't-dev-1', '101', 'task.request', 'pr_opened', '开发 Issue #1',
    JSON.stringify({ target: { type: 'issue', number: 1 }, executor_role: 'dev' }),
    JSON.stringify({ pr_number: 88, pr_url: 'https://github.com/org/repo/pull/88' }),
    1, '2026-11-20T10:10:00.000Z', '2026-11-20T10:30:00.000Z',
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-dev-1', JSON.stringify(['pull_request']), '2026-11-20T10:10:00.000Z');
  await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',88,'pr-88','999','101','bot/issue-1','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','t-dev-1',0)`);
  await seed(store, `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at) VALUES('101','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','ci:unit','unit','completed','success','https://github.com/org/repo/runs/1','2026-11-20T10:35:00.000Z')`,
  );
  await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,closing_keyword_pr,closing_keyword_ok,closing_keyword_checked_at,created_at,updated_at)
    VALUES('t-dev-1','101',1,'zh',${JSON.stringify({ completed: { changes: ['Fix eviction'], tests: ['npm test'], delivery_status: 'complete' } })},88,1,'2026-11-20T10:30:00.000Z','2026-11-20T10:10:00.000Z','2026-11-20T10:30:00.000Z')`;

  // #2: developing via #1122 task.request + issue_development_progress plan milestone
  await seedIssue(store, '101', 2, 'Add retry backoff option', 'open', '2026-11-20T10:50:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
    't-dev-2', '101', 'task.request', 'implementing', '开发 Issue #2',
    JSON.stringify({ target: { type: 'issue', number: 2 }, executor_role: 'dev' }),
    2, '2026-11-20T10:40:00.000Z', '2026-11-20T10:50:00.000Z',
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-dev-2', JSON.stringify(['pull_request']), '2026-11-20T10:40:00.000Z');
  await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,label,milestones,created_at,updated_at) VALUES('t-dev-2','101',2,'zh','bot-developing',${JSON.stringify({ plan: { conclusion: '在重试调度器中补充指数退避上限配置' } })}, '2026-11-20T10:40:00.000Z','2026-11-20T10:50:00.000Z')`;

  // #3: needs_information via review.issue
  await seedIssue(store, '101', 3, 'Save fails sometimes', 'open', '2026-11-20T10:45:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?, ?,?)`,
    't-rev-3', '101', 'review.issue', 'succeeded', '检视 Issue #3',
    JSON.stringify({
      conclusion: 'needs_information',
      recommendation: 'Missing exact payload that triggers save failure.',
      findings: [{ id: 'F1', format: 'discussion', body: 'Need failing JSON sample', requires_human_decision: true, human_action: '请提供触发保存失败的请求样本与版本' }],
    }),
    3, '2026-11-20T10:40:00.000Z', '2026-11-20T10:45:00.000Z',
  );

  // #4: human_decision_required via #1122 task.request review
  await seedIssue(store, '101', 4, 'Change default API error format', 'open', '2026-11-20T10:40:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    't-rev-4', '101', 'task.request', 'succeeded', '检视 Issue #4',
    JSON.stringify({ target: { type: 'issue', number: 4 }, executor_role: 'reviewer' }),
    JSON.stringify({
      conclusion: 'human_decision_required',
      recommendation: 'Breaking API change requires maintainer sign-off.',
      findings: [{ id: 'F1', format: 'discussion', body: 'Breaks v1 clients', requires_human_decision: true, human_action: '确认是否破坏兼容或新增 v2 端点' }],
    }),
    4, '2026-11-20T10:35:00.000Z', '2026-11-20T10:40:00.000Z',
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-rev-4', JSON.stringify(['review']), '2026-11-20T10:35:00.000Z');

  // #5: blocked (development failed without PR)
  await seedIssue(store, '101', 5, 'Update workflow checks', 'open', '2026-11-20T10:35:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,error_code,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
    't-dev-5', '101', 'development.issue', 'waiting_permission', '开发 Issue #5', 'workflow_changes_not_confirmed',
    5, '2026-11-20T10:20:00.000Z', '2026-11-20T10:35:00.000Z',
  );
  await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,label,milestones,created_at,updated_at) VALUES('t-dev-5','101',5,'zh','bot-developing',${JSON.stringify({ stopped: { reason: '改动触及 .github/workflows/，需要管理员显式确认', human_action: '在控制台确认 CI 改动权限后重试' } })},'2026-11-20T10:20:00.000Z','2026-11-20T10:35:00.000Z')`;

  // #6: skipped (ready_for_development, but Manager ignored because already claimed)
  await seedIssue(store, '101', 6, 'Refactor config loader', 'open', '2026-11-20T10:30:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
    't-rev-6', '101', 'review.issue', 'succeeded', '检视 Issue #6',
    JSON.stringify({ conclusion: 'ready_for_development', recommendation: 'Clear refactoring; assigned to @alice.' }),
    6, '2026-11-20T10:25:00.000Z', '2026-11-20T10:28:00.000Z',
  );
  await seed(store, `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,decision,reason,created_at,decided_at)
     VALUES('ev-6','101','k-6','review.published','review','issue',6,'Issue 检视已发布：#6','{}','[]','101:issue:6','decided','ignore','已指派给 @alice，由人工跟进，bot 不重复开发','2026-11-20T10:28:00.000Z','2026-11-20T10:30:00.000Z')`,
  );

  // #7: pending (never reviewed)
  await seedIssue(store, '101', 7, 'New incoming issue', 'open', '2026-11-20T10:20:00.000Z');

  // #8: closed issue (excluded by default, included with include_closed=1)
  await seedIssue(store, '101', 8, 'Old closed issue', 'closed', '2026-11-20T09:00:00.000Z');

  // #9 on repo 202 (capability_ceiling = comment -> skipped due to ceiling)
  await seedIssue(store, '202', 9, 'Repo 202 ready issue', 'open', '2026-11-20T10:15:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
    't-rev-9', '202', 'review.issue', 'succeeded', '检视 Issue #9',
    JSON.stringify({ conclusion: 'ready_for_development', recommendation: 'Bounded fix.' }),
    9, '2026-11-20T10:10:00.000Z', '2026-11-20T10:15:00.000Z',
  );

  const list = await admin('/api/board/issues?repository_id=101');
  assert.equal(list.status, 200);
  assert.deepEqual(list.value.counts, {
    all: 7,
    pr_opened: 1,
    partial_pr: 0,
    developing: 1,
    needs_human: 3,
    needs_information: 1,
    human_decision_required: 1,
    blocked: 1,
    skipped: 1,
    pending: 1,
  });
  const byNum = new Map(list.value.issues.map(i => [i.number, i]));
  assert.equal(byNum.get(1).status, 'pr_opened');
  assert.equal(byNum.get(1).pr.number, 88);
  assert.equal(byNum.get(1).pr.checks.passed, 1);
  assert.equal(byNum.get(2).status, 'developing');
  assert.match(byNum.get(2).reason, /指数退避上限配置/);
  assert.equal(byNum.get(3).status, 'needs_information');
  assert.match(byNum.get(3).reason, /触发保存失败的请求样本/);
  assert.equal(byNum.get(4).status, 'human_decision_required');
  assert.match(byNum.get(4).reason, /破坏兼容或新增 v2/);
  assert.equal(byNum.get(5).status, 'blocked');
  assert.match(byNum.get(5).reason, /\.github\/workflows\//);
  assert.match(byNum.get(5).next_step, /CI 改动权限/);
  assert.equal(byNum.get(6).status, 'skipped');
  assert.match(byNum.get(6).reason, /@alice/);
  assert.equal(byNum.get(7).status, 'pending');

  // Filter: needs_human aggregates needs_information + human_decision_required + blocked
  const needsHuman = await admin('/api/board/issues?repository_id=101&status=needs_human');
  assert.equal(needsHuman.status, 200);
  assert.deepEqual(needsHuman.value.issues.map(i => i.number).sort((a, b) => a - b), [3, 4, 5]);
  assert.equal(needsHuman.value.counts.all, 7);

  // Sub-filter & search & include_closed & pagination
  assert.deepEqual((await admin('/api/board/issues?repository_id=101&status=blocked')).value.issues.map(i => i.number), [5]);
  assert.deepEqual((await admin('/api/board/issues?repository_id=101&q=%234')).value.issues.map(i => i.number), [4]);
  assert.deepEqual((await admin('/api/board/issues?repository_id=101&q=eviction')).value.issues.map(i => i.number), [1]);
  assert.equal((await admin('/api/board/issues?repository_id=101&include_closed=1')).value.counts.all, 8);
  const paged = await admin('/api/board/issues?repository_id=101&limit=2&offset=0');
  assert.equal(paged.value.issues.length, 2);
  assert.equal(paged.value.has_more, true);

  // Repo 202 with ceiling=comment reports skipped due to capability ceiling
  const repo202 = await admin('/api/board/issues?repository_id=202');
  assert.equal(repo202.value.issues[0].status, 'skipped');
  assert.match(repo202.value.issues[0].reason, /权限上限/);

  // Single issue detail returns tasks + dispatch events without leaking raw input/facts
  const detail = await admin('/api/board/issues/101/6');
  assert.equal(detail.status, 200);
  assert.equal(detail.value.issue.status, 'skipped');
  assert.equal(detail.value.tasks.length, 1);
  assert.equal(detail.value.tasks[0].id, 't-rev-6');
  assert.equal(detail.value.dispatch_events.length, 1);
  assert.equal(detail.value.dispatch_events[0].decision, 'ignore');
  assert.equal(JSON.stringify(detail.value).includes('"facts"'), false);

  // Invalid inputs return 400
  assert.equal((await admin('/api/board/issues?status=bogus')).status, 400);
  assert.equal((await admin('/api/board/issues?limit=101')).status, 400);
  assert.equal((await admin('/api/board/issues/101/999')).status, 404);

  // Project scope isolation & revocation
  const password = testPassword();
  const user = (await admin('/api/users', 'POST', { username: 'issue-member', password, repository_ids: ['101'] })).value.user;
  const member = h.client();
  await member('/api/auth/login', 'POST', { username: 'issue-member', password });
  assert.equal((await member('/api/board/issues?repository_id=101')).status, 200);
  assert.equal((await member('/api/board/issues?repository_id=202')).status, 403);
  assert.equal((await member('/api/board/issues/202/9')).status, 403);
  assert.ok((await member('/api/board/issues')).value.issues.every(i => i.repository_id === '101'));
  await admin('/api/project-admin-assignments', 'PUT', { user_id: user.id, repository_ids: [] });
  assert.equal((await member('/api/board/issues?repository_id=101')).status, 403);
  assert.deepEqual((await member('/api/board/issues')).value.issues, []);

  // Project deletion cleans up board_issue_tasks
  assert.ok(copyGet(store, "SELECT count(*) n FROM board_issue_tasks WHERE repository_id='101'").n > 0);
  await removeProjectRecords(store, '101', { files: false });
  assert.equal(copyGet(store, "SELECT count(*) n FROM board_issue_tasks WHERE repository_id='101'").n, 0);
});

test('board issues splits complete PR (pr_opened) from partial delivery in progress with structured delivery fields and stable filters', async t => {
  const { h, admin } = await fixture(t);
  const store = h.store;
  const seedDevPr = async (issue, taskId, prNumber, milestones, closing = {}) => {
    await seedIssue(store, '101', issue, `Issue ${issue}`, 'open', '2026-11-21T10:00:00.000Z');
    await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      taskId, '101', 'task.request', 'pr_opened', `开发 Issue #${issue}`,
      JSON.stringify({ target: { type: 'issue', number: issue }, executor_role: 'dev' }),
      JSON.stringify({ pr_number: prNumber, pr_url: `https://github.com/org/repo/pull/${prNumber}` }),
      issue, '2026-11-21T10:00:00.000Z', '2026-11-21T10:30:00.000Z');
    await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', taskId, JSON.stringify(['pull_request']), '2026-11-21T10:00:00.000Z');
    await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',?,'pr-${prNumber}','999','101',?,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',?,0)`,
      prNumber, `bot/issue-${issue}`, taskId);
    await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,closing_keyword_pr,closing_keyword_ok,closing_keyword_checked_at,created_at,updated_at)
      VALUES(${taskId},'101',${issue},'zh',${JSON.stringify(milestones)},${closing.pr ?? null},${closing.ok ? 1 : 0},'2026-11-21T10:30:00.000Z','2026-11-21T10:00:00.000Z','2026-11-21T10:30:00.000Z')`;
  };
  await seedDevPr(21, 't-deliv-complete', 121, { completed: { changes: ['Done'], tests: ['npm test'], delivery_status: 'complete' } }, { pr: 121, ok: true });
  await seedDevPr(22, 't-deliv-partial', 122, {
    completed: { changes: ['Stage 1'], tests: ['npm test'], delivery_status: 'partial', remaining_items: ['Stage 2 mount'], blocked_by: ['#99'] },
  });

  const list = await admin('/api/board/issues?repository_id=101');
  assert.equal(list.status, 200);
  assert.deepEqual({ pr_opened: list.value.counts.pr_opened, partial_pr: list.value.counts.partial_pr, developing: list.value.counts.developing },
    { pr_opened: 1, partial_pr: 1, developing: 1 });
  const byNum = new Map(list.value.issues.map(i => [i.number, i]));
  const complete = byNum.get(21), partial = byNum.get(22);
  assert.equal(complete.status, 'pr_opened');
  assert.deepEqual([complete.delivery.status, complete.delivery.declared, complete.delivery.closing_keyword, complete.delivery.pr_number], ['complete', true, true, 121]);
  assert.match(complete.reason, /已完整开出 PR #121（合入关单/);
  assert.match(complete.next_step, /自动关闭本 Issue/);
  assert.equal(partial.status, 'developing');
  assert.deepEqual([partial.delivery.status, partial.delivery.remaining_items, partial.delivery.blocked_by, partial.delivery.pr_number], ['partial', ['Stage 2 mount'], ['#99'], 122]);
  assert.match(partial.reason, /已开出部分 PR #122（分步开发中/);
  assert.match(partial.reason, /剩余 1 项/);
  assert.match(partial.next_step, /等待前置 #99 合入后继续剩余开发/);

  // Stable filters: pr_opened is complete only; developing includes the partial delivery.
  assert.deepEqual((await admin('/api/board/issues?repository_id=101&status=pr_opened')).value.issues.map(i => i.number), [21]);
  assert.deepEqual((await admin('/api/board/issues?repository_id=101&status=developing')).value.issues.map(i => i.number), [22]);
});

test('board issues shows legacy undeclared PRs explicitly and keeps blocked rows out of partial_pr counts/badges source', async t => {
  const { h, admin } = await fixture(t);
  const store = h.store;
  // Legacy undeclared PR (no completed delivery_status) fails safe as incomplete without implying unfinished items.
  await seedIssue(store, '101', 31, 'Legacy PR issue', 'open', '2026-11-22T10:00:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    't-legacy-31', '101', 'task.request', 'pr_opened', '开发 Issue #31',
    JSON.stringify({ target: { type: 'issue', number: 31 }, executor_role: 'dev' }),
    JSON.stringify({ pr_number: 131, pr_url: 'https://github.com/org/repo/pull/131' }),
    31, '2026-11-22T10:00:00.000Z', '2026-11-22T10:30:00.000Z');
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-legacy-31', JSON.stringify(['pull_request']), '2026-11-22T10:00:00.000Z');
  await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',131,'pr-131','999','101','bot/issue-31','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','t-legacy-31',0)`);

  // A blocked development that still has an older partial PR must stay blocked and not be counted as a partial delivery in progress.
  await seedIssue(store, '101', 32, 'Blocked with old partial PR', 'open', '2026-11-22T10:00:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    't-blocked-32', '101', 'task.request', 'failed', '开发 Issue #32',
    JSON.stringify({ target: { type: 'issue', number: 32 }, executor_role: 'dev' }),
    JSON.stringify({ pr_number: 132, pr_url: 'https://github.com/org/repo/pull/132' }),
    32, '2026-11-22T10:00:00.000Z', '2026-11-22T10:30:00.000Z');
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-blocked-32', JSON.stringify(['pull_request']), '2026-11-22T10:00:00.000Z');
  await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',132,'pr-132','999','101','bot/issue-32','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','t-blocked-32',0)`);
  await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,created_at,updated_at)
    VALUES('t-blocked-32','101',32,'zh',${JSON.stringify({ completed: { changes: ['Stage 1'], tests: ['npm test'], delivery_status: 'partial', remaining_items: ['Stage 2'] } })},'2026-11-22T10:00:00.000Z','2026-11-22T10:30:00.000Z')`;

  const list = await admin('/api/board/issues?repository_id=101');
  assert.equal(list.status, 200);
  assert.deepEqual({ pr_opened: list.value.counts.pr_opened, partial_pr: list.value.counts.partial_pr, developing: list.value.counts.developing, blocked: list.value.counts.blocked },
    { pr_opened: 0, partial_pr: 0, developing: 1, blocked: 1 });
  const byNum = new Map(list.value.issues.map(item => [item.number, item]));
  const legacy = byNum.get(31), blocked = byNum.get(32);
  assert.equal(legacy.status, 'developing');
  assert.deepEqual([legacy.delivery.declared, legacy.delivery.status, legacy.delivery.remaining_items], [false, 'partial', []]);
  assert.match(legacy.reason, /未声明交付完整度，按不完整处理/);
  assert.match(legacy.next_step, /请确认该 PR 是否完整解决本 Issue/);
  assert.doesNotMatch(legacy.next_step, /delivery_status|remaining_items|completed 里程碑/);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.delivery.status, 'partial');
  assert.equal(blocked.delivery.pr_number, 132);
  assert.deepEqual((await admin('/api/board/issues?repository_id=101&status=developing')).value.issues.map(item => item.number), [31]);
});

test('board issues keeps an actively running development with an older PR as developing without a stale delivery projection', async t => {
  const { h, admin } = await fixture(t);
  const store = h.store;
  await seedIssue(store, '101', 33, 'Continuation with older PR', 'open', '2026-11-22T11:00:00.000Z');
  // Older development opened PR #133.
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    't-old-33', '101', 'task.request', 'pr_opened', '开发 Issue #33',
    JSON.stringify({ target: { type: 'issue', number: 33 }, executor_role: 'dev' }),
    JSON.stringify({ pr_number: 133, pr_url: 'https://github.com/org/repo/pull/133' }),
    33, '2026-11-22T11:00:00.000Z', '2026-11-22T11:10:00.000Z');
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-old-33', JSON.stringify(['pull_request']), '2026-11-22T11:00:00.000Z');
  await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',133,'pr-133','999','101','bot/issue-33','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','t-old-33',0)`);

  // A newer continuation task is actively running with only its start-only progress row.
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    't-running-33', '101', 'task.request', 'running', '继续开发 Issue #33',
    JSON.stringify({ target: { type: 'issue', number: 33 }, executor_role: 'dev' }),
    JSON.stringify({}), 33, '2026-11-22T11:20:00.000Z', '2026-11-22T11:21:00.000Z');
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-running-33', JSON.stringify(['pull_request']), '2026-11-22T11:20:00.000Z');
  await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,created_at,updated_at)
    VALUES('t-running-33','101',33,'zh',${JSON.stringify({ start: { basis: { kind: 'project_rule' } } })},'2026-11-22T11:20:00.000Z','2026-11-22T11:21:00.000Z')`;

  const list = await admin('/api/board/issues?repository_id=101');
  assert.equal(list.status, 200);
  const row = list.value.issues.find(item => item.number === 33);
  assert.equal(row.status, 'developing');
  assert.match(row.reason, /正在开发（执行中）/);
  assert.equal(row.next_step, null);
  assert.equal(row.pr?.number, 133);
  assert.equal(row.delivery, null, 'active development must not attach the older PR as stale delivery');
  assert.equal(list.value.counts.developing, 1);
  assert.equal(list.value.counts.partial_pr, 0);
});

test('board issues ignores unrelated reviewer reply tasks, ignored comments, and treats user_cancel as skipped (#1215)', async t => {
  const { h, admin } = await fixture(t);
  const store = h.store;

  // #11: real needs_information review + later routine reviewer reply (writes=['github'], no review grant or conclusion) -> stays needs_information
  await seedIssue(store, '101', 11, 'Needs repro steps', 'open', '2026-11-20T12:00:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    't-rev-11', '101', 'task.request', 'succeeded', '检视 Issue #11',
    JSON.stringify({ target: { type: 'issue', number: 11 }, executor_role: 'reviewer', delivery: 'review' }),
    JSON.stringify({ review_delivery: { conclusion: 'needs_information', recommendation: 'Need stack trace.' } }),
    11, '2026-11-20T11:00:00.000Z', '2026-11-20T11:05:00.000Z',
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-rev-11', JSON.stringify(['review']), '2026-11-20T11:00:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    't-reply-11', '101', 'task.request', 'succeeded', '回复感谢评论',
    JSON.stringify({ target: { type: 'issue', number: 11 }, executor_role: 'reviewer' }),
    JSON.stringify({ summary: 'Thanks for the update.' }),
    11, '2026-11-20T11:30:00.000Z', '2026-11-20T11:35:00.000Z',
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-reply-11', JSON.stringify(['github']), '2026-11-20T11:30:00.000Z');

  // #12: ready_for_development review + pending review.published + later ignored thank-you comment -> stays pending (comment ignore never flips it)
  await seedIssue(store, '101', 12, 'Ready feature request', 'open', '2026-11-20T12:10:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
    't-rev-12', '101', 'review.issue', 'succeeded', '检视 Issue #12',
    JSON.stringify({ conclusion: 'ready_for_development', recommendation: 'Bounded feature.' }),
    12, '2026-11-20T11:00:00.000Z', '2026-11-20T11:05:00.000Z',
  );
  await seed(store, `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,decision,reason,created_at,decided_at)
     VALUES('ev-rev-12','101','k-rev-12','review.published','review','issue',12,'Issue 检视已发布：#12','{}','[]','101:issue:12','pending',NULL,NULL,'2026-11-20T11:06:00.000Z',NULL)`,
  );
  await seed(store, `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,decision,reason,created_at,decided_at)
     VALUES('ev-cmt-12','101','k-cmt-12','issue.commented','webhook','issue',12,'Issue #12 新评论','{}','[]','101:issue:12','decided','ignore','普通感谢评论，无需处理','2026-11-20T12:00:00.000Z','2026-11-20T12:01:00.000Z')`,
  );

  // #13: user_cancel development -> skipped (not blocked / not needs_human)
  await seedIssue(store, '101', 13, 'Cancelled by human', 'open', '2026-11-20T12:20:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,error_code,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
    't-dev-13', '101', 'development.issue', 'cancelled', '开发 Issue #13', 'user_cancel',
    13, '2026-11-20T12:15:00.000Z', '2026-11-20T12:20:00.000Z',
  );

  const list = await admin('/api/board/issues?repository_id=101');
  assert.equal(list.status, 200);
  const byNum = new Map(list.value.issues.map(i => [i.number, i]));
  assert.equal(byNum.get(11).status, 'needs_information');
  assert.equal(byNum.get(11).review.task_id, 't-rev-11');
  assert.equal(byNum.get(12).status, 'pending');
  assert.match(byNum.get(12).reason, /等待事件分派/);
  assert.equal(byNum.get(13).status, 'skipped');
  assert.match(byNum.get(13).reason, /人工取消/);
  assert.equal(list.value.counts.blocked, 0);
  assert.equal(list.value.counts.needs_human, 1);

  // Detail exposes explicit total & truncation flags
  const detail = await admin('/api/board/issues/101/12');
  assert.equal(detail.status, 200);
  assert.equal(detail.value.tasks_total, 1);
  assert.equal(detail.value.tasks_truncated, false);
  assert.equal(detail.value.dispatch_events_total, 2);
  assert.equal(detail.value.dispatch_events_truncated, false);
});

test('board issues marks earlier human_decision_required review as stale once development or partial PR is underway (#608)', async t => {
  const { h, admin } = await fixture(t);
  const store = h.store;

  await seedIssue(store, '101', 9124, 'Partial delivery after earlier human decision', 'open', '2026-11-23T12:00:00.000Z');
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
    't-rev-9124', '101', 'review.issue', 'succeeded', 'review.issue #9124',
    JSON.stringify({
      conclusion: 'human_decision_required',
      recommendation: 'Earlier design question.',
      findings: [{ id: 'F1', format: 'discussion', body: 'Need decision', requires_human_decision: true, human_action: '请确认拆分方案' }],
    }),
    9124, '2026-11-22T10:00:00.000Z', '2026-11-22T10:05:00.000Z',
  );
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    't-dev-9124', '101', 'task.request', 'pr_opened', '开发 Issue #9124',
    JSON.stringify({ target: { type: 'issue', number: 9124 }, executor_role: 'dev' }),
    JSON.stringify({ pr_number: 9125, pr_url: 'https://github.com/org/repo/pull/9125' }),
    9124, '2026-11-23T10:00:00.000Z', '2026-11-23T11:30:00.000Z',
  );
  await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', 't-dev-9124', JSON.stringify(['pull_request']), '2026-11-23T10:00:00.000Z');
  await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
    VALUES('101',9125,'pr-9125','999','101','bot/issue-9124','cccccccccccccccccccccccccccccccccccccccc','t-dev-9124',0)`);
  await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,created_at,updated_at)
    VALUES('t-dev-9124','101',9124,'zh',${JSON.stringify({ completed: { changes: ['Stage 1'], tests: ['npm test'], delivery_status: 'partial', remaining_items: ['Item A', 'Item B'] } })},'2026-11-23T10:00:00.000Z','2026-11-23T11:30:00.000Z')`;

  const detail = await admin('/api/board/issues/101/9124');
  assert.equal(detail.status, 200);
  assert.equal(detail.value.issue.status, 'developing');
  assert.equal(detail.value.issue.review.stale, true);
  assert.equal(detail.value.issue.review.stale_reason, 'pr_opened');
  assert.equal(detail.value.linked_pull_requests_total, 1);
  assert.equal(detail.value.linked_pull_requests[0].number, 9125);
});

test('board issues exposes the multi-PR delivery chain and budget escalation without changing the 7 status ids', async t => {
  const { h, admin } = await fixture(t);
  const store = h.store;
  const seedIssue = async (number, title) => {
    await seed(store, `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,title_at,state_at,draft_at,last_seen)
      VALUES('101','issue',?,?,'open',0,?,?,?,?)`, number, title, '2026-11-23T10:00:00.000Z', '2026-11-23T10:00:00.000Z', '2026-11-23T10:00:00.000Z', '2026-11-23T10:00:00.000Z');
  };
  const seedTask = async ({ issue, taskId, pr, state, merged, milestones, updated, budgetEscalated = 0, closingPr = null, closingOk = 0 }) => {
    await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      taskId, '101', 'task.request', 'pr_opened', `开发 Issue #${issue}`,
      JSON.stringify({ generic: true, target: { type: 'issue', number: issue } }),
      JSON.stringify({ pr_number: pr, pr_url: `https://github.com/org/repo/pull/${pr}` }),
      issue, '2026-11-23T09:00:00.000Z', updated);
    await seed(store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', taskId, JSON.stringify(['pull_request']), '2026-11-23T09:00:00.000Z');
    await store.pg.sql`INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
      VALUES('101',${pr},${`pr-${pr}`},'999','101',${`bot/issue-${issue}-${pr}`},${'a'.repeat(40)},${taskId},0)`;
    await store.pg.sql`INSERT INTO bot_pr_states(repository_id,number,state,draft,merged,head_sha,html_url,updated_at)
      VALUES('101',${pr},${state},0,${merged ? 1 : 0},${'a'.repeat(40)},${`https://github.com/org/repo/pull/${pr}`},'now')`;
    await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,handoff_pr,closing_keyword_pr,closing_keyword_ok,budget_escalated,settled_status,pending,final,created_at,updated_at)
      VALUES(${taskId},'101',${issue},'zh',${JSON.stringify(milestones)},${pr},${closingPr},${closingOk},${budgetEscalated},'pr_opened',0,1,${updated},${updated})`;
  };
  // Issue 40: two partial deliveries, second is open and budget escalated.
  await seedIssue(40, 'Multi-PR budget issue');
  await seedTask({ issue: 40, taskId: 't40-1', pr: 140, state: 'closed', merged: true, updated: '2026-11-23T10:00:00.000Z',
    milestones: { completed: { changes: ['Stage 1'], tests: ['npm test'], delivery_status: 'partial', remaining_items: ['Stage 2', 'Stage 3'] } } });
  await seedTask({ issue: 40, taskId: 't40-2', pr: 141, state: 'open', merged: false, updated: '2026-11-23T11:00:00.000Z', budgetEscalated: 1,
    milestones: { completed: { changes: ['Stage 2'], tests: ['npm test'], delivery_status: 'partial', remaining_items: ['Stage 3'] } } });
  // Issue 41: an older partial PR merged, then a closing complete PR currently open.
  await seedIssue(41, 'Closing PR after partial issue');
  await seedTask({ issue: 41, taskId: 't41-1', pr: 142, state: 'closed', merged: true, updated: '2026-11-23T10:00:00.000Z',
    milestones: { completed: { changes: ['Part 1'], tests: ['npm test'], delivery_status: 'partial', remaining_items: ['Part 2'] } } });
  await seedTask({ issue: 41, taskId: 't41-2', pr: 143, state: 'open', merged: false, updated: '2026-11-23T11:00:00.000Z', closingPr: 143, closingOk: 1,
    milestones: { completed: { changes: ['Part 2'], tests: ['npm test'], delivery_status: 'complete' } } });

  const list = await admin('/api/board/issues?repository_id=101');
  assert.equal(list.status, 200);
  const byNum = new Map(list.value.issues.map(item => [item.number, item]));
  const escalated = byNum.get(40), closing = byNum.get(41);
  assert.equal(escalated.status, 'blocked');
  assert.match(escalated.reason, /连续部分交付 PR 已达到上限（2\/3）/);
  assert.match(escalated.reason, /#140、#141/);
  assert.equal(escalated.delivery.budget_escalated, true);
  assert.equal(escalated.delivery.partial_count, 2);
  assert.equal(escalated.delivery.max_partial_prs, 3);
  assert.deepEqual(escalated.delivery.prs.map(pr => [pr.number, pr.state, pr.status, pr.closing_keyword]), [
    [140, 'merged', 'partial', 'refs'], [141, 'open', 'partial', 'refs'],
  ]);
  assert.equal(closing.status, 'pr_opened');
  assert.equal(closing.delivery.status, 'complete');
  assert.equal(closing.delivery.closing_keyword, true);
  assert.deepEqual(closing.delivery.prs.map(pr => [pr.number, pr.state, pr.status, pr.closing_keyword]), [
    [142, 'merged', 'partial', 'refs'], [143, 'open', 'complete', 'closes'],
  ]);
  assert.equal(list.value.counts.blocked, 1);
  assert.equal(list.value.counts.needs_human, 1);
  assert.equal(list.value.counts.pr_opened, 1);
  // Stable filter ids still work: blocked includes budget escalation, pr_opened only the closing PR.
  assert.deepEqual((await admin('/api/board/issues?repository_id=101&status=blocked')).value.issues.map(item => item.number), [40]);
  assert.deepEqual((await admin('/api/board/issues?repository_id=101&status=pr_opened')).value.issues.map(item => item.number), [41]);
  const detail = await admin('/api/board/issues/101/40');
  assert.equal(detail.status, 200);
  assert.equal(detail.value.issue.delivery.prs.length, 2);
  assert.equal(detail.value.issue.delivery.budget_escalated, true);
});
