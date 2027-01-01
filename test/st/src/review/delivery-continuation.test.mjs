import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { configureDispatch } from '../../../../dist/dispatch/worker.js';
import { applyDecision, continuations, dispatchContext, genericRefusal } from '../../../../dist/dispatch/store.js';
import { afterPartialDeliverySettled, handleClosedIssueContinuation, handleMergedPullRequestContinuation } from '../../../../dist/review/delivery-continuation.js';
import { partialDeliveryBudgetState, partialDeliveryBudgetStates, resolveDeliveryDependency } from '../../../../dist/review/delivery-history.js';
import { defaultTaskBotBranch, resolveTaskBotBranch } from '../../../../dist/github/git-push.js';
import { taskPermissions } from '../../../../dist/tasks/configuration.js';
import { queueWebhook } from '../../../../dist/review/queue.js';
import { readDispatchEvent } from '../../../../dist/dispatch/repo.js';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { dispatchPayloads } from '../../../../dist/storage/dispatch-payloads.js';
import { taskInput } from '../../../../dist/storage/task-payload-blobs.js';

configureDispatch(null);

let tick = 0;
const stamp = () => new Date(Date.UTC(2027, 0, 1, 0, 0, ++tick)).toISOString();

async function fixture(t) {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await admin('/api/repositories/101/policy', 'PATCH', { capability_ceiling: 'develop' });
  return { h, admin, store: h.store };
}

async function seedIssue(store, issue, state = 'open') {
  await store.pg.sql`INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen)
    VALUES('101','issue',${issue},${`Issue ${issue}`},${state},0,now())
    ON CONFLICT(repository_id,object_type,object_number) DO UPDATE SET github_state=excluded.github_state,title=excluded.title,last_seen=excluded.last_seen`;
}

async function seedPartial(store, { issue, taskId, prNumber, remaining = ['Stage 2'], blockedBy = [], basis = 'project_rule', basisDetail = null, continuationInput = null, prState = 'open', merged = 0, status = 'pr_opened', delivery = 'partial', closingKeywordPr = null, closingKeywordOk = 0 }) {
  await seedIssue(store, issue);
  const at = stamp();
  const url = `https://github.invalid/pull/${prNumber}`;
  await store.pg.sql`INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,result,object_number,created_at,updated_at)
    VALUES(${taskId},'101','task.request',${status},'done',${`Develop Issue #${issue}`},
      ${JSON.stringify({ generic: true, target: { type: 'issue', number: issue }, delivery: 'pull_request', ...(continuationInput ? { delivery_continuation: continuationInput } : {}) })},
      ${JSON.stringify({ pr_number: prNumber, pr_url: url, summary: `Stage ${prNumber}` })},${issue},${at},${at})
    ON CONFLICT(id) DO UPDATE SET status=excluded.status,result=excluded.result,updated_at=excluded.updated_at`;
  await store.pg.sql`INSERT INTO task_write_grants(task_id,writes,revision,updated_at) VALUES(${taskId},'["pull_request"]'::jsonb,1,now())
    ON CONFLICT(task_id) DO UPDATE SET writes=excluded.writes,revision=task_write_grants.revision+1`;
  await store.pg.sql`INSERT INTO task_development_basis(task_id,kind,detail,recorded_at)
    VALUES(${taskId},${basis},${JSON.stringify(basisDetail ?? { kind: basis })},${at})
    ON CONFLICT(task_id) DO UPDATE SET kind=excluded.kind,detail=excluded.detail`;
  await store.pg.sql`INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
    VALUES('101',${prNumber},${`pr-${prNumber}`},'999','101',${`bot/issue-${issue}-stage`},${'a'.repeat(40)},${taskId},0)
    ON CONFLICT(repository_id,number) DO UPDATE SET source_task_id=excluded.source_task_id,branch=excluded.branch`;
  await seedPrState(store, prNumber, prState, merged);
  await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,handoff_pr,closing_keyword_pr,closing_keyword_ok,settled_status,pending,final,created_at,updated_at)
    VALUES(${taskId},'101',${issue},'en',
      ${JSON.stringify({ completed: { changes: [`Stage ${prNumber}`], tests: ['npm test'], delivery_status: delivery, remaining_items: delivery === 'complete' ? [] : remaining, blocked_by: blockedBy } })},
      ${prNumber},${closingKeywordPr},${closingKeywordOk},'pr_opened',0,1,${at},${at})
    ON CONFLICT(task_id) DO UPDATE SET milestones=excluded.milestones,handoff_pr=excluded.handoff_pr,closing_keyword_pr=excluded.closing_keyword_pr,closing_keyword_ok=excluded.closing_keyword_ok,pending=0,final=1`;
}

async function seedPrState(store, number, state, merged = 0) {
  await store.pg.sql`INSERT INTO bot_pr_states(repository_id,number,state,draft,head_sha,updated_at,merged)
    VALUES('101',${number},${state},0,${'a'.repeat(40)},'now',${state === 'closed' ? merged : 0})
    ON CONFLICT(repository_id,number) DO UPDATE SET state=excluded.state,merged=excluded.merged,updated_at=excluded.updated_at`;
}

const continuationEvents = (store, issue) => store.pg.sql`SELECT * FROM dispatch_events
  WHERE repository_id='101' AND type='development.continuation' AND object_number=${issue} ORDER BY seq`;

