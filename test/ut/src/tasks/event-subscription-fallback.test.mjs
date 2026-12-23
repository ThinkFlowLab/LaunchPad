import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSubscriptionFallbackBatchItem,
  createSubscriptionFallbackFacts,
  extractDispatchEventFallbackSignal,
  extractDispatchEventFallbackSignals,
  extractWebhookSubscriptionFacts,
  factsToFallbackSignal,
  formatSubscriptionFallbackSummary,
  isExactKeySubscription,
  mergeSubscriptionFallbackBatch,
  subscriptionDirectlyMatches,
  subscriptionHasFallbackBudget,
  subscriptionMatchesFallback,
} from '../../../../dist/tasks/event-subscriptions.js';

test('subscriptionDirectlyMatches accepts exact run_id hits even when webhook pull_requests[] is empty, while still enforcing other hints (#300)', () => {
  const sha = 'a'.repeat(40);
  const sub = {
    events: ['workflow_run'],
    hints: {
      run_id: 7001,
      object_number: 42,
      workflow: 'ci.yml',
      head_sha: sha.slice(0, 12),
      branch: 'main',
    },
  };

  // Fork / dispatched workflow_run with empty pull_requests[] must still match when run_id matches exactly.
  const emptyPrFacts = extractWebhookSubscriptionFacts('workflow_run', {
    action: 'completed',
    workflow_run: {
      id: 7001,
      name: 'CI',
      path: '.github/workflows/ci.yml',
      status: 'completed',
      conclusion: 'success',
      head_sha: sha,
      head_branch: 'main',
      pull_requests: [],
    },
  });
  assert.deepEqual(emptyPrFacts.object_numbers, []);
  assert.equal(subscriptionDirectlyMatches(sub, emptyPrFacts), true);

  // Explicit conflicting PR number is still rejected even when run_id matches.
  const conflictPrFacts = extractWebhookSubscriptionFacts('workflow_run', {
    action: 'completed',
    workflow_run: {
      id: 7001,
      name: 'CI',
      path: '.github/workflows/ci.yml',
      status: 'completed',
      conclusion: 'success',
      head_sha: sha,
      head_branch: 'main',
      pull_requests: [{ number: 99 }],
    },
  });
  assert.equal(subscriptionDirectlyMatches(sub, conflictPrFacts), false);

  // Other hints (workflow / head_sha / branch / action) remain strictly enforced.
  const wrongWorkflowFacts = extractWebhookSubscriptionFacts('workflow_run', {
    action: 'completed',
    workflow_run: {
      id: 7001,
      name: 'Other',
      path: '.github/workflows/other.yml',
      status: 'completed',
      conclusion: 'success',
      head_sha: sha,
      head_branch: 'main',
      pull_requests: [],
    },
  });
  assert.equal(subscriptionDirectlyMatches(sub, wrongWorkflowFacts), false);

  // workflow_job and check_run with matching run_id + empty pull_requests[] also match directly.
  const jobSub = { events: ['workflow_job'], hints: { run_id: 7001, job_name: 'unit-*', object_number: 42 } };
  const jobFacts = extractWebhookSubscriptionFacts('workflow_job', {
    action: 'completed',
    workflow_job: { id: 8001, run_id: 7001, name: 'unit-arm64', status: 'completed', conclusion: 'success' },
  });
  assert.equal(subscriptionDirectlyMatches(jobSub, jobFacts), true);

  const checkSub = { events: ['check_run'], hints: { run_id: 9001, object_number: 42 } };
  const checkFacts = extractWebhookSubscriptionFacts('check_run', {
    action: 'completed',
    check_run: { id: 9001, name: 'lint', status: 'completed', conclusion: 'success', pull_requests: [] },
  });
  assert.equal(subscriptionDirectlyMatches(checkSub, checkFacts), true);

  // Without run_id, hints.object_number still requires non-empty matching object_numbers for direct match.
  const fuzzySub = { events: ['workflow_run'], hints: { workflow: 'ci.yml', object_number: 42 } };
  assert.equal(subscriptionDirectlyMatches(fuzzySub, emptyPrFacts), false);

  // pull_request + object_number + action:'merged' matches pull_request.closed with merged=true deterministically.
  const mergedSub = { events: ['pull_request'], hints: { object_number: 7817, action: 'merged' } };
  const mergedFacts = extractWebhookSubscriptionFacts('pull_request', {
    action: 'closed',
    pull_request: { number: 7817, state: 'closed', merged: true, title: 'PR #7817' },
  });
  const unmergedClosedFacts = extractWebhookSubscriptionFacts('pull_request', {
    action: 'closed',
    pull_request: { number: 7817, state: 'closed', merged: false, title: 'PR #7817' },
  });
  assert.equal(subscriptionDirectlyMatches(mergedSub, mergedFacts), true);
  assert.equal(subscriptionDirectlyMatches(mergedSub, unmergedClosedFacts), false);
});

