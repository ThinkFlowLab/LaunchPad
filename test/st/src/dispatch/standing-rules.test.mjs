// #815: standing rules settle routine events without a model call; the Manager registers rules and people edit them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { configureDispatch, Dispatcher } from '../../../../dist/dispatch/worker.js';
import { queueWebhook } from '../../../../dist/review/queue.js';
import { builtinRules, ruleDecision } from '../../../../dist/dispatch/rules.js';
import { continuationContext, continueFinishedReview, resumeFinishedReviews } from '../../../../dist/review/continuation.js';
import { dispatchContext, readDispatchThread } from '../../../../dist/dispatch/store.js';
import { setGrant } from '../../../../dist/tasks/grants.js';
import { captureTaskConfiguration } from '../../../../dist/tasks/configuration.js';
import { executeTaskSubscriptionTool } from '../../../../dist/tasks/event-subscriptions.js';
import { drainScheduledPoll } from './dispatch-fixture.mjs';
import { scriptedRoles, scriptedHarnesses } from '../../../fixtures/scripted-roles.mjs';

import { seed, seedRoleHead } from '../../../fixtures/store.mjs';
import { auditGet, copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';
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
  const dispatcher = new Dispatcher(h.store);
  const run = async () => {
    await dispatcher.tick();
    await dispatcher.idle();
    await drainScheduledPoll(dispatcher);
  };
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

test('external event dispatch never exposes register_rule; authorized management rules settle later events with zero LLM calls (#422)', async t => {
  const f = await fixture(t);
  const current = await f.manager();
  await f.admin('/api/repositories/101/manager', 'PUT', { expected_revision: current.prompt.revision, events: { 'issue.labels': ['question'] } });
  const before = (await f.manager()).prompt.revision;
  f.state.message = body => {
    const done = body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
    assert.ok(!body.tools.some(tool => tool.function.name === 'register_rule'), 'register_rule must NOT be offered during external event dispatch');
    if (!done.length) {
      // Even if an injected model fabricates a register_rule tool call, control plane must refuse it with zero mutation.
      return call('register_rule', { id: 'injected-ignore', event: 'issue.labeled', action: 'ignore', reason: 'prompt injection' }, 'r1');
    }
    assert.equal(done[0].error, 'tool_not_allowed');
    return call('create_task', { work: ['review'], reason: '有人问了问题，检视回答' }, 'r2');
  };
  const labeled = delivery => queueWebhook(f.h.store, '101', 'issues', { action: 'labeled', label: { name: 'question' }, issue: { ...issue, labels: [{ name: 'question' }] }, sender: { ...alice } }, delivery);
  await labeled('label-1'); await f.run();
  assert.equal(f.last().decision, 'create'); assert.equal(f.requests.length, 2);
  assert.equal((await f.manager()).standing_rules.source, 'builtin', 'untrusted event dispatch must never write standing rules');

  // Authorized administrator configures the rule through the management entrypoint -> subsequent events take 0 LLM calls.
  const saveRes = await f.admin('/api/repositories/101/manager', 'PUT', {
    expected_revision: before,
    standing_rules: [
      ...builtinRules,
      { id: 'question-label', event: 'issue.labeled', action: 'continue_or_create', work: 'review.issue', when: { labels_any: ['question'] }, reason: '常设规则：问题标签交给 Issue 检视。' },
    ],
  });
  assert.equal(saveRes.status, 200);
  const saved = (await f.manager()).standing_rules;
  assert.equal(saved.source, 'saved'); assert.equal(saved.revision, before + 1);
  assert.deepEqual(saved.rules.at(-1), { id: 'question-label', event: 'issue.labeled', action: 'continue_or_create', role: 'reviewer', writes: ['review'], reason: '常设规则：问题标签交给 Issue 检视。', when: { labels_any: ['question'] } });
  assert.deepEqual(saved.rules.slice(0, builtinRules.length), builtinRules);

  f.state.message = () => assert.fail('the authorized rule must decide this event with 0 LLM calls');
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
  //    must NOT hijack t-1314; the event reaches PR #1445's Object Manager with only same-object rev-1445 in work.continue
  //    and zero pending_subscriptions leakage (#309).
  let managerSeenInput = null;
  f.state.message = body => {
    managerSeenInput = JSON.parse(body.messages[1].content);
    return call('ignore_event', { reason: 'PR #1445 评论无需操作' }, 'm-1445');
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
    ],
  );
  assert.equal(managerSeenInput.pending_subscriptions, undefined);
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

  // 4) An ignore standing rule ALWAYS short-circuits with ZERO LLM calls even while broad wildcard event_subscriptions exist (#309).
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

  f.state.message = () => assert.fail('Manager model must NOT be invoked when standing rule ignores an event (#309)');
  const pr1448 = { ...pull, number: 1448, title: 'PR #1448', head: { sha: sha1448, ref: 'feat/1448' }, labels: [{ name: 'ci-ready' }] };
  await queueWebhook(f.h.store, '101', 'pull_request', {
    action: 'labeled',
    label: { name: 'ci-ready' },
    pull_request: pr1448,
    sender: alice,
  }, 'repro-1448-labeled');
  await f.run();
  ev = f.last();
  assert.deepEqual([ev.decision, ev.model, JSON.parse(ev.rule).id], ['ignore', null, 'ignore-labeled']);
  assert.equal(f.requests.length, 2);
  assert.equal(copyGet(f.h.store, "SELECT status FROM tasks WHERE id='t-1314'").status, 'waiting_event');
  assert.equal((await readDispatchThread(f.h.store, ev.thread_key, '101')).active_task_id, null);
});