test('partial PR opened emits one deduplicated continuation event; blocked_by waits for merged dependency; closed-unmerged and closed Issue never wake', async t => {
  const { store } = await fixture(t);
  // Plain open partial PR -> one event with full continuation metadata and a development.issue option.
  await seedPartial(store, { issue: 5, taskId: 't5-1', prNumber: 101, remaining: ['Mount stage 2'], blockedBy: [] });
  assert.equal((await afterPartialDeliverySettled(store, 't5-1')).emitted, true);
  assert.equal((await afterPartialDeliverySettled(store, 't5-1')).emitted, false, 'settlement retry must not duplicate');
  const ev5 = await continuationEvents(store, 5);
  assert.equal(ev5.length, 1);
  const facts5 = JSON.parse(ev5[0].facts);
  const eventRow5 = await readDispatchEvent(store, ev5[0].id);
  const payloads5 = dispatchPayloads(store, eventRow5);
  await payloads5.load();
  const options5 = payloads5.options();
  assert.equal(facts5.continuation.trigger, 'partial_pr_opened');
  assert.equal(facts5.continuation.stage, 2);
  assert.deepEqual(facts5.continuation.remaining_items, ['Mount stage 2']);
  assert.deepEqual(facts5.continuation.previous_prs.map(pr => pr.number), [101]);
  assert.deepEqual([facts5.continuation.partial_count, facts5.continuation.max_partial_prs], [1, 3]);
  assert.equal(options5[0].work, 'development.issue');
  assert.equal(options5[0].spec.input.delivery_continuation.stage, 2);
  assert.equal(ev5[0].thread_key, '101:issue:5');

  // Blocked by a still-open same-repo PR #77: no wake yet; a closed-unmerged webhook also does not wake.
  await seedPartial(store, { issue: 6, taskId: 't6-1', prNumber: 102, remaining: ['After dependency'], blockedBy: ['#77'] });
  await seedPrState(store, 77, 'open', 0);
  assert.equal((await afterPartialDeliverySettled(store, 't6-1')).emitted, false);
  assert.equal((await continuationEvents(store, 6)).length, 0);
  assert.equal(await handleMergedPullRequestContinuation(store, '101', { pull_request: { number: 77, state: 'closed', merged: false, html_url: 'https://github.invalid/pull/77' } }), 0);
  assert.equal((await continuationEvents(store, 6)).length, 0);
  // Once #77 merges, the blocked Issue wakes once with dependency metadata.
  await seedPrState(store, 77, 'closed', 1);
  assert.equal(await handleMergedPullRequestContinuation(store, '101', { pull_request: { number: 77, state: 'closed', merged: true, html_url: 'https://github.invalid/pull/77' } }), 1);
  assert.equal(await handleMergedPullRequestContinuation(store, '101', { pull_request: { number: 77, state: 'closed', merged: true, html_url: 'https://github.invalid/pull/77' } }), 0, 'duplicate merged webhook must be deduplicated');
  const ev6 = await continuationEvents(store, 6);
  assert.equal(ev6.length, 1);
  const facts6 = JSON.parse(ev6[0].facts);
  assert.deepEqual([facts6.continuation.trigger, facts6.continuation.dependency_number], ['dependency_merged', 77]);
  assert.deepEqual(facts6.continuation.remaining_items, ['After dependency']);

  // A dependency PR closed without merge never wakes.
  await seedPartial(store, { issue: 7, taskId: 't7-1', prNumber: 103, remaining: ['Needs #88'], blockedBy: ['PR #88'] });
  await seedPrState(store, 88, 'closed', 0);
  assert.equal((await afterPartialDeliverySettled(store, 't7-1')).emitted, false);
  assert.equal(await handleMergedPullRequestContinuation(store, '101', { pull_request: { number: 88, state: 'closed', merged: false } }), 0);
  assert.equal((await continuationEvents(store, 7)).length, 0);

  // A closed Issue never wakes.
  await seedIssue(store, 8, 'closed');
  await seedPartial(store, { issue: 8, taskId: 't8-1', prNumber: 104 });
  await store.pg.sql`UPDATE board_objects SET github_state='closed' WHERE repository_id='101' AND object_type='issue' AND object_number=8`;
  assert.equal((await afterPartialDeliverySettled(store, 't8-1')).emitted, false);
  assert.equal((await continuationEvents(store, 8)).length, 0);

  // A dependency Issue closed as completed wakes the blocked Issue once; closed as not planned never wakes.
  await seedPartial(store, { issue: 10, taskId: 't10-1', prNumber: 106, remaining: ['After Issue 50'], blockedBy: ['#50'] });
  assert.equal((await afterPartialDeliverySettled(store, 't10-1')).emitted, false);
  assert.equal(await handleClosedIssueContinuation(store, '101', { issue: { number: 50, state: 'closed', state_reason: 'not_planned', html_url: 'https://github.invalid/issues/50' } }), 0);
  assert.equal(await handleClosedIssueContinuation(store, '101', { issue: { number: 50, state: 'closed', state_reason: 'completed', html_url: 'https://github.invalid/issues/50' } }), 1);
  assert.equal(await handleClosedIssueContinuation(store, '101', { issue: { number: 50, state: 'closed', state_reason: 'completed', html_url: 'https://github.invalid/issues/50' } }), 0);
  const ev10 = await continuationEvents(store, 10);
  assert.equal(ev10.length, 1);
  assert.deepEqual([JSON.parse(ev10[0].facts).continuation.trigger, JSON.parse(ev10[0].facts).continuation.dependency_number], ['dependency_issue_closed', 50]);
  await seedPartial(store, { issue: 11, taskId: 't11-1', prNumber: 107, blockedBy: ['#51'] });
  assert.equal(await handleClosedIssueContinuation(store, '101', { issue: { number: 51, state: 'closed', state_reason: 'not_planned' } }), 0);
  assert.equal((await continuationEvents(store, 11)).length, 0);

  // Closing an Issue cancels its pending continuation event.
  await seedPartial(store, { issue: 9, taskId: 't9-1', prNumber: 105 });
  assert.equal((await afterPartialDeliverySettled(store, 't9-1')).emitted, true);
  assert.equal((await continuationEvents(store, 9)).length, 1);
  await queueWebhook(store, '101', 'issues', {
    action: 'closed',
    issue: { number: 9, state: 'closed', state_reason: 'completed', title: 'Issue 9', updated_at: stamp(), user: { id: 5, login: 'alice', type: 'User' } },
    sender: { id: 5, login: 'alice', type: 'User' },
  }, 'delivery-close-9');
  const closedEv = (await continuationEvents(store, 9))[0];
  assert.deepEqual([closedEv.state, closedEv.decision], ['decided', 'ignore']);
});

