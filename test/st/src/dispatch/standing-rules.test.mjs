// #815: standing rules settle routine events without a model call; the Manager registers rules and people edit them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { configureDispatch, Dispatcher } from '../../../../dist/dispatch/worker.js';
import { queueWebhook } from '../../../../dist/review/queue.js';
import { builtinRules, ruleDecision } from '../../../../dist/dispatch/rules.js';
import { dispatchContext, readDispatchThread } from '../../../../dist/dispatch/store.js';
import { setGrant } from '../../../../dist/tasks/grants.js';
import { captureTaskConfiguration } from '../../../../dist/tasks/configuration.js';
import { executeTaskSubscriptionTool } from '../../../../dist/tasks/event-subscriptions.js';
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
