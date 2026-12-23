import { seed } from '../../../fixtures/store.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { synthesizeHumanDecision } from '../../../../dist/board/decision.js';
import { setCurrentOperationForTest } from '../../../../dist/agent/workspace.js';

async function fixture(t) {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await repository(admin, a.id, '202');
  return { h, admin, a };
}

async function seedObj(store, repo, type, number, title, { state = 'open', draft = null, lastSeen = '2026-12-10T10:00:00.000Z' } = {}) {
  await seed(store,
    `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,title_at,state_at,draft_at,last_seen)
     VALUES(?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(repository_id,object_type,object_number) DO UPDATE SET title=excluded.title,github_state=excluded.github_state,draft=excluded.draft,last_seen=excluded.last_seen`,
    repo, type, number, title, state, draft, lastSeen, lastSeen, lastSeen, lastSeen,
  );
}

test('synthesizeHumanDecision prefers structured human_decision and deterministically falls back to legacy fields', () => {
  const structured = synthesizeHumanDecision({
    humanDecisionJson: JSON.stringify({
      kind: 'decision',
      question: 'Choose retry backoff strategy',
      context: 'Current fixed delay overloads upstream during spikes.',
      options: [
        { id: 'A', title: 'Exponential backoff + jitter', recommended: true, pros: 'Avoids thundering herd', cons: 'Slightly higher p99' },
        { id: 'B', title: 'Fixed 30s backoff', recommended: false, summary: 'Simple but bursts together' },
      ],
      resume_hint: 'Will update pacer and add unit tests.',
    }),
    humanAction: 'Legacy fallback ignored',
    sourceUrl: 'https://github.com/org/repo/issues/1',
  });
  assert.equal(structured.kind, 'decision');
  assert.equal(structured.question, 'Choose retry backoff strategy');
  assert.equal(structured.options.length, 2);
  assert.equal(structured.options[0].recommended, true);
  assert.equal(structured.source_url, 'https://github.com/org/repo/issues/1');

  const legacyMissing = synthesizeHumanDecision({
    conclusion: 'needs_information',
    humanAction: 'Provide stack trace and Node version',
    recommendation: 'Cannot reproduce locally without crash trace.',
  });
  assert.equal(legacyMissing.kind, 'missing_info');
  assert.equal(legacyMissing.question, 'Provide stack trace and Node version');
  assert.match(legacyMissing.context, /Cannot reproduce/);

  const legacyStopped = synthesizeHumanDecision({
    stopped: { reason: 'Requires product sign-off on retention window', human_action: 'Confirm 7d vs 30d retention' },
    taskStatus: 'needs_help',
  });
  assert.equal(legacyStopped.kind, 'escalation');
  assert.equal(legacyStopped.question, 'Confirm 7d vs 30d retention');
  assert.match(legacyStopped.context, /retention window/);

  const legacyReplan = synthesizeHumanDecision({
    taskStatus: 'needs_replan',
    taskSummary: 'Migrate auth cookies to strict mode',
  });
  assert.equal(legacyReplan.kind, 'decision');
  assert.match(legacyReplan.question, /重新规划/);
});

