import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isLowPriorityWebhookQueue,
  webhookLane,
  webhookQueueKey,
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
    'account:acc-1:ci',
    'repo:101',
    'account:acc-1',
  ];
  assert.deepEqual(
    ordered.map(k => webhookQueuePriority(k)),
    [0, 0, 1, 1, 2, 2, 3, 3],
  );
  assert.equal(isLowPriorityWebhookQueue('repo:101:interactive'), false);
  assert.equal(isLowPriorityWebhookQueue('repo:101:default'), false);
  assert.equal(isLowPriorityWebhookQueue('repo:101:ci'), true);
  assert.equal(isLowPriorityWebhookQueue('repo:101'), true);
  assert.equal(isLowPriorityWebhookQueue('account:acc-1'), true);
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
