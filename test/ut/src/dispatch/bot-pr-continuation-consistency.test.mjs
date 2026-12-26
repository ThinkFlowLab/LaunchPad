// #409: Single source of truth across continuations(), genericRefusal(), checkDecision(),
// managerDecision() live refresh, and deferred dormant wake-up after task_claims release.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {
  applyDecision,
  checkDecision,
  continuations,
  dispatchContext,
  findObjectDevelopmentContinuation,
  findResumableBotPrTask,
  genericRefusal,
  recordEvent,
} from '../../../../dist/dispatch/store.js';
import { Dispatcher } from '../../../../dist/dispatch/worker.js';
import { managerDecision } from '../../../../dist/dispatch/manager.js';
import {
  resumeDormantDevelopments,
  resumeDormantDevelopmentTask,
} from '../../../../dist/review/continuation.js';
import { carryUnconsumedTaskUpdates } from '../../../../dist/review/bot-pr-wake.js';
import { queueWebhook } from '../../../../dist/review/queue.js';
import { setGrant } from '../../../../dist/tasks/grants.js';
import { captureTaskConfiguration } from '../../../../dist/tasks/configuration.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { scriptedRoles } from '../../../fixtures/scripted-roles.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);

const toolCall = (id, name, args) => ({
  role: 'assistant',
  content: '',
  tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});

async function createFixture(t, modelUrl = 'http://127.0.0.1:9/v1') {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  const now = '2026-12-26T02:00:00.000Z';
  await seed(
    store,
    'INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES(?,?,?,?,?,?)',
    'a', 'fixture', 'bot_account', null, store.secrets.seal({ token: 'gh-tok' }, 'account:a'), now,
  );
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/repo','10','a')");
  await seed(
    store,
    'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)',
    'm', '101', modelUrl, 'fixture', store.secrets.seal({ value: 'k' }, 'model:m'), now,
  );
  await seed(
    store,
    "INSERT INTO policies(repository_id,model_id,enabled,review_issues,review_pull_requests,development_enabled,capability_ceiling) VALUES('101','m',1,1,1,1,'develop')",
  );
  await scriptedRoles(store, '101');

  const seedTask = async (id, {
    kind = 'task.request',
    status = 'pr_opened',
    phase = status === 'pr_opened' || status === 'completed' || status === 'succeeded' ? 'done' : 'model',
    objectNumber = 42,
    target = { type: 'issue', number: 42 },
    writes = ['pull_request'],
    headSha = SHA_1,
    workspaceId = 'a'.repeat(48),
    generation = 1,
    createdAt = now,
    updatedAt = now,
  } = {}) => {
    const input = { generic: kind === 'task.request', ...(target ? { target } : {}), round: 1 };
    await seed(
      store,
      `INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,result,object_number,head_sha,workspace_id,generation,attempt,created_at,updated_at)
       VALUES(?,?,?,'queued','prepare',?,?,?,?,?,?,?,?,?,?)`,
      id, '101', kind, `Task ${id}`, JSON.stringify(input),
      JSON.stringify({ pr_number: objectNumber, pr_url: `https://github.invalid/pull/${objectNumber}`, branch: 'bot/issue-42', sha: headSha, summary: `Done ${id}` }),
      objectNumber, headSha, workspaceId, generation, 1, createdAt, updatedAt,
    );
    await new TaskRecords(store).contract(id, {
      goal: `Goal ${id}`,
      scope: ['app.mjs'],
      criteria: ['Pass'],
      endpoint: writes.includes('pull_request') ? 'reviewable_pull_request' : 'review',
      source: { type: 'test' },
      completeness: 'explicit',
    });
    await seed(store, 'UPDATE tasks SET status=?,phase=? WHERE id=?', status, phase, id);
    if (writes.length) await setGrant(store, { id, repository_id: '101' }, writes, 'role:manager', null);
    await captureTaskConfiguration(store, id);
    return copyGet(store, 'SELECT * FROM tasks WHERE id=?', id);
  };

  const seedBotPr = async (prNumber, sourceTaskId, { branch = `bot/pr-${prNumber}`, sha = SHA_1 } = {}) => {
    await seed(
      store,
      "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',?,?,'999','101',?,?,?,0)",
      prNumber, `pr-${prNumber}`, branch, sha, sourceTaskId,
    );
  };

  const emitPrComment = async (prNumber, delivery, commentId) => {
    const prObj = {
      number: prNumber, state: 'open', draft: false, title: `PR #${prNumber}`,
      user: { id: 999, login: 'bot', type: 'Bot' },
      head: { sha: SHA_1, ref: `bot/pr-${prNumber}` },
      base: { ref: 'main' },
    };
    await queueWebhook(store, '101', 'issue_comment', {
      action: 'created',
      sender: { id: 5, login: 'alice', type: 'User' },
      issue: { number: prNumber, state: 'open', title: prObj.title, pull_request: {}, user: { id: 999 } },
      comment: {
        id: commentId,
        body: 'Please address this review comment.',
        author_association: 'MEMBER',
        html_url: `https://github.invalid/pull/${prNumber}#c${commentId}`,
        user: { id: 5, login: 'alice', type: 'User' },
      },
    }, delivery, prObj);
    return copyGet(store, 'SELECT * FROM dispatch_events WHERE delivery_id=?', delivery);
  };

  return { store, now, seedTask, seedBotPr, emitPrComment };
}