test('merged partial PR wakes its Issue; consecutive partial budget defaults to 3, escalates to needs-human, is configurable, and human basis resets the streak', async t => {
  const { store, admin } = await fixture(t);
  // Default max_partial_prs=3: first two partial PRs emit continuations, the third escalates instead.
  await seedPartial(store, { issue: 20, taskId: 't20-1', prNumber: 201, remaining: ['Stage 2'] });
  assert.equal((await afterPartialDeliverySettled(store, 't20-1')).emitted, true);
  await seedPartial(store, { issue: 20, taskId: 't20-2', prNumber: 202, remaining: ['Stage 3'] });
  assert.equal((await afterPartialDeliverySettled(store, 't20-2')).emitted, true);
  await seedPartial(store, { issue: 20, taskId: 't20-3', prNumber: 203, remaining: ['Stage 4'] });
  const third = await afterPartialDeliverySettled(store, 't20-3');
  assert.deepEqual([third.emitted, third.escalated], [false, true]);
  const ev20 = await continuationEvents(store, 20);
  assert.equal(ev20.length, 2, 'the third partial PR must not create another continuation event');
  const row3 = (await store.pg.sql`SELECT budget_escalated,pending,final,settled_status FROM issue_development_progress WHERE task_id='t20-3'`)[0];
  assert.deepEqual([Number(row3.budget_escalated), Number(row3.pending), Number(row3.final), row3.settled_status], [1, 1, 0, null]);
  const budget20 = await partialDeliveryBudgetState(store, '101', 20);
  assert.deepEqual([budget20.count, budget20.budget, budget20.exceeded], [3, 3, true]);
  // Control plane refuses automatic pull_request creation on this event/Issue with a clear code.
  const eventRow = (await store.pg.sql`SELECT * FROM dispatch_events WHERE id=${ev20[0].id}`)[0];
  const context = await dispatchContext(store, eventRow);
  const refused = await genericRefusal(store, context, null, ['pull_request'], { type: 'issue', number: 20 });
  assert.equal(refused?.code, 'partial_delivery_budget_exceeded');
  const applied = await applyDecision(store, eventRow, {
    decision: 'create', option_ids: ['development'], writes: ['pull_request'], target: { type: 'issue', number: 20 },
    basis: { kind: 'project_rule', passage: 'continuation rule' }, brief: { goal: 'Continue', criteria: ['Done'] }, reason: 'continue despite budget',
  }, null);
  assert.deepEqual(applied.created, []);
  assert.equal((await store.pg.sql`SELECT count(*)::int AS n FROM tasks WHERE id LIKE 't20-%'`)[0].n, 3, 'no new stage task beyond budget');
  const refusedCodes = (await store.pg.sql`SELECT refusals FROM dispatch_events WHERE id=${eventRow.id}`)[0]?.refusals;
  assert.ok(String(refusedCodes).includes('partial_delivery_budget_exceeded'));

  // A human-started development task resets the consecutive partial streak (label basis).
  await seedPartial(store, { issue: 20, taskId: 't20-h', prNumber: 204, remaining: ['Human stage'], basis: 'label' });
  const budgetAfterHuman = await partialDeliveryBudgetState(store, '101', 20);
  assert.deepEqual([budgetAfterHuman.count, budgetAfterHuman.exceeded], [1, false]);
  assert.equal((await afterPartialDeliverySettled(store, 't20-h')).emitted, true);

  // A merged partial PR emits its own deduplicated continuation trigger.
  await seedPartial(store, { issue: 22, taskId: 't22-1', prNumber: 205, remaining: ['Stage 2'] });
  assert.equal((await afterPartialDeliverySettled(store, 't22-1')).emitted, true);
  await seedPrState(store, 205, 'closed', 1);
  assert.equal(await handleMergedPullRequestContinuation(store, '101', { pull_request: { number: 205, state: 'closed', merged: true, html_url: 'https://github.invalid/pull/205' } }), 1);
  assert.equal(await handleMergedPullRequestContinuation(store, '101', { pull_request: { number: 205, state: 'closed', merged: true, html_url: 'https://github.invalid/pull/205' } }), 0);
  const ev22 = await continuationEvents(store, 22);
  assert.deepEqual(ev22.map(row => JSON.parse(row.facts).continuation.trigger), ['partial_pr_opened', 'partial_pr_merged']);
  assert.deepEqual(ev22.map(row => JSON.parse(row.facts).continuation.previous_pr.number), [205, 205]);

  // Project config API: default 3, validated 1..10, configurable; setting 2 escalates the second partial PR.
  const initial = await admin('/api/repositories/101/policy');
  assert.equal(initial.value.policy.max_partial_prs, 3);
  assert.equal((await admin('/api/repositories/101/policy', 'PATCH', { max_partial_prs: 0 })).status, 400);
  const tooMany = await admin('/api/repositories/101/policy', 'PATCH', { max_partial_prs: 11 });
  assert.deepEqual([tooMany.status, tooMany.value.error], [400, 'invalid_management_arguments']);
  assert.equal((await admin('/api/repositories/101/policy', 'PATCH', { max_partial_prs: 2 })).value.policy.max_partial_prs, 2);
  await seedPartial(store, { issue: 21, taskId: 't21-1', prNumber: 211, remaining: ['Stage 2'] });
  assert.equal((await afterPartialDeliverySettled(store, 't21-1')).emitted, true);
  await seedPartial(store, { issue: 21, taskId: 't21-2', prNumber: 212, remaining: ['Stage 3'] });
  const second21 = await afterPartialDeliverySettled(store, 't21-2');
  assert.deepEqual([second21.emitted, second21.escalated], [false, true]);
  assert.equal((await continuationEvents(store, 21)).length, 1);
  assert.equal(Number((await store.pg.sql`SELECT budget_escalated FROM issue_development_progress WHERE task_id='t21-2'`)[0].budget_escalated), 1);
});

