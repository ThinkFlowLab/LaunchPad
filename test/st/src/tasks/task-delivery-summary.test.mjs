// ST for #49 S5: GET /api/tasks/:id/delivery-summary derives the read-only trust-delivery summary from existing task
// records (contract, milestones, instructions, verification, task result and the latest review delivery of its PR) with
// project visibility scoping and a strict whitelist (no model reasoning, raw tool output or credentials).
import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { queries } from '../../../../dist/app/queries.js';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { publishReviewDelivery } from '../../../../dist/tasks/github-write.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { setGrant } from '../../../../dist/tasks/grants.js';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

test('delivery-summary endpoint derives trust fields from existing records and enforces visibility', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  const sql = h.store.pg.sql;
  const secret = 'SECRET_S5_ST_VALUE_12345';
  const reviewDelivery = {
    target: { type: 'pr', number: 42 },
    walkthrough: { layers: [{ title: '只读摘要', summary: '新增接口与控制台区块', files: ['src/tasks/delivery-summary.ts'] }], impact: '只增加读取路径。' },
    compliance: [{ issue_number: 49, requirements: [{ requirement: '控制台展示', status: 'covered', evidence: 'task-delivery-summary' }, { requirement: '文档', status: 'missing' }] }],
  };
  await sql`INSERT INTO tasks(id,repository_id,kind,status,summary,phase,input,object_number,created_at,updated_at,result)
    VALUES('t-49-s5','101','task.request','completed','实现交付信任摘要','done',${JSON.stringify({ target: { type: 'issue', number: 49 } })}::text::jsonb,49,'2026-12-19T06:30:00Z','2026-12-19T06:58:00Z',
      ${JSON.stringify({ summary: '已实现', pr_number: 42, pr_url: 'https://github.com/o/r/pull/42', unknowns: ['未做移动端截图', '未验证旧浏览器'] })}::text::jsonb)`;
  await sql`INSERT INTO task_records(task_id,contract) VALUES('t-49-s5', ${JSON.stringify({
    goal: '提供只读交付信任摘要', criteria: ['控制台展示', '总结评论追加'], constraints: ['不新增迁移', '只读不写库'],
  })}::text::jsonb)`;
  await sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,created_at,updated_at)
    VALUES('t-49-s5','101',49,'zh',${JSON.stringify({
    start: { goal: '提供只读交付信任摘要' },
    plan: { at: '2026-12-19T06:35:00Z', conclusion: '先做只读聚合', changes: ['src/tasks/delivery-summary.ts'], acceptance: ['npm test'] },
    completed: { at: '2026-12-19T06:55:00Z', changes: ['完成接口与控制台'], tests: ['npm run check', 'node --test task-delivery-summary'] },
  })}::text,'2026-12-19T06:30:00Z','2026-12-19T06:58:00Z')`;
  await sql`INSERT INTO task_history(task_id,type,data,created_at,actor)
    VALUES('t-49-s5','supplemental_instruction',${JSON.stringify({ instruction: '把摘要追加到既有总结评论，不要替换 PR 描述', actor: 'u-1' })},'2026-12-19T06:40:00Z','user:u-1')`;
  await sql`INSERT INTO task_history(task_id,type,data,created_at,actor)
    VALUES('t-49-s5','tool_started',${JSON.stringify({ call_id: 'r1', name: 'run_command', arguments: { command: `npm test --token ${secret}`, output: 'PRIVATE_RAW_OUTPUT' } })},'2026-12-19T06:45:00Z','agent')`;
  await sql`INSERT INTO task_history(task_id,type,data,created_at,actor)
    VALUES('t-49-s5','tool_observation',${JSON.stringify({ call_id: 'r1', name: 'run_command', observation: { exit_code: 0, output: `PRIVATE_RAW_OUTPUT ${secret}` } })},'2026-12-19T06:45:20Z','tool')`;
  await sql`INSERT INTO task_logs(id,task_id,repository_id,content,created_at)
    VALUES('log-model-s5','t-49-s5','101',${JSON.stringify({ type: 'model', content: 'PRIVATE_MODEL_THOUGHT' })},'2026-12-19T06:31:00Z')`;
  // The latest review task of PR #42 carries the #44 walkthrough/compliance structures.
  await sql`INSERT INTO tasks(id,repository_id,kind,status,summary,phase,input,object_number,created_at,updated_at,result)
    VALUES('t-review-42','101','task.request','succeeded','检视 PR #42','done',${JSON.stringify({ target: { type: 'pr', number: 42 } })}::text::jsonb,42,'2026-12-19T06:56:00Z','2026-12-19T06:57:00Z',
      ${JSON.stringify({ summary: '检视完成', delivery: 'review', review_delivery: reviewDelivery })}::text::jsonb)`;

  const res = await admin('/api/tasks/t-49-s5/delivery-summary');
  assert.equal(res.status, 200);
  const s = res.value;
  assert.deepEqual(Object.keys(s).sort(), ['compliance', 'delivery_summary', 'generated_at', 'target', 'task_id', 'walkthrough']);
  assert.equal(s.task_id, 't-49-s5');
  assert.deepEqual(s.target, { type: 'pr', number: 42, url: 'https://github.com/o/r/pull/42' });
  assert.deepEqual(Object.keys(s.delivery_summary).sort(), ['intent', 'milestones', 'risks_and_assumptions', 'verification']);
  assert.deepEqual(s.delivery_summary.intent, { goal: '提供只读交付信任摘要', criteria: ['控制台展示', '总结评论追加'] });
  assert.deepEqual(s.walkthrough, reviewDelivery.walkthrough);
  assert.deepEqual(s.compliance, reviewDelivery.compliance);
  assert.deepEqual(Object.keys(s.walkthrough).sort(), ['impact', 'layers']);
  assert.deepEqual(Object.keys(s.walkthrough.layers[0]).sort(), ['files', 'summary', 'title']);
  assert.deepEqual(s.delivery_summary.milestones.map(item => item.key), ['start', 'plan', 'steering', 'completed']);
  assert.deepEqual(s.delivery_summary.milestones[2], { key: 'steering', at: '2026-12-19T06:40:00.000Z', summary: '把摘要追加到既有总结评论，不要替换 PR 描述', actor: 'u-1' });
  assert.equal(s.delivery_summary.verification.total, 1);
  assert.equal(s.delivery_summary.verification.passed, 1);
  assert.equal(s.delivery_summary.verification.commands[0].state, 'passed');
  assert.match(s.delivery_summary.verification.commands[0].command, /\[REDACTED\]/);
  assert.deepEqual(s.delivery_summary.verification.reported_tests, ['npm run check', 'node --test task-delivery-summary']);
  assert.deepEqual(s.delivery_summary.risks_and_assumptions, ['未做移动端截图', '未验证旧浏览器', '不新增迁移', '只读不写库']);
  const text = JSON.stringify(s);
  for (const leak of [secret, 'PRIVATE_RAW_OUTPUT', 'PRIVATE_MODEL_THOUGHT']) assert.ok(!text.includes(leak), `leaked ${leak}`);

  const visible = await queries(h.store, { id: 'viewer', role: 'project_admin', repositories: ['101'] }, new URL('http://local/api/tasks/t-49-s5/delivery-summary'));
  assert.equal(visible.task_id, 't-49-s5');
  await assert.rejects(() => queries(h.store, { id: 'other', role: 'project_admin', repositories: ['202'] }, new URL('http://local/api/tasks/t-49-s5/delivery-summary')),
    error => error.status === 404 && error.code === 'task_not_found');
  await assert.rejects(() => queries(h.store, { id: 'viewer', role: 'project_admin', repositories: ['101'] }, new URL('http://local/api/tasks/missing/delivery-summary')),
    error => error.status === 404 && error.code === 'task_not_found');
});

test('non-PR results expose the same structure without review fields', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  const sql = h.store.pg.sql;
  await sql`INSERT INTO tasks(id,repository_id,kind,status,summary,phase,input,object_number,created_at,updated_at,result)
    VALUES('t-report-s5','101','task.request','completed','回答问题','done',${JSON.stringify({ target: { type: 'issue', number: 50 } })}::text::jsonb,50,'2026-12-19T06:30:00Z','2026-12-19T06:40:00Z',
      ${JSON.stringify({ summary: '答案在正文', unknowns: ['样本有限'] })}::text::jsonb)`;
  await sql`INSERT INTO task_records(task_id,contract) VALUES('t-report-s5', ${JSON.stringify({ goal: '回答问题', criteria: ['给出结论'] })}::text::jsonb)`;
  const res = await admin('/api/tasks/t-report-s5/delivery-summary');
  assert.equal(res.status, 200);
  const s = res.value;
  assert.deepEqual(s.target, { type: 'issue', number: 50, url: null });
  assert.equal(s.walkthrough, null);
  assert.deepEqual(s.compliance, []);
  assert.deepEqual(s.delivery_summary.intent, { goal: '回答问题', criteria: ['给出结论'] });
  assert.deepEqual(s.delivery_summary.risks_and_assumptions, ['样本有限']);
  assert.deepEqual(s.delivery_summary.milestones, []);
  assert.deepEqual(s.delivery_summary.verification, { total: 0, passed: 0, failed: 0, running: 0, commands: [], reported_tests: [] });
});


test('review publication omits task delivery_summary while preserving collapsed walkthrough/compliance and semantic idempotency', async t => {
  const head = 'b'.repeat(40);
  const state = { comments: [], labels: [], posts: 0, patches: 0, nextId: 100 };
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const path = new URL(req.url, 'http://fixture').pathname;
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (path === '/user') return send({ id: 999, login: 'dept-bot' });
    if (path === '/repositories/101') return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' });
    if (path === '/repos/fixture/project-101/pulls/7') return send({ number: 7, state: 'open', draft: false, title: 'Parser fix', body: 'Fixes #49', head: { sha: head, ref: 'feat/parser' }, base: { ref: 'main' }, labels: state.labels.map(name => ({ name })) });
    if (path === '/repos/fixture/project-101/pulls/7/files') return send([{ filename: 'src/a.ts', additions: 2, deletions: 0, status: 'modified' }]);
    if (path === '/repos/fixture/project-101/issues/8') return send({ number: 8, state: 'open', title: 'Parser bug', body: 'Details', labels: [] });
    if (path === '/repos/fixture/project-101/issues/7/comments' && req.method === 'POST') {
      state.posts += 1;
      const comment = { id: state.nextId++, body: body.body, user: { id: 999 }, html_url: `https://github.invalid/pull/7#issuecomment-${state.nextId}` };
      state.comments.push(comment); return send(comment, 201);
    }
    if (path === '/repos/fixture/project-101/issues/8/comments' && req.method === 'POST') {
      const comment = { id: state.nextId++, body: body.body, user: { id: 999 }, html_url: `https://github.invalid/issues/8#issuecomment-${state.nextId}` };
      state.comments.push(comment); return send(comment, 201);
    }
    if (path === '/repos/fixture/project-101/issues/7/comments' && req.method === 'GET') return send(state.comments);
    if (path === '/repos/fixture/project-101/issues/8/comments' && req.method === 'GET') return send(state.comments);
    const patch = /^\/repos\/fixture\/project-101\/issues\/comments\/(\d+)$/.exec(path);
    if (patch && req.method === 'PATCH') {
      state.patches += 1;
      const found = state.comments.find(item => String(item.id) === patch[1]);
      if (!found) return send({ message: 'Not Found' }, 404);
      found.body = body.body; return send(found, 200);
    }
    if (path === '/repos/fixture/project-101/issues/7/labels' && req.method === 'POST') {
      for (const name of body.labels || []) if (!state.labels.includes(name)) state.labels.push(name);
      return send(state.labels.map(name => ({ name })), 200);
    }
    if (path === '/repos/fixture/project-101/issues/8/labels' && req.method === 'POST') {
      return send((body.labels || []).map(name => ({ name })), 200);
    }
    return send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;

  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await seed(h.store,
    "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input,created_at,updated_at) VALUES('rev-s5','101','task.request','running','Review PR #7',7,?,?,'2026-12-19T06:30:00Z','2026-12-19T06:31:00Z')",
    head, JSON.stringify({ generic: true, intent: 'review', target: { type: 'pr', number: 7, ref: head }, round: 1, linked_issues: [{ number: 49 }] }));
  await seed(h.store, "UPDATE task_records SET contract=? WHERE task_id='rev-s5'", JSON.stringify({ goal: '检视 PR #7 的摘要改动', criteria: ['确认只读'], constraints: ['不新增迁移'] }));
  await h.store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,pending,final,created_at,updated_at)
    VALUES('rev-s5','101',7,'zh',${JSON.stringify({ plan: { at: '2026-12-19T06:32:00Z', conclusion: '先读改动', changes: ['src/a.ts'] } })}::text,0,1,'2026-12-19T06:30:00Z','2026-12-19T06:32:00Z')`;
  await seed(h.store, "INSERT INTO task_history(task_id,type,data,created_at,actor) VALUES('rev-s5','supplemental_instruction',?,'2026-12-19T06:33:00Z','user:u-1')",
    JSON.stringify({ instruction: '关注只读边界', actor: 'u-1' }));
  await h.store.pg.sql`INSERT INTO task_logs(id,task_id,repository_id,content,created_at)
    VALUES('log-s5-cmd','rev-s5','101',${JSON.stringify({ type: 'command', command: 'npm test', exit_code: 0 })}::text,'2026-12-19T06:34:00Z')`;
  const task1 = copyGet(h.store, "SELECT * FROM tasks WHERE id='rev-s5'");
  await setGrant(h.store, task1, ['review'], 'role:manager', null);
  const normalized = {
    target: { type: 'pr', number: 7 },
    summary: '检视完成，无阻塞问题。',
    findings: [], resolved_comments: [], labels: [], requires_code_change: false, clarification_required: false,
    walkthrough: { layers: [{ title: '摘要模块', summary: '新增只读聚合', files: ['src/a.ts'] }], impact: '只读不写' },
    compliance: [{ issue_number: 49, requirements: [{ requirement: '控制台摘要', status: 'covered', evidence: 'server-test' }] }],
  };
  const res1 = await publishReviewDelivery(h.store, task1, normalized, new Redactor(), async () => {}, () => {}, url);
  assert.equal(res1.ok, true);
  const first = state.comments[0].body;
  // Overview sits on top; walkthrough and fully covered compliance stay collapsed; pure review omits delivery_summary.
  assert.ok(first.indexOf('检视完成，无阻塞问题。') < first.indexOf('改动导读（1 层）'), first);
  assert.match(first, /<details>\n<summary><strong>改动导读（1 层）<\/strong><\/summary>/);
  assert.match(first, /<details>\n<summary><strong>Issue #49 需求对照（1\/1 已覆盖）<\/strong><\/summary>/);
  assert.ok(!first.includes('<details open>'), first);
  assert.doesNotMatch(first, /\*\*交付摘要\*\*|\*\*改动意图\*\*|\*\*过程里程碑\*\*|\*\*验证证据\*\*|\*\*已知风险与假设\*\*/);

  // Task-internal unknowns no longer churn pure review comments: round 2 with identical review payload skips PATCH.
  await seed(h.store, "UPDATE tasks SET input=json_set(input,'$.round',2), result=? WHERE id='rev-s5'", JSON.stringify({ unknowns: ['需要人工确认'] }));
  const task2 = copyGet(h.store, "SELECT * FROM tasks WHERE id='rev-s5'");
  const res2 = await publishReviewDelivery(h.store, task2, normalized, new Redactor(), async () => {}, () => {}, url);
  assert.equal(res2.ok, true);
  assert.equal(state.posts, 1);
  assert.equal(state.patches, 0);

  // Changing the review summary itself edits the same comment in place; repeating that content skips PATCH.
  await seed(h.store, "UPDATE tasks SET input=json_set(input,'$.round',3) WHERE id='rev-s5'");
  const task3 = copyGet(h.store, "SELECT * FROM tasks WHERE id='rev-s5'");
  const updatedNormalized = { ...normalized, summary: '复核完成，确认可合入。' };
  const res3 = await publishReviewDelivery(h.store, task3, updatedNormalized, new Redactor(), async () => {}, () => {}, url);
  assert.equal(res3.ok, true);
  assert.equal(state.posts, 1);
  assert.equal(state.patches, 1);
  assert.match(state.comments[0].body, /复核完成，确认可合入。/);
  assert.doesNotMatch(state.comments[0].body, /\*\*交付摘要\*\*/);
  await seed(h.store, "UPDATE tasks SET input=json_set(input,'$.round',4) WHERE id='rev-s5'");
  const task4 = copyGet(h.store, "SELECT * FROM tasks WHERE id='rev-s5'");
  const res4 = await publishReviewDelivery(h.store, task4, updatedNormalized, new Redactor(), async () => {}, () => {}, url);
  assert.equal(res4.ok, true);
  assert.equal(state.posts, 1);
  assert.equal(state.patches, 1);

  // Issue review publication also omits task delivery_summary while console API remains available.
  await seed(h.store,
    "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input,created_at,updated_at) VALUES('rev-issue-8','101','task.request','running','Review Issue #8',8,?,?,'2026-12-19T06:35:00Z','2026-12-19T06:35:00Z')",
    head, JSON.stringify({ generic: true, intent: 'review', target: { type: 'issue', number: 8 }, round: 1 }));
  await seed(h.store, "UPDATE task_records SET contract=? WHERE task_id='rev-issue-8'", JSON.stringify({ goal: '检视 Issue #8', criteria: ['给出结论'], constraints: ['只读'] }));
  const issueTask = copyGet(h.store, "SELECT * FROM tasks WHERE id='rev-issue-8'");
  await setGrant(h.store, issueTask, ['review'], 'role:manager', null);
  const issueRes = await publishReviewDelivery(h.store, issueTask, {
    target: { type: 'issue', number: 8 },
    summary: '问题已复现，可直接修复。',
    findings: [{ id: 'F1', format: 'discussion', title: '根因', body: '解析未转义。' }],
    resolved_comments: [], labels: [], conclusion: 'ready_for_development', recommendation: '按根因修复。',
  }, new Redactor(), async () => {}, () => {}, url);
  assert.equal(issueRes.ok, true);
  const issueComment = state.comments.at(-1).body;
  assert.doesNotMatch(issueComment, /\*\*交付摘要\*\*|\*\*改动意图\*\*/);
  assert.equal((issueComment.match(/<details/g) || []).length, 1);
  assert.ok(!issueComment.includes('<summary>详情</summary>'));
});
