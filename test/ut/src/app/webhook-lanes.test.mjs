import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ciWebhookAffinityKey,
  ciWebhookShard,
  DEFAULT_CI_WEBHOOK_SHARDS,
  DEFAULT_WEBHOOK_CONCURRENCY,
  isLowPriorityWebhookQueue,
  reservedHighPriorityWebhookSlots,
  webhookLane,
  webhookQueueKey,
  webhookQueueLane,
  webhookQueuePriority,
} from '../../../../dist/app/webhook-processor.js';
import { classifyRegisteredWebhookConsumption } from '../../../../dist/app/webhook.js';

test('webhookLane classifies interactive, default, and CI events accurately', () => {
  for (const event of [
    'issues',
    'issue_comment',
    'pull_request',
    'pull_request_review',
    'pull_request_review_comment',
    'pull_request_review_thread',
  ]) {
    assert.equal(webhookLane(event), 'interactive', event);
  }
  for (const event of ['check_run', 'workflow_job', 'workflow_run', 'check_suite']) {
    assert.equal(webhookLane(event), 'ci', event);
  }
  for (const event of ['status', 'push', 'release', 'label', 'repository', 'public', 'star', 'watch', 'fork', 'deployment_status', 'ping', '', undefined, null]) {
    assert.equal(webhookLane(event), 'default', String(event));
  }
});

test('webhookQueueKey and priority order interactive > default (including status) > ci > legacy un-laned keys', () => {
  assert.equal(webhookQueueKey('101', 'acc-1', 'issue_comment'), 'repo:101:interactive');
  assert.equal(webhookQueueKey('101', 'acc-1', 'status'), 'repo:101:default');
  assert.equal(webhookQueueKey('101', 'acc-1', 'push'), 'repo:101:default');
  assert.equal(webhookQueueKey('101', 'acc-1', 'check_run'), 'repo:101:ci');
  assert.equal(webhookQueueKey(null, 'acc-1', 'issues'), 'account:acc-1:interactive');
  assert.equal(webhookQueueKey(null, 'acc-1', 'status'), 'account:acc-1:default');
  assert.equal(webhookQueueKey(null, 'acc-1', 'workflow_run'), 'account:acc-1:ci');
  assert.equal(webhookQueueKey(null, 'acc-1'), 'account:acc-1:default');

  const ordered = [
    'repo:101:interactive',
    'account:acc-1:interactive',
    'repo:101:default',
    'account:acc-1:default',
    'repo:101:ci',
    'repo:101:ci:0',
    'repo:101:ci:7',
    'account:acc-1:ci',
    'account:acc-1:ci:3',
    'repo:101',
    'account:acc-1',
  ];
  assert.deepEqual(
    ordered.map(k => webhookQueuePriority(k)),
    [0, 0, 1, 1, 2, 2, 2, 2, 2, 3, 3],
  );
  assert.deepEqual(
    ordered.map(k => webhookQueueLane(k)),
    ['interactive', 'interactive', 'default', 'default', 'ci', 'ci', 'ci', 'ci', 'ci', 'legacy', 'legacy'],
  );
  assert.equal(isLowPriorityWebhookQueue('repo:101:interactive'), false);
  assert.equal(isLowPriorityWebhookQueue('repo:101:default'), false);
  assert.equal(isLowPriorityWebhookQueue('repo:101:ci'), true);
  assert.equal(isLowPriorityWebhookQueue('repo:101:ci:0'), true);
  assert.equal(isLowPriorityWebhookQueue('repo:101:ci:7'), true);
  assert.equal(isLowPriorityWebhookQueue('account:acc-1:ci:4'), true);
  assert.equal(isLowPriorityWebhookQueue('repo:101'), true);
  assert.equal(isLowPriorityWebhookQueue('account:acc-1'), true);
  assert.equal(webhookQueueLane('repo:101:ci:not-a-number'), 'legacy');
});

