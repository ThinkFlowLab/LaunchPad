// #815: standing rules settle routine events without a model call; the Manager registers rules and people edit them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { configureDispatch, Dispatcher } from '../../../../dist/dispatch/worker.js';
import { queueWebhook } from '../../../../dist/review/queue.js';
import { builtinRules } from '../../../../dist/dispatch/rules.js';
import { readDispatchThread } from '../../../../dist/dispatch/store.js';
import { setGrant } from '../../../../dist/tasks/grants.js';
import { captureTaskConfiguration } from '../../../../dist/tasks/configuration.js';
import { configureSubscriptionFallback, executeTaskSubscriptionTool, resetSubscriptionFallbackConfig, taskEventSubscriptionsDetail } from '../../../../dist/tasks/event-subscriptions.js';
import { scriptedRoles, scriptedHarnesses } from '../../../fixtures/scripted-roles.mjs';

import { seed, seedRoleHead } from '../../../fixtures/store.mjs';
import { auditGet, copyGet } from '../../../fixtures/identity-copies.mjs';
configureDispatch(null);

const alice = { type: 'User', login: 'alice', id: 5 }, head = 'a'.repeat(40);
const issue = { number: 5, state: 'open', title: 'Parser drops the last line', body: 'CRLF files lose their last line.', user: { id: 5, login: 'alice' }, labels: [] };
const pull = { number: 7, state: 'open', title: 'Fix the parser', body: 'Fixes #5', draft: false, user: { id: 5, login: 'alice' }, head: { sha: head, ref: 'fix' }, base: { ref: 'main' } };
const call = (name, args, id) => ({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

async function fixture(t) {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
  // The Manager decides in process here; on the default Pi backend it needs a project computer (#1068).
  await scriptedRoles(h.store, '101');
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true });
  const requests = [], state = { message: null };
  const provider = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw); requests.push(body);
    const message = state.message ? state.message(body) : call('ignore_event', { reason: 'Manager 看过了' }, 'm' + requests.length);
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 20, completion_tokens: 8 } }));
  });
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
  t.after(() => new Promise(resolve => { provider.close(resolve); provider.closeAllConnections(); }));
  const model = (await admin('/api/models', 'POST', { repository_id: '101', model_name: 'Manager fixture', api_url: `http://127.0.0.1:${provider.address().port}/v1`, api_key: 'manager-fixture-key' })).value.model;
  await admin('/api/repositories/101/policy', 'PATCH', { model_id: model.id });
  const dispatcher = new Dispatcher(h.store), run = async () => { dispatcher.tick(); await dispatcher.idle(); };
  const last = () => copyGet(h.store, 'SELECT * FROM dispatch_events ORDER BY created_at DESC,rowid DESC LIMIT 1');
  const manager = async () => (await admin('/api/repositories/101/manager')).value.manager;
  return { h, admin, requests, state, run, last, manager };
}

// #1256: where an event Manager turn runs follows its backend. The in-process driver decides without a project runtime;
// a backend that runs in the project computer waits for one, and no model is called meanwhile.
test('an event Manager on a project-computer backend waits for the project runtime; an in-process backend needs none', async t => {
  const f = await fixture(t);
  const mention = id => queueWebhook(f.h.store, '101', 'issue_comment', { action: 'created', issue, sender: { ...alice, login: 'maria', id: 9 }, comment: { id, body: '@bot please look', author_association: 'MEMBER' } }, 'mention-' + id);
  await mention(41); await f.run();
  assert.deepEqual([f.last().decision, f.last().model, f.requests.length], ['ignore', 'Manager fixture', 1]);
  await seedRoleHead(f.h.store, '101', { enabled: false, harnesses: { ...scriptedHarnesses(), manager: 'pi' } });
  await mention(42); await f.run();
  const event = f.last();
  assert.deepEqual([event.state, JSON.parse(event.error).code, f.requests.length], ['pending', 'harness_environment_required', 1]);
});