test('#409 pr_opened task with held task_claims stays continuable, avoids carry swallow, and wakes cleanly after claim release', async t => {
  const { store, now, seedTask, seedBotPr, emitPrComment } = await createFixture(t);

  await seedTask('t-pr88', { status: 'pr_opened', objectNumber: 42, target: { type: 'issue', number: 42 } });
  await seedBotPr(88, 't-pr88', { branch: 'bot/issue-42' });

  // Seed an unconsumed pre-delivery update (id = preUpdateId) plus an active task_claims row simulating
  // the exact teardown window between `update({ status: 'pr_opened' })` and `DELETE FROM task_claims`.
  await seed(
    store,
    "INSERT INTO review_updates(task_id,event_key,data) VALUES('t-pr88','pre-delivery-update',?)",
    JSON.stringify({ reason: 'comment', pr_number: 88, actor: 'bob', comment: { id: 400, body: 'Late round-1 comment', user: { login: 'bob' } } }),
  );
  const preCursor = Number(copyGet(store, "SELECT max(id) AS m FROM review_updates WHERE task_id='t-pr88'").m);
  await store.pg.sql`INSERT INTO task_claims(task_id,repository_id,token,owner,claimed_at) VALUES('t-pr88','101','tok-1','inst-1',${now})`;

  // Event arrives while task_claims is STILL held (e.g. from carryRevisionRequests or an immediate webhook).
  const ev = await emitPrComment(88, 'del-claim-held', 501);
  assert.equal((await findResumableBotPrTask(store, '101', 88))?.id, 't-pr88');
  assert.equal((await findObjectDevelopmentContinuation(store, '101', 'pr', 88))?.task.id, 't-pr88');

  const ctx = await dispatchContext(store, ev);
  assert.deepEqual(ctx.continuations.map(c => c.task_id), ['t-pr88'], 'work.continue exposes pr_opened task even while finishing claim is held');

  const refusal = await genericRefusal(store, ctx, null, ['pull_request'], { type: 'pr', number: 88 });
  assert.equal(refusal?.code, 'bot_pr_task_resumable');
  assert.equal(refusal?.task_id, 't-pr88');

  // checkDecision + applyDecision accept continue_task for the exact task_id named by genericRefusal.
  const checked = await checkDecision(store, ctx, { decision: 'continue', option_ids: ['continue:t-pr88'], reason: '续接 PR #88 主开发任务' });
  assert.deepEqual(checked.option_ids, ['continue:t-pr88']);

  const applied = await applyDecision(store, ev, checked, null);
  assert.deepEqual(applied.continued, ['t-pr88']);

  // While task_claims is still held, the task must NOT race teardown into `queued` yet.
  assert.equal(copyGet(store, "SELECT status FROM tasks WHERE id='t-pr88'").status, 'pr_opened');

  // Running carryUnconsumedTaskUpdates with the pre-delivery cursor boundary must carry ONLY pre-delivery updates
  // and must NOT advance review_update_cursor past the post-delivery continuation update.
  await carryUnconsumedTaskUpdates(store, 't-pr88', SHA_1, preCursor);
  assert.equal(Number(copyGet(store, "SELECT review_update_cursor FROM tasks WHERE id='t-pr88'").review_update_cursor), preCursor);
  assert.ok(
    copyGet(store, "SELECT id FROM dispatch_events WHERE source='control_plane' AND type='pull_request.updated' AND facts LIKE '%Late round-1 comment%'"),
    'pre-delivery update was carried back to Manager',
  );

  // Release task_claims (mirrors TaskEngine.run().finally) and invoke deferred wake-up.
  await store.pg.sql`DELETE FROM task_claims WHERE task_id='t-pr88'`;
  assert.equal(await resumeDormantDevelopmentTask(store, 't-pr88'), true);

  const woken = copyGet(store, "SELECT status,phase,attempt,input FROM tasks WHERE id='t-pr88'");
  assert.equal(woken.status, 'queued');
  assert.equal(woken.phase, 'prepare');
  assert.equal(woken.attempt, 2);
  const wokenInput = JSON.parse(woken.input);
  assert.equal(wokenInput.round, 2);
  assert.equal(wokenInput.revision_requests?.[0]?.id, '501');
  assert.equal(wokenInput.continuation_reason, '续接 PR #88 主开发任务');

  // Startup sweep resumeDormantDevelopments recovers unclaimed dormant tasks with pending updates,
  // but skips tasks whose bot PR has already closed.
  await seedTask('t-closed90', { status: 'pr_opened', objectNumber: 90, target: { type: 'pr', number: 90 } });
  await seedBotPr(90, 't-closed90');
  await seed(store, "INSERT INTO bot_pr_states(repository_id,number,state,draft,updated_at) VALUES('101',90,'closed',0,?)", now);
  await seed(store, "INSERT INTO review_updates(task_id,event_key,data) VALUES('t-closed90','k-closed90',?)", JSON.stringify({ reason: 'comment' }));

  await seedTask('t-recover91', { status: 'completed', objectNumber: 91, target: { type: 'pr', number: 91 } });
  await seedBotPr(91, 't-recover91');
  await seed(store, "INSERT INTO review_updates(task_id,event_key,data) VALUES('t-recover91','k-recover91',?)", JSON.stringify({ reason: 'comment', continuation_reason: '恢复休眠修订' }));

  await resumeDormantDevelopments(store);
  assert.equal(copyGet(store, "SELECT status FROM tasks WHERE id='t-closed90'").status, 'pr_opened', 'closed PR task is not woken');
  assert.equal(copyGet(store, "SELECT status FROM tasks WHERE id='t-recover91'").status, 'queued', 'open dormant PR task is woken on startup recovery');
});