test('#549 CI affinity sharding keeps same-commit/same-run events on one shard while distributing distinct commits across 8 shards', () => {
  assert.equal(DEFAULT_CI_WEBHOOK_SHARDS, 8);
  assert.equal(DEFAULT_WEBHOOK_CONCURRENCY, 8);

  // Reserved high-priority slots scale cleanly from 0 -> 1 -> 2.
  assert.deepEqual(
    [0, 1, 2, 3, 4, 8, 16, 32].map(c => reservedHighPriorityWebhookSlots(c)),
    [0, 0, 1, 1, 2, 2, 2, 2],
  );

  // Affinity key priority order: head_sha > run_id > check_suite.id > check_run.id > workflow_job.id
  const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  assert.equal(
    ciWebhookAffinityKey('check_run', { check_run: { id: 10, head_sha: sha.toUpperCase(), check_suite: { id: 20 } } }),
    `sha:${sha}`,
  );
  assert.equal(
    ciWebhookAffinityKey('workflow_job', { workflow_job: { id: 30, run_id: 40, head_sha: sha } }),
    `sha:${sha}`,
  );
  assert.equal(
    ciWebhookAffinityKey('check_suite', { check_suite: { id: 20, head_sha: sha } }),
    `sha:${sha}`,
  );
  assert.equal(
    ciWebhookAffinityKey('workflow_run', { workflow_run: { id: 40, head_sha: sha } }),
    `sha:${sha}`,
  );
  // All 4 CI event types sharing head_sha map to the exact same shard.
  const keys = [
    webhookQueueKey('101', 'acc-1', 'check_run', { check_run: { id: 10, head_sha: sha } }),
    webhookQueueKey('101', 'acc-1', 'workflow_job', { workflow_job: { id: 30, run_id: 40, head_sha: sha } }),
    webhookQueueKey('101', 'acc-1', 'check_suite', { check_suite: { id: 20, head_sha: sha } }),
    webhookQueueKey('101', 'acc-1', 'workflow_run', { workflow_run: { id: 40, head_sha: sha } }),
  ];
  assert.match(keys[0], /^repo:101:ci:[0-7]$/);
  assert.equal(new Set(keys).size, 1, 'same head_sha must route all CI event types to the same shard');

  // Unregistered repo uses account:<id>:ci:<shard> with the same shard index.
  const accountKey = webhookQueueKey(null, 'acc-1', 'workflow_run', { workflow_run: { id: 40, head_sha: sha } });
  assert.equal(accountKey, `account:acc-1:ci:${ciWebhookShard(`sha:${sha}`)}`);

  // Fallback chain when head_sha is absent: workflow_run.id == workflow_job.run_id
  assert.equal(ciWebhookAffinityKey('workflow_run', { workflow_run: { id: 777 } }), 'run:777');
  assert.equal(ciWebhookAffinityKey('workflow_job', { workflow_job: { id: 888, run_id: 777 } }), 'run:777');
  assert.equal(
    webhookQueueKey('101', 'acc-1', 'workflow_run', { workflow_run: { id: 777 } }),
    webhookQueueKey('101', 'acc-1', 'workflow_job', { workflow_job: { id: 888, run_id: 777 } }),
  );

  // Fallback chain: check_suite.id == check_run.check_suite.id
  assert.equal(ciWebhookAffinityKey('check_suite', { check_suite: { id: 555 } }), 'suite:555');
  assert.equal(ciWebhookAffinityKey('check_run', { check_run: { id: 666, check_suite: { id: 555 } } }), 'suite:555');
  assert.equal(
    webhookQueueKey('101', 'acc-1', 'check_suite', { check_suite: { id: 555 } }),
    webhookQueueKey('101', 'acc-1', 'check_run', { check_run: { id: 666, check_suite: { id: 555 } } }),
  );

  // Fallback chain: check_run.id / workflow_job.id
  assert.equal(ciWebhookAffinityKey('check_run', { check_run: { id: 666 } }), 'check_run:666');
  assert.equal(ciWebhookAffinityKey('workflow_job', { workflow_job: { id: 888 } }), 'job:888');
  assert.equal(ciWebhookAffinityKey('check_run', { check_run: { head_sha: 'not-a-sha' } }), null);
  assert.equal(webhookQueueKey('101', 'acc-1', 'check_run', {}), 'repo:101:ci');

  // Non-CI lanes never shard even when payload contains head_sha or run ids.
  assert.equal(ciWebhookAffinityKey('issues', { check_run: { head_sha: sha } }), null);
  assert.equal(ciWebhookAffinityKey('status', { sha, workflow_run: { id: 1, head_sha: sha } }), null);
  assert.equal(webhookQueueKey('101', 'acc-1', 'issues', { check_run: { head_sha: sha } }), 'repo:101:interactive');
  assert.equal(webhookQueueKey('101', 'acc-1', 'status', { sha }), 'repo:101:default');

  // Distinct commit SHAs distribute across all 8 shards.
  const seenShards = new Set();
  for (let i = 0; i < 64; i++) {
    const candidate = i.toString(16).padStart(40, '0');
    const shard = ciWebhookShard(`sha:${candidate}`, 8);
    assert.ok(shard >= 0 && shard < 8);
    seenShards.add(shard);
  }
  assert.equal(seenShards.size, 8, 'hashing 64 distinct SHAs should cover all 8 shards');
});