test('a continuation event starts a new stage development task with metadata instead of resuming the old partial PR task', async t => {
  const { store } = await fixture(t);
  await seedPartial(store, { issue: 30, taskId: 'old30', prNumber: 301, remaining: ['Finish stage 2', 'Add tests'] });
  await store.pg.sql`INSERT INTO bot_branches(repository_id,branch,task_id) VALUES('101','bot/issue-30','old30') ON CONFLICT DO NOTHING`;
  assert.equal((await afterPartialDeliverySettled(store, 'old30')).emitted, true);
  const event = (await continuationEvents(store, 30))[0];
  assert.deepEqual(await continuations(store, event), [], 'continuation event must not expose the older partial PR task as continue_task');
  const res = await applyDecision(store, event, {
    decision: 'create', option_ids: ['development'], writes: ['pull_request'], target: { type: 'issue', number: 30 },
    basis: { kind: 'project_rule', passage: 'continuation rule' }, brief: { goal: 'Finish remaining Issue items in a new PR', criteria: ['Stage 2 works'] }, reason: 'continue in a new stage task',
  }, null);
  assert.equal(res.created.length, 1);
  const task = (await store.pg.sql`SELECT * FROM tasks WHERE id=${res.created[0]}`)[0];
  const input = taskInput(store, task.input);
  assert.equal(task.kind, 'task.request');
  assert.equal(task.status, 'queued');
  assert.equal(task.object_number, 30);
  assert.equal(input.delivery_continuation.stage, 2);
  assert.equal(input.delivery_continuation.previous_pr.number, 301);
  assert.deepEqual(input.delivery_continuation.remaining_items, ['Finish stage 2', 'Add tests']);
  assert.ok((await taskPermissions(store, task)).writes.includes('pull_request'));
  const basis = (await store.pg.sql`SELECT kind,detail FROM task_development_basis WHERE task_id=${task.id}`)[0];
  assert.equal(basis.kind, 'project_rule');
  const oldTask = (await store.pg.sql`SELECT status FROM tasks WHERE id='old30'`)[0];
  assert.equal(oldTask.status, 'pr_opened', 'old partial PR task remains dormant and untouched');
  assert.equal(defaultTaskBotBranch(task, input, 'main'), 'bot/issue-30-stage-2');
  const branch = await resolveTaskBotBranch(store, task, input, undefined, 'main', 'main');
  assert.equal(branch.ok, true, JSON.stringify(branch));
  assert.equal(branch.branch, 'bot/issue-30-stage-2');
  assert.equal(branch.existingPr, null, 'stage task does not adopt the older partial PR');
});


test('a newer complete closing PR suppresses stale partial and dependency merge wakes, while a complete PR missing Closes still wakes', async t => {
  const { store } = await fixture(t);
  // Issue 8: partial PR #201 blocked by #88, then a newer complete closing PR #202 with Closes #8.
  await seedPartial(store, { issue: 8, taskId: 't8-1', prNumber: 201, remaining: ['Old stage 2'], blockedBy: ['#88'] });
  await seedPartial(store, { issue: 8, taskId: 't8-2', prNumber: 202, delivery: 'complete', closingKeywordPr: 202, closingKeywordOk: 1 });
  assert.equal(await handleMergedPullRequestContinuation(store, '101', { pull_request: { number: 201, merged: true, html_url: 'https://github.invalid/pull/201' } }), 0);
  assert.equal((await continuationEvents(store, 8)).length, 0, 'stale partial merge must not wake');
  assert.equal(await handleMergedPullRequestContinuation(store, '101', { pull_request: { number: 88, merged: true } }), 0);
  assert.equal((await continuationEvents(store, 8)).length, 0, 'dependency merge must not wake after a closing complete PR exists');

  // Issue 9: closed dependency Issue #89 does not wake when a newer complete closing PR exists.
  await seedPartial(store, { issue: 9, taskId: 't9-1', prNumber: 203, blockedBy: ['#89'] });
  await seedPartial(store, { issue: 9, taskId: 't9-2', prNumber: 204, delivery: 'complete', closingKeywordPr: 204, closingKeywordOk: 1 });
  assert.equal(await handleClosedIssueContinuation(store, '101', { issue: { number: 89, state: 'closed', state_reason: 'completed' } }), 0);
  assert.equal((await continuationEvents(store, 9)).length, 0);

  // Issue 10: a complete PR without the closing keyword is not a closing PR, so the dependency wake still fires.
  await seedPartial(store, { issue: 10, taskId: 't10-1', prNumber: 205, blockedBy: ['#90'] });
  await seedPartial(store, { issue: 10, taskId: 't10-2', prNumber: 206, delivery: 'complete', closingKeywordPr: 206, closingKeywordOk: 0 });
  assert.equal(await handleMergedPullRequestContinuation(store, '101', { pull_request: { number: 90, merged: true } }), 1);
  assert.equal((await continuationEvents(store, 10)).length, 1);

  // Board batch projection: one query returns every requested Issue's deliveries and budget (duplicates deduped).
  const states = await partialDeliveryBudgetStates(store, [
    { repositoryId: '101', issueNumber: 8 }, { repositoryId: '101', issueNumber: 10 },
    { repositoryId: '101', issueNumber: 8 }, { repositoryId: '101', issueNumber: 999 },
  ]);
  assert.deepEqual([...states.keys()].sort(), ['101:10', '101:8', '101:999']);
  const state8 = states.get('101:8');
  assert.deepEqual(state8.deliveries.map(pr => pr.number), [201, 202]);
  assert.deepEqual([state8.count, state8.budget, state8.exceeded], [1, 3, false]);
  const state999 = states.get('101:999');
  assert.deepEqual([state999.deliveries.length, state999.count, state999.budget], [0, 0, 3]);
});


// Shared webhook payloads for ordinary same-repo dependencies and Issue closure reasons.
const prClosedPayload = (number, merged = true) => ({
  action: 'closed',
  sender: { id: 5, login: 'alice', type: 'User' },
  pull_request: {
    number, state: 'closed', merged, ...(merged ? { merged_at: '2027-01-02T00:00:00Z' } : {}), draft: false,
    title: `PR ${number}`, user: { id: 5, login: 'alice', type: 'User' },
    head: { sha: 'a'.repeat(40), ref: `feat-${number}` }, base: { ref: 'main' },
    html_url: `https://github.invalid/pull/${number}`, updated_at: stamp(),
  },
});
const issueClosedPayload = (number, stateReason = 'completed') => ({
  action: 'closed',
  sender: { id: 5, login: 'alice', type: 'User' },
  issue: {
    number, state: 'closed', state_reason: stateReason, title: `Issue ${number}`,
    user: { id: 5, login: 'alice', type: 'User' }, updated_at: stamp(),
    html_url: `https://github.invalid/issues/${number}`,
  },
});