test('with the built-in rules routine Issue and PR events are dispatched without a model call; the others reach the Manager', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.manager()).standing_rules, { revision: 0, source: 'builtin', rules: builtinRules });
  await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue, sender: alice }, 'opened'); await f.run();
  let event = f.last();
  assert.deepEqual([event.decision, event.model, JSON.parse(event.rule)], ['create', null, { id: 'issue-opened', revision: 0 }]);
  assert.equal(f.requests.length, 0, 'no model call');
  const review = copyGet(f.h.store, "SELECT * FROM tasks WHERE kind='task.request'"); assert.ok(review);
  assert.equal(JSON.parse(review.input).executor_role, undefined);
  // An update joins the review while it still works on the Issue.
  const comment = (id, body) => queueWebhook(f.h.store, '101', 'issue_comment', { action: 'created', issue, sender: { ...alice, login: 'maria', id: 9 }, comment: { id, body, author_association: 'MEMBER' } }, 'comment-' + id);
  await comment(31, 'The file was saved on Windows.'); await f.run();
  event = f.last(); assert.deepEqual([event.decision, JSON.parse(event.rule).id], ['continue', 'issue-update']); assert.equal(f.requests.length, 0);
  // Once that review has finished, whether an update needs another round is the Manager's call (a thank-you does not).
  await seed(f.h.store, "UPDATE tasks SET status='succeeded' WHERE id=?", review.id);
  await comment(32, 'Thanks!'); await f.run();
  event = f.last(); assert.equal(event.rule, null); assert.equal(f.requests.length, 1); assert.equal(event.model, 'Manager fixture');
  // A mention always reaches the Manager: it may ask for work no rule decides, development included.
  await queueWebhook(f.h.store, '101', 'issue_comment', { action: 'created', issue, sender: { ...alice, login: 'maria', id: 9 }, comment: { id: 33, body: '@bot please develop this', author_association: 'MEMBER' } }, 'mention');
  await f.run(); assert.equal(f.last().rule, null); assert.equal(f.requests.length, 2);
  // A pull request is reviewed by rule, and a push joins that review.
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'opened', pull_request: pull, sender: alice }, 'pr-opened'); await f.run();
  assert.equal(JSON.parse(f.last().rule).id, 'pull-request-opened');
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'synchronize', before: head, pull_request: { ...pull, head: { sha: 'b'.repeat(40), ref: 'fix' } }, sender: alice }, 'pr-push'); await f.run();
  event = f.last(); assert.deepEqual([event.decision, JSON.parse(event.rule).id], ['continue', 'pull-request-push']);
  assert.equal(f.requests.length, 2, 'the pull request events needed no model call');
  // The dispatch record names the rule.
  assert.deepEqual((await f.admin('/api/repositories/101/dispatch/' + event.id)).value.event.rule, { id: 'pull-request-push', revision: 0 });
});

test('the Manager registers a rule and the next event like it follows the rule; the rule is a new Manager revision', async t => {
  const f = await fixture(t);
  const current = await f.manager();
  await f.admin('/api/repositories/101/manager', 'PUT', { expected_revision: current.prompt.revision, events: { 'issue.labels': ['question'] } });
  const before = (await f.manager()).prompt.revision;
  f.state.message = body => {
    const done = body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
    if (!done.length) {
      assert.ok(body.tools.some(tool => tool.function.name === 'register_rule'));
      return call('register_rule', { id: 'question-label', event: 'issue.labeled', action: 'continue_or_create', work: 'review.issue', when: { labels_any: ['question'] }, reason: '常设规则：问题标签交给 Issue 检视。' }, 'r1');
    }
    assert.equal(done[0].saved, true, JSON.stringify(done[0])); assert.equal(done[0].revision, before + 1);
    return call('create_task', { work: ['review'], reason: '有人问了问题，检视回答' }, 'r2');
  };
  const labeled = delivery => queueWebhook(f.h.store, '101', 'issues', { action: 'labeled', label: { name: 'question' }, issue: { ...issue, labels: [{ name: 'question' }] }, sender: { ...alice } }, delivery);
  await labeled('label-1'); await f.run();
  assert.equal(f.last().decision, 'create'); assert.equal(f.requests.length, 2);
  const saved = (await f.manager()).standing_rules;
  assert.equal(saved.source, 'saved'); assert.equal(saved.revision, before + 1);
  assert.deepEqual(saved.rules.at(-1), { id: 'question-label', event: 'issue.labeled', action: 'continue_or_create', role: 'reviewer', writes: ['review'], reason: '常设规则：问题标签交给 Issue 检视。', when: { labels_any: ['question'] } });
  assert.deepEqual(saved.rules.slice(0, builtinRules.length), builtinRules, 'registering starts from the rules in force');
  assert.ok((await auditGet(f.h.store, "SELECT 1 FROM audit WHERE action='manager.rule' AND repository_id='101'")));
  f.state.message = () => assert.fail('the rule decides this one');
  await labeled('label-2'); await f.run();
  assert.deepEqual([f.last().decision, JSON.parse(f.last().rule)], ['continue', { id: 'question-label', revision: before + 1 }]);
});