test('isExactKeySubscription and subscriptionMatchesFallback eliminate Manager fallback for exact-key subscriptions (#300)', () => {
  const exactSubs = [
    { events: ['workflow_run'], hints: { run_id: 7001 } },
    { events: ['workflow_run'], hints: { run_id: 7001, workflow: 'gaia.yml', object_number: 42 } },
    { events: ['workflow_job'], hints: { run_id: 7001, job_name: 'bench' } },
    { events: ['check_run'], hints: { run_id: 8001 } },
    { events: ['*'], hints: { run_id: 7001 } },
    { events: ['pull_request'], hints: { object_number: 7817, action: 'closed' } },
    { events: ['pull_request'], hints: { object_number: 7817, action: 'merged' } },
    { events: ['issues'], hints: { object_number: 300, action: 'closed' } },
  ];

  for (const sub of exactSubs) {
    assert.equal(isExactKeySubscription(sub), true, `expected exact-key: ${JSON.stringify(sub)}`);
    assert.equal(
      subscriptionMatchesFallback(sub, { event: 'workflow_run', action: 'completed', object_numbers: [], run_id: 7002 }),
      false,
    );
    assert.equal(
      subscriptionMatchesFallback(sub, { event: 'pull_request', action: 'closed', object_numbers: [7817], merged: true }),
      false,
    );
    assert.equal(
      subscriptionMatchesFallback(sub, { event: 'issues', action: 'closed', object_numbers: [300] }),
      false,
    );
  }

  const fuzzySubs = [
    { events: ['workflow_run'], hints: { workflow: 'gaia.yml', object_number: 42 } },
    { events: ['pull_request'], hints: { object_number: 7817, action: '*' } },
    { events: ['pull_request'], hints: { object_number: 7817 } },
    { events: ['pull_request'], hints: { action: 'closed' } },
    { events: ['issues'], hints: { object_number: 300, action: '*' } },
    { events: ['issue_comment'], hints: { object_number: 42, action: 'created' } },
    { events: ['*'], hints: { object_number: 42 } },
  ];
  for (const sub of fuzzySubs) {
    assert.equal(isExactKeySubscription(sub), false, `expected fuzzy: ${JSON.stringify(sub)}`);
  }
});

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

  const pr7817FuzzySub = {
    events: ['pull_request'],
    hints: { object_number: 7817, action: '*' },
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
      subscriptionMatchesFallback(pr7817FuzzySub, unrelated),
      false,
      `pull_request subscription must not fallback on ${unrelated.event}`,
    );
  }
});

