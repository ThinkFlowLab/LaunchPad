import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { repository, testPassword } from '../../../fixtures/helpers.mjs';
import { queueWebhook } from '../../../../dist/review/queue.js';
import { configureDispatch, Dispatcher, skipEvent } from '../../../../dist/dispatch/worker.js';
import { dispatchRecovery, registerPostgresDispatchHook } from '../../../../dist/dispatch/store.js';
import { requestObservation } from '../../../../dist/releases/observe.js';
import { readRelease } from '../../../../dist/releases/storage.js';
import { TaskError } from '../../../../dist/agent/common.js';
import { seed } from '../../../fixtures/store.mjs';
import { auditGet } from '../../../fixtures/identity-copies.mjs';
import { alice, issue, events, tasks, fixture, drainScheduledPoll } from './dispatch-fixture.mjs';

configureDispatch(null);

async function forceDueAndRun(f, eventId, dispatcher = f.dispatcher) {
  await drainScheduledPoll(dispatcher);
  await f.h.store.pg.sql`UPDATE dispatch_events SET next_run_at=0 WHERE id=${eventId} AND state='pending'`;
  await dispatcher.tick();
  await dispatcher.idle();
}

test('deterministic model_http_400 triggers degraded minimal-context retry and recovers cleanly', async t => {
  const f = await fixture(t);
  t.after(() => f.dispatcher.close());

  // Seed thread history and a prior related task so the first attempt has full context to strip on degraded retry.
  const now = new Date().toISOString();
  await seed(
    f.h.store,
    `INSERT INTO dispatch_threads(thread_key,repository_id,object_type,object_number,messages,summary,active_task_id,updated_at)
     VALUES(?,?,?,?,?,?,?,?)`,
    '101:issue:5', '101', 'issue', 5,
    JSON.stringify([{ event_id: 'old-ev', event_type: 'issue.opened', object: { type: 'issue', number: 5 }, summary: 'OLD_THREAD_TURN_TEXT', decision: 'ignore', role: null, writes: null, created: [], continued: [], reason: 'OLD_REASON', rule: null, at: now }]),
    'OLD_THREAD_SUMMARY_TEXT',
    null,
    now,
  );
  await seed(
    f.h.store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,result,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?)`,
    'prev-task-1', '101', 'task.request', 'succeeded', 'PREV_TASK_LONG_SUMMARY', 5,
    JSON.stringify({ summary: 'PREV_TASK_OUTCOME_TEXT' }), now, now,
  );

  const poisonIssue = { ...issue, body: 'RAW_POISON_ISSUE_BODY_TRIGGERING_UPSTREAM_400' };
  const poisonComment = {
    id: 8801,
    body: 'RAW_POISON_COMMENT_BODY_TRIGGERING_UPSTREAM_400',
    author_association: 'MEMBER',
    html_url: 'https://github.example/o/r/issues/5#issuecomment-8801',
    user: { login: 'alice' },
  };
  await queueWebhook(
    f.h.store, '101', 'issue_comment',
    { action: 'created', issue: poisonIssue, sender: alice, comment: poisonComment },
    'poison-400-recover',
  );
  const [ev] = events(f.h);

  // Attempt 1: upstream rejects full payload with HTTP 400.
  f.state.status = 400;
  await f.run();
  let [row] = events(f.h);
  assert.equal(row.state, 'pending');
  assert.equal(row.attempts, 1);
  const firstErr = JSON.parse(row.error);
  assert.equal(firstErr.code, 'model_http_400');
  assert.equal(firstErr.poison_tier, 'fast');
  assert.equal(firstErr.next_attempt_degraded, true);

  // Attempt 2: switch provider back to 200 and assert the degraded minimal payload was sent.
  f.state.status = 200;
  let capturedInput = null;
  let capturedSystem = '';
  f.state.decide = input => {
    capturedInput = input;
    capturedSystem = f.requests.at(-1).messages[0].content;
    return { decision: 'ignore', option_ids: [], reason: '降级重试已确认无需新建任务' };
  };
  await forceDueAndRun(f, ev.id);

  [row] = events(f.h);
  assert.equal(row.state, 'decided');
  assert.equal(row.decision, 'ignore');
  assert.equal(row.error, null);
  assert.equal(row.attempts, 2);

  assert.match(capturedSystem, /# Degraded minimal-context retry/);
  const serializedInput = JSON.stringify(capturedInput);
  for (const stripped of [
    'RAW_POISON_ISSUE_BODY_TRIGGERING_UPSTREAM_400',
    'RAW_POISON_COMMENT_BODY_TRIGGERING_UPSTREAM_400',
    'OLD_THREAD_TURN_TEXT',
    'OLD_THREAD_SUMMARY_TEXT',
    'PREV_TASK_OUTCOME_TEXT',
  ]) {
    assert.ok(!serializedInput.includes(stripped), `degraded payload must strip ${stripped}`);
  }
  assert.equal(capturedInput.object_thread.degraded, true);
  assert.equal(capturedInput.object_thread.turns, undefined);
  assert.equal(capturedInput.object_thread.summary, undefined);
  assert.equal(capturedInput.event.facts.degraded_omitted_text, true);
  assert.equal(capturedInput.event.facts.object.number, 5);
  assert.equal(capturedInput.event.facts.object.body_omitted, true);
  assert.equal(capturedInput.event.facts.comment.id, '8801');
  assert.equal(capturedInput.event.facts.comment.body_omitted, true);
  assert.equal(capturedInput.recovery.degraded_retry, true);
  assert.equal(capturedInput.recovery.last_error_code, 'model_http_400');
  assert.equal(capturedInput.related_tasks[0].id, 'prev-task-1');
  assert.equal(capturedInput.related_tasks[0].outcome, undefined);
  assert.ok(Array.isArray(capturedInput.work.create));
  assert.ok(Array.isArray(capturedInput.github.writes_made));
});

test('persistent model_http_422 trips fast circuit breaker after 3 attempts, immediately unblocks same-thread successor, preserves hook binding, audits, and remains manually retryable', async t => {
  const f = await fixture(t);
  let declinedReasons = [];
  registerPostgresDispatchHook('poison-breaker-hook', async (_store, action) => {
    if (action.kind === 'declined') declinedReasons.push(action.reason);
  });

  // Enqueue two events on the exact same Issue thread_key (101:issue:5) before starting the dispatcher.
  f.state.status = 422;
  await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue, sender: alice }, 'poison-e1');
  const e1 = events(f.h)[0];
  const opts = JSON.parse(e1.options);
  opts[0].hook = 'poison-breaker-hook';
  await seed(f.h.store, 'UPDATE dispatch_events SET options=? WHERE id=?', JSON.stringify(opts), e1.id);

  await queueWebhook(
    f.h.store, '101', 'issue_comment',
    { action: 'created', issue, sender: alice, comment: { id: 9101, body: 'Follow-up after poison', author_association: 'MEMBER' } },
    'healthy-e2',
  );
  const e2 = events(f.h).find(row => row.id !== e1.id);

  // Attempt 1 (full context): fails with HTTP 422; e2 stays blocked behind e1.
  await f.run();
  assert.equal(events(f.h).find(r => r.id === e1.id).state, 'pending');
  assert.equal(events(f.h).find(r => r.id === e1.id).attempts, 1);
  assert.equal(events(f.h).find(r => r.id === e2.id).state, 'pending', 'e2 stays blocked behind e1');

  // Attempt 2 (degraded): still 422.
  await forceDueAndRun(f, e1.id);
  assert.equal(events(f.h).find(r => r.id === e1.id).state, 'pending');
  assert.equal(events(f.h).find(r => r.id === e1.id).attempts, 2);
  assert.equal(events(f.h).find(r => r.id === e2.id).state, 'pending');

  // Attempt 3 (degraded confirm): e1 still gets 422, while e2 should succeed as soon as e1 trips the breaker.
  f.state.status = 200;
  f.state.message = null;
  let e2Handled = false;
  // Use custom provider behavior by rejecting only e1 via HTTP 422 while allowing e2.
  await f.dispatcher.close();
  const selective = new Dispatcher(f.h.store, async (store, context) => {
    if (String(context.event.id) === e1.id) {
      assert.equal(context.degraded?.degraded, true, 'attempt 3 must run degraded');
      throw new TaskError('model_http_422', 'failed', 'Unprocessable entity');
    }
    e2Handled = true;
    return { decision: 'ignore', option_ids: [], reason: '同线程后续事件顺利推进' };
  });
  selective.start();
  t.after(() => selective.close());

  await f.h.store.pg.sql`UPDATE dispatch_events SET next_run_at=0 WHERE id=${e1.id}`;
  await selective.tick();
  for (let i = 0; i < 60; i++) {
    const curE2 = events(f.h).find(r => r.id === e2.id);
    if (curE2?.state === 'decided') break;
    await delay(25);
  }
  await selective.idle();

  const broken = events(f.h).find(r => r.id === e1.id);
  const successor = events(f.h).find(r => r.id === e2.id);
  assert.equal(broken.state, 'failed');
  assert.equal(broken.next_run_at, 0);
  assert.equal(broken.decided_at, null);
  assert.equal(broken.attempts, 3);
  const brokenErr = JSON.parse(broken.error);
  assert.equal(brokenErr.code, 'model_http_422');
  assert.equal(brokenErr.circuit_breaker, true);
  assert.equal(brokenErr.circuit_breaker_reason, 'permanent_model_4xx');
  assert.equal(brokenErr.degraded_attempts, 2);
  assert.equal(brokenErr.terminal, undefined, 'auto-tripped poison remains manually retryable');

  assert.equal(e2Handled, true);
  assert.equal(successor.state, 'decided', 'same-thread successor unblocked immediately');
  assert.deepEqual(declinedReasons, [], 'retryable circuit break does not emit final declined handoff');
  assert.equal(
    (await auditGet(f.h.store, "SELECT count(*) n FROM audit WHERE action='dispatch.poison_skipped' AND resource_id=?", e1.id)).n,
    1,
  );

  // Manual retry restores e1 with a fresh poison budget (first failure after retry does not immediately re-trip).
  await selective.close();
  const afterRetry = new Dispatcher(f.h.store, async (_store, context) => {
    if (Number(context.event.attempts) === 4) {
      assert.equal(context.degraded, undefined, 'fresh budget after manual retry starts with normal context');
      throw new TaskError('model_http_422', 'failed', 'still failing once');
    }
    assert.equal(context.degraded?.degraded, true, 'second failure after manual retry degrades again');
    return { decision: 'ignore', option_ids: [], reason: '人工重试后恢复' };
  });
  t.after(() => afterRetry.close());

  assert.equal((await f.admin(`/api/repositories/101/dispatch/${e1.id}/retry`, 'POST', {})).status, 201);
  await afterRetry.tick();
  await afterRetry.idle();
  const retry1 = events(f.h).find(r => r.id === e1.id);
  assert.equal(retry1.state, 'pending', 'fresh budget does not immediately re-trip on attempt 4');
  assert.equal(retry1.attempts, 4);

  await forceDueAndRun(f, e1.id, afterRetry);
  const recovered = events(f.h).find(r => r.id === e1.id);
  assert.equal(recovered.state, 'decided');
  assert.equal(recovered.attempts, 5);
});

test('content moderation model_response_invalid trips fast breaker in 3 attempts, while generic output errors trip slow breaker in 5 attempts', async t => {
  const f = await fixture(t);
  await f.dispatcher.close();

  // Case A: content moderation rejection (fast tier, 3 attempts)
  await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue: { ...issue, number: 11 }, sender: alice }, 'mod-e1');
  await queueWebhook(f.h.store, '101', 'issue_comment', { action: 'created', issue: { ...issue, number: 11 }, sender: alice, comment: { id: 9201, body: 'after mod', author_association: 'MEMBER' } }, 'mod-e2');
  const modE1 = events(f.h).find(e => e.event_key.includes('issue.opened:11'));
  const modE2 = events(f.h).find(e => e.id !== modE1.id);

  const modModes = [];
  const modDisp = new Dispatcher(f.h.store, async (_store, context) => {
    if (String(context.event.id) === modE1.id) {
      modModes.push(Boolean(context.degraded?.degraded));
      throw new TaskError('model_response_invalid', 'retry_wait', 'OpenAIException - Output data may contain inappropriate content.');
    }
    return { decision: 'ignore', option_ids: [], reason: 'mod successor ok' };
  });
  t.after(() => modDisp.close());

  for (let i = 0; i < 3; i++) await forceDueAndRun(f, modE1.id, modDisp);
  await drainScheduledPoll(modDisp);
  await modDisp.tick();
  await modDisp.idle();

  assert.deepEqual(modModes, [false, true, true]);
  const modE1Row = events(f.h).find(e => e.id === modE1.id);
  assert.equal(modE1Row.state, 'failed');
  assert.equal(JSON.parse(modE1Row.error).circuit_breaker_reason, 'content_moderation_rejected');
  assert.equal(events(f.h).find(e => e.id === modE2.id).state, 'decided');

  // Slow tier lifecycle: generic non-moderation output error (slow tier, 5 attempts: 2 normal + 3 degraded)
  await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue: { ...issue, number: 12 }, sender: alice }, 'slow-e1');
  const slowE1 = events(f.h).find(e => e.event_key.includes('issue.opened:12'));
  const slowModes = [];
  const slowDisp = new Dispatcher(f.h.store, async (_store, context) => {
    if (String(context.event.id) === slowE1.id) {
      slowModes.push(Boolean(context.degraded?.degraded));
      throw new TaskError('dispatch_decision_invalid', 'failed', 'unexpected schema');
    }
    return { decision: 'ignore', option_ids: [], reason: 'ok' };
  });
  t.after(() => slowDisp.close());

  for (let i = 0; i < 5; i++) {
    await forceDueAndRun(f, slowE1.id, slowDisp);
    const cur = events(f.h).find(e => e.id === slowE1.id);
    assert.equal(cur.state, i < 4 ? 'pending' : 'failed');
  }
  assert.deepEqual(slowModes, [false, false, true, true, true]);
  const slowErr = JSON.parse(events(f.h).find(e => e.id === slowE1.id).error);
  assert.equal(slowErr.circuit_breaker, true);
  assert.equal(slowErr.circuit_breaker_reason, 'persistent_model_output_failure');
  assert.equal(slowErr.degraded_attempts, 3);

  // Case C: agent_context_too_large (even with waiting_configuration) degrades on attempt 2 and recovers
  await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue: { ...issue, number: 13 }, sender: alice }, 'ctx-large-e1');
  const ctxEv = events(f.h).find(e => e.event_key.includes('issue.opened:13'));
  const ctxModes = [];
  const ctxDisp = new Dispatcher(f.h.store, async (_store, context) => {
    ctxModes.push(Boolean(context.degraded?.degraded));
    if (!context.degraded?.degraded) {
      throw new TaskError('agent_context_too_large', 'waiting_configuration', '执行上下文超过 2 MiB 上限');
    }
    return { decision: 'ignore', option_ids: [], reason: '上下文裁剪后恢复' };
  });
  t.after(() => ctxDisp.close());

  await forceDueAndRun(f, ctxEv.id, ctxDisp);
  assert.equal(events(f.h).find(e => e.id === ctxEv.id).state, 'pending');
  await forceDueAndRun(f, ctxEv.id, ctxDisp);
  assert.deepEqual(ctxModes, [false, true]);
  assert.equal(events(f.h).find(e => e.id === ctxEv.id).state, 'decided');

  // Case D: repeated invalid decisions ending in `agent_turn_limit` trip slow breaker in 5 attempts and unblock successor
  await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue: { ...issue, number: 14 }, sender: alice }, 'turn-limit-e1');
  await queueWebhook(f.h.store, '101', 'issue_comment', { action: 'created', issue: { ...issue, number: 14 }, sender: alice, comment: { id: 9301, body: 'after turn limit', author_association: 'MEMBER' } }, 'turn-limit-e2');
  const tlE1 = events(f.h).find(e => e.event_key.includes('issue.opened:14'));
  const tlE2 = events(f.h).find(e => e.event_key.includes('turn-limit-e2'));
  const tlDisp = new Dispatcher(f.h.store, async (_store, context) => {
    if (String(context.event.id) === tlE1.id) {
      throw new TaskError('agent_turn_limit', 'failed', 'repeated invalid decisions');
    }
    return { decision: 'ignore', option_ids: [], reason: 'turn-limit successor ok' };
  });
  t.after(() => tlDisp.close());
  for (let i = 0; i < 5; i++) await forceDueAndRun(f, tlE1.id, tlDisp);
  await drainScheduledPoll(tlDisp);
  await tlDisp.tick();
  await tlDisp.idle();
  const tlRow = events(f.h).find(e => e.id === tlE1.id);
  assert.equal(tlRow.state, 'failed');
  assert.equal(JSON.parse(tlRow.error).circuit_breaker_reason, 'persistent_model_output_failure');
  assert.equal(events(f.h).find(e => e.id === tlE2.id).state, 'decided');

  // Case E: Codex/Claude deterministic 400 rejections trip fast breaker in 3 attempts
  await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue: { ...issue, number: 15 }, sender: alice }, 'codex-400');
  const codexEv = events(f.h).find(e => e.event_key.includes('issue.opened:15'));
  const codexDisp = new Dispatcher(f.h.store, async () => {
    throw new TaskError('codex_turn_failed', 'retry_wait', 'badRequest (HTTP 400): rejected prompt');
  });
  t.after(() => codexDisp.close());
  for (let i = 0; i < 3; i++) await forceDueAndRun(f, codexEv.id, codexDisp);
  assert.equal(events(f.h).find(e => e.id === codexEv.id).state, 'failed');
  assert.equal(JSON.parse(events(f.h).find(e => e.id === codexEv.id).error).circuit_breaker_reason, 'permanent_model_4xx');
});

test('manual /retry after poison circuit break preserves release.observe binding so created task attaches cleanly', async t => {
  const f = await fixture(t);
  await f.dispatcher.close();
  const now = new Date().toISOString();
  const relId = 'rel-poison-observe-1';
  await f.h.store.pg.sql`INSERT INTO project_releases(id,repository_id,version,target_sha,actor_id,stage,revision,data,created_at,updated_at)
    VALUES(${relId},'101','v1.0.0',${'a'.repeat(40)},'admin','running',1,${JSON.stringify({ run_id: 777, run_attempt: 1, run_url: 'https://github.example/runs/777' })},${now},${now})`;
  const relRow = await readRelease(f.h.store, relId, '101');
  await requestObservation(f.h.store, relRow);

  const obsEvent = events(f.h).find(e => e.type === 'release.manual');
  assert.ok(obsEvent);
  const beforeBreak = JSON.parse((await readRelease(f.h.store, relId, '101')).data);
  assert.equal(beforeBreak.observation_event, obsEvent.event_key);

  // Trip the fast breaker on the release.observe dispatch event.
  const failingDisp = new Dispatcher(f.h.store, async () => {
    throw new TaskError('model_http_422', 'failed', 'upstream 422');
  });
  t.after(() => failingDisp.close());
  for (let i = 0; i < 3; i++) await forceDueAndRun(f, obsEvent.id, failingDisp);
  assert.equal(events(f.h).find(e => e.id === obsEvent.id).state, 'failed');

  // Binding remains intact after retryable break (not wiped by a premature declined handoff).
  const afterBreak = JSON.parse((await readRelease(f.h.store, relId, '101')).data);
  assert.equal(afterBreak.observation_event, obsEvent.event_key);
  assert.equal(afterBreak.observation_task, null);

  // Manual retry decides to create the observation task; the real release.observe hook binds observation_task cleanly.
  await failingDisp.close();
  const recoveringDisp = new Dispatcher(f.h.store, async (_store, context) => ({
    decision: 'create',
    option_ids: [context.options[0].id],
    reason: '恢复后执行发布 CI 观察',
    model: 'fixture',
  }));
  t.after(() => recoveringDisp.close());

  assert.equal((await f.admin(`/api/repositories/101/dispatch/${obsEvent.id}/retry`, 'POST', {})).status, 201);
  await recoveringDisp.tick();
  await recoveringDisp.idle();

  const decided = events(f.h).find(e => e.id === obsEvent.id);
  assert.equal(decided.state, 'decided');
  const createdTaskId = JSON.parse(decided.result).created[0];
  assert.ok(createdTaskId);
  const afterRetry = JSON.parse((await readRelease(f.h.store, relId, '101')).data);
  assert.equal(afterRetry.observation_task, createdTaskId);
  assert.equal(afterRetry.observation_event, null);
});

test('transient errors never trip circuit breaker and break consecutive poison streak', async t => {
  const f = await fixture(t);
  await f.dispatcher.close();

  // Pure transient failures never trip even after 6 attempts.
  const transientSeq = [
    new TaskError('model_http_429', 'retry_wait', 'rate limited'),
    new TaskError('model_http_500', 'retry_wait', 'internal error'),
    new TaskError('model_unavailable', 'retry_wait', 'network timeout'),
    new TaskError('execution_interrupted', 'waiting_environment', 'interrupted'),
    new TaskError('environment_not_ready', 'waiting_environment', 'starting'),
    new TaskError('model_http_408', 'retry_wait', 'request timeout'),
  ];
  await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue: { ...issue, number: 21 }, sender: alice }, 'transient-only');
  const transEv = events(f.h).find(e => e.event_key.includes('issue.opened:21'));

  let idx = 0;
  const transDisp = new Dispatcher(f.h.store, async () => {
    throw transientSeq[idx++] ?? transientSeq.at(-1);
  });
  t.after(() => transDisp.close());

  for (let i = 0; i < transientSeq.length; i++) {
    await forceDueAndRun(f, transEv.id, transDisp);
    const row = events(f.h).find(e => e.id === transEv.id);
    assert.equal(row.state, 'pending', `transient step ${i + 1} must stay pending`);
    assert.equal(JSON.parse(row.error).circuit_breaker, undefined);
  }

  // Mixed sequence: 400 -> 400 -> 429 -> 400 must NOT trip on attempt 4 because 429 broke the consecutive streak.
  await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue: { ...issue, number: 22 }, sender: alice }, 'mixed-streak');
  const mixEv = events(f.h).find(e => e.event_key.includes('issue.opened:22'));
  const mixSeq = [
    new TaskError('model_http_400', 'failed', '400 #1'),
    new TaskError('model_http_400', 'failed', '400 #2'),
    new TaskError('model_http_429', 'retry_wait', '429 transient'),
    new TaskError('model_http_400', 'failed', '400 #3 after transient'),
  ];
  let m = 0;
  const mixDisp = new Dispatcher(f.h.store, async () => {
    throw mixSeq[m++] ?? new TaskError('model_http_400', 'failed', 'extra');
  });
  t.after(() => mixDisp.close());

  for (let i = 0; i < mixSeq.length; i++) {
    await forceDueAndRun(f, mixEv.id, mixDisp);
    const row = events(f.h).find(e => e.id === mixEv.id);
    assert.equal(row.state, 'pending', `mixed step ${i + 1} must not trip`);
  }
});

test('dispatchRecovery compact mode bounds prompt size while detail endpoint keeps full paged recovery', async t => {
  const f = await fixture(t);
  await f.dispatcher.close();
  await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue: { ...issue, number: 31 }, sender: alice }, 'recovery-bound');
  const ev = events(f.h)[0];
  const huge = 'Z'.repeat(1900);
  for (let attempt = 1; attempt <= 10; attempt++) {
    await f.h.store.pg.sql`INSERT INTO dispatch_failures(event_id,attempt,created_at,error,next_run_at,report)
      VALUES(${ev.id},${attempt},${new Date(Date.now() + attempt * 1000).toISOString()},${JSON.stringify({ code: 'agent_turn_limit', detail: huge })},${Date.now() + 60_000},${attempt % 3 === 0 ? 1 : 0})`;
  }
  await f.h.store.pg.sql`UPDATE dispatch_events SET attempts=10, error=${JSON.stringify({ code: 'agent_turn_limit', detail: huge })} WHERE id=${ev.id}`;

  const full = (await f.admin(`/api/repositories/101/dispatch/${ev.id}`)).value.recovery;
  assert.equal(full.failures.length, 8);
  assert.deepEqual(full.reports.map(r => r.attempt), [9, 6, 3]);
  assert.ok(Buffer.byteLength(JSON.stringify(full)) > 15_000);

  const compact = await dispatchRecovery(f.h.store, '101', ev.id, undefined, { compact: true });
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) <= 2400);
  assert.equal(compact.failures[0].attempt, 10);
  assert.equal(compact.failures[0].error.code, 'agent_turn_limit');
});

test('POST /api/repositories/:id/dispatch/:eventId/skip enforces auth, validates input, skips pending/dispatching heads, unblocks thread, audits, and is idempotent', async t => {
  const f = await fixture(t);
  await f.dispatcher.close();

  // Create second repo & scoped user to verify authorization boundary.
  await repository(f.admin, f.a.id, '102');
  const password = testPassword();
  await f.admin('/api/users', 'POST', { username: 'scoped-skip', password, repository_ids: ['102'] });
  const otherUser = f.h.client();
  await otherUser('/api/auth/login', 'POST', { username: 'scoped-skip', password });

  let declinedHookCalled = 0;
  registerPostgresDispatchHook('skip-hook', async (_store, action) => {
    if (action.kind === 'declined' && action.reason === 'dispatch_skipped') declinedHookCalled++;
  });

  await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue: { ...issue, number: 41 }, sender: alice }, 'skip-head');
  await queueWebhook(f.h.store, '101', 'issue_comment', { action: 'created', issue: { ...issue, number: 41 }, sender: alice, comment: { id: 9401, body: 'next', author_association: 'MEMBER' } }, 'skip-next');
  const headEv = events(f.h).find(e => e.event_key.includes('issue.opened:41'));
  const nextEv = events(f.h).find(e => e.id !== headEv.id);
  const headOpts = JSON.parse(headEv.options);
  headOpts[0].hook = 'skip-hook';
  await seed(f.h.store, 'UPDATE dispatch_events SET options=?, next_run_at=?, error=? WHERE id=?',
    JSON.stringify(headOpts), Date.now() + 600_000, JSON.stringify({ code: 'model_http_400', detail: 'stuck' }), headEv.id);

  // Auth & validation checks
  assert.equal((await otherUser(`/api/repositories/101/dispatch/${headEv.id}/skip`, 'POST', {})).status, 403);
  assert.equal((await f.admin(`/api/repositories/101/dispatch/${headEv.id}/skip`, 'GET')).status, 405);
  assert.equal((await f.admin('/api/repositories/101/dispatch/%E0%A4%A/skip', 'POST', {})).status, 400);
  assert.equal((await f.admin(`/api/repositories/101/dispatch/${headEv.id}/skip`, 'POST', { unknown: 1 })).status, 400);
  assert.equal((await f.admin(`/api/repositories/101/dispatch/${headEv.id}/skip`, 'POST', { reason: 123 })).status, 400);
  assert.equal((await f.admin(`/api/repositories/101/dispatch/${headEv.id}/skip`, 'POST', { reason: 'a'.repeat(1001) })).status, 400);

  // Healthy freshly-queued pending event (no error/attempts/backoff, age < 10m) is NOT skippable (409).
  assert.equal((await f.admin(`/api/repositories/101/dispatch/${nextEv.id}/skip`, 'POST', { reason: 'should reject healthy pending' })).status, 409);

  // Start dispatcher so skipping headEv wakes and immediately processes nextEv.
  const disp = new Dispatcher(f.h.store, async (_store, context) => {
    assert.equal(String(context.event.id), nextEv.id);
    return { decision: 'ignore', option_ids: [], reason: '队头跳过后立即执行' };
  });
  disp.start();
  t.after(() => disp.close());

  const res = await f.admin(`/api/repositories/101/dispatch/${headEv.id}/skip`, 'POST', { reason: '人工确认跳过此毒丸事件' });
  assert.equal(res.status, 201);
  assert.deepEqual(res.value, { ok: true });

  for (let i = 0; i < 60; i++) {
    if (events(f.h).find(e => e.id === nextEv.id)?.state === 'decided') break;
    await delay(25);
  }
  await disp.idle();

  const skippedRow = events(f.h).find(e => e.id === headEv.id);
  assert.equal(skippedRow.state, 'failed');
  assert.equal(skippedRow.next_run_at, 0);
  assert.equal(skippedRow.lease, null);
  const skippedErr = JSON.parse(skippedRow.error);
  assert.equal(skippedErr.code, 'dispatch_skipped');
  assert.equal(skippedErr.terminal, true);
  assert.equal(skippedErr.skipped, true);
  assert.equal(skippedErr.reason, '人工确认跳过此毒丸事件');
  assert.equal(skippedErr.previous_error_code, 'model_http_400');

  assert.equal(declinedHookCalled, 1);
  assert.equal(events(f.h).find(e => e.id === nextEv.id).state, 'decided');
  assert.equal(
    (await auditGet(f.h.store, "SELECT count(*) n FROM audit WHERE action='dispatch.skip' AND resource_id=?", headEv.id)).n,
    1,
  );

  // Idempotency & terminal boundary: skipping again or retrying a skipped event returns 409; skipping decided event returns 409.
  assert.equal((await f.admin(`/api/repositories/101/dispatch/${headEv.id}/skip`, 'POST', {})).status, 409);
  assert.equal((await f.admin(`/api/repositories/101/dispatch/${headEv.id}/retry`, 'POST', {})).status, 409);
  assert.equal((await f.admin(`/api/repositories/101/dispatch/${nextEv.id}/skip`, 'POST', {})).status, 409);

  // Live-lease `dispatching` event is protected (returns 409 / false); only lease-expired `dispatching` can be skipped.
  await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue: { ...issue, number: 42 }, sender: alice }, 'skip-dispatching');
  const stalled = events(f.h).find(e => e.event_key.includes('issue.opened:42'));
  await disp.close();
  await f.h.store.pg.sql`UPDATE dispatch_events SET state='dispatching', lease='held-lease', lease_owner='inst-1', lease_until=${Date.now() + 300_000} WHERE id=${stalled.id}`;
  assert.equal((await f.admin(`/api/repositories/101/dispatch/${stalled.id}/skip`, 'POST', { reason: 'live lease must not skip' })).status, 409);
  assert.equal(await skipEvent(f.h.store, '101', stalled.id, 'live lease must not skip', 'ops-admin'), false);

  await f.h.store.pg.sql`UPDATE dispatch_events SET lease_until=${Date.now() - 1000} WHERE id=${stalled.id}`;
  assert.equal(await skipEvent(f.h.store, '101', stalled.id, '释放过期卡死租约', 'ops-admin'), true);
  const [stalledAfter] = await f.h.store.pg.sql`SELECT state, lease, lease_owner, lease_until, error FROM dispatch_events WHERE id=${stalled.id}`;
  assert.equal(stalledAfter.state, 'failed');
  assert.equal(stalledAfter.lease, null);
  assert.equal(stalledAfter.lease_owner, null);
  assert.equal(stalledAfter.lease_until, null);
  assert.equal(JSON.parse(stalledAfter.error).previous_state, 'dispatching');

  // An error-free `pending` event stalled beyond DEFAULT_DISPATCH_BACKLOG_AGE_MS (>= 10 min) IS skippable.
  await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue: { ...issue, number: 43 }, sender: alice }, 'skip-aged-pending');
  const aged = events(f.h).find(e => e.event_key.includes('issue.opened:43'));
  await f.h.store.pg.sql`UPDATE dispatch_events SET created_at=${new Date(Date.now() - 15 * 60_000).toISOString()} WHERE id=${aged.id}`;
  assert.equal((await f.admin(`/api/repositories/101/dispatch/${aged.id}/skip`, 'POST', { reason: '滞留超过10分钟手动跳过' })).status, 201);
  assert.equal(events(f.h).find(e => e.id === aged.id).state, 'failed');
  assert.equal(tasks(f.h).length, 0);
});
