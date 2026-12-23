// #1409 / #309: Dispatch continuations are strictly same-object (`match: 'object'`); event_subscriptions
// never leak into dispatch_events, continuations(), dispatchContext(), standing rules, or ruleDecider.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {
  applyDecision,
  continuations,
  dispatchContext,
  readDispatchThread,
} from '../../../../dist/dispatch/store.js';
import { ruleDecision } from '../../../../dist/dispatch/rules.js';
import { ruleDecider } from '../../../../dist/dispatch/worker.js';
import { queueWebhook } from '../../../../dist/review/queue.js';
import { setGrant } from '../../../../dist/tasks/grants.js';
import { captureTaskConfiguration } from '../../../../dist/tasks/configuration.js';
import {
  executeTaskSubscriptionTool,
  taskEventSubscriptionContext,
  taskEventSubscriptionsDetail,
} from '../../../../dist/tasks/event-subscriptions.js';
import { scriptedRoles } from '../../../fixtures/scripted-roles.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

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

test('event_subscriptions are completely decoupled from continuations(), dispatchContext(), and storeEvent() (#309)', async t => {
  const { store, seedTask, subscribe } = await createFixture(t);
  const subTask = await seedTask('t-1314', {
    status: 'waiting_event',
    objectNumber: 1314,
    target: { type: 'pr', number: 1314, ref: SHA_1314 },
    summary: 'PR #1314 waiting on companion review and CI',
  });
  await subscribe(subTask, { events: ['pull_request_review'], note: 'wait companion review' });
  await subscribe(subTask, { events: ['*'], note: 'broad wildcard watch' });
  await subscribe(subTask, { events: ['issues'], note: 'broad issues watch' });

  const review1445 = await seedTask('rev-1445', {
    status: 'succeeded',
    objectNumber: 1445,
    target: { type: 'pr', number: 1445, ref: SHA_1445 },
    headSha: SHA_1445,
    writes: ['review'],
    summary: 'Finished review on PR #1445',
  });
  assert.ok(review1445);

  // 1) PR #1445 event only sees same-object rev-1445; t-1314 never leaks into continuations or dispatchContext.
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
    [{ task_id: 'rev-1445', match: 'object', object_type: 'pr', object_number: 1445 }],
  );
  const ctx1445 = await dispatchContext(store, ev1445);
  assert.equal('subscriptions' in ctx1445, false);

  // 2) Standing rules, option.unless_continued, and ruleDecider never see cross-object waiting tasks.
  const pr1446 = { number: 1446, state: 'open', draft: false, title: 'PR #1446', head: { sha: SHA_1445_PUSH, ref: 'feat/1446' }, base: { ref: 'main' }, user: { id: 5, login: 'alice' } };
  await queueWebhook(store, '101', 'pull_request', {
    action: 'synchronize',
    before: SHA_1445,
    sender: { type: 'User', login: 'alice', id: 5 },
    pull_request: pr1446,
  }, 'deliv-1446-push');
  const ctxPush = await dispatchContext(store, copyGet(store, "SELECT * FROM dispatch_events WHERE delivery_id='deliv-1446-push'"));
  assert.deepEqual(ctxPush.continuations, []);
  assert.ok(ctxPush.options.some(o => o.id === 'review' && o.unless_continued === true));
  assert.equal((await ruleDecision(store, ctxPush, () => true))?.decision, 'create');
  assert.equal(ruleDecider(ctxPush).decision, 'create');

  // 3) Even with broad `events: ['*']` and `events: ['issues']` active subscriptions, an ordinary issue.opened offering
  //    no allowed work (capability_ceiling='read') is filtered as `work_inactive` without bypassing to Manager.
  await seed(store, "UPDATE policies SET capability_ceiling='read' WHERE repository_id='101'");
  const issue501 = { number: 501, state: 'open', title: 'Issue #501', body: 'Hello', user: { id: 5, login: 'alice' }, labels: [] };
  assert.equal(await queueWebhook(store, '101', 'issues', { action: 'opened', issue: issue501, sender: { type: 'User', login: 'alice', id: 5 } }, 'deliv-501'), 0);
  const filtered501 = copyGet(store, "SELECT state,result FROM dispatch_events WHERE delivery_id='deliv-501'");
  assert.equal(filtered501?.state, 'filtered');
  assert.equal(JSON.parse(filtered501.result).filtered, 'work_inactive');
});