test('rules are checked and saved whole with the Manager revision; none sends every event to the Manager', async t => {
  const f = await fixture(t);
  const put = async rules => f.admin('/api/repositories/101/manager', 'PUT', { expected_revision: (await f.manager()).prompt.revision, standing_rules: rules });
  const base = { id: 'x', event: 'issue.opened', action: 'create', work: 'review.issue', reason: '检视' };
  for (const [rules, code] of [[[{ ...base, work: 'development.issue' }], 'standing_rule_development'], [[{ ...base, event: 'issue.closed' }], 'invalid_standing_rules'],
    [[base, base], 'invalid_standing_rules'], [[{ ...base, action: 'merge' }], 'invalid_standing_rules'], [[{ ...base, work: undefined }], 'invalid_standing_rules'], [[{ ...base, reason: ' ' }], 'invalid_standing_rules']]) {
    const response = await put(rules); assert.equal(response.status, 400, JSON.stringify(rules)); assert.equal(response.value.error, code);
  }
  assert.equal((await f.manager()).standing_rules.source, 'builtin');
  assert.equal((await put([])).status, 200);
  assert.deepEqual((await f.manager()).standing_rules.rules, []);
  await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue, sender: alice }, 'opened'); await f.run();
  assert.equal(f.last().rule, null); assert.equal(f.requests.length, 1);
  // A disabled rule is kept but does not apply.
  assert.equal((await put([{ ...base, id: 'off', enabled: false }])).status, 200);
  await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue: { ...issue, number: 6 }, sender: alice }, 'opened-6'); await f.run();
  assert.equal(f.last().rule, null); assert.equal(f.requests.length, 2);
});

test('continue_or_create creates the work when nothing can be continued; labels_none keeps a rule off labeled objects', async t => {
  const f = await fixture(t);
  // A push to a pull request no review covers: the built-in push rule reviews the new head.
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'synchronize', before: head, pull_request: { ...pull, number: 8, head: { sha: 'c'.repeat(40), ref: 'fix' } }, sender: alice }, 'lone-push');
  await f.run();
  let event = f.last();
  assert.deepEqual([event.decision, JSON.parse(event.rule).id, f.requests.length], ['create', 'pull-request-push', 0]);
  assert.ok(copyGet(f.h.store, "SELECT 1 FROM tasks WHERE kind='task.request' AND object_number=8 AND head_sha=?", 'c'.repeat(40)));
  // A rule for Issues without `wontfix` (compared without case): such an Issue goes to the Manager, another is settled by it.
  const manager = await f.manager();
  assert.equal((await f.admin('/api/repositories/101/manager', 'PUT', { expected_revision: manager.prompt.revision, standing_rules: [{ id: 'issues', event: 'issue.opened',
    action: 'create', work: 'review.issue', when: { labels_none: ['wontfix'] }, reason: '常设规则：没有 wontfix 的新 Issue 交给检视。' }] })).status, 200);
  const revision = (await f.manager()).standing_rules.revision;
  await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue: { ...issue, number: 11, labels: [{ name: 'WontFix' }] }, sender: alice }, 'labeled-issue'); await f.run();
  event = f.last(); assert.equal(event.rule, null); assert.equal(f.requests.length, 1);
  await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue: { ...issue, number: 12 }, sender: alice }, 'plain-issue'); await f.run();
  event = f.last(); assert.deepEqual([event.decision, JSON.parse(event.rule)], ['create', { id: 'issues', revision }]); assert.equal(f.requests.length, 1);
});