test('#409 linked Issue events expose open bot PR continuations, unrelated cross-object refusals never contradict work.continue, and multi-baseline Issue creation stays allowed', async t => {
  const { store, seedTask, seedBotPr } = await createFixture(t);

  await seedTask('t-main', { status: 'pr_opened', objectNumber: 42, target: { type: 'issue', number: 42 } });
  await seedTask('t-rel', { status: 'completed', objectNumber: 42, target: { type: 'issue', number: 42, ref: 'release/v1' } });
  await seedTask('r-issue42', { status: 'succeeded', objectNumber: 42, target: { type: 'issue', number: 42 }, writes: ['review'] });
  await seedBotPr(88, 't-main', { branch: 'bot/issue-42' });
  await seedBotPr(89, 't-rel', { branch: 'bot/issue-42-v1', sha: SHA_2 });

  // 1. Issue #42 comment event (shared `<repo>:issue:42` Manager thread) exposes linked open bot PR tasks AND finished Issue review.
  await queueWebhook(store, '101', 'issue_comment', {
    action: 'created',
    sender: { id: 5, login: 'alice', type: 'User' },
    issue: { number: 42, state: 'open', title: 'Issue #42', user: { id: 5, login: 'alice' } },
    comment: { id: 601, body: 'Also adjust PR #88.', author_association: 'MEMBER', html_url: 'https://github.invalid/issues/42#c601', user: { id: 5, login: 'alice', type: 'User' } },
  }, 'del-issue42-c601');
  const issueEv = copyGet(store, "SELECT * FROM dispatch_events WHERE delivery_id='del-issue42-c601'");
  const issueCtx = await dispatchContext(store, issueEv);
  const issueContIds = issueCtx.continuations.map(c => c.task_id);
  assert.ok(issueContIds.includes('t-main'), 'Issue #42 event exposes open bot PR #88 resumable task');
  assert.ok(issueContIds.includes('t-rel'), 'Issue #42 event exposes multi-baseline bot PR #89 resumable task');
  assert.ok(issueContIds.includes('r-issue42'), 'Issue #42 event retains finished Issue review continuation');

  // Targeting PR #88 from Issue #42 event refuses duplicate create_task with bot_pr_task_resumable AND accepts continue_task!
  const refPr88 = await genericRefusal(store, issueCtx, null, ['pull_request'], { type: 'pr', number: 88 });
  assert.equal(refPr88?.code, 'bot_pr_task_resumable');
  assert.equal(refPr88?.task_id, 't-main');
  assert.match(refPr88?.reason || '', /请调用 continue_task/);
  const applied = await applyDecision(store, issueEv, { decision: 'continue', option_ids: ['continue:t-main'], reason: '在 PR #88 主任务中跟进 Issue #42 评论' }, null);
  assert.deepEqual(applied.continued, ['t-main']);
  assert.equal(copyGet(store, "SELECT status FROM tasks WHERE id='t-main'").status, 'queued');

  // Multi-baseline creation targeting Issue #42 on another branch stays allowed while PR #89 is dormant (after t-main finishes again).
  await seed(store, "UPDATE tasks SET status='pr_opened',phase='done' WHERE id='t-main'");
  const refNewBaseline = await genericRefusal(store, issueCtx, null, ['pull_request'], { type: 'issue', number: 42, ref: 'release/v2' });
  assert.equal(refNewBaseline, null, 'multi-baseline Issue target is not blocked by dormant open bot PRs');

  // 2. Unrelated PR #99 event does NOT leak PR #88's task into work.continue, and refusal does not tell Manager to call continue_task.
  const pr99 = {
    number: 99, state: 'open', draft: false, title: 'Human PR #99',
    user: { id: 5, login: 'alice', type: 'User' },
    head: { sha: SHA_2, ref: 'alice/feat' },
    base: { ref: 'main' },
  };
  await queueWebhook(store, '101', 'issue_comment', {
    action: 'created',
    sender: { id: 5, login: 'alice', type: 'User' },
    issue: { number: 99, state: 'open', title: pr99.title, pull_request: {}, user: { id: 5 } },
    comment: { id: 602, body: 'Relates to #88', author_association: 'MEMBER', html_url: 'https://github.invalid/pull/99#c602', user: { id: 5, login: 'alice', type: 'User' } },
  }, 'del-pr99-c602', pr99);
  const pr99Ev = copyGet(store, "SELECT * FROM dispatch_events WHERE delivery_id='del-pr99-c602'");
  const pr99Ctx = await dispatchContext(store, pr99Ev);
  assert.ok(!pr99Ctx.continuations.some(c => c.task_id === 't-main'), 'unrelated PR #99 never leaks PR #88 continuation');
  const crossRefusal = await genericRefusal(store, pr99Ctx, null, ['pull_request'], { type: 'pr', number: 88 });
  assert.equal(crossRefusal?.code, 'bot_pr_task_resumable');
  assert.match(crossRefusal?.reason || '', /不在当前事件对象的 work\.continue 中/);
  assert.doesNotMatch(crossRefusal?.reason || '', /请调用 continue_task/);
});

