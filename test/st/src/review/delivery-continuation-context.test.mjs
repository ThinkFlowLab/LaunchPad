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


test('round 2 of a continuation stage task checks out its own stage PR head instead of the base branch', async t => {
  const issue = { id: 1, number: 1, state: 'open', title: 'First issue', body: 'Please review this project.', labels: [{ name: 'bot-develop' }], assignees: [] };
  const config = [];
  const contexts = new Map();
  const head = 'c'.repeat(40), base = 'a'.repeat(40);
  const h = await emptyRepositoryFixture(t, {
    taskKind: 'task.request',
    github: (path, send) => {
      if (path.endsWith('/issues/1')) { send(issue); return true; }
      if (path.endsWith('/git/commits/' + head)) { send({ sha: head, tree: { sha: 'd'.repeat(40) } }); return true; }
      if (path.endsWith('/git/trees/' + 'd'.repeat(40))) { send({ sha: 'd'.repeat(40), tree: [], truncated: false }); return true; }
      if (path.endsWith('/pulls/88')) {
        send({
          number: 88, state: 'open', draft: false, title: 'Stage 2 PR', body: 'Refs #1', user: { id: 999, login: 'fixture-bot', type: 'Bot' },
          head: { sha: head, ref: 'bot/issue-1-stage-2' }, base: { ref: 'main', sha: base }, html_url: 'https://github.invalid/pull/88', updated_at: '2027-01-02T00:00:00Z',
        });
        return true;
      }
      if (/\/pulls\/88\/(files|reviews|comments)$/.test(path) || path.endsWith('/issues/88/comments')) { send([]); return true; }
      return false;
    },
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
  const review = { summary: 'Stage 2 needs a revision.', findings: [], requires_code_change: true, issue_requests_code: true, clarification_required: false, implementation_goal: 'Revise stage 2', request_quote: 'Please revise stage 2.' };
  await seed(h.store, 'UPDATE tasks SET input=?, status=?, phase=?, attempt=? WHERE id=?', JSON.stringify({
    generic: true, target: { type: 'issue', number: 1 }, round: 2, delivery: 'pull_request', request: 'Revise the stage 2 PR.',
    review, object_hash: sha(JSON.stringify([issue.title, issue.body])),
    delivery_continuation: { issue_number: 1, trigger: 'partial_pr_opened', stage: 2, remaining_items: ['Finish stage 2'] },
    manager: { event_id: 'e', reason: 'Continue stage 2 revision', brief: { goal: 'Revise stage 2', criteria: ['Review comment addressed'] } },
  }), 'queued', 'prepare', 2, h.taskId);
  await seed(h.store, "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',88,'pr-88','999','101','bot/issue-1-stage-2',?,?,0)", head, h.taskId);
  await setGrant(h.store, copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', h.taskId), ['pull_request'], 'role:manager', 'Allow PR');
  await h.run();
  assert.ok(config.length, JSON.stringify(copyGet(h.store, 'SELECT content FROM task_logs')));
  const botPrKey = [...contexts.keys()].find(path => path.endsWith('bot_pr.json'));
  assert.ok(botPrKey, 'round 2 stage task must load its own PR facts, not check out the base branch');
  const chunks = contexts.get(botPrKey);
  const botPr = JSON.parse(Buffer.concat([...chunks.keys()].sort((a, b) => a - b).map(offset => chunks.get(offset))).toString());
  assert.equal(botPr.number, 88);
  assert.equal(botPr.head.sha, head);
  const prompt = JSON.parse(JSON.parse(Buffer.concat(config).toString()).prompt);
  assert.ok(prompt.context_files.includes('../context/bot_pr.json'));
});