test('standing rules never hijack PR/Issue events into another object\'s active event_subscriptions task, while Manager can still wake it cleanly (#1409)', async t => {
  const f = await fixture(t);
  await f.admin('/api/repositories/101/policy', 'PATCH', { capability_ceiling: 'develop', development_enabled: true });
  const now = '2026-11-27T06:00:00.000Z';
  const sha1314 = '1'.repeat(40), sha1445 = '4'.repeat(40), sha1446 = '6'.repeat(40), sha1448 = '8'.repeat(40);

  // Seed PR #1314 active waiting_event task holding an active event_subscriptions row (production repro #1409).
  await seed(f.h.store, `INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,object_number,head_sha,attempt,created_at,updated_at)
     VALUES('t-1314','101','task.request','waiting_event','model','PR #1314 task waiting on event',?,1314,?,1,?,?)`,
    JSON.stringify({ generic: true, target: { type: 'pr', number: 1314, ref: sha1314 }, round: 1 }),
    sha1314,
    now,
    now,
  );
  await setGrant(f.h.store, { id: 't-1314', repository_id: '101' }, ['pull_request'], 'role:manager', null);
  await captureTaskConfiguration(f.h.store, 't-1314');
  const subRes = await executeTaskSubscriptionTool(f.h.store, copyGet(f.h.store, "SELECT * FROM tasks WHERE id='t-1314'"), 'subscribe_event', {
    events: ['*'],
    note: 'Waiting for companion repository signal for PR #1314',
    timeout_seconds: 1800,
    release_slot: false,
  });
  assert.equal(subRes.subscribed, true);

  // Seed PR #1445 with only a finished review (same condition as openJiuwen-ai/sciencediscovery#1445).
  await seed(f.h.store, `INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,object_number,head_sha,attempt,created_at,updated_at)
     VALUES('rev-1445','101','task.request','succeeded','done','PR #1445 finished review',?,1445,?,1,?,?)`,
    JSON.stringify({ generic: true, target: { type: 'pr', number: 1445, ref: sha1445 }, round: 1 }),
    sha1445,
    now,
    now,
  );
  await setGrant(f.h.store, { id: 'rev-1445', repository_id: '101' }, ['review'], 'role:manager', null);
  await captureTaskConfiguration(f.h.store, 'rev-1445');

  // 1) PR #1445 receives pull_request_review (pull_request.updated): built-in pull-request-update (continue_active)
  //    must NOT hijack t-1314; the event reaches PR #1445's Object Manager with explicit match/object tags in work.continue.
  let managerSeenInput = null;
  f.state.message = body => {
    managerSeenInput = JSON.parse(body.messages[1].content);
    return call('ignore_event', { reason: 'PR #1445 评论无需操作，且与 PR #1314 订阅无关' }, 'm-1445');
  };
  const pr1445 = { ...pull, number: 1445, title: 'PR #1445', head: { sha: sha1445, ref: 'feat/1445' } };
  await queueWebhook(f.h.store, '101', 'pull_request_review', {
    action: 'submitted',
    sender: { type: 'User', login: 'zhaozhaozz', id: 22 },
    pull_request: pr1445,
    review: { id: 8801, state: 'commented', body: '请核对边界条件', author_association: 'MEMBER', user: { id: 22, login: 'zhaozhaozz' } },
  }, 'repro-1445-review');
  await f.run();
  let ev = f.last();
  assert.equal(ev.rule, null, 'pull-request-update rule must not fire across PRs');
  assert.equal(ev.decision, 'ignore');
  assert.equal(f.requests.length, 1);
  assert.deepEqual(
    managerSeenInput.work.continue.map(c => ({ task_id: c.task_id, match: c.match, object_type: c.object_type, object_number: c.object_number })),
    [
      { task_id: 'rev-1445', match: 'object', object_type: 'pr', object_number: 1445 },
      { task_id: 't-1314', match: 'subscription', object_type: 'pr', object_number: 1314 },
    ],
  );
  assert.equal(managerSeenInput.pending_subscriptions?.length, 1);
  assert.equal(copyGet(f.h.store, "SELECT status FROM tasks WHERE id='t-1314'").status, 'waiting_event');
  assert.equal(copyGet(f.h.store, "SELECT count(*) AS n FROM review_updates WHERE task_id='t-1314'").n, 0);

  // 2) PR #1446 (no tasks) receives pull_request.synchronize: built-in pull-request-push (continue_or_create)
  //    must NOT hijack t-1314 and must create a fresh reviewer task for PR #1446 with zero model calls.
  const pr1446 = { ...pull, number: 1446, title: 'PR #1446', head: { sha: sha1446, ref: 'feat/1446' } };
  await queueWebhook(f.h.store, '101', 'pull_request', {
    action: 'synchronize',
    before: head,
    pull_request: pr1446,
    sender: alice,
  }, 'repro-1446-push');
  await f.run();
  ev = f.last();
  assert.deepEqual([ev.decision, JSON.parse(ev.rule).id, f.requests.length], ['create', 'pull-request-push', 1]);
  assert.ok(copyGet(f.h.store, "SELECT 1 FROM tasks WHERE object_number=1446 AND head_sha=?", sha1446));
  assert.equal(copyGet(f.h.store, "SELECT status FROM tasks WHERE id='t-1314'").status, 'waiting_event');

  // 3) Issue #1447 (no active tasks) receives issue.updated: built-in issue-update (continue_active)
  //    must NOT hijack t-1314; the event reaches Issue #1447's Object Manager.
  f.state.message = () => call('ignore_event', { reason: 'Issue #1447 评论无需处理' }, 'm-1447');
  await queueWebhook(f.h.store, '101', 'issue_comment', {
    action: 'created',
    sender: { type: 'User', login: 'zhaozhaozz', id: 22 },
    issue: { ...issue, number: 1447, title: 'Issue #1447' },
    comment: { id: 8802, body: '补充复现步骤', author_association: 'MEMBER', user: { id: 22, login: 'zhaozhaozz' } },
  }, 'repro-1447-comment');
  await f.run();
  ev = f.last();
  assert.equal(ev.rule, null);
  assert.equal(ev.decision, 'ignore');
  assert.equal(f.requests.length, 2);
  assert.equal(copyGet(f.h.store, "SELECT status FROM tasks WHERE id='t-1314'").status, 'waiting_event');

  // 4) Positive path: an ignore standing rule still defers to Object Manager while active subscriptions exist,
  //    and Object Manager can explicitly continue_task('t-1314') from pending_subscriptions without contaminating t-1314.
  const mgr = await f.manager();
  const savedRules = await f.admin('/api/repositories/101/manager', 'PUT', {
    expected_revision: mgr.prompt.revision,
    standing_rules: [
      ...builtinRules,
      { id: 'ignore-labeled', event: 'pull_request.labeled', action: 'ignore', reason: '常设规则：默认忽略标签事件。' },
    ],
  });
  assert.equal(savedRules.status, 200);
  await f.admin('/api/repositories/101/manager', 'PUT', {
    expected_revision: (await f.manager()).prompt.revision,
    events: { 'pull_request.labels': ['ci-ready'] },
  });

  f.state.message = body => {
    const payload = JSON.parse(body.messages[1].content);
    const sub = payload.pending_subscriptions.find(s => s.task_id === 't-1314');
    assert.ok(sub, 'Manager receives pending_subscriptions even when an ignore standing rule matched');
    const cont = payload.work.continue.find(c => c.task_id === 't-1314');
    assert.equal(cont?.match, 'subscription');
    return call('continue_task', { task_id: 't-1314', reason: '标签信号命中 PR #1314 订阅，唤醒任务核查' }, 'm-wake-1314');
  };
  const pr1448 = { ...pull, number: 1448, title: 'PR #1448', head: { sha: sha1448, ref: 'feat/1448' }, labels: [{ name: 'ci-ready' }] };
  await queueWebhook(f.h.store, '101', 'pull_request', {
    action: 'labeled',
    label: { name: 'ci-ready' },
    pull_request: pr1448,
    sender: alice,
  }, 'repro-1448-labeled');
  await f.run();
  ev = f.last();
  assert.equal(ev.rule, null);
  assert.equal(ev.decision, 'continue');
  assert.equal(f.requests.length, 3);

  const woken1314 = copyGet(f.h.store, "SELECT * FROM tasks WHERE id='t-1314'");
  assert.equal(woken1314.status, 'queued');
  assert.equal(woken1314.head_sha, sha1314);
  const wokenInput = JSON.parse(woken1314.input);
  assert.deepEqual(wokenInput.target, { type: 'pr', number: 1314, ref: sha1314 });
  assert.equal(wokenInput.move_to_sha, undefined);
  assert.equal(wokenInput.merged_updates, undefined);
  assert.equal(wokenInput.event_wakeups?.length, 1);
  assert.equal(wokenInput.event_wakeups[0].wake_reason, 'manager_assigned');
  assert.equal((await taskEventSubscriptionsDetail(f.h.store, 't-1314'))[0].state, 'matched');
  assert.equal(copyGet(f.h.store, "SELECT count(*) AS n FROM review_updates WHERE task_id='t-1314'").n, 0);
  assert.equal((await readDispatchThread(f.h.store, ev.thread_key, '101')).active_task_id, null);
});

