import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyRepositoryFixture } from '../../../fixtures/empty-repository-helpers.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
import { setGrant } from '../../../../dist/tasks/grants.js';
import { sha } from '../../../../dist/agent/common.js';
import { deliveryContinuationInfo } from '../../../../dist/review/delivery-state.js';

test('a stage development task prompt and context expose bounded continuation metadata (remaining_items, previous_prs) without raw secrets', async t => {
  const issue = { id: 1, number: 1, state: 'open', title: 'First issue', body: 'Please review this project.' };
  const config = [];
  const contexts = new Map();
  const h = await emptyRepositoryFixture(t, {
    taskKind: 'task.request',
    execute: request => {
      if (request.type === 'workspace_agent_config') config.push(Buffer.from(request.base64, 'base64'));
      if (request.type === 'workspace_context') {
        const chunks = contexts.get(request.path) ?? new Map();
        chunks.set(Number(request.offset || 0), Buffer.from(request.base64, 'base64'));
        contexts.set(request.path, chunks);
      }
    },
  });
  h.setBranch('ready');
  await seed(h.store, "UPDATE policies SET capability_ceiling='develop',development_enabled=1 WHERE repository_id='101'");
  const review = { summary: 'The Issue reserves the work.', findings: [], requires_code_change: true, issue_requests_code: false, clarification_required: true, implementation_goal: '', request_quote: '' };
  const rawContinuation = {
    issue_number: 1,
    trigger: 'partial_pr_opened',
    stage: 2,
    previous_pr: { number: 55, url: 'https://github.invalid/pull/55', state: 'open', delivery_status: 'partial', remaining_items: ['Finish telemetry'], blocked_by: ['#77'] },
    previous_prs: [{ number: 55, url: 'https://github.invalid/pull/55', state: 'open', merged: false, delivery_status: 'partial', declared: true, remaining_items: ['Finish telemetry'], blocked_by: ['#77'], task_id: 'old-55', stage: 1 }],
    remaining_items: ['Finish telemetry', 'Update docs'],
    blocked_by: ['#77'],
    completed_changes: ['Stage 0 shipped'],
    partial_count: 1,
    max_partial_prs: 3,
    dependency_number: 77,
    dependency_url: 'https://github.invalid/pull/77',
    internal_secret: 'do-not-expose-this-value',
  };
  await seed(h.store, 'UPDATE tasks SET input=? WHERE id=?', JSON.stringify({
    generic: true, target: { type: 'issue', number: 1 }, request: 'Continue the remaining Issue work.', review,
    object_hash: sha(JSON.stringify([issue.title, issue.body])), delivery_continuation: rawContinuation,
    manager: { event_id: 'e', reason: 'Continue partial delivery', brief: { goal: 'Finish stage 2', criteria: ['Stage 2 works'] } },
  }), h.taskId);
  await setGrant(h.store, copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', h.taskId), ['pull_request'], 'role:manager', 'Allow PR');
  await h.run();
  assert.ok(config.length, JSON.stringify(copyGet(h.store, 'SELECT content FROM task_logs')));
  const rawConfig = Buffer.concat(config).toString();
  const prompt = JSON.parse(JSON.parse(rawConfig).prompt);
  assert.equal(prompt.delivery_continuation.stage, 2);
  assert.equal(prompt.delivery_continuation.trigger, 'partial_pr_opened');
  assert.deepEqual(prompt.delivery_continuation.remaining_items, ['Finish telemetry', 'Update docs']);
  assert.deepEqual(prompt.delivery_continuation.blocked_by, ['#77']);
  assert.deepEqual(prompt.delivery_continuation.previous_prs.map(pr => pr.number), [55]);
  assert.equal(prompt.delivery_continuation.previous_pr.number, 55);
  assert.deepEqual([prompt.delivery_continuation.partial_count, prompt.delivery_continuation.max_partial_prs], [1, 3]);
  assert.deepEqual([prompt.delivery_continuation.dependency_number, prompt.delivery_continuation.dependency_url], [77, 'https://github.invalid/pull/77']);
  assert.ok(prompt.context_files.includes('../context/continuation.json'));
  const key = [...contexts.keys()].find(path => path.endsWith('continuation.json'));
  assert.ok(key, 'continuation.json context delivery');
  const chunks = contexts.get(key);
  const contextText = Buffer.concat([...chunks.keys()].sort((a, b) => a - b).map(offset => chunks.get(offset))).toString();
  assert.deepEqual(JSON.parse(contextText), prompt.delivery_continuation);
  assert.ok(!rawConfig.includes('do-not-expose-this-value') && !contextText.includes('do-not-expose-this-value'));
  const bounded = deliveryContinuationInfo({ issue_number: 1, remaining_items: ['x'.repeat(1000)], internal_secret: 'hidden' });
  assert.equal(bounded.remaining_items[0].length, 400);
  assert.ok(!('internal_secret' in bounded));
  assert.equal(deliveryContinuationInfo(null), null);
});