test('ordinary same-repo blocked_by PRs resolve in both merge orders and when merged before partial settlement', async t => {
  const { store } = await fixture(t);
  // Order A: partial PR settles while #701/#702 are unknown; both later merge through webhooks.
  await seedPartial(store, { issue: 61, taskId: 't61', prNumber: 610, remaining: ['After #701 and #702'], blockedBy: ['#701', '#702'] });
  assert.equal((await afterPartialDeliverySettled(store, 't61')).emitted, false);
  await queueWebhook(store, '101', 'pull_request', prClosedPayload(701), 'dep-701');
  assert.equal((await continuationEvents(store, 61)).length, 0, 'still waiting for the second ordinary dependency');
  await queueWebhook(store, '101', 'pull_request', prClosedPayload(702), 'dep-702');
  let events = await continuationEvents(store, 61);
  assert.equal(events.length, 1);
  let facts = JSON.parse(events[0].facts);
  assert.deepEqual([facts.continuation.trigger, facts.continuation.dependency_number], ['dependency_merged', 702]);
  await queueWebhook(store, '101', 'pull_request', prClosedPayload(702), 'dep-702-retry');
  assert.equal((await continuationEvents(store, 61)).length, 1, 'duplicate merged dependency is deduplicated');

  // Order B: both ordinary dependencies merge before the partial PR settles.
  await queueWebhook(store, '101', 'pull_request', prClosedPayload(703), 'dep-703-pre');
  await queueWebhook(store, '101', 'pull_request', prClosedPayload(704), 'dep-704-pre');
  await seedPartial(store, { issue: 62, taskId: 't62', prNumber: 620, remaining: ['After pre-merged deps'], blockedBy: ['#703', '#704'] });
  assert.equal((await afterPartialDeliverySettled(store, 't62')).emitted, true);
  events = await continuationEvents(store, 62);
  assert.equal(events.length, 1);
  assert.equal(JSON.parse(events[0].facts).continuation.trigger, 'partial_pr_opened');

  // Order C: reverse merge order (#706 then #705) also wakes exactly once.
  await seedPartial(store, { issue: 63, taskId: 't63', prNumber: 630, remaining: ['After reverse order'], blockedBy: ['#705', '#706'] });
  assert.equal((await afterPartialDeliverySettled(store, 't63')).emitted, false);
  await queueWebhook(store, '101', 'pull_request', prClosedPayload(706), 'dep-706');
  assert.equal((await continuationEvents(store, 63)).length, 0);
  await queueWebhook(store, '101', 'pull_request', prClosedPayload(705), 'dep-705');
  assert.equal((await continuationEvents(store, 63)).length, 1);
});

test('reused label and old maintainer comment bases never reset the consecutive partial-PR budget', async t => {
  const { store } = await fixture(t);
  const labelDetail = { kind: 'label', label: 'bot-develop', labeled_by: 'alice' };
  for (let i = 1; i <= 6; i++) {
    await seedPartial(store, { issue: 64, taskId: `t64-${i}`, prNumber: 640 + i, remaining: [`Stage ${i + 1}`], basis: 'label', basisDetail: labelDetail });
  }
  const state = await partialDeliveryBudgetState(store, '101', 64);
  assert.deepEqual([state.count, state.budget, state.exceeded], [6, 3, true]);
  const batch = (await partialDeliveryBudgetStates(store, [{ repositoryId: '101', issueNumber: 64 }])).get('101:64');
  assert.deepEqual([batch.count, batch.exceeded], [6, true]);

  // Reusing the same maintainer comment across stages does not reset; a genuinely new comment resets once.
  for (let i = 1; i <= 4; i++) {
    await seedPartial(store, { issue: 65, taskId: `t65-${i}`, prNumber: 650 + i, remaining: [`Stage ${i + 1}`], basis: 'maintainer_request', basisDetail: { kind: 'maintainer_request', comment_id: '77' } });
  }
  let commentState = await partialDeliveryBudgetState(store, '101', 65);
  assert.deepEqual([commentState.count, commentState.exceeded], [4, true]);
  await seedPartial(store, { issue: 65, taskId: 't65-5', prNumber: 655, remaining: ['Stage 6'], basis: 'maintainer_request', basisDetail: { kind: 'maintainer_request', comment_id: '78' } });
  commentState = await partialDeliveryBudgetState(store, '101', 65);
  assert.deepEqual([commentState.count, commentState.exceeded], [1, false], 'a new maintainer comment starts a fresh streak');

  // A development.continuation-derived task with a fresh-looking label basis never resets the streak.
  for (let i = 1; i <= 3; i++) {
    await seedPartial(store, { issue: 66, taskId: `t66-${i}`, prNumber: 660 + i, remaining: [`Stage ${i + 1}`], basis: 'project_rule' });
  }
  await seedPartial(store, {
    issue: 66, taskId: 't66-4', prNumber: 664, remaining: ['Stage 5'], basis: 'label',
    basisDetail: { kind: 'label', label: 'fresh', labeled_by: 'bob' },
    continuationInput: { issue_number: 66, stage: 4 },
  });
  const continuationState = await partialDeliveryBudgetState(store, '101', 66);
  assert.deepEqual([continuationState.count, continuationState.exceeded], [4, true]);
  const fourth = await afterPartialDeliverySettled(store, 't66-4');
  assert.deepEqual([fourth.emitted, fourth.escalated], [false, true], 'the fourth partial PR escalates instead of continuing');
});

test('a historical merged complete closing PR does not suppress continuation or escalation after the Issue reopens', async t => {
  const { store, admin } = await fixture(t);
  assert.equal((await admin('/api/repositories/101/policy', 'PATCH', { max_partial_prs: 2 })).status, 200);
  await seedPartial(store, {
    issue: 67, taskId: 't67-old', prNumber: 670, delivery: 'complete', closingKeywordPr: 670, closingKeywordOk: 1,
    prState: 'closed', merged: 1,
  });
  await seedPartial(store, { issue: 67, taskId: 't67-1', prNumber: 671, remaining: ['Stage 2'] });
  const first = await afterPartialDeliverySettled(store, 't67-1');
  assert.equal(first.emitted, true, 'old merged complete PR must not suppress the new partial continuation');
  assert.equal((await continuationEvents(store, 67)).length, 1);
  await seedPartial(store, { issue: 67, taskId: 't67-2', prNumber: 672, remaining: ['Stage 3'] });
  const second = await afterPartialDeliverySettled(store, 't67-2');
  assert.deepEqual([second.emitted, second.escalated], [false, true], 'old merged complete PR must not suppress budget escalation');
});

