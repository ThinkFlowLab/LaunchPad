import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractDispatchEventFallbackSignal,
  extractWebhookSubscriptionFacts,
  subscriptionMatchesFallback,
} from '../../../../dist/tasks/event-subscriptions.js';

test('subscriptionMatchesFallback excludes pure timers and unrelated webhook event types', () => {
  const agentTimer = { events: [], hints: { scheduled: true, agent_timer: true } };
  const humanWakeup = { events: [], hints: { scheduled: true, previous_status: 'paused' } };
  const emptyEvents = { events: [], hints: {} };

  for (const timer of [agentTimer, humanWakeup, emptyEvents]) {
    for (const event of ['pull_request', 'workflow_run', 'workflow_job', 'check_run', 'check_suite', 'issues', 'issue_comment']) {
      assert.equal(
        subscriptionMatchesFallback(timer, { event, action: 'completed', object_numbers: [] }),
        false,
        `timer must never match ${event}`,
      );
    }
  }

  const pr7817Sub = {
    events: ['pull_request'],
    hints: { object_number: 7817, action: 'closed' },
  };
  for (const unrelated of [
    { event: 'check_run', action: 'completed', object_numbers: [7817] },
    { event: 'workflow_job', action: 'completed', object_numbers: [7817] },
    { event: 'workflow_run', action: 'completed', object_numbers: [7817] },
    { event: 'issues', action: 'opened', object_numbers: [7817] },
    { event: 'issue_comment', action: 'created', object_numbers: [7817] },
    { event: 'push', action: null, object_numbers: [] },
    { event: 'status', action: null, object_numbers: [] },
  ]) {
    assert.equal(
      subscriptionMatchesFallback(pr7817Sub, unrelated),
      false,
      `pull_request subscription must not fallback on ${unrelated.event}`,
    );
  }
});

test('subscriptionMatchesFallback enforces explicit hints.object_number while preserving near-match fallback', () => {
  const pr7817Sub = {
    events: ['pull_request'],
    hints: { object_number: 7817, action: 'merged' },
  };

  // Explicit mismatch on another PR is rejected.
  assert.equal(
    subscriptionMatchesFallback(pr7817Sub, { event: 'pull_request', action: 'closed', object_numbers: [7818] }),
    false,
  );
  // Same PR with near-match action (e.g. hint said "merged", GitHub sends "closed") stays eligible for Manager fallback.
  assert.equal(
    subscriptionMatchesFallback(pr7817Sub, { event: 'pull_request', action: 'closed', object_numbers: [7817] }),
    true,
  );
  assert.equal(
    subscriptionMatchesFallback(pr7817Sub, { event: 'pull_request', action: 'edited', object_numbers: [7817] }),
    true,
  );
  // Event normalization alias (`pr` -> `pull_request`, `issue` -> `issues`).
  assert.equal(
    subscriptionMatchesFallback(pr7817Sub, { event: 'pr', action: 'closed', object_numbers: [7817] }),
    true,
  );

  // CI event with hints.object_number still allows empty object_numbers (e.g. fork PR / dispatch run),
  // but rejects runs explicitly attached only to other PRs.
  const ci7817Sub = {
    events: ['workflow_run'],
    hints: { object_number: 7817, workflow: 'imprecise-ci-name' },
  };
  assert.equal(
    subscriptionMatchesFallback(ci7817Sub, { event: 'workflow_run', action: 'completed', object_numbers: [] }),
    true,
  );
  assert.equal(
    subscriptionMatchesFallback(ci7817Sub, { event: 'workflow_run', action: 'completed', object_numbers: [7818] }),
    false,
  );
  assert.equal(
    subscriptionMatchesFallback(ci7817Sub, { event: 'workflow_run', action: 'completed', object_numbers: [7818, 7817] }),
    true,
  );

  // Wildcard event subscription still enforces completionDefaultEvents and explicit hints.object_number.
  const wildcardSub = { events: ['*'], hints: { object_number: 7817 } };
  assert.equal(
    subscriptionMatchesFallback(wildcardSub, { event: 'pull_request', action: 'closed', object_numbers: [7818] }),
    false,
  );
  assert.equal(
    subscriptionMatchesFallback(wildcardSub, { event: 'check_run', action: 'created', object_numbers: [7817] }),
    false,
  );
  assert.equal(
    subscriptionMatchesFallback(wildcardSub, { event: 'check_run', action: 'completed', object_numbers: [7817] }),
    true,
  );
});

test('subscriptionMatchesFallback applies completionDefaultEvents non-terminal filter per subscription', () => {
  const defaultCiSub = { events: ['workflow_run'], hints: { workflow: 'ci.yml' } };
  const explicitInProgressSub = { events: ['workflow_run'], hints: { action: 'in_progress' } };
  const wildcardActionSub = { events: ['workflow_run'], hints: { action: '*' } };

  assert.equal(
    subscriptionMatchesFallback(defaultCiSub, { event: 'workflow_run', action: 'in_progress', object_numbers: [] }),
    false,
  );
  assert.equal(
    subscriptionMatchesFallback(defaultCiSub, { event: 'workflow_run', action: 'completed', object_numbers: [] }),
    true,
  );
  assert.equal(
    subscriptionMatchesFallback(explicitInProgressSub, { event: 'workflow_run', action: 'in_progress', object_numbers: [] }),
    true,
  );
  assert.equal(
    subscriptionMatchesFallback(explicitInProgressSub, { event: 'workflow_run', action: 'requested', object_numbers: [] }),
    false,
  );
  assert.equal(
    subscriptionMatchesFallback(wildcardActionSub, { event: 'workflow_run', action: 'requested', object_numbers: [] }),
    true,
  );
});

test('extractWebhookSubscriptionFacts and extractDispatchEventFallbackSignal capture PR numbers across webhook shapes', () => {
  const checkRunFacts = extractWebhookSubscriptionFacts('check_run', {
    action: 'completed',
    check_run: {
      id: 42,
      name: 'unit',
      conclusion: 'success',
      pull_requests: [{ number: 7818 }],
    },
  });
  assert.deepEqual(checkRunFacts.object_numbers, [7818]);

  const jobFacts = extractWebhookSubscriptionFacts(
    'workflow_job',
    {
      action: 'completed',
      workflow_job: { id: 99, run_id: 500, name: 'build', conclusion: 'success' },
    },
    { workflow_path: '.github/workflows/ci.yml', workflow_name: 'CI', display_title: null, trigger_event: 'pull_request', pr_number: 7817, source: 'workflow_run_metadata' },
  );
  assert.deepEqual(jobFacts.object_numbers, [7817]);

  assert.deepEqual(
    extractDispatchEventFallbackSignal({
      facts: JSON.stringify({ webhook_event: 'pull_request', action: 'closed', object_numbers: [7817] }),
      object_number: 7817,
    }),
    { event: 'pull_request', action: 'closed', object_numbers: [7817] },
  );
  assert.deepEqual(
    extractDispatchEventFallbackSignal({
      facts: { webhook_event: 'pull_request', action: 'edited', pull_request: { number: 7818 } },
      object_number: null,
    }),
    { event: 'pull_request', action: 'edited', object_numbers: [7818] },
  );
  assert.equal(extractDispatchEventFallbackSignal({ facts: '{}' }), null);
});