test('subscriptionMatchesFallback strictly rejects mismatches across all explicit hints fields (#300)', () => {
  const baseTs = Date.parse('2026-12-23T00:00:00.000Z');
  const shaA = 'abcdef1234567890abcdef1234567890abcdef12';
  const shaB = '9999999999999999999999999999999999999999';

  const fullWorkflowSub = {
    events: ['workflow_run'],
    hints: {
      workflow: 'gaia.yml',
      head_sha: 'abcdef123456',
      branch: 'main',
      trigger_event: 'workflow_dispatch',
      created_after: baseTs,
      conclusion: 'success',
      object_number: 7817,
    },
  };

  const matchingSignal = {
    event: 'workflow_run',
    action: 'completed',
    object_numbers: [],
    workflow_candidates: ['gaia', '.github/workflows/gaia.yml', 'gaia.yml'],
    head_sha: shaA,
    branch: 'main',
    trigger_event: 'workflow_dispatch',
    created_at_ms: baseTs - 10_000, // within 15s skew tolerance
    conclusion: 'success',
  };
  assert.equal(subscriptionMatchesFallback(fullWorkflowSub, matchingSignal), true);

  // Every individual explicit hint mismatch must be rejected:
  assert.equal(subscriptionMatchesFallback(fullWorkflowSub, { ...matchingSignal, workflow_candidates: ['lint', '.github/workflows/lint.yml', 'lint.yml'] }), false, 'workflow mismatch');
  assert.equal(subscriptionMatchesFallback(fullWorkflowSub, { ...matchingSignal, head_sha: shaB }), false, 'head_sha mismatch');
  assert.equal(subscriptionMatchesFallback(fullWorkflowSub, { ...matchingSignal, branch: 'feat/other' }), false, 'branch mismatch');
  assert.equal(subscriptionMatchesFallback(fullWorkflowSub, { ...matchingSignal, trigger_event: 'pull_request' }), false, 'trigger_event mismatch');
  assert.equal(subscriptionMatchesFallback(fullWorkflowSub, { ...matchingSignal, created_at_ms: baseTs - 20_000 }), false, 'created_after mismatch');
  assert.equal(subscriptionMatchesFallback(fullWorkflowSub, { ...matchingSignal, conclusion: 'failure' }), false, 'conclusion mismatch');
  assert.equal(subscriptionMatchesFallback(fullWorkflowSub, { ...matchingSignal, object_numbers: [7818] }), false, 'object_number mismatch');
  assert.equal(subscriptionMatchesFallback(fullWorkflowSub, { ...matchingSignal, object_numbers: [7818, 7817] }), true, 'object_number intersection matches');

  // job_name pattern matching & mismatch on workflow_job
  const jobSub = {
    events: ['workflow_job'],
    hints: { workflow: 'ci.yml', job_name: 'bench-*', branch: 'main', conclusion: 'failure' },
  };
  const jobSignal = {
    event: 'workflow_job',
    action: 'completed',
    object_numbers: [],
    workflow_candidates: ['.github/workflows/ci.yml', 'ci.yml', 'bench-arm64'],
    job_name: 'bench-arm64',
    branch: 'main',
    conclusion: 'failure',
  };
  assert.equal(subscriptionMatchesFallback(jobSub, jobSignal), true);
  assert.equal(subscriptionMatchesFallback(jobSub, { ...jobSignal, job_name: 'lint' }), false, 'job_name mismatch');

  // Wildcard event subscription with CI-specific hints must not match non-CI events.
  const wildcardWorkflowSub = { events: ['*'], hints: { workflow: 'ci.yml' } };
  assert.equal(subscriptionMatchesFallback(wildcardWorkflowSub, { event: 'issue_comment', action: 'created', object_numbers: [42] }), false);
  const wildcardJobSub = { events: ['*'], hints: { job_name: 'unit' } };
  assert.equal(subscriptionMatchesFallback(wildcardJobSub, { event: 'workflow_run', action: 'completed', object_numbers: [] }), false);

  // Wildcard event subscription with object_number enforces completionDefaultEvents and object_number.
  const wildcardSub = { events: ['*'], hints: { object_number: 7817 } };
  assert.equal(subscriptionMatchesFallback(wildcardSub, { event: 'pull_request', action: 'closed', object_numbers: [7818] }), false);
  assert.equal(subscriptionMatchesFallback(wildcardSub, { event: 'check_run', action: 'created', object_numbers: [7817] }), false);
  assert.equal(subscriptionMatchesFallback(wildcardSub, { event: 'check_run', action: 'completed', object_numbers: [7817] }), true);
  assert.equal(subscriptionMatchesFallback(wildcardSub, { event: 'pr', action: 'edited', object_numbers: [7817] }), true);

  // Missing optional field on webhook (e.g. check_run omits head_branch) stays eligible when all present fields match.
  const checkBranchSub = { events: ['check_run'], hints: { branch: 'feat/x', object_number: 7817 } };
  assert.equal(subscriptionMatchesFallback(checkBranchSub, { event: 'check_run', action: 'completed', object_numbers: [], branch: null }), true);
  assert.equal(subscriptionMatchesFallback(checkBranchSub, { event: 'check_run', action: 'completed', object_numbers: [], branch: 'other' }), false);
});