test('a not_planned closed dependency Issue never satisfies blocked_by on the persisted path', async t => {
  const { store } = await fixture(t);
  await seedPartial(store, { issue: 68, taskId: 't68', prNumber: 680, remaining: ['After #52 and #53'], blockedBy: ['#52', '#53'] });
  await queueWebhook(store, '101', 'issues', issueClosedPayload(52, 'not_planned'), 'issue-52-not-planned');
  await queueWebhook(store, '101', 'pull_request', prClosedPayload(53), 'dep-53');
  assert.equal((await continuationEvents(store, 68)).length, 0);
  assert.equal((await afterPartialDeliverySettled(store, 't68')).emitted, false, 'not_planned Issue must not resolve the dependency');
  await queueWebhook(store, '101', 'issues', issueClosedPayload(52, 'completed'), 'issue-52-completed');
  const events = await continuationEvents(store, 68);
  assert.equal(events.length, 1);
  assert.equal(JSON.parse(events[0].facts).continuation.trigger, 'dependency_issue_closed');
});


test('human budget-reset identity is unique per request and label event and ignores unrelated or bot labels', async t => {
  const { store } = await fixture(t);
  // Same requester's repeated request_id does not reset, a later genuine request id resets, and a continuation-derived
  // task never resets even if its basis carries a fresh-looking requester identity.
  for (let i = 1; i <= 3; i++) {
    await seedPartial(store, { issue: 70, taskId: `t70-${i}`, prNumber: 700 + i, remaining: [`Stage ${i + 1}`], basis: 'project_rule' });
  }
  await seedPartial(store, { issue: 70, taskId: 't70-4', prNumber: 704, remaining: ['Stage 5'], basis: 'requester', basisDetail: { kind: 'requester', principal: 'alice', request_id: 'req-1' } });
  assert.deepEqual([(await partialDeliveryBudgetState(store, '101', 70)).count, (await partialDeliveryBudgetState(store, '101', 70)).exceeded], [1, false]);
  await seedPartial(store, { issue: 70, taskId: 't70-5', prNumber: 705, remaining: ['Stage 6'], basis: 'requester', basisDetail: { kind: 'requester', principal: 'alice', request_id: 'req-1' } });
  assert.equal((await partialDeliveryBudgetState(store, '101', 70)).count, 2, 'reusing the same request identity does not reset');
  await seedPartial(store, { issue: 70, taskId: 't70-6', prNumber: 706, remaining: ['Stage 7'], basis: 'requester', basisDetail: { kind: 'requester', principal: 'alice', request_id: 'req-2' } });
  let state = await partialDeliveryBudgetState(store, '101', 70);
  assert.deepEqual([state.count, state.exceeded], [1, false], 'a same person later genuine request resets the streak');
  await seedPartial(store, { issue: 70, taskId: 't70-7', prNumber: 707, remaining: ['Stage 8'], basis: 'requester', basisDetail: { kind: 'requester', principal: 'alice', request_id: 'req-3' }, continuationInput: { issue_number: 70, stage: 7 } });
  state = await partialDeliveryBudgetState(store, '101', 70);
  assert.equal(state.count, 2, 'continuation-derived requester basis never resets');

  // A matching development-label issue.labeled event by a human resets once using its unique event id; reusing it and
  // unrelated docs labels (or bot label events) never reset.
  const labelEvent = async (id, issue, label, actor = 'alice', actorType = 'User') => {
    const facts = { event: 'issues', action: 'labeled', actor, actor_type: actorType, label,
      trigger: { event: 'issues', action: 'labeled', actor, actor_type: actorType, label } };
    await store.pg.sql`INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,created_at)
      VALUES(${id},'101',${id},'issue.labeled','github','issue',${issue},'label event',${JSON.stringify(facts)},'[]',${`101:issue:${issue}`},'decided',${stamp()})`;
  };
  const linkEvent = async (taskId, eventId) => {
    await store.pg.sql`INSERT INTO task_events(task_id,event_id,relation,created_at) VALUES(${taskId},${eventId},'created',${stamp()})`;
  };
  for (let i = 1; i <= 3; i++) {
    await seedPartial(store, { issue: 71, taskId: `t71-${i}`, prNumber: 710 + i, remaining: [`Stage ${i + 1}`], basis: 'project_rule' });
  }
  await labelEvent('ev-label-human', 71, 'bot-develop');
  const detail = { kind: 'label', label: 'bot-develop', labeled_by: 'alice' };
  await seedPartial(store, { issue: 71, taskId: 't71-4', prNumber: 714, remaining: ['Stage 5'], basis: 'label', basisDetail: detail });
  await linkEvent('t71-4', 'ev-label-human');
  state = await partialDeliveryBudgetState(store, '101', 71);
  assert.deepEqual([state.count, state.exceeded], [1, false], 'human development label event resets the streak');
  await seedPartial(store, { issue: 71, taskId: 't71-5', prNumber: 715, remaining: ['Stage 6'], basis: 'label', basisDetail: detail });
  await linkEvent('t71-5', 'ev-label-human');
  assert.equal((await partialDeliveryBudgetState(store, '101', 71)).count, 2, 'reused label event does not reset again');
  await labelEvent('ev-label-human-2', 71, 'bot-develop');
  await seedPartial(store, { issue: 71, taskId: 't71-6', prNumber: 716, remaining: ['Stage 7'], basis: 'label', basisDetail: detail });
  await linkEvent('t71-6', 'ev-label-human-2');
  assert.equal((await partialDeliveryBudgetState(store, '101', 71)).count, 1, 'a new human labeling event starts a fresh streak');

  for (let i = 1; i <= 3; i++) {
    await seedPartial(store, { issue: 72, taskId: `t72-${i}`, prNumber: 720 + i, remaining: [`Stage ${i + 1}`], basis: 'project_rule' });
  }
  await labelEvent('ev-label-docs', 72, 'docs');
  await seedPartial(store, { issue: 72, taskId: 't72-4', prNumber: 724, remaining: ['Stage 5'], basis: 'label', basisDetail: detail });
  await linkEvent('t72-4', 'ev-label-docs');
  state = await partialDeliveryBudgetState(store, '101', 72);
  assert.deepEqual([state.count, state.exceeded], [4, true], 'an unrelated label event does not reset the streak');

  for (let i = 1; i <= 3; i++) {
    await seedPartial(store, { issue: 73, taskId: `t73-${i}`, prNumber: 730 + i, remaining: [`Stage ${i + 1}`], basis: 'project_rule' });
  }
  await labelEvent('ev-label-bot', 73, 'bot-develop', 'renovate[bot]', 'Bot');
  await seedPartial(store, { issue: 73, taskId: 't73-4', prNumber: 734, remaining: ['Stage 5'], basis: 'label', basisDetail: detail });
  await linkEvent('t73-4', 'ev-label-bot');
  state = await partialDeliveryBudgetState(store, '101', 73);
  assert.deepEqual([state.count, state.exceeded], [4, true], 'a bot labeling event does not reset the streak');
});