test('standing-rule ignore stays at zero LLM calls regardless of active event_subscriptions (#307, #309)', async t => {
  const f = await fixture(t);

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

  // Seed exact-key, broad wildcard, and pull_request.labeled active subscriptions.
  const exactTask = await seedSubTask('t-309-exact', 2001);
  await executeTaskSubscriptionTool(f.h.store, exactTask, 'subscribe_event', {
    events: ['workflow_run'], run_id: 90001, workflow: 'gaia.yml', note: 'exact GAIA run', timeout_seconds: 1800, release_slot: false,
  });
  const broadTask = await seedSubTask('t-309-broad', 2002);
  await executeTaskSubscriptionTool(f.h.store, broadTask, 'subscribe_event', {
    events: ['pull_request'], action: 'labeled', note: 'wait for labeled PR', timeout_seconds: 1800, release_slot: false,
  });
  await executeTaskSubscriptionTool(f.h.store, broadTask, 'subscribe_event', {
    events: ['*'], note: 'wildcard subscription', timeout_seconds: 1800, release_slot: false,
  });

  // Ordinary PR labeled & Issue opened ALWAYS hit standing-rule ignore with ZERO LLM calls!
  f.state.message = () => assert.fail('Manager model must NOT be called when standing rule ignores an event (#309)');
  await queueWebhook(f.h.store, '101', 'pull_request', {
    action: 'labeled',
    label: { name: 'ci-ready' },
    pull_request: { ...pull, number: 2010, title: 'PR #2010', labels: [{ name: 'ci-ready' }] },
    sender: alice,
  }, 'deliv-309-pr-ignore');
  await f.run();
  let ev = f.last();
  assert.deepEqual([ev.decision, ev.model, JSON.parse(ev.rule).id], ['ignore', null, 'ignore-pr-labeled']);
  assert.equal(f.requests.length, 0);

  await queueWebhook(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { ...issue, number: 2011, title: 'Ignored Issue #2011', labels: [{ name: 'auto-ignore' }] },
    sender: alice,
  }, 'deliv-309-issue-ignore');
  await f.run();
  ev = f.last();
  assert.deepEqual([ev.decision, ev.model, JSON.parse(ev.rule).id], ['ignore', null, 'ignore-issue-opened']);
  assert.equal(f.requests.length, 0);
});