test('subscriptionMatchesFallback applies completionDefaultEvents non-terminal filter per subscription and checks budget helper', () => {
  const defaultCiSub = { events: ['workflow_run'], hints: { workflow: 'ci.yml' } };
  const explicitInProgressSub = { events: ['workflow_run'], hints: { action: 'in_progress' } };
  const wildcardActionSub = { events: ['workflow_run'], hints: { action: '*' } };

  assert.equal(subscriptionMatchesFallback(defaultCiSub, { event: 'workflow_run', action: 'in_progress', object_numbers: [] }), false);
  assert.equal(subscriptionMatchesFallback(defaultCiSub, { event: 'workflow_run', action: 'completed', object_numbers: [] }), true);
  assert.equal(subscriptionMatchesFallback(explicitInProgressSub, { event: 'workflow_run', action: 'in_progress', object_numbers: [] }), true);
  assert.equal(subscriptionMatchesFallback(explicitInProgressSub, { event: 'workflow_run', action: 'requested', object_numbers: [] }), false);
  assert.equal(subscriptionMatchesFallback(wildcardActionSub, { event: 'workflow_run', action: 'requested', object_numbers: [] }), true);

  assert.equal(subscriptionHasFallbackBudget({ fallback_eval_count: 9 }, { maxEvalsPerSubscription: 10 }), true);
  assert.equal(subscriptionHasFallbackBudget({ fallback_eval_count: 10 }, { maxEvalsPerSubscription: 10 }), false);
  assert.equal(subscriptionHasFallbackBudget({ fallback_eval_count: 99 }, { maxEvalsPerSubscription: 0 }), true);
});

test('coalescing batch helpers deduplicate candidates, bound size to latest N with overflow_count, and extract multi-signal batches (#300)', () => {
  const baseMs = Date.parse('2026-12-23T01:00:00.000Z');
  const makeRun = (runId, deliveryId, offsetSec, conclusion = 'success') => {
    const payload = {
      action: 'completed',
      workflow_run: {
        id: runId,
        name: 'CI',
        path: '.github/workflows/ci.yml',
        run_attempt: 1,
        status: 'completed',
        conclusion,
        head_branch: 'main',
        head_sha: 'a'.repeat(40),
        pull_requests: [],
      },
    };
    const facts = extractWebhookSubscriptionFacts('workflow_run', payload);
    return buildSubscriptionFallbackBatchItem(facts, deliveryId, payload, baseMs + offsetSec * 1000);
  };

  let batchFacts = createSubscriptionFallbackFacts(makeRun(1, 'd-1', 0), baseMs);
  assert.equal(batchFacts.batch.length, 1);
  assert.equal(batchFacts.total_received, 1);
  assert.equal(batchFacts.deduped_count, 0);
  assert.equal(batchFacts.overflow_count, 0);
  assert.match(formatSubscriptionFallbackSummary(batchFacts), /^订阅事件核对：workflow_run\.completed/);

  // Duplicate delivery for run 1 collapses in-place and increments deduped_count without overflow.
  batchFacts = mergeSubscriptionFallbackBatch(batchFacts, makeRun(1, 'd-1-dup', 1), 5, baseMs + 1000);
  assert.equal(batchFacts.batch.length, 1);
  assert.equal(batchFacts.batch[0].delivery_id, 'd-1-dup');
  assert.equal(batchFacts.total_received, 2);
  assert.equal(batchFacts.deduped_count, 1);
  assert.equal(batchFacts.overflow_count, 0);

  // Add 7 more distinct runs (2..8) with maxBatchSize=5: keeps latest 5 (runs 4..8), overflow_count=3.
  for (let i = 2; i <= 8; i++) {
    batchFacts = mergeSubscriptionFallbackBatch(batchFacts, makeRun(i, `d-${i}`, i), 5, baseMs + i * 1000);
  }
  assert.equal(batchFacts.batch.length, 5);
  assert.deepEqual(batchFacts.batch.map(item => item.run_id), [4, 5, 6, 7, 8]);
  assert.equal(batchFacts.batch_size, 5);
  assert.equal(batchFacts.total_received, 9);
  assert.equal(batchFacts.deduped_count, 1);
  assert.equal(batchFacts.overflow_count, 3);
  assert.equal(batchFacts.run_id, 8);
  assert.match(formatSubscriptionFallbackSummary(batchFacts), /聚合 5 条，溢出 3 条，共 9 次投递/);

  // extractDispatchEventFallbackSignals returns one signal per batch item.
  const signals = extractDispatchEventFallbackSignals({ facts: JSON.stringify(batchFacts) });
  assert.equal(signals.length, 5);
  assert.deepEqual(signals.map(s => s.run_id), [4, 5, 6, 7, 8]);
  assert.ok(signals.every(s => s.workflow_candidates?.includes('ci.yml') && s.branch === 'main'));
});