test('classifyRegisteredWebhookConsumption distinguishes always, when_enabled, and dynamic_only events', () => {
  for (const [event, action, payload] of [
    ['issues', 'opened', {}],
    ['issue_comment', 'created', {}],
    ['pull_request', 'synchronize', {}],
    ['pull_request_review', 'submitted', {}],
    ['push', '', {}],
    ['release', 'published', {}],
    ['workflow_run', 'completed', {}],
    ['workflow_run', '', { workflow_run: { status: 'completed' } }],
    ['check_run', 'completed', {}],
    ['check_run', '', { check_run: { status: 'completed' } }],
    ['status', '', {}],
    ['check_suite', 'completed', {}],
    ['check_suite', '', { check_suite: { status: 'completed' } }],
    ['deployment_status', 'created', {}],
    ['repository', 'privatized', {}],
  ]) {
    assert.equal(classifyRegisteredWebhookConsumption(event, action, payload), 'always', `${event}:${action}`);
  }

  for (const [event, action, payload] of [
    ['workflow_job', 'completed', {}],
    ['workflow_run', 'requested', { workflow_run: { event: 'schedule' } }],
    ['workflow_run', 'in_progress', { workflow_run: { event: 'schedule' } }],
    ['workflow_run', 'requested', { workflow_run: { event: 'workflow_dispatch' } }],
    ['workflow_run', 'in_progress', { workflow_run: { event: 'workflow_dispatch' } }],
  ]) {
    assert.equal(classifyRegisteredWebhookConsumption(event, action, payload), 'when_enabled', `${event}:${action}`);
  }

  for (const [event, action, payload] of [
    ['workflow_run', 'requested', { workflow_run: { event: 'push' } }],
    ['workflow_run', 'in_progress', { workflow_run: { event: 'pull_request' } }],
    ['workflow_run', 'requested', {}],
    ['check_run', 'created', {}],
    ['check_run', 'rerequested', {}],
    ['check_run', 'requested_action', {}],
    ['check_run', '', { check_run: { status: 'queued' } }],
    ['workflow_job', 'queued', {}],
    ['workflow_job', 'in_progress', {}],
    ['workflow_job', 'waiting', {}],
    ['check_suite', 'requested', {}],
    ['check_suite', 'rerequested', {}],
    ['check_suite', '', { check_suite: { status: 'queued' } }],
    ['ping', '', {}],
    ['create', '', {}],
    ['member', 'added', {}],
    ['deployment', 'created', {}],
  ]) {
    assert.equal(classifyRegisteredWebhookConsumption(event, action, payload), 'dynamic_only', `${event}:${action}`);
  }
});
