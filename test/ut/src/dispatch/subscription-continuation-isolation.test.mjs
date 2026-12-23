// #1409: Same-object continuations (`match: 'object'`) vs cross-object event_subscriptions candidates (`match: 'subscription'`).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {
  applyDecision,
  continuations,
  dispatchContext,
  queueSubscriptionFallbackEvent,
  readDispatchThread,
  recordEvent,
} from '../../../../dist/dispatch/store.js';
import { ruleDecision } from '../../../../dist/dispatch/rules.js';
import { ruleDecider } from '../../../../dist/dispatch/worker.js';
import { queueWebhook } from '../../../../dist/review/queue.js';
import { setGrant } from '../../../../dist/tasks/grants.js';
import { captureTaskConfiguration } from '../../../../dist/tasks/configuration.js';
import {
  activeRepositorySubscriptions,
  configureSubscriptionFallback,
  executeTaskSubscriptionTool,
  resetSubscriptionFallbackConfig,
  resolveSubscriptionsByManager,
  shouldFallbackWebhookToManager,
  taskEventSubscriptionsDetail,
} from '../../../../dist/tasks/event-subscriptions.js';
import { scriptedRoles } from '../../../fixtures/scripted-roles.mjs';
import { copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';

const SHA_1314 = '1'.repeat(40);
const SHA_1445 = '4'.repeat(40);
const SHA_1445_PUSH = '5'.repeat(40);

async function createFixture(t) {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  const now = '2026-11-27T06:00:00.000Z';
  await seed(store, 'INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES(?,?,?,?,?,?)', 'a', 'fixture', 'bot_account', null, store.secrets.seal({ token: 'gh-tok' }, 'account:a'), now);
  await seed(store, "INSERT INTO repositories VALUES('101','openJiuwen-ai/sciencediscovery','10','a')");
  await seed(store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', 'http://127.0.0.1:9/v1', 'fixture', store.secrets.seal({ value: 'k' }, 'model:m'), now);
  await seed(store, "INSERT INTO policies(repository_id,model_id,enabled,review_enabled,development_enabled,capability_ceiling) VALUES('101','m',1,1,1,'develop')");
  await scriptedRoles(store, '101');

  const seedTask = async (id, {
    kind = 'task.request',
    status = 'waiting_event',
    objectNumber = 1314,
    target = { type: 'pr', number: 1314, ref: SHA_1314 },
    headSha = SHA_1314,
    writes = ['pull_request'],
    summary = `Task ${id}`,
  } = {}) => {
    const input = { generic: kind === 'task.request', target, round: 1 };
    await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,object_number,head_sha,attempt,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,1,?,?)`,
      id, '101', kind, status, 'model', summary, JSON.stringify(input), objectNumber, headSha, now, now,
    );
    if (writes.length) await setGrant(store, { id, repository_id: '101' }, writes, 'role:manager', null);
    await captureTaskConfiguration(store, id);
    return copyGet(store, 'SELECT * FROM tasks WHERE id=?', id);
  };

  const subscribe = async (task, args) => {
    const out = await executeTaskSubscriptionTool(store, task, 'subscribe_event', { release_slot: false, timeout_seconds: 1800, ...args });
    assert.equal(out.subscribed, true, JSON.stringify(out));
    return out.subscription;
  };

  return { store, now, seedTask, subscribe };
}

test('continuations distinguishes same-object tasks from matching cross-object fuzzy subscription candidates and excludes unrelated/exact-key subscriptions', async t => {
  const { store, seedTask, subscribe } = await createFixture(t);
  const subTask = await seedTask('t-1314', {
    status: 'waiting_event',
    objectNumber: 1314,
    target: { type: 'pr', number: 1314, ref: SHA_1314 },
    summary: 'PR #1314 waiting on companion review and CI',
  });
  await subscribe(subTask, { events: ['pull_request_review'], note: 'wait companion review' });
  await subscribe(subTask, { events: ['*'], note: 'broad fuzzy watch' });
  await subscribe(subTask, { events: ['workflow_run'], workflow: 'ci.yml', note: 'wait ci' });
  await subscribe(subTask, { events: ['check_suite'], head_sha: SHA_1314.slice(0, 12), note: 'wait checks' });

  // Unrelated / exact-key subscriptions on another task must NOT leak into pull_request_review continuations (#307).
  const exactTask = await seedTask('t-exact-1315', {
    status: 'waiting_event',
    objectNumber: 1315,
    target: { type: 'pr', number: 1315, ref: SHA_1314 },
    summary: 'PR #1315 waiting on exact workflow run',
  });
  await subscribe(exactTask, { events: ['workflow_run'], run_id: 991315, workflow: 'gaia.yml', note: 'exact run id' });
  const unrelatedTask = await seedTask('t-unrelated-1316', {
    status: 'waiting_event',
    objectNumber: 1316,
    target: { type: 'pr', number: 1316, ref: SHA_1314 },
    summary: 'PR #1316 waiting on workflow_run',
  });
  await subscribe(unrelatedTask, { events: ['workflow_run'], workflow: 'nightly.yml', note: 'wait nightly' });

  const review1445 = await seedTask('rev-1445', {
    status: 'succeeded',
    objectNumber: 1445,
    target: { type: 'pr', number: 1445, ref: SHA_1445 },
    headSha: SHA_1445,
    writes: ['review'],
    summary: 'Finished review on PR #1445',
  });
  assert.ok(review1445);

  const pr1445 = { number: 1445, state: 'open', draft: false, title: 'Unrelated PR #1445', head: { sha: SHA_1445, ref: 'feat/1445' }, base: { ref: 'main' }, user: { id: 5, login: 'alice' } };
  assert.equal(await queueWebhook(store, '101', 'pull_request_review', {
    action: 'submitted',
    sender: { type: 'User', login: 'zhaozhaozz', id: 22 },
    pull_request: pr1445,
    review: { id: 7001, state: 'commented', body: 'Look at this edge case.', author_association: 'MEMBER', user: { id: 22, login: 'zhaozhaozz' } },
  }, 'deliv-1445-review'), 1);

  const ev1445 = copyGet(store, "SELECT * FROM dispatch_events WHERE delivery_id='deliv-1445-review'");
  const cont1445 = await continuations(store, ev1445);
  assert.deepEqual(
    cont1445.map(c => ({ task_id: c.task_id, match: c.match, object_type: c.object_type, object_number: c.object_number })),
    [
      { task_id: 'rev-1445', match: 'object', object_type: 'pr', object_number: 1445 },
      { task_id: 't-1314', match: 'subscription', object_type: 'pr', object_number: 1314 },
    ],
  );
  const ctx1445 = await dispatchContext(store, ev1445);
  assert.deepEqual(
    ctx1445.subscriptions?.map(s => ({ task_id: s.task_id, events: s.events })),
    [
      { task_id: 't-1314', events: ['pull_request_review'] },
      { task_id: 't-1314', events: ['*'] },
    ],
    'dispatchContext.subscriptions exposes only matching fuzzy subscriptions, excluding workflow_run/check_suite/exact-key rows',
  );

  // When an event arrives on PR #1314 itself, t-1314 is a same-object continuation (not duplicated as a subscription candidate).
  const pr1314 = { number: 1314, state: 'open', draft: false, title: 'PR #1314', head: { sha: SHA_1314, ref: 'bot/issue-1314' }, base: { ref: 'main' }, user: { id: 9, login: 'bot' } };
  assert.equal(await queueWebhook(store, '101', 'pull_request_review', {
    action: 'submitted',
    sender: { type: 'User', login: 'zhaozhaozz', id: 22 },
    pull_request: pr1314,
    review: { id: 7002, state: 'commented', body: 'Same PR comment.', author_association: 'MEMBER', user: { id: 22, login: 'zhaozhaozz' } },
  }, 'deliv-1314-review'), 1);

  const ev1314 = copyGet(store, "SELECT * FROM dispatch_events WHERE delivery_id='deliv-1314-review'");
  const cont1314 = await continuations(store, ev1314);
  assert.deepEqual(
    cont1314.map(c => ({ task_id: c.task_id, match: c.match, object_type: c.object_type, object_number: c.object_number })),
    [{ task_id: 't-1314', match: 'object', object_type: 'pr', object_number: 1314 }],
  );

  // subscription.check on an open bot PR only exposes active subscription tasks (never an unsubscribed dormant pr_opened task).
  await seedTask('dormant-900', {
    status: 'pr_opened',
    objectNumber: 900,
    target: { type: 'pr', number: 900, ref: SHA_1445 },
    headSha: SHA_1445,
    writes: ['pull_request'],
    summary: 'Dormant bot PR #900',
  });
  await seed(store, "INSERT INTO bot_pull_requests VALUES('101',900,'pr-900','999','101','bot/issue-900',?,'dormant-900',0)", SHA_1445);
  assert.equal(await recordEvent(store, {
    repositoryId: '101',
    key: 'subscription.check:deliv-sub-900',
    type: 'subscription.check',
    source: 'github',
    summary: '订阅事件核对：workflow_run.completed',
    facts: { webhook_event: 'workflow_run', action: 'completed' },
    object: { type: 'pr', number: 900 },
    delivery: 'deliv-sub-900',
    options: [],
  }), 1);
  const evSubCheck = copyGet(store, "SELECT * FROM dispatch_events WHERE delivery_id='deliv-sub-900'");
  assert.deepEqual(
    (await continuations(store, evSubCheck)).map(c => ({ task_id: c.task_id, match: c.match })),
    [
      { task_id: 't-1314', match: 'subscription' },
      { task_id: 't-unrelated-1316', match: 'subscription' },
    ],
  );
});

test('standing rules, option.unless_continued, and ruleDecider never match cross-object subscription candidates', async t => {
  const { store, seedTask, subscribe } = await createFixture(t);
  const subTask = await seedTask('t-1314', {
    status: 'waiting_event',
    objectNumber: 1314,
    target: { type: 'pr', number: 1314, ref: SHA_1314 },
  });
  await subscribe(subTask, { events: ['*'], note: 'waiting on cross-object repository signal for PR #1314' });

  // 1) PR #1445 has only a succeeded review; pull_request.updated must NOT hit pull-request-update (continue_active).
  await seedTask('rev-1445', {
    status: 'succeeded',
    objectNumber: 1445,
    target: { type: 'pr', number: 1445, ref: SHA_1445 },
    headSha: SHA_1445,
    writes: ['review'],
  });
  const pr1445 = { number: 1445, state: 'open', draft: false, title: 'PR #1445', head: { sha: SHA_1445, ref: 'feat/1445' }, base: { ref: 'main' }, user: { id: 5, login: 'alice' } };
  await queueWebhook(store, '101', 'pull_request_review', {
    action: 'submitted',
    sender: { type: 'User', login: 'zhaozhaozz', id: 22 },
    pull_request: pr1445,
    review: { id: 7010, state: 'commented', body: 'Review note', author_association: 'MEMBER', user: { id: 22, login: 'zhaozhaozz' } },
  }, 'deliv-1445-upd');
  const ctxUpd = await dispatchContext(store, copyGet(store, "SELECT * FROM dispatch_events WHERE delivery_id='deliv-1445-upd'"));
  assert.equal(await ruleDecision(store, ctxUpd, () => true), null, 'continue_active ignores cross-object subscription and leaves succeeded review to Manager');

  // Also verify explicit `action: "continue"` rule never matches subscription-only continuations on an object with no tasks.
  await seed(store, 'INSERT INTO manager_rules(repository_id,revision,rules) VALUES(?,?,?)',
    '101',
    1,
    JSON.stringify([
      { id: 'strict-continue', event: 'issue.updated', action: 'continue', reason: '常设规则：仅续接同对象任务。' },
      { id: 'pr-push', event: 'pull_request.synchronize', action: 'continue_or_create', role: 'reviewer', writes: ['review'], reason: '常设规则：PR 新推送续接或新建检视。' },
    ]),
  );

  // 2) Issue #1447 with no tasks: `action: 'continue'` returns null; ruleDecider creates default review instead of continuing t-1314.
  const issue1447 = { number: 1447, state: 'open', title: 'Issue #1447', body: 'Bug report', user: { id: 5, login: 'alice' }, labels: [] };
  await queueWebhook(store, '101', 'issue_comment', {
    action: 'created',
    sender: { type: 'User', login: 'zhaozhaozz', id: 22 },
    issue: issue1447,
    comment: { id: 8001, body: 'Additional details', author_association: 'MEMBER', user: { id: 22, login: 'zhaozhaozz' } },
  }, 'deliv-1447-comment');
  const ctxIssue = await dispatchContext(store, copyGet(store, "SELECT * FROM dispatch_events WHERE delivery_id='deliv-1447-comment'"));
  assert.deepEqual(ctxIssue.continuations.map(c => [c.task_id, c.match]), [['t-1314', 'subscription']]);
  assert.equal(await ruleDecision(store, ctxIssue, () => true), null, 'continue rule must not match cross-object subscription');
  const legacyIssueDecision = ruleDecider(ctxIssue);
  assert.equal(legacyIssueDecision.decision, 'create', 'ruleDecider must not hijack cross-object subscription');

  // 3) PR #1446 with no tasks receives pull_request.synchronize: option.unless_continued must NOT be suppressed,
  //    continue_or_create must create a new reviewer task, and ruleDecider must create review instead of continuing t-1314.
  const pr1446 = { number: 1446, state: 'open', draft: false, title: 'PR #1446', head: { sha: SHA_1445_PUSH, ref: 'feat/1446' }, base: { ref: 'main' }, user: { id: 5, login: 'alice' } };
  await queueWebhook(store, '101', 'pull_request', {
    action: 'synchronize',
    before: SHA_1445,
    sender: { type: 'User', login: 'alice', id: 5 },
    pull_request: pr1446,
  }, 'deliv-1446-push');
  const ctxPush = await dispatchContext(store, copyGet(store, "SELECT * FROM dispatch_events WHERE delivery_id='deliv-1446-push'"));
  assert.ok(ctxPush.options.some(o => o.id === 'review' && o.unless_continued === true), 'unless_continued review option stays offered when only subscription continuations exist');
  const pushRuleDecision = await ruleDecision(store, ctxPush, () => true);
  assert.equal(pushRuleDecision?.decision, 'create');
  assert.equal(pushRuleDecision?.role, 'reviewer');
  assert.deepEqual(pushRuleDecision?.writes, ['review']);
  const legacyPushDecision = ruleDecider(ctxPush);
  assert.equal(legacyPushDecision.decision, 'create');
  assert.deepEqual(legacyPushDecision.option_ids, ['review']);
});

test('cross-object subscription continuation wakes the subscribed task without polluting its target, revision, review_updates, bot_pr_requests, or source thread active_task_id', async t => {
  const { store, seedTask, subscribe } = await createFixture(t);
  const subTask = await seedTask('t-1314', {
    status: 'waiting_event',
    objectNumber: 1314,
    target: { type: 'pr', number: 1314, ref: SHA_1314 },
    headSha: SHA_1314,
    writes: ['pull_request'],
    summary: 'Bot PR #1314 waiting on companion PR #1445',
  });
  await seed(store, "INSERT INTO bot_pull_requests VALUES('101',1314,'pr-1314','999','101','bot/issue-1314',?,'t-1314',0)", SHA_1314);
  await subscribe(subTask, { events: ['issue_comment'], note: 'Wait for companion PR #1445 comment signal' });

  // Also register PR #1445 as a bot PR so the webhook merge carries a `revision_request` AND `head` SHA from PR #1445.
  await seed(store, "INSERT INTO bot_pull_requests VALUES('101',1445,'pr-1445','999','101','bot/issue-1445',?,'other-task-1445',0)", SHA_1445);
  const pr1445 = {
    number: 1445,
    state: 'open',
    draft: false,
    title: 'Companion PR #1445',
    head: { sha: SHA_1445_PUSH, ref: 'bot/issue-1445' },
    base: { ref: 'main' },
    user: { id: 999, login: 'bot', type: 'Bot' },
  };
  assert.equal(await queueWebhook(store, '101', 'issue_comment', {
    action: 'created',
    sender: { type: 'User', login: 'zhaozhaozz', id: 22 },
    issue: { number: 1445, state: 'open', title: pr1445.title, pull_request: {}, user: { id: 999 } },
    comment: { id: 9901, body: 'Ready for #1314 to proceed.', author_association: 'MEMBER', html_url: 'https://github.invalid/pull/1445#c9901', user: { id: 22, login: 'zhaozhaozz' } },
  }, 'deliv-1445-wake', pr1445), 1);

  // Seed conflict suppression on PR #1445 right before applyDecision to prove cross-object wakeup skips recordBotPrDispatchOutcome.
  await seed(store, `INSERT OR REPLACE INTO bot_pr_states(repository_id,number,state,draft,head_sha,conflict_suppressed_head_sha,patrol_status,updated_at)
     VALUES('101',1445,'open',0,?,?,'suppressed_dirty','2026-11-27T06:00:00.000Z')`, SHA_1445, SHA_1445);

  const ev1445 = copyGet(store, "SELECT * FROM dispatch_events WHERE delivery_id='deliv-1445-wake'");
  const ctx = await dispatchContext(store, ev1445);
  const subOpt = ctx.continuations.find(c => c.task_id === 't-1314');
  assert.equal(subOpt?.match, 'subscription');
  assert.equal(subOpt?.object_type, 'pr');
  assert.equal(subOpt?.object_number, 1314);

  const applied = await applyDecision(store, ev1445, {
    decision: 'continue',
    option_ids: ['continue:t-1314'],
    reason: 'PR #1445 评论命中 PR #1314 等待的订阅信号，唤醒任务继续执行。',
    model: 'fixture-manager',
    seen: ctx.continuations.map(c => c.id),
  }, null);
  assert.deepEqual(applied.continued, ['t-1314']);

  // 1) Task #1314 was properly woken via subscription and received event_wakeups + dispatch log.
  const woken = copyGet(store, "SELECT * FROM tasks WHERE id='t-1314'");
  assert.equal(woken.status, 'queued');
  assert.equal(woken.head_sha, SHA_1314, 'task head_sha remains PR #1314');
  const wokenInput = JSON.parse(woken.input);
  assert.equal(wokenInput.event_wakeups?.length, 1);
  assert.equal(wokenInput.event_wakeups[0].wake_reason, 'manager_assigned');
  const subs = (await taskEventSubscriptionsDetail(store, 't-1314'));
  assert.equal(subs[0].state, 'matched');
  assert.equal(subs[0].wake_reason, 'manager_assigned');

  const logs = copyAll(store, "SELECT content FROM task_logs WHERE task_id='t-1314'").map(r => JSON.parse(r.content));
  assert.ok(logs.some(entry => entry.type === 'dispatch' && entry.relation === 'continued' && entry.match === 'subscription'));

  // 2) Zero cross-object contamination on PR #1314's task input, review_updates, bot_pr_requests, or PR #1445's thread active_task_id.
  assert.deepEqual(wokenInput.target, { type: 'pr', number: 1314, ref: SHA_1314 }, 'target.ref must not be overwritten with PR #1445 head SHA');
  assert.equal(wokenInput.move_to_sha, undefined, 'move_to_sha must not be set from PR #1445');
  assert.equal(wokenInput.revision, undefined, 'revision requests from PR #1445 must not be written into PR #1314');
  assert.equal(wokenInput.merged_updates, undefined, 'merged_updates must not absorb PR #1445 merge trigger');
  assert.equal(wokenInput.wake_events, undefined, 'wake_events must not absorb PR #1445 event');
  assert.equal(copyGet(store, "SELECT count(*) AS n FROM review_updates WHERE task_id='t-1314'").n, 0);
  assert.equal(Number((await store.pg.sql`SELECT count(*) AS n FROM bot_pr_requests`)[0].n), 0);
  const thread1445 = await readDispatchThread(store, ev1445.thread_key, '101');
  assert.equal(thread1445.active_task_id, null, 'PR #1445 thread active_task_id must not be hijacked by PR #1314 task');
  assert.deepEqual(thread1445.messages.at(-1)?.continued, ['t-1314']);
  const state1445 = copyGet(store, "SELECT conflict_suppressed_head_sha, patrol_status FROM bot_pr_states WHERE repository_id='101' AND number=1445");
  assert.equal(state1445?.conflict_suppressed_head_sha, SHA_1445, 'cross-object wakeup must not clear source PR conflict suppression');
  assert.equal(state1445?.patrol_status, 'suppressed_dirty');
});

test('resolveSubscriptionsByManager ignores synthetic control-plane facts.event (bot_pr_patrol) and matches pull_request subscription cleanly', async t => {
  const { store, seedTask, subscribe } = await createFixture(t);
  const task = await seedTask('t-multi-sub', {
    status: 'waiting_event',
    objectNumber: 1500,
    target: { type: 'pr', number: 1500, ref: SHA_1314 },
    headSha: SHA_1314,
  });
  // Register an older `issues` subscription first, then a `pull_request` subscription.
  const issueSub = await subscribe(task, { events: ['issues'], note: 'wait for linked issue' });
  const prSub = await subscribe(task, { events: ['pull_request'], note: 'wait for PR #1500 patrol/update' });

  assert.equal(await recordEvent(store, {
    repositoryId: '101',
    key: 'bot-pr-patrol:1500:1',
    type: 'pull_request.patrol',
    source: 'control_plane',
    summary: '内部巡检：PR #1500',
    facts: { event: 'bot_pr_patrol', action: 'patrol', pr_number: 1500 },
    object: { type: 'pr', number: 1500 },
    options: [{ id: 'development', work: 'development.pr', title: '复核并继续推进 bot PR #1500', spec: { type: 'generic', number: 1500, head: SHA_1314 } }],
  }), 1);
  const patrolEvent = copyGet(store, "SELECT * FROM dispatch_events WHERE event_key='bot-pr-patrol:1500:1'");
  assert.equal(await resolveSubscriptionsByManager(store, 't-multi-sub', patrolEvent, '巡检信号命中 PR 订阅'), true);

  const afterPatrol = new Map((await taskEventSubscriptionsDetail(store, 't-multi-sub')).map(s => [s.id, s]));
  assert.equal(afterPatrol.get(prSub.id)?.state, 'matched', 'pull_request subscription must match pull_request.patrol');
  assert.equal(afterPatrol.get(prSub.id)?.wake_reason, 'manager_assigned');
  assert.equal(afterPatrol.get(issueSub.id)?.state, 'active', 'older unrelated issues subscription must remain active');

  // Also verify a GitHub issue_comment on a PR falls back to `dispatchEvent.type` (`pull_request`) when no `issue_comment` subscription exists,
  // and prefers `issue_comment` when both `issue_comment` and `pull_request` subscriptions are active.
  const prSub2 = await subscribe(task, { events: ['pull_request'], note: 'wait for PR update' });
  const prCommentEvent = {
    id: 'ev-gh-pr-comment',
    repository_id: '101',
    type: 'pull_request.updated',
    source: 'github',
    summary: '更新：PR #1500',
    delivery_id: 'deliv-pr-comment-1',
    facts: JSON.stringify({ event: 'issue_comment', action: 'created' }),
  };
  assert.equal(await resolveSubscriptionsByManager(store, 't-multi-sub', prCommentEvent, 'PR 评论命中 PR 订阅'), true);
  const afterPrComment = new Map((await taskEventSubscriptionsDetail(store, 't-multi-sub')).map(s => [s.id, s]));
  assert.equal(afterPrComment.get(prSub2.id)?.state, 'matched');
  assert.equal(afterPrComment.get(issueSub.id)?.state, 'active');

  const commentSub = await subscribe(task, { events: ['issue_comment'], note: 'wait for specific comment' });
  const prSub3 = await subscribe(task, { events: ['pull_request'], note: 'wait for PR event' });
  assert.equal(await resolveSubscriptionsByManager(store, 't-multi-sub', prCommentEvent, 'PR 评论优先命中 issue_comment 订阅'), true);
  const afterCommentPrefer = new Map((await taskEventSubscriptionsDetail(store, 't-multi-sub')).map(s => [s.id, s]));
  assert.equal(afterCommentPrefer.get(commentSub.id)?.state, 'matched');
  assert.equal(afterCommentPrefer.get(prSub3.id)?.state, 'active');
});

test('shouldFallbackWebhookToManager, activeRepositorySubscriptions, and subscription.check continuations isolate timers, event types, object_number, and completionDefaultEvents', async t => {
  const { store, seedTask, subscribe } = await createFixture(t);

  // 1) Pure agent timer (`events: []`) must never trigger fallback, appear in activeRepositorySubscriptions,
  //    or expose cross-object subscription continuations.
  const timerTask = await seedTask('t-timer', {
    status: 'running',
    objectNumber: 7001,
    target: { type: 'pr', number: 7001, ref: SHA_1314 },
  });
  await assert.rejects(
    executeTaskSubscriptionTool(store, timerTask, 'subscribe_event', {
      events: [],
      note: 'Check again in 10 minutes',
      timeout_seconds: 600,
    }),
    { code: 'event_subscription_pending' },
  );
  await seed(store, "UPDATE tasks SET status='waiting_event' WHERE id='t-timer'");

  assert.deepEqual(await activeRepositorySubscriptions(store, '101'), []);
  assert.equal(
    await shouldFallbackWebhookToManager(store, '101', 'workflow_run', {
      action: 'completed',
      workflow_run: { id: 1001, name: 'CI', conclusion: 'success' },
    }),
    false,
  );
  assert.equal(
    await shouldFallbackWebhookToManager(store, '101', 'pull_request', {
      action: 'closed',
      pull_request: { number: 7001 },
    }),
    false,
  );

  // 2) A PR #7817 subscription with action:'*' plus a workflow_run completion subscription must NOT let
  //    PR #7817's action:'*' leak into workflow_run.in_progress, and must reject unrelated events / other PRs.
  const prSubTask = await seedTask('t-7817', {
    status: 'waiting_event',
    objectNumber: 7817,
    target: { type: 'pr', number: 7817, ref: SHA_1314 },
  });
  await subscribe(prSubTask, {
    events: ['pull_request'],
    object_number: 7817,
    action: '*',
    note: 'Wait for PR #7817 changes',
  });
  const ciSubTask = await seedTask('t-ci', {
    status: 'waiting_event',
    objectNumber: 7820,
    target: { type: 'pr', number: 7820, ref: SHA_1445 },
  });
  await subscribe(ciSubTask, {
    events: ['workflow_run'],
    workflow: 'nightly.yml',
    note: 'Wait for nightly workflow completion',
  });

  // completionDefaultEvents non-terminal filter is evaluated only against subscriptions matching workflow_run (not prSubTask's action:'*').
  assert.equal(
    await shouldFallbackWebhookToManager(store, '101', 'workflow_run', {
      action: 'in_progress',
      workflow_run: { id: 2001, name: 'Nightly', status: 'in_progress' },
    }),
    false,
  );
  assert.equal(
    await shouldFallbackWebhookToManager(store, '101', 'workflow_run', {
      action: 'completed',
      workflow_run: { id: 2001, name: 'Nightly', path: '.github/workflows/nightly.yml', status: 'completed', conclusion: 'success' },
    }),
    true,
  );
  // Strict hints filtering rejects a mismatched workflow name/path even on workflow_run.completed (#300).
  assert.equal(
    await shouldFallbackWebhookToManager(store, '101', 'workflow_run', {
      action: 'completed',
      workflow_run: { id: 2002, name: 'Lint', path: '.github/workflows/lint.yml', status: 'completed', conclusion: 'success' },
    }),
    false,
  );

  // Exact-key subscriptions (run_id, or pull_request/issues + object_number + non-wildcard action) never trigger fallback (#300).
  const exactTask = await seedTask('t-exact', {
    status: 'waiting_event',
    objectNumber: 7825,
    target: { type: 'pr', number: 7825, ref: SHA_1445 },
  });
  await subscribe(exactTask, { events: ['workflow_run'], run_id: 9999, workflow: 'exact.yml', note: 'exact run id' });
  await subscribe(exactTask, { events: ['pull_request'], object_number: 7825, action: 'closed', note: 'exact PR close' });
  assert.equal(
    await shouldFallbackWebhookToManager(store, '101', 'workflow_run', {
      action: 'completed',
      workflow_run: { id: 8888, name: 'Exact', path: '.github/workflows/exact.yml', status: 'completed', conclusion: 'success' },
    }),
    false,
  );
  assert.equal(
    await shouldFallbackWebhookToManager(store, '101', 'pull_request', {
      action: 'edited',
      pull_request: { number: 7825 },
    }),
    false,
  );

  // Unrelated event types (check_run, workflow_job, issues) and other PRs (#7818) do NOT fallback.
  assert.equal(
    await shouldFallbackWebhookToManager(store, '101', 'check_run', {
      action: 'completed',
      check_run: { id: 3001, name: 'lint', conclusion: 'success', pull_requests: [{ number: 7817 }] },
    }),
    false,
  );
  assert.equal(
    await shouldFallbackWebhookToManager(store, '101', 'pull_request', {
      action: 'closed',
      pull_request: { number: 7818 },
    }),
    false,
  );
  assert.equal(
    await shouldFallbackWebhookToManager(store, '101', 'pull_request', {
      action: 'edited',
      pull_request: { number: 7817 },
    }),
    true,
  );

  // 3) For subscription.check events, continuations() and dispatchContext() only expose matching subscriptions/tasks.
  const subCheckWorkflow = {
    id: 'ev-sub-wf',
    repository_id: '101',
    type: 'subscription.check',
    source: 'github',
    object_type: null,
    object_number: null,
    summary: '订阅事件核对：workflow_run.completed',
    facts: JSON.stringify({ webhook_event: 'workflow_run', action: 'completed' }),
    options: '[]',
    merge: null,
    thread_key: '101:event:subscription.check:wf-1',
  };
  const wfCtx = await dispatchContext(store, subCheckWorkflow);
  assert.deepEqual(wfCtx.continuations.map(c => c.task_id), ['t-ci']);
  assert.deepEqual(wfCtx.subscriptions?.map(s => s.task_id), ['t-ci']);

  const subCheckOtherPr = {
    ...subCheckWorkflow,
    id: 'ev-sub-other-pr',
    object_type: 'pr',
    object_number: 7818,
    facts: JSON.stringify({ webhook_event: 'pull_request', action: 'closed', object_numbers: [7818] }),
    thread_key: '101:pr:7818',
  };
  const otherPrCtx = await dispatchContext(store, subCheckOtherPr);
  assert.deepEqual(otherPrCtx.continuations, []);
  assert.equal(otherPrCtx.subscriptions, undefined);

  const subCheckUnrelatedType = {
    ...subCheckWorkflow,
    id: 'ev-sub-check-run',
    facts: JSON.stringify({ webhook_event: 'check_run', action: 'completed', object_numbers: [7817] }),
    thread_key: '101:event:subscription.check:cr-1',
  };
  const checkRunCtx = await dispatchContext(store, subCheckUnrelatedType);
  assert.deepEqual(checkRunCtx.continuations, []);
  assert.equal(checkRunCtx.subscriptions, undefined);
});

test('queueSubscriptionFallbackEvent coalesces concurrent webhooks into a single <repo>:subcheck slot and applyDecision never writes dispatch_threads or bot_pr_outcome (#300)', async t => {
  const { store, seedTask, subscribe } = await createFixture(t);
  t.after(() => resetSubscriptionFallbackConfig());

  const baseNow = Date.parse('2026-12-23T02:00:00.000Z');
  let now = baseNow;
  configureSubscriptionFallback({ debounceMs: 20_000, cooldownMs: 30_000, maxBatchSize: 50, maxEvalsPerSubscription: 5, now: () => now });

  const task = await seedTask('t-coalesce', {
    status: 'waiting_event',
    objectNumber: 1445,
    target: { type: 'pr', number: 1445, ref: SHA_1445 },
    headSha: SHA_1445,
    writes: ['pull_request'],
  });
  await subscribe(task, { events: ['workflow_run'], workflow: 'ci.yml', object_number: 1445, note: 'wait fuzzy ci' });
  await seed(store, "INSERT INTO bot_pull_requests VALUES('101',1445,'pr-1445','999','101','bot/issue-1445',?,'t-coalesce',0)", SHA_1445);
  await seed(store, `INSERT OR REPLACE INTO bot_pr_states(repository_id,number,state,draft,head_sha,conflict_suppressed_head_sha,patrol_status,updated_at)
     VALUES('101',1445,'open',0,?,?,'suppressed_dirty','2026-12-23T01:00:00.000Z')`, SHA_1445, SHA_1445);

  // Fire 8 concurrent webhooks (7 distinct runs + 1 duplicate of run 3) into the same coalescing window.
  const runs = [1, 2, 3, 3, 4, 5, 6, 7];
  const results = await Promise.all(
    runs.map((runId, idx) =>
      queueSubscriptionFallbackEvent(
        store,
        '101',
        'workflow_run',
        {
          action: 'completed',
          workflow_run: {
            id: 5000 + runId,
            name: 'CI',
            path: '.github/workflows/ci.yml',
            run_attempt: 1,
            status: 'completed',
            conclusion: 'success',
            head_branch: 'main',
            head_sha: SHA_1445,
            pull_requests: [],
          },
        },
        `deliv-conc-${idx}`,
        now + idx * 100,
      ),
    ),
  );
  assert.ok(results.every(r => r === 1));

  // Exactly 1 pending subscription.check row on isolated 101:subcheck with NULL object_type/object_number.
  const subRows = await store.pg.sql`SELECT * FROM dispatch_events WHERE repository_id='101' AND type='subscription.check'`;
  assert.equal(subRows.length, 1);
  const slot = subRows[0];
  assert.equal(slot.thread_key, '101:subcheck');
  assert.equal(slot.object_type, null);
  assert.equal(slot.object_number, null);
  assert.equal(slot.state, 'pending');
  assert.equal(Number(slot.next_run_at), baseNow + 20_000);
  const facts = JSON.parse(String(slot.facts));
  assert.equal(facts.coalesced, true);
  assert.equal(facts.batch.length, 7);
  assert.equal(facts.total_received, 8);
  assert.equal(facts.deduped_count, 1);
  assert.equal(facts.overflow_count, 0);

  // Applying ignore to subscription.check must write ZERO dispatch_threads rows and ZERO bot_pr_outcome handoffs,
  // and must increment fallback_eval_count on the evaluated subscription.
  const ctx = await dispatchContext(store, slot);
  assert.equal(ctx.thread.thread_key, '101:subcheck');
  assert.deepEqual(ctx.thread.messages, []);
  await applyDecision(store, slot, {
    decision: 'ignore',
    option_ids: [],
    reason: '批次内运行均未命中该任务的订阅条件。',
    model: 'fixture-manager',
    seen: ctx.continuations.map(c => c.id),
    subcheck_evaluated: true,
    evaluated_subscription_ids: (ctx.subscriptions ?? []).map(s => s.subscription_id),
  }, null);

  assert.equal(Number((await store.pg.sql`SELECT count(*)::int AS n FROM dispatch_threads`)[0].n), 0);
  assert.equal(Number((await store.pg.sql`SELECT count(*)::int AS n FROM dispatch_handoffs WHERE kind='bot_pr_outcome'`)[0].n), 0);
  const [subAfter] = await taskEventSubscriptionsDetail(store, 't-coalesce');
  assert.equal(subAfter.fallback_eval_count, 1);

  // Even a legacy subscription.check row carrying object_type='pr', object_number=1445, thread_key='101:pr:1445'
  // must NEVER write dispatch_threads or enqueue bot_pr_outcome on ignore!
  const legacyAt = new Date(now).toISOString();
  await seed(
    store,
    `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,next_run_at,created_at)
     VALUES('legacy-sub-1445','101','subscription.check:legacy-1445','subscription.check','github','pr',1445,'legacy subcheck',?,'[]','101:pr:1445','pending',0,?)`,
    JSON.stringify({ webhook_event: 'workflow_run', action: 'completed', object_numbers: [1445] }),
    legacyAt,
  );
  const [legacyRow] = await store.pg.sql`SELECT * FROM dispatch_events WHERE id='legacy-sub-1445'`;
  await applyDecision(store, legacyRow, { decision: 'ignore', option_ids: [], reason: '过期核对直接忽略', model: null }, null);
  assert.equal(Number((await store.pg.sql`SELECT count(*)::int AS n FROM dispatch_threads`)[0].n), 0);
  assert.equal(Number((await store.pg.sql`SELECT count(*)::int AS n FROM dispatch_handoffs WHERE kind='bot_pr_outcome'`)[0].n), 0);
  const prState = copyGet(store, "SELECT conflict_suppressed_head_sha, patrol_status FROM bot_pr_states WHERE repository_id='101' AND number=1445");
  assert.equal(prState?.conflict_suppressed_head_sha, SHA_1445);
  assert.equal(prState?.patrol_status, 'suppressed_dirty');
});

test('storeEvent, continuations, and dispatchContext isolate ordinary events from exact-key, over-budget, and mismatched subscriptions (#307)', async t => {
  const { store, seedTask, subscribe } = await createFixture(t);
  t.after(() => resetSubscriptionFallbackConfig());
  configureSubscriptionFallback({ maxEvalsPerSubscription: 2 });

  // Lower capability_ceiling to read so issue.opened passes event_filter but offers no allowed work in storeEvent (work_inactive).
  await seed(store, "UPDATE policies SET capability_ceiling='read' WHERE repository_id='101'");

  const exactTask = await seedTask('t-307-exact', { status: 'waiting_event', objectNumber: 301, target: { type: 'pr', number: 301, ref: SHA_1314 } });
  await subscribe(exactTask, { events: ['workflow_run'], run_id: 90307, workflow: 'gaia.yml', note: 'exact workflow run' });
  await subscribe(exactTask, { events: ['issues'], object_number: 501, action: 'opened', note: 'exact issue opened' });

  const mismatchTask = await seedTask('t-307-mismatch', { status: 'waiting_event', objectNumber: 302, target: { type: 'pr', number: 302, ref: SHA_1314 } });
  await subscribe(mismatchTask, { events: ['workflow_run'], workflow: 'ci.yml', note: 'unrelated workflow_run' });
  await subscribe(mismatchTask, { events: ['issues'], object_number: 999, note: 'wrong issue number' });

  const budgetTask = await seedTask('t-307-budget', { status: 'waiting_event', objectNumber: 303, target: { type: 'pr', number: 303, ref: SHA_1314 } });
  const exhaustedSub = await subscribe(budgetTask, { events: ['issues'], note: 'exhausted budget fuzzy issue sub' });
  await store.pg.sql`UPDATE event_subscriptions SET fallback_eval_count=2 WHERE id=${exhaustedSub.id}`;

  // 1) Ordinary issue.opened #501 offers no allowed work and has only exact-key / mismatched / over-budget subscriptions ->
  //    storeEvent MUST NOT bypass work_inactive!
  const issue501 = { number: 501, state: 'open', title: 'Issue #501', body: 'Hello', user: { id: 5, login: 'alice' }, labels: [] };
  assert.equal(await queueWebhook(store, '101', 'issues', { action: 'opened', issue: issue501, sender: { type: 'User', login: 'alice', id: 5 } }, 'deliv-307-501'), 0);
  const filtered501 = copyGet(store, "SELECT state,result FROM dispatch_events WHERE delivery_id='deliv-307-501'");
  assert.equal(filtered501?.state, 'filtered');
  assert.equal(JSON.parse(filtered501.result).filtered, 'work_inactive');

  // 2) Once a genuinely matching within-budget fuzzy subscription exists, storeEvent keeps the event even with no allowed work
  //    and exposes ONLY that matching subscription.
  const fuzzyTask = await seedTask('t-307-fuzzy', { status: 'waiting_event', objectNumber: 304, target: { type: 'pr', number: 304, ref: SHA_1314 } });
  const fuzzySub = await subscribe(fuzzyTask, { events: ['issues'], note: 'fuzzy watch for matching issue opened' });
  const issue503 = { number: 503, state: 'open', title: 'Issue #503', body: 'Hello', user: { id: 5, login: 'alice' }, labels: [] };
  assert.equal(await queueWebhook(store, '101', 'issues', { action: 'opened', issue: issue503, sender: { type: 'User', login: 'alice', id: 5 } }, 'deliv-307-503'), 1);
  const ev503 = copyGet(store, "SELECT * FROM dispatch_events WHERE delivery_id='deliv-307-503'");
  assert.equal(ev503.state, 'pending');
  const ctx503 = await dispatchContext(store, ev503);
  assert.deepEqual(ctx503.continuations.map(c => [c.task_id, c.match]), [['t-307-fuzzy', 'subscription']]);
  assert.deepEqual(ctx503.subscriptions?.map(s => s.subscription_id), [fuzzySub.id]);

  // 3) For an ordinary PR event that DOES offer work, none of the exact-key/mismatched/over-budget or issues-only fuzzy subscriptions
  //    may leak into continuations or dispatchContext.subscriptions.
  await seed(store, "UPDATE policies SET capability_ceiling='develop' WHERE repository_id='101'");
  const pr502 = { number: 502, state: 'open', draft: false, title: 'PR #502', head: { sha: SHA_1445, ref: 'feat/502' }, base: { ref: 'main' }, user: { id: 5, login: 'alice' } };
  assert.equal(await queueWebhook(store, '101', 'pull_request', { action: 'opened', pull_request: pr502, sender: { type: 'User', login: 'alice', id: 5 } }, 'deliv-307-502'), 1);
  const ev502 = copyGet(store, "SELECT * FROM dispatch_events WHERE delivery_id='deliv-307-502'");
  const ctx502 = await dispatchContext(store, ev502);
  assert.deepEqual(ctx502.continuations, []);
  assert.equal(ctx502.subscriptions, undefined);
});