test('reopened dependency Issue stops satisfying blocked_by and a later completed close satisfies again', async t => {
  const { store } = await fixture(t);
  await queueWebhook(store, '101', 'issues', issueClosedPayload(54, 'completed'), 'issue-54-closed-1');
  assert.equal((await resolveDeliveryDependency(store, '101', 54)).resolved, true);
  const reopened = { ...issueClosedPayload(54, 'completed'), action: 'reopened',
    issue: { ...issueClosedPayload(54, 'completed').issue, state: 'open', state_reason: null } };
  await queueWebhook(store, '101', 'issues', reopened, 'issue-54-reopened');
  const afterReopen = await resolveDeliveryDependency(store, '101', 54);
  assert.deepEqual([afterReopen.resolved, afterReopen.state], [false, 'open']);
  await seedPartial(store, { issue: 74, taskId: 't74', prNumber: 740, remaining: ['After #54'], blockedBy: ['#54'] });
  assert.equal((await afterPartialDeliverySettled(store, 't74')).emitted, false, 'reopened dependency must not wake blocked work');
  await queueWebhook(store, '101', 'issues', issueClosedPayload(54, 'completed'), 'issue-54-closed-2');
  assert.equal((await resolveDeliveryDependency(store, '101', 54)).resolved, true);
  assert.equal((await continuationEvents(store, 74)).length, 1, 'later completed close wakes the blocked Issue');

  // A stale completed observation is reconciled against a newer open board projection.
  await queueWebhook(store, '101', 'issues', issueClosedPayload(55, 'completed'), 'issue-55-closed');
  await store.pg.sql`UPDATE issue_observations SET observed_at=now()-interval '1 minute' WHERE repository_id='101' AND number=55`;
  await store.pg.sql`INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,state_at,last_seen)
    VALUES('101','issue',55,'Issue 55','open',0,now(),now())
    ON CONFLICT(repository_id,object_type,object_number) DO UPDATE SET github_state='open',state_at=now(),last_seen=now()`;
  assert.deepEqual(await resolveDeliveryDependency(store, '101', 55).then(r => [r.resolved, r.state]), [false, 'open']);
});