test('exact-key, over-budget, and unrelated subscriptions keep standing-rule ignore at zero LLM calls (#307)', async t => {
  const f = await fixture(t);
  t.after(() => resetSubscriptionFallbackConfig());
  configureSubscriptionFallback({ maxEvalsPerSubscription: 2 });

  const mgr = await f.manager();
  const savedRules = await f.admin('/api/repositories/101/manager', 'PUT', {
    expected_revision: mgr.prompt.revision,
    standing_rules: [
      { id: 'ignore-pr-labeled', event: 'pull_request.labeled', action: 'ignore', reason: '常设规则：忽略常规 PR 标签事件。' },
      { id: 'ignore-issue-opened', event: 'issue.opened', action: 'ignore', reason: '常设规则：忽略自动忽略测试 Issue。', when: { labels_any: ['auto-ignore'] } },
      ...builtinRules,
    ],
  });
  assert.equal(savedRules.status, 200);
  await f.admin('/api/repositories/101/manager', 'PUT', {
    expected_revision: (await f.manager()).prompt.revision,
    events: { 'pull_request.labels': ['ci-ready'] },
  });

  const now = '2026-12-23T06:00:00.000Z';
  const seedSubTask = async (id, objNum) => {
    await seed(f.h.store, `INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,object_number,head_sha,attempt,created_at,updated_at)
       VALUES(?,'101','task.request','waiting_event','model',?,?,?,?,'1',?,?)`,
      id,
      `Waiting task ${id}`,
      JSON.stringify({ generic: true, target: { type: 'pr', number: objNum, ref: head }, round: 1 }),
      objNum,
      head,
      now,
      now,
    );
    await setGrant(f.h.store, { id, repository_id: '101' }, ['pull_request'], 'role:manager', null);
    await captureTaskConfiguration(f.h.store, id);
    return copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', id);
  };

  // Seed: (1) exact-key workflow_run + run_id, (2) exact-key pull_request + object_number + action,
  // (3) unrelated fuzzy workflow_run, (4) mismatched-object fuzzy pull_request, (5) over-budget fuzzy pull_request.
  const exactTask = await seedSubTask('t-307-exact', 2001);
  await executeTaskSubscriptionTool(f.h.store, exactTask, 'subscribe_event', {
    events: ['workflow_run'], run_id: 90001, workflow: 'gaia.yml', note: 'exact GAIA run', timeout_seconds: 1800, release_slot: false,
  });
  await executeTaskSubscriptionTool(f.h.store, exactTask, 'subscribe_event', {
    events: ['pull_request'], object_number: 2010, action: 'labeled', note: 'exact PR labeled', timeout_seconds: 1800, release_slot: false,
  });
  const unrelatedTask = await seedSubTask('t-307-unrelated', 2002);
  await executeTaskSubscriptionTool(f.h.store, unrelatedTask, 'subscribe_event', {
    events: ['workflow_run'], workflow: 'nightly.yml', note: 'fuzzy workflow_run', timeout_seconds: 1800, release_slot: false,
  });
  await executeTaskSubscriptionTool(f.h.store, unrelatedTask, 'subscribe_event', {
    events: ['pull_request'], object_number: 9999, note: 'fuzzy other PR', timeout_seconds: 1800, release_slot: false,
  });
  const budgetTask = await seedSubTask('t-307-budget', 2003);
  const exhausted = await executeTaskSubscriptionTool(f.h.store, budgetTask, 'subscribe_event', {
    events: ['pull_request'], note: 'over-budget fuzzy PR', timeout_seconds: 1800, release_slot: false,
  });
  await f.h.store.pg.sql`UPDATE event_subscriptions SET fallback_eval_count=2 WHERE id=${exhausted.subscription.id}`;

  // 1) Ordinary PR labeled & Issue opened hit standing-rule ignore with ZERO LLM calls!
  f.state.message = () => assert.fail('Manager model must NOT be called when only exact-key/unrelated/over-budget subscriptions exist');
  await queueWebhook(f.h.store, '101', 'pull_request', {
    action: 'labeled',
    label: { name: 'ci-ready' },
    pull_request: { ...pull, number: 2010, title: 'PR #2010', labels: [{ name: 'ci-ready' }] },
    sender: alice,
  }, 'deliv-307-pr-ignore');
  await f.run();
  let ev = f.last();
  assert.deepEqual([ev.decision, ev.model, JSON.parse(ev.rule).id], ['ignore', null, 'ignore-pr-labeled']);
  assert.equal(f.requests.length, 0, 'exact-key/unrelated/over-budget subscriptions must keep standing-rule ignore at 0 LLM calls');

  await queueWebhook(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { ...issue, number: 2011, title: 'Ignored Issue #2011', labels: [{ name: 'auto-ignore' }] },
    sender: alice,
  }, 'deliv-307-issue-ignore');
  await f.run();
  ev = f.last();
  assert.deepEqual([ev.decision, ev.model, JSON.parse(ev.rule).id], ['ignore', null, 'ignore-issue-opened']);
  assert.equal(f.requests.length, 0, 'issue standing-rule ignore must stay at 0 LLM calls');

  // 2) Adding a genuinely matching within-budget fuzzy pull_request subscription defers ignore to Manager
  //    and exposes ONLY that matching subscription.
  const fuzzyTask = await seedSubTask('t-307-fuzzy', 2004);
  const matchingSub = await executeTaskSubscriptionTool(f.h.store, fuzzyTask, 'subscribe_event', {
    events: ['pull_request'], action: 'labeled', note: 'fuzzy wait for ci-ready label', timeout_seconds: 1800, release_slot: false,
  });
  f.state.message = body => {
    const payload = JSON.parse(body.messages[1].content);
    assert.deepEqual(payload.pending_subscriptions.map(s => s.subscription_id), [matchingSub.subscription.id]);
    assert.deepEqual(payload.work.continue.map(c => [c.task_id, c.match]), [['t-307-fuzzy', 'subscription']]);
    return call('continue_task', { task_id: 't-307-fuzzy', reason: '模糊订阅命中标签事件，唤醒任务。' }, 'm-307-fuzzy');
  };
  await queueWebhook(f.h.store, '101', 'pull_request', {
    action: 'labeled',
    label: { name: 'ci-ready' },
    pull_request: { ...pull, number: 2012, title: 'PR #2012', labels: [{ name: 'ci-ready' }] },
    sender: alice,
  }, 'deliv-307-pr-fuzzy-match');
  await f.run();
  ev = f.last();
  assert.equal(ev.rule, null);
  assert.equal(ev.decision, 'continue');
  assert.equal(f.requests.length, 1);
  assert.equal(copyGet(f.h.store, "SELECT status FROM tasks WHERE id='t-307-fuzzy'").status, 'queued');
});