test('GET /api/repositories/:id/workbench aggregates all 4 collaboration sections, live operation, skip reasons, blockers, and status revision', async t => {
  const { h, admin } = await fixture(t);
  const store = h.store;
  const now = Date.now();
  const iso = offsetMs => new Date(now - offsetMs).toISOString();

  // 1. Structured decision on Issue #101 (review human_decision_required)
  await seedObj(store, '101', 'issue', 101, 'Support multi-region webhook routing', { lastSeen: iso(4 * 3600_000) });
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,priority,summary,result,object_number,created_at,updated_at)
     VALUES('t-iss-101','101','review.issue','succeeded','P1','检视 Issue #101',?,101,?,?)`,
    JSON.stringify({
      conclusion: 'human_decision_required',
      recommendation: 'Two viable routing modes.',
      human_decision: {
        kind: 'decision',
        question: '请选择多区域 Webhook 路由策略',
        context: '跨区域转发涉及延迟与回放语义权衡。',
        options: [
          { id: 'A', title: '按租户主区直连', recommended: true, pros: '延迟最低', cons: '需维护租户区域映射' },
          { id: 'B', title: '统一入口转发', recommended: false, pros: '配置简单', cons: '跨区 RTT 翻倍' },
        ],
        resume_hint: '确认后自动开始开发并补全路由测试。',
      },
    }),
    iso(5 * 3600_000),
    iso(4 * 3600_000),
  );

  // 2. Direct-respondable task decision (needs_help) on Issue #102
  await seedObj(store, '101', 'issue', 102, 'Rotate legacy signing key', { lastSeen: iso(2 * 3600_000) });
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,priority,summary,input,result,object_number,created_at,updated_at)
     VALUES('t-help-102','101','task.request','needs_help','P0','开发 Issue #102',?,?,102,?,?)`,
    JSON.stringify({ target: { type: 'issue', number: 102 }, intent: 'development' }),
    JSON.stringify({
      human_decision: {
        kind: 'decision',
        question: '是否保留旧签名公钥 7 天过渡期？',
        options: [
          { id: 'A', title: '双公钥过渡 7 天', recommended: true },
          { id: 'B', title: '立即切换单公钥', recommended: false },
        ],
      },
    }),
    iso(3 * 3600_000),
    iso(2 * 3600_000),
  );

  // 3. Bot PRs awaiting human review: #201 (CI passed + workflows_touched), #202 (CI passed, normal), #203 (CI failed)
  const sha201 = '1'.repeat(40), sha202 = '2'.repeat(40), sha203 = '3'.repeat(40), sha204 = '4'.repeat(40);
  await seedObj(store, '101', 'pr', 201, 'Update release CI workflow timeout', { draft: 0, lastSeen: iso(90 * 60_000) });
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,created_at,updated_at)
     VALUES('t-dev-201','101','development.issue','pr_opened','修复发布超时',?,51,?,?)`,
    JSON.stringify({ pr_number: 201, pr_url: 'https://github.com/org/repo/pull/201', diff_files_count: 2, workflows_touched: true }),
    iso(120 * 60_000), iso(90 * 60_000),
  );
  await seed(store,
    `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
     VALUES('101',201,'pr-201','999','101','bot/issue-51',?,'t-dev-201',0)`,
    sha201,
  );
  await seed(store,
    `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at)
     VALUES('101',?,'ci:test','unit-tests','completed','success','',?)`,
    sha201, iso(85 * 60_000),
  );

  await seedObj(store, '101', 'pr', 202, 'Fix pagination cursor edge case', { draft: 0, lastSeen: iso(150 * 60_000) });
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,created_at,updated_at)
     VALUES('t-dev-202','101','development.issue','pr_opened','修复游标边界',?,52,?,?)`,
    JSON.stringify({ pr_number: 202, pr_url: 'https://github.com/org/repo/pull/202', diff_files_count: 4, workflows_touched: false }),
    iso(180 * 60_000), iso(150 * 60_000),
  );
  await seed(store,
    `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
     VALUES('101',202,'pr-202','999','101','bot/issue-52',?,'t-dev-202',1)`,
    sha202,
  );
  await seed(store,
    `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at)
     VALUES('101',?,'ci:test','unit-tests','completed','success','',?)`,
    sha202, iso(140 * 60_000),
  );

  await seedObj(store, '101', 'pr', 203, 'Bot PR with failing CI', { draft: 0, lastSeen: iso(60 * 60_000) });
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,created_at,updated_at)
     VALUES('t-dev-203','101','development.issue','pr_opened','新增缓存统计',?,53,?,?)`,
    JSON.stringify({ pr_number: 203, diff_files_count: 5 }),
    iso(80 * 60_000), iso(60 * 60_000),
  );
  await seed(store,
    `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
     VALUES('101',203,'pr-203','999','101','bot/issue-53',?,'t-dev-203',0)`,
    sha203,
  );
  await seed(store,
    `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at)
     VALUES('101',?,'ci:lint','lint','completed','failure','',?)`,
    sha203, iso(55 * 60_000),
  );

  // 4. Human PR reviewed by AI (#204)
  await seedObj(store, '101', 'pr', 204, 'Refactor metrics collector', { draft: 0, lastSeen: iso(45 * 60_000) });
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,result,object_number,head_sha,created_at,updated_at)
     VALUES('t-rev-204','101','review.pr','succeeded','检视 PR #204',?,204,?,?,?)`,
    JSON.stringify({
      conclusion: 'ready_for_development',
      recommendation: '整体结构清晰，有 1 条建议项。',
      findings: [{ id: 'F1', severity: 'medium', actionable: false, format: 'discussion', body: 'Consider memoizing key' }],
    }),
    sha204, iso(50 * 60_000), iso(45 * 60_000),
  );

  // 5. Running task with live currentOperation + queued task
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,phase,priority,summary,object_number,created_at,updated_at)
     VALUES('t-run-301','101','development.issue','implementing','implement','P1','实现流式响应解析',301,?,?)`,
    iso(10 * 60_000), iso(30_000),
  );
  await seed(store,
    `INSERT INTO task_runs(id,task_id,kind,role,harness,attempt,revision,started_at,status,context_snapshot,config_snapshot,lease_scope)
     VALUES('run-dev-301','t-run-301','role','dev','pi',1,1,?,'running','{}','{}','scope-301')`,
    iso(8 * 60_000),
  );
  setCurrentOperationForTest('t-run-301', { id: 'op-live-1', request: { type: 'workspace_command', command: 'npm test -- test/ut/parser.test.mjs' } });
  t.after(() => setCurrentOperationForTest('t-run-301', null));

  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,priority,queue_seq,summary,object_number,created_at,updated_at)
     VALUES('t-q-302','101','review.issue','queued','P2',1,'排队检视 Issue #302',302,?,?)`,
    iso(5 * 60_000), iso(5 * 60_000),
  );

  // 6. Ignored dispatch event (recent_activity -> skipped)
  await seed(store,
    `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,decision,reason,created_at,decided_at)
     VALUES('ev-skip-401','101','k-401','issues.opened','github','issue',401,'Issue #401 opened','{}','[]','decided','ignore','已被维护者认领，跳过自动开发',?,?)`,
    iso(20 * 60_000), iso(20 * 60_000),
  );

  // 7. System blocker task (kept separate from business decisions)
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,priority,summary,error_code,created_at,updated_at)
     VALUES('t-blk-501','101','review.issue','waiting_configuration','P1','缺少默认模型配置','model_not_configured',?,?)`,
    iso(3 * 3600_000), iso(3 * 3600_000),
  );

  const res = await admin('/api/repositories/101/workbench');
  assert.equal(res.status, 200);
  const wb = res.value;

  // Counts
  assert.equal(wb.counts.decisions, 2);
  assert.equal(wb.counts.bot_prs_ready, 3);
  assert.equal(wb.counts.human_prs_reviewed, 1);
  assert.equal(wb.counts.human_reviews, 4);
  assert.equal(wb.counts.running, 1);
  assert.equal(wb.counts.queued, 1);
  assert.equal(wb.counts.blockers, 1);

  // Decisions sorted P0 first, structured options intact, can_respond_directly true only on needs_help task
  assert.equal(wb.decisions[0].object_number, 102);
  assert.equal(wb.decisions[0].can_respond_directly, true);
  assert.equal(wb.decisions[0].decision.options.length, 2);
  assert.equal(wb.decisions[1].object_number, 101);
  assert.equal(wb.decisions[1].can_respond_directly, false);

  // Bot PRs sorted: CI passed + workflows_touched (#201) -> CI passed (#202) -> CI failed (#203)
  assert.deepEqual(wb.human_reviews.bot_prs.map(p => p.number), [201, 202, 203]);
  assert.equal(wb.human_reviews.bot_prs[0].workflows_touched, true);
  assert.equal(wb.human_reviews.bot_prs[0].diff_files_count, 2);
  assert.equal(wb.human_reviews.bot_prs[2].review_tier, 'ci_failed');

  // Human PR reviewed
  assert.equal(wb.human_reviews.human_prs.length, 1);
  assert.equal(wb.human_reviews.human_prs[0].number, 204);
  assert.equal(wb.human_reviews.human_prs[0].findings_count, 1);
  assert.equal(wb.human_reviews.human_prs[0].actionable_findings_count, 0);

  // Running task has live operation translated from currentOperation + 5-segment steps
  assert.equal(wb.running.length, 1);
  assert.equal(wb.running[0].task_id, 't-run-301');
  assert.match(wb.running[0].live_operation, /正在执行命令：npm test/);
  assert.equal(wb.running[0].steps.length, 5);
  assert.equal(wb.running[0].steps.find(s => s.key === 'work').state, 'active');

  // Queued task includes wait reason
  assert.equal(wb.queued.length, 1);
  assert.equal(wb.queued[0].task_id, 't-q-302');
  assert.equal(wb.queued[0].wait_reason_code, 'project_slots');

  // Recent activity includes skipped dispatch event and filters cleanly
  assert.ok(wb.recent_activity.counts.skipped >= 1);
  assert.ok(wb.recent_activity.counts.pr >= 3);
  const skippedOnly = await admin('/api/repositories/101/workbench?activity_filter=skipped');
  assert.equal(skippedOnly.status, 200);
  assert.equal(skippedOnly.value.recent_activity.items.length, 1);
  assert.match(skippedOnly.value.recent_activity.items[0].detail, /维护者认领/);

  // Blockers isolated in their own slice with fix route
  assert.equal(wb.blockers.length, 1);
  assert.equal(wb.blockers[0].task_id, 't-blk-501');
  assert.equal(wb.blockers[0].fix_route, '#/projects/101/model');

  // Status endpoint revision matches and changes when live operation changes
  const st1 = await admin('/api/repositories/101/workbench/status');
  assert.equal(st1.status, 200);
  assert.equal(st1.value.revision, wb.revision);
  setCurrentOperationForTest('t-run-301', { id: 'op-live-2', request: { type: 'workspace_read', path: 'src/board/workbench.ts' } });
  const st2 = await admin('/api/repositories/101/workbench/status');
  assert.notEqual(st2.value.revision, st1.value.revision);

  // Invalid query parameters rejected
  assert.equal((await admin('/api/repositories/101/workbench?activity_filter=bogus')).status, 400);
  assert.equal((await admin('/api/repositories/999/workbench')).status, 404);
});

test('GET /api/workbench aggregates across authorized projects, filters by repository_id, and enforces RBAC revocation', async t => {
  const { h, admin } = await fixture(t);
  const store = h.store;
  const now = new Date().toISOString();

  await seedObj(store, '101', 'issue', 1, 'Repo 101 decision', { lastSeen: now });
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,priority,summary,result,object_number,created_at,updated_at)
     VALUES('t-101-dec','101','review.issue','succeeded','P1','检视 #1',?,1,?,?)`,
    JSON.stringify({ conclusion: 'needs_information', human_action: '补充复现日志' }), now, now,
  );
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,priority,summary,error_code,created_at,updated_at)
     VALUES('t-202-blk','202','review.issue','failed','P0','Repo 202 失败','model_unavailable',?,?)`,
    now, now,
  );

  // Super admin sees both repos
  const all = await admin('/api/workbench');
  assert.equal(all.status, 200);
  assert.equal(all.value.counts.decisions, 1);
  assert.equal(all.value.counts.blockers, 1);
  assert.equal(all.value.repositories.length, 2);

  // Filtered to repo 101
  const only101 = await admin('/api/workbench?repository_id=101');
  assert.equal(only101.status, 200);
  assert.equal(only101.value.counts.decisions, 1);
  assert.equal(only101.value.counts.blockers, 0);

  // Member scoped to 101 sees only 101 and gets 403 for 202 and after revocation
  const password = testPassword();
  const user = (await admin('/api/users', 'POST', { username: 'wb-member', password, repository_ids: ['101'] })).value.user;
  const member = h.client();
  await member('/api/auth/login', 'POST', { username: 'wb-member', password });
  const mAll = await member('/api/workbench');
  assert.equal(mAll.status, 200);
  assert.equal(mAll.value.counts.decisions, 1);
  assert.equal(mAll.value.counts.blockers, 0);
  assert.equal((await member('/api/workbench?repository_id=202')).status, 403);

  await admin('/api/project-admin-assignments', 'PUT', { user_id: user.id, repository_ids: [] });
  assert.equal((await member('/api/workbench?repository_id=101')).status, 403);
});

test('POST /api/tasks/:id/respond-decision records human decision, re-queues needs_help/needs_replan, and rejects invalid/unauthorized requests', async t => {
  const { h, admin } = await fixture(t);
  const store = h.store;
  const now = new Date().toISOString();

  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,created_at,updated_at)
     VALUES('t-dec-help','101','task.request','needs_help','需要人工选择方案','{}',?,?)`,
    now, now,
  );
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,created_at,updated_at)
     VALUES('t-dec-replan','101','task.request','needs_replan','需要重新规划','{}',?,?)`,
    now, now,
  );
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,created_at,updated_at)
     VALUES('t-dec-run','101','task.request','running','运行中任务','{}',?,?)`,
    now, now,
  );
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,created_at,updated_at)
     VALUES('t-dec-done','101','task.request','succeeded','已完成任务','{}',?,?)`,
    now, now,
  );

  // Validation: empty body rejected with 400
  assert.equal((await admin('/api/tasks/t-dec-help/respond-decision', 'POST', {})).status, 400);
  // Unknown field rejected with 400
  assert.equal((await admin('/api/tasks/t-dec-help/respond-decision', 'POST', { option_id: 'A', unknown: 1 })).status, 400);
  // Running / non-decision statuses rejected with 409
  assert.equal((await admin('/api/tasks/t-dec-run/respond-decision', 'POST', { instruction: 'go' })).status, 409);
  assert.equal((await admin('/api/tasks/t-dec-done/respond-decision', 'POST', { instruction: 'go' })).status, 409);
  // Non-existent task returns 404
  assert.equal((await admin('/api/tasks/t-missing/respond-decision', 'POST', { instruction: 'go' })).status, 404);

  // Member without access to 101 gets 403/404
  const password = testPassword();
  await admin('/api/users', 'POST', { username: 'wb-other', password, repository_ids: ['202'] });
  const other = h.client();
  await other('/api/auth/login', 'POST', { username: 'wb-other', password });
  const denied = await other('/api/tasks/t-dec-help/respond-decision', 'POST', { option_id: 'A' });
  assert.ok([403, 404].includes(denied.status), `expected 403/404 for unauthorized user, got ${denied.status}`);

  // Valid response on needs_help records history + audit + re-queues task
  const ok1 = await admin('/api/tasks/t-dec-help/respond-decision', 'POST', {
    option_id: 'A',
    option_title: '双公钥过渡 7 天',
    instruction: '同时加一条日志指标',
  });
  assert.equal(ok1.status, 201);
  assert.equal(ok1.value.ok, true);
  assert.equal(ok1.value.task_id, 't-dec-help');
  assert.equal(ok1.value.status, 'queued');
  assert.equal((await store.pg.sql`SELECT status FROM tasks WHERE id='t-dec-help'`)[0].status, 'queued');
  const hist = await store.pg.sql`SELECT type, data FROM task_history WHERE task_id='t-dec-help' ORDER BY id ASC`;
  assert.ok(hist.some(r => r.type === 'human_decision_response' && r.data.includes('双公钥过渡')));
  assert.ok(hist.some(r => r.type === 'supplemental_instruction' && r.data.includes('同时加一条日志指标')));
  assert.ok((await store.pg.sql`SELECT 1 FROM audit WHERE action='task.respond_decision' AND resource_id='t-dec-help'`)[0]);

  // Valid free-text response on needs_replan also re-queues
  const ok2 = await admin('/api/tasks/t-dec-replan/respond-decision', 'POST', {
    instruction: '拆成两个小 PR，先合底层接口改动',
  });
  assert.equal(ok2.status, 201);
  assert.equal(ok2.value.ok, true);
  assert.equal(ok2.value.task_id, 't-dec-replan');
  assert.equal(ok2.value.status, 'queued');
});

test('reprojecting a delivered task keeps its delivery time and stores a parseable bounded decision', async t => {
  const { h } = await fixture(t);
  const sql = h.store.pg.sql;
  const result = JSON.stringify({ human_decision: { kind: 'decision', question: 'Proceed?', context: 'x'.repeat(9000) } });
  await sql`INSERT INTO tasks(id, repository_id, kind, status, summary, object_number, result, updated_at)
    VALUES ('workbench-time', '101', 'development.issue', 'completed', 'done', 123, ${result}::text::jsonb, '2026-01-01T00:00:00Z')`;
  await sql`UPDATE tasks SET summary='edited', updated_at='2026-02-01T00:00:00Z' WHERE id='workbench-time'`;
  const [row] = await sql`SELECT delivered_at, human_decision_json FROM board_issue_tasks WHERE task_id='workbench-time'`;
  assert.equal(row.delivered_at.toISOString(), '2026-01-01T00:00:00.000Z');
  assert.ok(row.human_decision_json.length <= 8000);
  assert.equal(JSON.parse(row.human_decision_json).question, 'Proceed?');
});

test('project AI views scope decisions, page work across groups and filter history without duplicating retries', async t => {
  const { h, admin } = await fixture(t);
  const password = testPassword();
  const user = (await admin('/api/users', 'POST', { username: 'ai-member', password, repository_ids: ['101'] })).value.user;
  const member = h.client();
  await member('/api/auth/login', 'POST', { username: 'ai-member', password });
  const stamp = '2026-12-01T00:00:00.000Z';
  for (const [id, status, repo = '101'] of [
    ['mine', 'needs_help'], ['other', 'needs_replan'], ['active', 'running'], ['queue', 'queued'], ['blocked', 'waiting_permission'],
    ['ok', 'completed'], ['gone', 'superseded'], ['bad', 'failed'], ['outside', 'completed', '202'],
  ]) {
    await seed(h.store, 'INSERT INTO tasks(id,repository_id,kind,status,summary,created_at) VALUES(?,?,?,?,?,?)',
      id, repo, 'development.issue', status, id, stamp);
  }
  await seed(h.store, `INSERT INTO task_origins(task_id,source_kind,project_id,principal_id,owner_key,config_revision,created_at)
    VALUES('mine','operator','101',?,'user',0,?)`, user.id, stamp);
  for (const [id, attempt] of [['ok', 1], ['ok', 2], ['gone', 1], ['bad', 1], ['outside', 1]]) {
    await seed(h.store, `INSERT INTO task_runs(id,task_id,kind,role,harness,attempt,revision,started_at,status,context_snapshot,config_snapshot)
      VALUES(?,?,'role','dev','pi',?,1,?,'succeeded','{}','{}')`, id + attempt, id, attempt, stamp);
  }
  const path = '/api/repositories/101/workbench?work=';
  assert.equal((await admin(path + 'counts')).value.personal, 0);
  assert.deepEqual((await member(path + 'counts')).value, { personal: 1, total: 3, decisions: [] });
  assert.deepEqual((await member(path + 'decisions')).value.decisions.map(d => d.task_id), ['mine']);
  const page = (await member(path + 'all&offset=1')).value;
  assert.deepEqual(page.counts, { running: 1, queued: 1, blocked: 1 });
  assert.equal(page.running.length, 0);
  assert.equal(page.queued[0].task_id, 'queue');
  assert.equal(page.queued[0].queued_role, 'manager');
  const searched = (await member(path + 'all&q=QUE')).value;
  assert.deepEqual(searched.counts, { running: 0, queued: 1, blocked: 0 });
  assert.equal(searched.queued[0].wait_reason_code, page.queued[0].wait_reason_code);
  assert.equal((await member(path + 'blocked&q=lock')).value.blockers[0].task_id, 'blocked');
  assert.equal((await member(path + 'all&q=%25')).value.running.length, 0);
  assert.equal(page.blockers[0].task_id, 'blocked');
  assert.equal((await member(path + 'blocked')).value.queued.length, 0);
  assert.equal((await member(path + 'all&offset=-1')).status, 400);
  const history = '/api/tasks?group=history&summary=1&repository_id=101';
  const historyPage = (await member(history)).value;
  assert.equal(historyPage.summary.all, 3);
  assert.ok(historyPage.tasks.some(task => task.id === 'gone' && task.status === 'superseded'));
  const superseded = await member(history + '&status=superseded&role=dev');
  assert.equal(superseded.status, 200);
  assert.equal(superseded.value.summary.all, 1);
  assert.deepEqual(superseded.value.tasks.map(task => task.id), ['gone']);
  const filtered = (await member(history + '&role=dev&status=completed&from=' + stamp)).value;
  assert.equal(filtered.summary.all, 1);
  assert.deepEqual(filtered.tasks.map(t => [t.id, t.last_role]), [['ok', 'dev']]);
  assert.equal((await member(history + '&until=' + stamp)).value.summary.all, 0);
  assert.equal((await member(history + '&status=running')).status, 400);
  assert.equal((await member(history + '&from=invalid')).status, 400);
  assert.equal((await member('/api/tasks?group=history')).status, 400);
  assert.equal((await member(history.replace('101', '202'))).status, 403);
  const pool = (await admin('/api/repositories/101/role-board?recent=1')).value;
  assert.equal(pool.can_edit, true);
  assert.equal(pool.follows_default, true);
  assert.equal(typeof pool.config_revision, 'number');
  assert.ok(Array.isArray(pool.repository_skills));
  const devPool = pool.roles.find(r => r.role === 'dev');
  const qaPool = pool.roles.find(r => r.role === 'qa');
  assert.equal(devPool.skills.length, devPool.skill_count);
  assert.ok(devPool.skills.some(sk => sk.slug === 'test-driven-development' && sk.origin === 'builtin' && sk.version >= 1));
  assert.deepEqual(qaPool.skills, []);
  // Equal creation times use descending task id. Two runs of 'ok' must not take both slots.
  assert.deepEqual(devPool.recent.map(t => [t.id, t.status]),
    [['ok', 'completed'], ['gone', 'superseded']]);
  assert.deepEqual(pool.roles.find(r => r.role === 'manager').recent, []);
  await admin('/api/project-admin-assignments', 'PUT', { user_id: user.id, repository_ids: [] });
  for (const view of ['counts', 'decisions']) assert.equal((await member(path + view)).status, 403);
  assert.equal((await member('/api/repositories/101/role-board?recent=1')).status, 403);

  // The same initiator can read the project again but cannot act on their original task.
  const grant = await admin('/api/identity/grants', 'POST', {
    principal_id: user.id, tenant_id: 'github.com:10', project_id: '101', capabilities: ['tasks.read'],
  });
  assert.equal(grant.status, 201);
  for (const view of ['counts', 'decisions']) {
    const response = await member(path + view);
    assert.equal(response.status, 200);
    assert.deepEqual(response.value, { personal: 0, total: 3, decisions: [] });
  }
});

test('workbench decision scan does not silently truncate past 200 waiting decision tasks', async t => {
  const { h, admin } = await fixture(t);
  const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
  await h.store.pg.sql`
    INSERT INTO tasks (id, repository_id, kind, status, priority, summary, created_at, updated_at)
    SELECT 't-dec-' || lpad(n::text, 3, '0'), '101', 'task.request', 'needs_help', 'P2',
           'Decision ' || n,
           ${new Date(baseMs)}::timestamptz + (n || ' seconds')::interval,
           ${new Date(baseMs)}::timestamptz + (n || ' seconds')::interval
    FROM generate_series(1, 205) AS n`;
  const repoWb = await admin('/api/repositories/101/workbench');
  assert.equal(repoWb.status, 200);
  assert.equal(repoWb.value.counts.decisions, 205);
  assert.equal(repoWb.value.decisions.length, 205);
  assert.ok(repoWb.value.decisions.some(d => d.task_id === 't-dec-205'));

  const globalWb = await admin('/api/workbench');
  assert.equal(globalWb.status, 200);
  assert.equal(globalWb.value.counts.decisions, 205);
  assert.equal(globalWb.value.decisions.length, 205);
  assert.ok(globalWb.value.decisions.some(d => d.task_id === 't-dec-205'));
});

test('role-board?recent=1 builtin skill fallback resolves numeric latest_version instead of NaN/null', async t => {
  const { h, admin } = await fixture(t);
  const store = h.store;
  const before = (await admin('/api/repositories/101/role-board?recent=1')).value;
  const beforeDev = before.roles.find(r => r.role === 'dev');
  const targetSkill = beforeDev.skills.find(sk => sk.skill_id === 'builtin:test-driven-development') ?? beforeDev.skills[0];
  assert.ok(targetSkill, 'dev role should expose at least one builtin skill');

  // Remove only the DB metadata row after the in-memory builtin catalog is loaded, forcing the builtinSkillEntry fallback.
  await store.pg.sql`DELETE FROM skills WHERE id=${targetSkill.skill_id}`;
  const pool = (await admin('/api/repositories/101/role-board?recent=1')).value;
  const devPool = pool.roles.find(r => r.role === 'dev');
  const item = devPool.skills.find(sk => sk.skill_id === targetSkill.skill_id);
  assert.ok(item, 'referenced builtin skill must still appear in role-board response');
  assert.equal(typeof item.latest_version, 'number');
  assert.ok(Number.isInteger(item.latest_version) && item.latest_version >= 1, `expected numeric latest_version, got ${item.latest_version}`);
  assert.equal(item.slug, targetSkill.slug);
  assert.equal(item.name, targetSkill.name);
});