test('pre-existing dependency projections and historical payloads resolve without new observations', async t => {
  const { store, h } = await fixture(t);
  // Pre-deploy merged ordinary PR only in the old pr_lifecycle_metrics projection resolves.
  await store.pg.sql`INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,title,state,is_draft,is_bot_pr,author_login,base_ref,head_ref,
      mergeable_state,created_at,updated_at,merged_at) VALUES('101',1767,'Old PR','merged',0,0,'alice','main','feature','clean',now(),now(),now())`;
  await seedPartial(store, { issue: 75, taskId: 't75', prNumber: 750, remaining: ['After #1767'], blockedBy: ['#1767'] });
  assert.equal((await afterPartialDeliverySettled(store, 't75')).emitted, true);

  // Pre-deploy completed-closed Issue in persisted webhook payload resolves; not_planned/bare closed stay unresolved.
  await store.pg.sql`INSERT INTO deliveries(id,repository_id,delivery_id,event,route,status,duplicate,received_at,http_status,request_headers,payload,body_complete,response)
    VALUES('del-58','101','del-58','issues','github','accepted',0,now(),200,'{}',
      ${Buffer.from(JSON.stringify({ action: 'closed', issue: { number: 58, state: 'closed', state_reason: 'completed', html_url: 'https://github.invalid/issues/58' } }))},1,'{}')`;
  await store.pg.sql`INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen)
    VALUES('101','issue',58,'Issue 58','closed',0,now()) ON CONFLICT(repository_id,object_type,object_number) DO UPDATE SET github_state='closed'`;
  await seedPartial(store, { issue: 76, taskId: 't76', prNumber: 760, remaining: ['After #58'], blockedBy: ['#58'] });
  assert.equal((await afterPartialDeliverySettled(store, 't76')).emitted, true);

  await store.pg.sql`INSERT INTO deliveries(id,repository_id,delivery_id,event,route,status,duplicate,received_at,http_status,request_headers,payload,body_complete,response)
    VALUES('del-59','101','del-59','issues','github','accepted',0,now(),200,'{}',
      ${Buffer.from(JSON.stringify({ action: 'closed', issue: { number: 59, state: 'closed', state_reason: 'not_planned' } }))},1,'{}')`;
  await store.pg.sql`INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen)
    VALUES('101','issue',59,'Issue 59','closed',0,now()) ON CONFLICT(repository_id,object_type,object_number) DO UPDATE SET github_state='closed'`;
  const notPlanned = await resolveDeliveryDependency(store, '101', 59);
  assert.deepEqual([notPlanned.resolved, notPlanned.state], [false, 'issue_closed_incomplete']);
  await store.pg.sql`INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen)
    VALUES('101','issue',57,'Issue 57','closed',0,now()) ON CONFLICT(repository_id,object_type,object_number) DO UPDATE SET github_state='closed'`;
  const bareClosed = await resolveDeliveryDependency(store, '101', 57);
  assert.deepEqual([bareClosed.resolved, bareClosed.state], [false, 'issue_closed_incomplete']);

  // Controlled GitHub read fallback (minimal read-only permissions) resolves a completed Issue absent from local projections.
  const requests = [];
  const api = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    let body = null;
    if (req.url === '/repositories/101') body = { id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' };
    else if (req.url === '/repos/fixture/project-101/issues/60') body = { number: 60, state: 'closed', state_reason: 'completed', html_url: 'https://github.invalid/issues/60' };
    else if (req.url === '/repos/fixture/project-101/issues/61') body = { number: 61, state: 'closed', state_reason: 'not_planned' };
    else if (req.url === '/repos/fixture/project-101/pulls/1768') body = { number: 1768, state: 'closed', merged: true, merged_at: '2027-01-02T00:00:00Z', html_url: 'https://github.invalid/pull/1768' };
    else if (req.url === '/repos/fixture/project-101/pulls/1769') body = { number: 1769, state: 'closed', merged: false, html_url: 'https://github.invalid/pull/1769' };
    if (!body) { res.statusCode = 404; res.end(JSON.stringify({ message: 'Not Found' })); return; }
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body));
  });
  api.listen(0, '127.0.0.1'); await once(api, 'listening');
  t.after(() => api.close());
  const githubUrl = `http://127.0.0.1:${api.address().port}`;
  await store.pg.sql`INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen)
    VALUES('101','issue',60,'Issue 60','closed',0,now()) ON CONFLICT(repository_id,object_type,object_number) DO UPDATE SET github_state='closed'`;
  const read = await resolveDeliveryDependency(store, '101', 60, new Map(), { githubUrl });
  assert.deepEqual([read.resolved, read.state], [true, 'issue_closed']);
  assert.ok(requests.includes('GET /repositories/101') && requests.includes('GET /repos/fixture/project-101/issues/60'));
  assert.ok(requests.every(line => !line.includes('/issues/60/comments') && !line.includes('PATCH') && !line.includes('POST')));
  const notPlannedRead = await resolveDeliveryDependency(store, '101', 61, new Map(), { githubUrl });
  assert.deepEqual([notPlannedRead.resolved, notPlannedRead.state], [false, 'issue_closed_incomplete']);

  // A closed board PR row does not prove closed_unmerged (merged PRs are also GitHub state=closed): without a merged
  // projection it stays unknown locally and resolves via controlled GitHub read fallback when available.
  await store.pg.sql`INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen)
    VALUES('101','pr',1768,'Merged old PR','closed',0,now()),('101','pr',1769,'Closed old PR','closed',0,now())
    ON CONFLICT(repository_id,object_type,object_number) DO UPDATE SET github_state='closed',last_seen=now()`;
  const localClosedBoard = await resolveDeliveryDependency(store, '101', 1768);
  assert.deepEqual([localClosedBoard.resolved, localClosedBoard.state], [false, 'unknown'], 'board closed PR alone is not closed_unmerged');
  const githubMerged = await resolveDeliveryDependency(store, '101', 1768, new Map(), { githubUrl });
  assert.deepEqual([githubMerged.resolved, githubMerged.state], [true, 'merged']);
  const githubClosed = await resolveDeliveryDependency(store, '101', 1769, new Map(), { githubUrl });
  assert.deepEqual([githubClosed.resolved, githubClosed.state], [false, 'closed_unmerged']);
});

test('an older open observation is reconciled against newer closed board/lifecycle state and GitHub fallback', async t => {
  const { store } = await fixture(t);
  // Observation state=open from an older payload; a newer board projection says closed. Without GitHub fallback this is
  // closed with unknown reason (not open), and a controlled GitHub read supplies the completed close reason.
  await store.pg.sql`INSERT INTO issue_observations(repository_id,number,state,state_reason,observed_at)
    VALUES('101',62,'open',NULL,'2027-01-01T00:00:00Z')`;
  await store.pg.sql`INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,state_at,last_seen)
    VALUES('101','issue',62,'Issue 62','closed',0,'2027-01-02T00:00:00Z','2027-01-02T00:00:00Z')
    ON CONFLICT(repository_id,object_type,object_number) DO UPDATE SET github_state='closed',state_at=excluded.state_at,last_seen=excluded.last_seen`;
  const withoutGitHub = await resolveDeliveryDependency(store, '101', 62);
  assert.deepEqual([withoutGitHub.resolved, withoutGitHub.state], [false, 'issue_closed_incomplete'], 'newer closed board overrides older open observation');
  assert.equal((await resolveDeliveryDependency(store, '101', 62, new Map(), { github: {
    path: (suffix = '') => `/repo${suffix}`,
    request: async (_method, path) => path === '/repo/issues/62'
      ? { number: 62, state: 'closed', state_reason: 'completed', html_url: 'https://github.invalid/issues/62' }
      : null,
  } })).resolved, true, 'GitHub read fallback is consulted even when an existing observation is open');

  // Conversely an observation newer than an old closed board row remains open and does not treat the old board row as current.
  await store.pg.sql`INSERT INTO issue_observations(repository_id,number,state,state_reason,observed_at)
    VALUES('101',63,'open',NULL,'2027-01-03T00:00:00Z')
    ON CONFLICT(repository_id,number) DO UPDATE SET state='open',state_reason=NULL,observed_at=excluded.observed_at`;
  await store.pg.sql`INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,state_at,last_seen)
    VALUES('101','issue',63,'Issue 63','closed',0,'2027-01-02T00:00:00Z','2027-01-02T00:00:00Z')`;
  let githubCalls = 0;
  const newerOpen = await resolveDeliveryDependency(store, '101', 63, new Map(), { github: {
    path: (suffix = '') => `/repo${suffix}`,
    request: async () => { githubCalls++; return { number: 63, state: 'open' }; },
  } });
  assert.deepEqual([newerOpen.resolved, newerOpen.state], [false, 'open']);
  assert.equal(githubCalls, 1, 'open observation still consults controlled GitHub read when configured to confirm current state');
});