test('pull-request-push matches required writes on continuations: never merges new commits into a non-review report or dev task (#457)', async t => {
  const f = await fixture(t);
  await f.admin('/api/repositories/101/policy', 'PATCH', { capability_ceiling: 'develop', development_enabled: true });
  const now = '2026-12-27T06:00:00.000Z';
  const sha1 = '1'.repeat(40), sha2 = '2'.repeat(40), sha3 = '3'.repeat(40), sha4 = '4'.repeat(40);

  // Case 1: PR #301 only has an active `report` troubleshooting task (writes: ['github'], no 'review' write)
  // created by pull_request.checks_failed. Pushing a new commit MUST NOT merge into the report task;
  // pull-request-push (continue_or_create, writes: ['review']) creates a fresh review task with 0 LLM calls.
  await seed(
    f.h.store,
    `INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,object_number,head_sha,attempt,created_at,updated_at)
     VALUES('report-301','101','task.request','running','model','PR #301 CI failure analysis',?,301,?,1,?,?)`,
    JSON.stringify({ generic: true, intent: 'report', target: { type: 'pr', number: 301, ref: sha1 }, round: 1 }),
    sha1,
    now,
    now,
  );
  await setGrant(f.h.store, { id: 'report-301', repository_id: '101' }, ['github'], 'role:manager', null);
  await captureTaskConfiguration(f.h.store, 'report-301');

  const pr301 = { ...pull, number: 301, title: 'PR #301', head: { sha: sha2, ref: 'feat/301' } };
  await queueWebhook(f.h.store, '101', 'pull_request', {
    action: 'synchronize',
    before: sha1,
    pull_request: pr301,
    sender: alice,
  }, 'deliv-457-push-301');

  // Verify both legacy `ruleDecision()` and production `evaluateUnifiedDispatchRules()` (via Dispatcher) agree.
  const ev301Before = copyGet(f.h.store, "SELECT * FROM dispatch_events WHERE delivery_id='deliv-457-push-301'");
  const ctx301 = await dispatchContext(f.h.store, ev301Before);
  assert.deepEqual(ctx301.continuations.map(c => ({ id: c.task_id, writes: c.writes })), [{ id: 'report-301', writes: ['github'] }]);
  assert.ok(ctx301.options.some(o => o.id === 'review' && o.unless_continued === true), 'review create option stays offered when no review continuation exists');
  const legacyDecision = await ruleDecision(f.h.store, ctx301, () => true);
  assert.equal(legacyDecision?.decision, 'create');
  assert.deepEqual(legacyDecision?.writes, ['review']);

  await f.run();
  const ev301 = f.last();
  assert.deepEqual([ev301.decision, ev301.model, JSON.parse(ev301.rule).id], ['create', null, 'pull-request-push']);
  assert.equal(f.requests.length, 0);
  const pr301Tasks = copyAll(f.h.store, "SELECT id,status,head_sha,input FROM tasks WHERE object_number=301 ORDER BY created_at,id");
  assert.equal(pr301Tasks.length, 2, 'must create a separate review task rather than swallowing push into report-301');
  const createdReview301 = pr301Tasks.find(row => row.id !== 'report-301');
  assert.ok(createdReview301);
  assert.equal(createdReview301.head_sha, sha2);
  assert.equal(JSON.parse(createdReview301.input).intent, 'review');
  assert.equal(copyGet(f.h.store, "SELECT count(*) AS n FROM review_updates WHERE task_id='report-301'").n, 0);

  // Case 2: Now PR #301 has BOTH `report-301` (running, writes: ['github']) AND `createdReview301` (queued, writes: ['review']).
  // Another push MUST skip `report-301` and continue `createdReview301`!
  await queueWebhook(f.h.store, '101', 'pull_request', {
    action: 'synchronize',
    before: sha2,
    pull_request: { ...pr301, head: { sha: sha3, ref: 'feat/301' } },
    sender: alice,
  }, 'deliv-457-push-301-second');
  await f.run();
  const ev301Second = f.last();
  assert.deepEqual([ev301Second.decision, ev301Second.model, JSON.parse(ev301Second.rule).id], ['continue', null, 'pull-request-push']);
  assert.deepEqual(JSON.parse(ev301Second.result).continued, [createdReview301.id]);
  assert.equal(copyGet(f.h.store, "SELECT count(*) AS n FROM review_updates WHERE task_id='report-301'").n, 0);
  assert.equal(copyGet(f.h.store, 'SELECT count(*) AS n FROM review_updates WHERE task_id=?', createdReview301.id).n, 1);

  // Case 3: PR #302 only has an active read-only report task (`writes: []`). A PR discussion comment (pull-request-update,
  // `continue_active`, no required writes) STILL continues that active report task cleanly.
  await seed(
    f.h.store,
    `INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,object_number,head_sha,attempt,created_at,updated_at)
     VALUES('report-302','101','task.request','running','model','PR #302 read-only triage',?,302,?,1,?,?)`,
    JSON.stringify({ generic: true, intent: 'report', target: { type: 'pr', number: 302, ref: sha1 }, round: 1 }),
    sha1,
    now,
    now,
  );
  await setGrant(f.h.store, { id: 'report-302', repository_id: '101' }, [], 'role:manager', null);
  await captureTaskConfiguration(f.h.store, 'report-302');

  const pr302 = { ...pull, number: 302, title: 'PR #302', head: { sha: sha1, ref: 'feat/302' } };
  await queueWebhook(f.h.store, '101', 'issue_comment', {
    action: 'created',
    sender: { type: 'User', login: 'maria', id: 9 },
    issue: { number: 302, state: 'open', title: pr302.title, pull_request: {}, user: alice },
    comment: { id: 9457, body: 'CI runner hit a transient network reset.', author_association: 'MEMBER', user: { id: 9, login: 'maria' } },
  }, 'deliv-457-comment-302', pr302);
  await f.run();
  const ev302 = f.last();
  assert.deepEqual([ev302.decision, JSON.parse(ev302.rule).id], ['continue', 'pull-request-update']);
  assert.deepEqual(JSON.parse(ev302.result).continued, ['report-302']);

  // Case 4: Open Bot PR #303 has a dormant `pr_opened` dev task (`writes: ['pull_request']`) and a human pushes a commit.
  // `pull-request-push` requires `writes: ['review']`, so it skips the dev task and creates a review task for the human push.
  await seed(
    f.h.store,
    `INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,object_number,head_sha,attempt,created_at,updated_at)
     VALUES('dev-303','101','task.request','pr_opened','done','Bot PR #303 development',?,303,?,1,?,?)`,
    JSON.stringify({ generic: true, intent: 'development', target: { type: 'pr', number: 303, ref: sha1 }, round: 1 }),
    sha1,
    now,
    now,
  );
  await setGrant(f.h.store, { id: 'dev-303', repository_id: '101' }, ['pull_request'], 'role:manager', null);
  await captureTaskConfiguration(f.h.store, 'dev-303');
  await seed(
    f.h.store,
    "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',303,'7303','999','101','bot/issue-303',?,'dev-303',0)",
    sha1,
  );

  await queueWebhook(f.h.store, '101', 'pull_request', {
    action: 'synchronize',
    before: sha1,
    pull_request: { ...pull, number: 303, title: 'Bot PR #303', user: { id: 999, login: 'fixture-bot[bot]' }, head: { sha: sha4, ref: 'bot/issue-303', repo: { id: 101 } } },
    sender: alice,
  }, 'deliv-457-human-push-bot-pr');
  await f.run();
  const ev303 = f.last();
  assert.deepEqual([ev303.decision, ev303.model, JSON.parse(ev303.rule).id], ['create', null, 'pull-request-push']);
  assert.equal(copyGet(f.h.store, "SELECT status FROM tasks WHERE id='dev-303'").status, 'pr_opened');
  const review303 = copyGet(f.h.store, "SELECT id,head_sha FROM tasks WHERE object_number=303 AND id<>'dev-303'");
  assert.ok(review303);
  assert.equal(review303.head_sha, sha4);
  assert.equal(f.requests.length, 0);
});