test('same-object continuation wakes a waiting_event task on its own PR and withdraws pending timers cleanly (#309)', async t => {
  const { store, seedTask, now } = await createFixture(t);
  const prTask = await seedTask('t-1314', {
    status: 'waiting_event',
    objectNumber: 1314,
    target: { type: 'pr', number: 1314, ref: SHA_1314 },
    headSha: SHA_1314,
    writes: ['pull_request'],
    summary: 'Bot PR #1314 parked on timer',
  });
  // Seed a prior timeout wakeup on t-1314 so we verify same-object continuation replaces it cleanly as latest wakeup.
  await seed(
    store,
    'UPDATE tasks SET input=? WHERE id=?',
    JSON.stringify({
      generic: true,
      target: { type: 'pr', number: 1314, ref: SHA_1314 },
      round: 1,
      event_wakeups: [{
        subscription_id: 'old-timeout-sub',
        wake_reason: 'timeout',
        woken_at: '2026-11-27T05:30:00.000Z',
        delivery_id: null,
        event: null,
        action: null,
        summary: 'Previous subscription timed out',
        note: 'Old wait',
        hints: {},
        payload_excerpt: null,
      }],
    }),
    't-1314',
  );
  await seed(store, "INSERT INTO bot_pull_requests VALUES('101',1314,'pr-1314','999','101','bot/issue-1314',?,'t-1314',0)", SHA_1314);
  // Seed a pending timer subscription directly on t-1314.
  await seed(
    store,
    `INSERT INTO event_subscriptions(id,repository_id,task_id,events,hints,note,state,timeout_at,created_by,created_at,updated_at)
     VALUES('timer-1314','101','t-1314','[]','{"scheduled":true,"agent_timer":true}','Check later','active',?,'agent',?,?)`,
    Date.now() + 3_600_000,
    now,
    now,
  );
  assert.ok(prTask);

  const pr1314 = {
    number: 1314,
    state: 'open',
    draft: false,
    title: 'Bot PR #1314',
    head: { sha: SHA_1314, ref: 'bot/issue-1314' },
    base: { ref: 'main' },
    user: { id: 999, login: 'bot', type: 'Bot' },
  };
  assert.equal(await queueWebhook(store, '101', 'issue_comment', {
    action: 'created',
    sender: { type: 'User', login: 'zhaozhaozz', id: 22 },
    issue: { number: 1314, state: 'open', title: pr1314.title, pull_request: {}, user: { id: 999 } },
    comment: { id: 9901, body: 'Please update the docs too.', author_association: 'MEMBER', html_url: 'https://github.invalid/pull/1314#c9901', user: { id: 22, login: 'zhaozhaozz' } },
  }, 'deliv-1314-human', pr1314), 1);

  const ev1314 = copyGet(store, "SELECT * FROM dispatch_events WHERE delivery_id='deliv-1314-human'");
  const ctx = await dispatchContext(store, ev1314);
  assert.deepEqual(ctx.continuations.map(c => [c.task_id, c.match]), [['t-1314', 'object']]);

  const applied = await applyDecision(store, ev1314, {
    decision: 'continue',
    option_ids: ['continue:t-1314'],
    reason: '同 PR 收到人类评论，续接并唤醒等待中的任务。',
    model: 'fixture-manager',
    seen: ctx.continuations.map(c => c.id),
  }, null);
  assert.deepEqual(applied.continued, ['t-1314']);

  const woken = copyGet(store, "SELECT status FROM tasks WHERE id='t-1314'");
  assert.equal(woken.status, 'queued');
  const [timer] = await taskEventSubscriptionsDetail(store, 't-1314');
  assert.equal(timer.state, 'cancelled');
  assert.equal(timer.wake_reason, 'task_resumed');
  const subCtx = await taskEventSubscriptionContext(store, 't-1314');
  assert.equal(subCtx?.wakeups?.at(-1)?.wake_reason, 'manager_assigned');
  assert.match(String(subCtx?.wakeups?.at(-1)?.summary || ''), /同 PR 收到人类评论/);
  assert.doesNotMatch(String(subCtx?.instruction || ''), /timed out/i, 'same-object continuation must not leave stale timeout instruction');
  assert.equal((await readDispatchThread(store, ev1314.thread_key, '101')).active_task_id, 't-1314');
});