test('#409 waiting_pr_head, target_type NULL, >5 active task cap, merge=null, and failed source_task_id fallback stay strictly aligned', async t => {
  const { store, seedTask, seedBotPr, emitPrComment } = await createFixture(t);

  // 1. waiting_pr_head status is included in continuations() and accepted by checkDecision().
  await seedTask('t-whead', { status: 'waiting_pr_head', phase: 'prepare', objectNumber: 71, target: { type: 'pr', number: 71 } });
  await seedBotPr(71, 't-whead');
  const ev71 = await emitPrComment(71, 'del-71', 701);
  const ctx71 = await dispatchContext(store, ev71);
  assert.deepEqual(ctx71.continuations.map(c => c.task_id), ['t-whead']);
  const ref71 = await genericRefusal(store, ctx71, null, ['pull_request'], { type: 'pr', number: 71 });
  assert.equal(ref71?.code, 'revision_active');
  assert.equal(ref71?.task_id, 't-whead');
  await checkDecision(store, ctx71, { decision: 'continue', option_ids: ['continue:t-whead'], reason: '续接等待 PR head 的开发任务' });

  // 2. Active task.request with target_type IS NULL and writes:['pull_request'] agrees across continuations() and genericRefusal().
  await seedTask('t-null-active', { status: 'queued', phase: 'prepare', objectNumber: 72, target: null, writes: ['pull_request'] });
  await seedTask('t-72-dormant', { status: 'pr_opened', objectNumber: 72, target: { type: 'pr', number: 72 }, writes: ['pull_request'] });
  await seedBotPr(72, 't-72-dormant');
  const ev72 = await emitPrComment(72, 'del-72', 702);
  const ctx72 = await dispatchContext(store, ev72);
  const ref72 = await genericRefusal(store, ctx72, null, ['pull_request'], { type: 'pr', number: 72 });
  assert.equal(ref72?.code, 'revision_active');
  assert.equal(ref72?.task_id, 't-null-active');
  assert.ok(ctx72.continuations.some(c => c.task_id === 't-null-active'), 'active target_type=NULL dev task is in work.continue');

  // 3. >5 active non-dev tasks (including a running review + 5 queued tasks) never evict the canonical resumable bot PR task.
  await seedTask('t-73-resumable', { status: 'pr_opened', objectNumber: 73, target: { type: 'pr', number: 73 }, writes: ['pull_request'] });
  await seedBotPr(73, 't-73-resumable');
  await seedTask('t-73-rev-run', { status: 'running', objectNumber: 73, target: { type: 'pr', number: 73 }, writes: ['review'] });
  for (let i = 1; i <= 5; i++) {
    await seedTask(`t-73-q-${i}`, { status: 'queued', phase: 'prepare', objectNumber: 73, target: { type: 'pr', number: 73 }, writes: ['github'] });
  }
  const ev73 = await emitPrComment(73, 'del-73', 703);
  const ctx73 = await dispatchContext(store, ev73);
  assert.ok(ctx73.continuations.some(c => c.task_id === 't-73-resumable'), 'resumable bot PR task is pinned and never evicted by 5-item cap');
  const ref73 = await genericRefusal(store, ctx73, null, ['pull_request'], { type: 'pr', number: 73 });
  assert.equal(ref73?.code, 'bot_pr_task_resumable');
  assert.equal(ref73?.task_id, 't-73-resumable');

  // 4. Event with merge=null on open bot PR still exposes resumable task and wakes it cleanly via fallback review_updates.
  await seedTask('t-74', { status: 'pr_opened', objectNumber: 74, target: { type: 'pr', number: 74 } });
  await seedBotPr(74, 't-74');
  await recordEvent(store, {
    repositoryId: '101',
    key: '101:pr74:no-merge',
    type: 'pull_request.updated',
    source: 'control_plane',
    summary: 'PR #74 update without merge payload',
    facts: { bot_pull_request: true },
    object: { type: 'pr', number: 74 },
    options: [{ id: 'development', work: 'development.pr', title: '修订 PR #74', spec: { type: 'generic', number: 74, head: SHA_1 } }],
    merge: null,
  });
  const ev74 = copyGet(store, "SELECT * FROM dispatch_events WHERE event_key='101:pr74:no-merge'");
  const ctx74 = await dispatchContext(store, ev74);
  assert.deepEqual(ctx74.continuations.map(c => c.task_id), ['t-74']);
  await applyDecision(store, ev74, { decision: 'continue', option_ids: ['continue:t-74'], reason: '无 merge 字段仍可续接唤醒' }, null);
  assert.equal(copyGet(store, "SELECT status FROM tasks WHERE id='t-74'").status, 'queued');

  // 5. Permanently ended source_task_id (failed) falls back to latest dormant task.request on PR, while paused source does not.
  await seedTask('t-75-failed', { status: 'failed', phase: 'model', objectNumber: 42, target: { type: 'issue', number: 42 } });
  await seedTask('t-75-replacement', { status: 'pr_opened', objectNumber: 75, target: { type: 'pr', number: 75 } });
  await seedBotPr(75, 't-75-failed');
  assert.equal((await findResumableBotPrTask(store, '101', 75))?.id, 't-75-replacement');

  await seedTask('t-76-paused', { status: 'paused', phase: 'model', objectNumber: 42, target: { type: 'issue', number: 42 } });
  await seedTask('t-76-other', { status: 'pr_opened', objectNumber: 76, target: { type: 'pr', number: 76 } });
  await seedBotPr(76, 't-76-paused');
  assert.equal(await findResumableBotPrTask(store, '101', 76), undefined);
});