test('pull_request ready_for_review continues existing review tasks with Pi session and changed_since, deduplicates same-head, and creates round=1 only when unreviewed (#490)', async t => {
  const f = await fixture(t);
  const now = '2026-12-28T06:00:00.000Z';
  const sha1 = '1'.repeat(40), sha2 = '2'.repeat(40), sha3 = '3'.repeat(40), sha4 = '4'.repeat(40);

  // 1) Initial draft PR #401 marked ready_for_review with no prior review task -> creates round=1 review with 0 LLM calls.
  const pr401 = { ...pull, number: 401, title: 'Fresh draft PR #401', head: { sha: sha1, ref: 'feat/401' } };
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'opened', pull_request: { ...pr401, draft: true }, sender: alice }, 'deliv-490-401-draft');
  assert.equal(copyAll(f.h.store, 'SELECT id FROM tasks WHERE object_number=401').length, 0);
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'ready_for_review', pull_request: pr401, sender: alice }, 'deliv-490-401-ready1');
  await f.run();
  let ev = f.last();
  assert.deepEqual([ev.decision, ev.model, JSON.parse(ev.rule).id], ['create', null, 'pull-request-opened']);
  assert.equal(f.requests.length, 0);
  const tasks401 = copyAll(f.h.store, 'SELECT * FROM tasks WHERE object_number=401');
  assert.equal(tasks401.length, 1);
  const task401 = tasks401[0];
  assert.equal(task401.head_sha, sha1);
  assert.equal(JSON.parse(task401.input).round ?? 1, 1);

  // 2) Finished multi-round review on PR #401 (round=7, head=sha1, Pi session saved):
  //    Draft -> push sha2 (ignored while draft) -> ready_for_review (sha2) MUST continue the same task as round=8
  //    preserving Pi session, previous_result, and changed_since diff, without creating any round=1 task.
  const piState = { harness: 'pi', sessionId: 'sess-401', transcript: '/workspace/tasks/' + 'a'.repeat(48) + '/cli-state/pi/dev-401/sessions/s.jsonl' };
  await seed(
    f.h.store,
    `UPDATE tasks SET status='succeeded', phase='done', attempt=7,
       input=json_set(input, '$.round', 7, '$.heads', json_array(?)),
       result=? WHERE id=?`,
    sha1,
    JSON.stringify({
      summary: 'Round 7 summary.',
      reviewed_sha: sha1,
      findings: [{ id: 'f1', title: 'Missing guard', severity: 'high', body: 'Add null check.', format: 'inline', path: 'src/a.ts', line: 10, actionable: true }],
      outputs: [{ html_url: 'https://github.invalid/pull/401#issuecomment-1' }],
    }),
    task401.id,
  );
  await seed(
    f.h.store,
    'INSERT INTO role_instances(id,task_id,role,definition,harness,updated_at,harness_state,session) VALUES(?,?,?,?,?,?,?,?)',
    'dev-401', task401.id, 'dev', '{}', 'pi', now, JSON.stringify(piState), '[{"role":"user","content":"old"}]',
  );
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'converted_to_draft', pull_request: { ...pr401, draft: true }, sender: alice }, 'deliv-490-401-todraft');
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'synchronize', before: sha1, pull_request: { ...pr401, draft: true, head: { sha: sha2, ref: 'feat/401' } }, sender: alice }, 'deliv-490-401-draftpush');
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'ready_for_review', pull_request: { ...pr401, head: { sha: sha2, ref: 'feat/401' } }, sender: alice }, 'deliv-490-401-ready2');

  const evReady2Before = copyGet(f.h.store, "SELECT * FROM dispatch_events WHERE delivery_id='deliv-490-401-ready2'");
  const ctxReady2 = await dispatchContext(f.h.store, evReady2Before);
  assert.ok(!ctxReady2.options.some(o => o.id === 'review'), 'unless_continued hides duplicate review create option when review continuation exists');

  await f.run();
  ev = f.last();
  assert.deepEqual([ev.decision, ev.model, JSON.parse(ev.rule).id], ['continue', null, 'pull-request-opened']);
  assert.deepEqual(JSON.parse(ev.result).continued, [task401.id]);
  assert.equal(f.requests.length, 0);
  assert.equal(copyAll(f.h.store, 'SELECT id FROM tasks WHERE object_number=401').length, 1, 'must NOT create a duplicate round=1 review task');

  const continued401 = copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', task401.id);
  const continuedInput = JSON.parse(continued401.input);
  assert.deepEqual([continued401.status, continued401.phase, continued401.head_sha, continuedInput.round], ['queued', 'prepare', sha2, 8]);
  assert.equal(continuedInput.trigger, undefined, 'ready_for_review head sync does not forge a human question trigger');
  assert.deepEqual(continuedInput.merged_updates.map(u => [u.reason, u.after]), [['ready_for_review', sha2]]);
  assert.equal(continuedInput.previous_result.round, 7);
  assert.equal(continuedInput.previous_result.reviewed_sha, sha1);
  const contCtx = continuationContext(continuedInput, sha2, true, false);
  assert.deepEqual(contCtx.changed_since, { from: sha1, to: sha2, log: `git log --oneline ${sha1}..${sha2}`, diff: `git diff ${sha1} ${sha2}` });
  const roleInst = copyGet(f.h.store, "SELECT harness_state FROM role_instances WHERE id='dev-401'");
  assert.deepEqual(JSON.parse(roleInst.harness_state), piState, 'Pi session binding must be preserved across ready_for_review continuation');

  // 3) While round 8 is active (queued), another ready_for_review with a newer head sha3 merges in place without duplicating the task.
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'ready_for_review', pull_request: { ...pr401, head: { sha: sha3, ref: 'feat/401' } }, sender: alice }, 'deliv-490-401-ready3');
  await f.run();
  ev = f.last();
  assert.deepEqual([ev.decision, JSON.parse(ev.rule).id], ['continue', 'pull-request-opened']);
  assert.equal(copyAll(f.h.store, 'SELECT id FROM tasks WHERE object_number=401').length, 1);
  const activeUpdated = JSON.parse(copyGet(f.h.store, 'SELECT input FROM tasks WHERE id=?', task401.id).input);
  assert.equal(activeUpdated.move_to_sha, sha3);
  assert.equal(activeUpdated.target.ref, sha3);

  // 3b) Real in-progress Draft -> Ready sequence on multi-round task:
  //     Round 8 is currently running on sha3 (round 7 published on sha1) -> converted_to_draft cancels it to
  //     `cancelled`/`object_closed_or_draft` -> default continueFinishedReview / resumeFinishedReviews MUST NOT revive
  //     it while still draft -> ready_for_review on sha3 (unpublished head) AND on sha4 (new head) resumes the SAME task
  //     at round 8 preserving previous_result (round 7, sha1), changed_since (sha1 -> head), and Pi session!
  await seed(f.h.store, "UPDATE tasks SET status='running', phase='model', head_sha=? WHERE id=?", sha3, task401.id);
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'converted_to_draft', pull_request: { ...pr401, draft: true, head: { sha: sha3, ref: 'feat/401' } }, sender: alice }, 'deliv-490-401-inprog-draft');
  let cancelled401 = copyGet(f.h.store, 'SELECT status,error_code FROM tasks WHERE id=?', task401.id);
  assert.deepEqual([cancelled401.status, cancelled401.error_code], ['cancelled', 'object_closed_or_draft']);
  assert.equal(await continueFinishedReview(f.h.store, task401.id), false, 'default continueFinishedReview must not revive a draft-cancelled task');
  await resumeFinishedReviews(f.h.store);
  assert.equal(copyGet(f.h.store, 'SELECT status FROM tasks WHERE id=?', task401.id).status, 'cancelled');

  // Re-open Ready on the SAME unpublished head sha3 (whose review_updates key already existed before draft):
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'ready_for_review', pull_request: { ...pr401, head: { sha: sha3, ref: 'feat/401' } }, sender: alice }, 'deliv-490-401-resume-sha3');
  await f.run();
  ev = f.last();
  assert.deepEqual([ev.decision, ev.model, JSON.parse(ev.rule).id], ['continue', null, 'pull-request-opened']);
  assert.equal(copyAll(f.h.store, 'SELECT id FROM tasks WHERE object_number=401').length, 1, 'must resume same task rather than creating round=1');
  const resumedSha3 = copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', task401.id);
  const resumedSha3Input = JSON.parse(resumedSha3.input);
  assert.deepEqual([resumedSha3.status, resumedSha3.error_code, resumedSha3.head_sha, resumedSha3Input.round], ['queued', null, sha3, 8]);
  assert.equal(resumedSha3Input.previous_result.round, 7);
  assert.equal(resumedSha3Input.previous_result.reviewed_sha, sha1);
  assert.deepEqual(continuationContext(resumedSha3Input, sha3, true, false).changed_since, {
    from: sha1, to: sha3, log: `git log --oneline ${sha1}..${sha3}`, diff: `git diff ${sha1} ${sha3}`,
  });
  assert.deepEqual(JSON.parse(copyGet(f.h.store, "SELECT harness_state FROM role_instances WHERE id='dev-401'").harness_state), piState);

  // Convert to draft again mid-round 8, push sha4 while draft, then Ready -> resumes same task at round 8 on sha4 (changed_since sha1..sha4):
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'converted_to_draft', pull_request: { ...pr401, draft: true, head: { sha: sha3, ref: 'feat/401' } }, sender: alice }, 'deliv-490-401-inprog-draft2');
  assert.equal(copyGet(f.h.store, 'SELECT status FROM tasks WHERE id=?', task401.id).status, 'cancelled');
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'ready_for_review', pull_request: { ...pr401, head: { sha: sha4, ref: 'feat/401' } }, sender: alice }, 'deliv-490-401-resume-sha4');
  await f.run();
  ev = f.last();
  assert.deepEqual([ev.decision, ev.model, JSON.parse(ev.rule).id], ['continue', null, 'pull-request-opened']);
  assert.equal(copyAll(f.h.store, 'SELECT id FROM tasks WHERE object_number=401').length, 1);
  const resumedSha4 = copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', task401.id);
  const resumedSha4Input = JSON.parse(resumedSha4.input);
  assert.deepEqual([resumedSha4.status, resumedSha4.error_code, resumedSha4.head_sha, resumedSha4Input.round], ['queued', null, sha4, 8]);
  assert.equal(resumedSha4Input.previous_result.reviewed_sha, sha1);
  assert.deepEqual(continuationContext(resumedSha4Input, sha4, true, false).changed_since, {
    from: sha1, to: sha4, log: `git log --oneline ${sha1}..${sha4}`, diff: `git diff ${sha1} ${sha4}`,
  });

  // 3c) Real in-progress Draft -> Ready sequence on an unpublished round=1 review task (PR #404):
  //     PR opened on sha1 -> task running -> converted_to_draft cancels it -> ready_for_review on sha1 (same unpublished
  //     head!) and on sha2 resumes the SAME task at round=1 (attempt incremented, no fake previous_result) instead of
  //     creating a duplicate task or dropping same-head ready_for_review.
  const pr404 = { ...pull, number: 404, title: 'In-progress round 1 draft PR #404', head: { sha: sha1, ref: 'feat/404' } };
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'opened', pull_request: pr404, sender: alice }, 'deliv-490-404-open');
  await f.run();
  const task404 = copyGet(f.h.store, 'SELECT * FROM tasks WHERE object_number=404');
  assert.ok(task404);
  const pi404 = { harness: 'pi', sessionId: 'sess-404', transcript: '/workspace/tasks/' + 'b'.repeat(48) + '/cli-state/pi/dev-404/sessions/s.jsonl' };
  await seed(
    f.h.store,
    'INSERT INTO role_instances(id,task_id,role,definition,harness,updated_at,harness_state,session) VALUES(?,?,?,?,?,?,?,?)',
    'dev-404', task404.id, 'dev', '{}', 'pi', now, JSON.stringify(pi404), '[]',
  );
  await seed(f.h.store, "UPDATE tasks SET status='running', phase='model' WHERE id=?", task404.id);
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'converted_to_draft', pull_request: { ...pr404, draft: true }, sender: alice }, 'deliv-490-404-draft1');
  assert.deepEqual(
    Object.values(copyGet(f.h.store, 'SELECT status,error_code FROM tasks WHERE id=?', task404.id)),
    ['cancelled', 'object_closed_or_draft'],
  );
  // Flip back to Ready on the SAME unpublished sha1:
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'ready_for_review', pull_request: pr404, sender: alice }, 'deliv-490-404-ready-same');
  await f.run();
  ev = f.last();
  assert.deepEqual([ev.decision, ev.model, JSON.parse(ev.rule).id], ['continue', null, 'pull-request-opened']);
  assert.equal(copyAll(f.h.store, 'SELECT id FROM tasks WHERE object_number=404').length, 1);
  let resumed404 = copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', task404.id);
  assert.deepEqual([resumed404.status, resumed404.error_code, resumed404.head_sha, resumed404.attempt], ['queued', null, sha1, 2]);
  assert.equal(JSON.parse(resumed404.input).round, 1);
  assert.equal(JSON.parse(resumed404.input).previous_result, undefined, 'never fabricates a published previous_result for unpublished round 1');
  assert.deepEqual(JSON.parse(copyGet(f.h.store, "SELECT harness_state FROM role_instances WHERE id='dev-404'").harness_state), pi404);
  // Draft again, push sha2, Ready -> resumes same task on sha2 at round=1 (attempt=3):
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'converted_to_draft', pull_request: { ...pr404, draft: true }, sender: alice }, 'deliv-490-404-draft2');
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'ready_for_review', pull_request: { ...pr404, head: { sha: sha2, ref: 'feat/404' } }, sender: alice }, 'deliv-490-404-ready-sha2');
  await f.run();
  assert.equal(copyAll(f.h.store, 'SELECT id FROM tasks WHERE object_number=404').length, 1);
  resumed404 = copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', task404.id);
  assert.deepEqual([resumed404.status, resumed404.error_code, resumed404.head_sha, resumed404.attempt], ['queued', null, sha2, 3]);
  assert.equal(JSON.parse(resumed404.input).round, 1);
  assert.equal(JSON.parse(resumed404.input).previous_result, undefined);

  // 3d) Draft-cancelled in-progress review triggered by (and receiving) human comments MUST preserve the unpublished
  //     round's trigger, comment, and merged_updates across converted_to_draft -> ready_for_review (including both
  //     same published head sha1 and new head sha2, and across repeated draft cycles without duplicating comments).
  const commentTrigger = {
    event: 'issue_comment', action: 'created', reason: 'comment', actor: 'maria',
    url: 'https://github.invalid/pull/405#issuecomment-501', source: { type: 'comment', id: 501 }, actor_id: '9',
  };
  const commentBody = { id: 501, body: 'Please check the edge case in parser.ts.', html_url: commentTrigger.url };
  const earlierEdit = {
    event: 'pull_request', action: 'edited', reason: 'pull_request_edited', actor: 'alice', changed: ['body'], previous: { body: 'old' },
  };
  const initialCursor405 = Number(copyGet(f.h.store, 'SELECT coalesce(max(id), 0) AS m FROM review_updates').m);
  await seed(
    f.h.store,
    `INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,object_number,head_sha,attempt,review_update_cursor,created_at,updated_at)
     VALUES('rev-405','101','task.request','running','model','PR #405 comment-triggered round 4',?,405,?,4,?,?,?)`,
    JSON.stringify({
      generic: true,
      intent: 'review',
      target: { type: 'pr', number: 405, ref: sha1 },
      round: 4,
      round_update_cursor: initialCursor405,
      heads: [sha1],
      previous_result: { round: 3, reviewed_sha: sha1, summary: 'Round 3 done.', findings: [], published: ['https://github.invalid/pull/405#c3'] },
      trigger: commentTrigger,
      comment: commentBody,
      merged_updates: [earlierEdit],
    }),
    sha1,
    initialCursor405,
    now,
    now,
  );
  await setGrant(f.h.store, { id: 'rev-405', repository_id: '101' }, ['review'], 'role:manager', null);
  await captureTaskConfiguration(f.h.store, 'rev-405');
  const pr405 = { ...pull, number: 405, title: 'Comment-triggered in-progress PR #405', head: { sha: sha1, ref: 'feat/405' } };

  // A second human comment joins while round 4 is running and is consumed by the turn boundary (advancing cursor past it).
  await queueWebhook(f.h.store, '101', 'issue_comment', {
    action: 'created',
    sender: { type: 'User', login: 'bob', id: 12 },
    issue: { number: 405, state: 'open', title: pr405.title, pull_request: {}, user: alice },
    comment: { id: 502, body: 'Also verify null input handling.', author_association: 'MEMBER', html_url: 'https://github.invalid/pull/405#issuecomment-502', user: { id: 12, login: 'bob' } },
  }, 'deliv-490-405-comment502', pr405);
  await f.run();
  const maxCursor405 = copyGet(f.h.store, "SELECT max(id) AS m FROM review_updates WHERE task_id='rev-405'").m;
  await seed(f.h.store, "UPDATE tasks SET review_update_cursor=? WHERE id='rev-405'", maxCursor405);

  // Convert to draft before round 4 publishes -> cancels rev-405; then Ready on the SAME published sha1 MUST STILL
  // resume rev-405 so the unanswered comments (501 & 502) and PR edit are NOT dropped!
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'converted_to_draft', pull_request: { ...pr405, draft: true }, sender: alice }, 'deliv-490-405-draft1');
  assert.equal(copyGet(f.h.store, "SELECT status FROM tasks WHERE id='rev-405'").status, 'cancelled');
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'ready_for_review', pull_request: pr405, sender: alice }, 'deliv-490-405-ready-same');
  await f.run();
  assert.equal(copyAll(f.h.store, 'SELECT id FROM tasks WHERE object_number=405').length, 1);
  let resumed405 = copyGet(f.h.store, "SELECT * FROM tasks WHERE id='rev-405'");
  let input405 = JSON.parse(resumed405.input);
  assert.deepEqual([resumed405.status, resumed405.head_sha, input405.round], ['queued', sha1, 4]);
  assert.equal(input405.trigger.source.id, 502, 'latest unanswered human comment becomes trigger');
  assert.equal(input405.comment.id, 502);
  assert.equal(input405.comment.body, 'Also verify null input handling.');
  assert.deepEqual(
    input405.merged_updates.map(u => u.source?.id ?? u.reason),
    ['pull_request_edited', 501],
    'earlier edit and prior trigger comment are preserved without duplication',
  );

  // Draft a second time and resume on a new head sha2 -> trigger/comment (502), earlier updates (edit, 501), AND new head sha2 are all preserved!
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'converted_to_draft', pull_request: { ...pr405, draft: true }, sender: alice }, 'deliv-490-405-draft2');
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'ready_for_review', pull_request: { ...pr405, head: { sha: sha2, ref: 'feat/405' } }, sender: alice }, 'deliv-490-405-ready-sha2');
  await f.run();
  resumed405 = copyGet(f.h.store, "SELECT * FROM tasks WHERE id='rev-405'");
  input405 = JSON.parse(resumed405.input);
  assert.deepEqual([resumed405.status, resumed405.head_sha, input405.round], ['queued', sha2, 4]);
  assert.equal(input405.trigger.source.id, 502);
  assert.equal(input405.comment.id, 502);
  assert.deepEqual(
    input405.merged_updates.map(u => u.source?.id ?? u.reason),
    ['pull_request_edited', 501, 'ready_for_review'],
  );
  assert.deepEqual(continuationContext(input405, sha2, true, false).changed_since, {
    from: sha1, to: sha2, log: `git log --oneline ${sha1}..${sha2}`, diff: `git diff ${sha1} ${sha2}`,
  });

  // 4) Already-reviewed PR receiving ready_for_review on the EXACT SAME reviewed head (even with no prior dispatch_events
  //    or review_updates row for that head) must NOT spawn round=1 and must stay succeeded without starting a new round.
  await seed(
    f.h.store,
    `INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,result,object_number,head_sha,attempt,review_update_cursor,created_at,updated_at)
     VALUES('rev-402','101','task.request','succeeded','done','PR #402 reviewed',?,?,402,?,3,0,?,?)`,
    JSON.stringify({ generic: true, intent: 'review', target: { type: 'pr', number: 402, ref: sha2 }, round: 3, heads: [sha1, sha2] }),
    JSON.stringify({ summary: 'Reviewed sha2.', reviewed_sha: sha2, findings: [] }),
    sha2,
    now,
    now,
  );
  await setGrant(f.h.store, { id: 'rev-402', repository_id: '101' }, ['review'], 'role:manager', null);
  await captureTaskConfiguration(f.h.store, 'rev-402');

  const pr402 = { ...pull, number: 402, title: 'Same-head ready PR #402', head: { sha: sha2, ref: 'feat/402' } };
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'ready_for_review', pull_request: pr402, sender: alice }, 'deliv-490-402-samehead');
  await f.run();
  ev = f.last();
  assert.deepEqual([ev.decision, ev.model, JSON.parse(ev.rule).id], ['continue', null, 'pull-request-opened']);
  assert.equal(copyAll(f.h.store, 'SELECT id FROM tasks WHERE object_number=402').length, 1, 'same-head ready_for_review must not spawn a new round=1 task');
  const rev402 = copyGet(f.h.store, "SELECT status,attempt,input,review_update_cursor FROM tasks WHERE id='rev-402'");
  assert.equal(rev402.status, 'succeeded', 'known-head ready_for_review converges silently without restarting review');
  assert.equal(rev402.attempt, 3);
  assert.equal(JSON.parse(rev402.input).round, 3);
  assert.ok(rev402.review_update_cursor > 0, 'review_update_cursor advances past the filtered known-head update');
  assert.equal(f.requests.length, 0);

  // 5) PR #403 has only a non-review report task (`writes: ['github']`): ready_for_review skips it and creates a fresh review task.
  await seed(
    f.h.store,
    `INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,object_number,head_sha,attempt,created_at,updated_at)
     VALUES('report-403','101','task.request','running','model','PR #403 CI failure analysis',?,403,?,1,?,?)`,
    JSON.stringify({ generic: true, intent: 'report', target: { type: 'pr', number: 403, ref: sha4 }, round: 1 }),
    sha4,
    now,
    now,
  );
  await setGrant(f.h.store, { id: 'report-403', repository_id: '101' }, ['github'], 'role:manager', null);
  await captureTaskConfiguration(f.h.store, 'report-403');

  const pr403 = { ...pull, number: 403, title: 'PR #403 with report only', head: { sha: sha4, ref: 'feat/403' } };
  await queueWebhook(f.h.store, '101', 'pull_request', { action: 'ready_for_review', pull_request: pr403, sender: alice }, 'deliv-490-403-ready');
  await f.run();
  ev = f.last();
  assert.deepEqual([ev.decision, ev.model, JSON.parse(ev.rule).id], ['create', null, 'pull-request-opened']);
  assert.equal(copyAll(f.h.store, 'SELECT id FROM tasks WHERE object_number=403').length, 2);
  assert.equal(copyGet(f.h.store, "SELECT count(*) AS n FROM review_updates WHERE task_id='report-403'").n, 0);
  assert.equal(f.requests.length, 0);
});