test('extractWebhookSubscriptionFacts, factsToFallbackSignal, and extractDispatchEventFallbackSignal capture PR numbers and hints across webhook shapes', () => {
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
  assert.equal(factsToFallbackSignal(checkRunFacts).run_id, 42);

  const jobFacts = extractWebhookSubscriptionFacts(
    'workflow_job',
    {
      action: 'completed',
      workflow_job: { id: 99, run_id: 500, name: 'build', conclusion: 'success' },
    },
    { workflow_path: '.github/workflows/ci.yml', workflow_name: 'CI', display_title: null, trigger_event: 'pull_request', pr_number: 7817, source: 'workflow_run_metadata' },
  );
  assert.deepEqual(jobFacts.object_numbers, [7817]);
  assert.equal(factsToFallbackSignal(jobFacts).job_name, 'build');
  assert.equal(factsToFallbackSignal(jobFacts).trigger_event, 'pull_request');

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

  // Ordinary GitHub dispatch events extract object_numbers, head_sha, and check metadata (#307).
  const sha = 'b'.repeat(40);
  assert.deepEqual(
    extractDispatchEventFallbackSignals({
      type: 'pull_request.synchronize',
      source: 'github',
      object_number: 42,
      facts: JSON.stringify({
        event: 'pull_request',
        action: 'synchronize',
        object: { number: 42, head: sha, base: 'main' },
        push: { after: sha },
      }),
    }),
    [{ event: 'pull_request', action: 'synchronize', object_numbers: [42], head_sha: sha }],
  );
  assert.deepEqual(
    extractDispatchEventFallbackSignals({
      type: 'pull_request.checks_failed',
      source: 'github',
      object_number: 42,
      facts: JSON.stringify({
        event: 'workflow_run',
        action: 'completed',
        pr_number: 42,
        head_sha: sha,
        check: { workflow_run_id: 777, workflow_name: 'CI', name: 'unit', conclusion: 'failure' },
      }),
    }),
    [{
      event: 'workflow_run',
      action: 'completed',
      object_numbers: [42],
      run_id: 777,
      workflow_candidates: ['ci', 'unit'],
      head_sha: sha,
      conclusion: 'failure',
    }],
  );

  // Synthetic non-GitHub control-plane/review/schedule events never emit GitHub webhook fallback signals (#307).
  for (const synthetic of [
    { type: 'pull_request.patrol', source: 'control_plane', object_number: 42, facts: JSON.stringify({ event: 'bot_pr_patrol', action: 'patrol', pr_number: 42 }) },
    { type: 'issue.linked_pull_request', source: 'review', object_number: 42, facts: JSON.stringify({ event: 'review_overlap' }) },
    { type: 'review.published', source: 'review', object_number: 42, facts: JSON.stringify({ review_task: 't1', object: { number: 42 } }) },
    { type: 'schedule.due', source: 'schedule', object_number: null, facts: JSON.stringify({ schedule_id: 's1' }) },
    { type: 'release.manual', source: 'release', object_number: null, facts: JSON.stringify({ action: 'observe' }) },
  ]) {
    assert.deepEqual(extractDispatchEventFallbackSignals(synthetic), [], `synthetic ${synthetic.type} must emit no fallback signals`);
  }
});