test('#409 managerDecision + Dispatcher live-refresh breaks mid-turn TOCTOU deadlock between bot_pr_task_resumable and continue_task', async t => {
  let turn = 0;
  let sawEmptyInitialContinue = false;
  let sawRefusalWithContinuable = false;
  let onFirstModelCall = null;

  const modelServer = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    turn++;
    let message;
    if (turn === 1) {
      const userPayload = JSON.parse(body.messages[1].content);
      sawEmptyInitialContinue = Array.isArray(userPayload.work?.continue) && userPayload.work.continue.length === 0;
      // Simulate the resumable bot PR task appearing mid-turn AFTER dispatchContext() captured work.continue = [].
      if (onFirstModelCall) await onFirstModelCall();
      message = toolCall('call-create', 'create_task', {
        target: { type: 'pr', number: 88 },
        writes: ['pull_request'],
        brief: { goal: 'Revise bot PR #88', criteria: ['Address review comment'] },
        reason: 'work.continue 为空，先尝试新建 PR #88 修订任务。',
      });
    } else {
      const toolReply = [...body.messages].reverse().find(m => m.role === 'tool');
      const parsed = JSON.parse(toolReply.content);
      sawRefusalWithContinuable =
        parsed.code === 'bot_pr_task_resumable'
        && parsed.task_id === 't-midturn'
        && Array.isArray(parsed.continuable_tasks)
        && parsed.continuable_tasks.some(item => item.task_id === 't-midturn');
      message = toolCall('call-continue', 'continue_task', {
        task_id: parsed.task_id,
        reason: '按控制面提示续接开放中 PR #88 的主开发任务。',
      });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 10 } }));
  });
  modelServer.listen(0, '127.0.0.1');
  await once(modelServer, 'listening');
  t.after(() => new Promise(resolve => { modelServer.close(resolve); modelServer.closeAllConnections(); }));

  const modelUrl = `http://127.0.0.1:${modelServer.address().port}/v1`;
  const { store, seedTask, seedBotPr, emitPrComment } = await createFixture(t, modelUrl);

  // Register bot PR #88 initially with NO resumable task (legacy/empty source_task_id), so dispatchContext starts with work.continue = [].
  await seedBotPr(88, '', { branch: 'bot/issue-42' });
  const ev = await emitPrComment(88, 'del-toctou', 801);

  // Confirm initial continuations are empty before Dispatcher claims the event.
  assert.deepEqual(await continuations(store, ev), []);

  onFirstModelCall = async () => {
    await seedTask('t-midturn', { status: 'pr_opened', objectNumber: 88, target: { type: 'pr', number: 88 } });
    await seed(store, "UPDATE bot_pull_requests SET source_task_id='t-midturn' WHERE repository_id='101' AND number=88");
  };

  let appliedCount = 0;
  const dispatcher = new Dispatcher(
    store,
    (s, ctx) => managerDecision(s, ctx),
    () => { appliedCount++; },
    1,
  );
  dispatcher.start();
  t.after(() => dispatcher.close());

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const row = copyGet(store, 'SELECT state,decision,result FROM dispatch_events WHERE id=?', ev.id);
    if (row?.state === 'decided') break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  await dispatcher.idle();

  const decided = copyGet(store, 'SELECT state,decision,result,attempts,error FROM dispatch_events WHERE id=?', ev.id);
  assert.equal(decided.state, 'decided', JSON.stringify(decided));
  assert.equal(decided.decision, 'continue', JSON.stringify(decided));
  assert.equal(decided.attempts, 1, 'resolved on first dispatch attempt without dispatch_context_changed retry loop');
  assert.deepEqual(JSON.parse(decided.result).continued, ['t-midturn']);
  assert.equal(sawEmptyInitialContinue, true, 'Manager started turn with empty work.continue');
  assert.equal(sawRefusalWithContinuable, true, 'bot_pr_task_resumable refusal surfaced refreshed continuable_tasks');
  assert.equal(turn, 2, 'completed cleanly in create_task refusal -> continue_task without deadlock');
  assert.equal(appliedCount, 1);

  const woken = copyGet(store, "SELECT status,attempt,input FROM tasks WHERE id='t-midturn'");
  assert.equal(woken.status, 'queued');
  assert.equal(woken.attempt, 2);
  assert.equal(JSON.parse(woken.input).round, 2);
});
