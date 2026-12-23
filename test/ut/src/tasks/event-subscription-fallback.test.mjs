import test from 'node:test';
import assert from 'node:assert/strict';
import {
  closeEventFilterSandbox,
  createNormalizedWebhookContextFromPayload,
  evaluateTaskWaitSubscription,
  formatTaskWaitFilterDiagnostic,
  matchTaskWaitFastPath,
  matchTaskWaitSubscriptions,
  parseTaskWaitFilterDiagnostic,
} from '../../../../dist/events/index.js';

function makeCtx(event, payload, extra = {}) {
  return createNormalizedWebhookContextFromPayload({
    repositoryId: '101',
    repositoryFullName: 'acme/launchpad',
    event,
    payload,
    deliveryId: 'gh-del-1',
    deliveryRecordId: 'del-1',
    nowMs: extra.nowMs ?? Date.parse('2026-12-23T08:00:00.000Z'),
    resolvedJobMeta: extra.resolvedJobMeta ?? null,
  });
}

test('matchTaskWaitFastPath reads NormalizedWebhookContext directly and preserves exact run_id, hints, and pull_request merged semantics (#300, #309)', () => {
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

  // Fork / dispatched workflow_run with empty pull_requests[] still matches when run_id matches exactly.
  const emptyPrCtx = makeCtx('workflow_run', {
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
  assert.deepEqual([...emptyPrCtx.object_numbers], []);
  assert.equal(matchTaskWaitFastPath(sub, emptyPrCtx), true);

  // Explicit conflicting PR number is still rejected even when run_id matches.
  const conflictPrCtx = makeCtx('workflow_run', {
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
  assert.equal(matchTaskWaitFastPath(sub, conflictPrCtx), false);

  // Other hints (workflow / head_sha / branch / action / conclusion / created_after / trigger_event) remain strictly enforced.
  const wrongWorkflowCtx = makeCtx('workflow_run', {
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
  assert.equal(matchTaskWaitFastPath(sub, wrongWorkflowCtx), false);

  // workflow_job (with resolvedJobMeta) and check_run with matching run_id + empty pull_requests[] match directly.
  const jobSub = { events: ['workflow_job'], hints: { run_id: 7001, workflow: 'ci.yml', job_name: 'unit-*', trigger_event: 'pull_request', object_number: 42 } };
  const jobCtx = makeCtx(
    'workflow_job',
    {
      action: 'completed',
      workflow_job: { id: 8001, run_id: 7001, name: 'unit-arm64', status: 'completed', conclusion: 'success' },
    },
    {
      resolvedJobMeta: {
        workflow_path: '.github/workflows/ci.yml',
        workflow_name: 'CI',
        display_title: 'CI #12',
        trigger_event: 'pull_request',
        pr_number: null,
        source: 'workflow_run_metadata',
      },
    },
  );
  assert.equal(matchTaskWaitFastPath(jobSub, jobCtx), true);

  const checkSub = { events: ['check_run'], hints: { run_id: 9001, object_number: 42 } };
  const checkCtx = makeCtx('check_run', {
    action: 'completed',
    check_run: { id: 9001, name: 'lint', status: 'completed', conclusion: 'success', pull_requests: [] },
  });
  assert.equal(matchTaskWaitFastPath(checkSub, checkCtx), true);

  // Without run_id, hints.object_number requires non-empty matching object_numbers.
  const fuzzySub = { events: ['workflow_run'], hints: { workflow: 'ci.yml', object_number: 42 } };
  assert.equal(matchTaskWaitFastPath(fuzzySub, emptyPrCtx), false);

  // pull_request + object_number + action:'merged' matches pull_request.closed with merged=true deterministically.
  const mergedSub = { events: ['pull_request'], hints: { object_number: 7817, action: 'merged' } };
  const mergedCtx = makeCtx('pull_request', {
    action: 'closed',
    pull_request: { number: 7817, state: 'closed', merged: true, title: 'PR #7817' },
  });
  const unmergedClosedCtx = makeCtx('pull_request', {
    action: 'closed',
    pull_request: { number: 7817, state: 'closed', merged: false, title: 'PR #7817' },
  });
  assert.equal(matchTaskWaitFastPath(mergedSub, mergedCtx), true);
  assert.equal(matchTaskWaitFastPath(mergedSub, unmergedClosedCtx), false);

  // Pure timers never match any webhook, and completionDefaultEvents default to completed.
  const timer = { events: [], hints: { scheduled: true, agent_timer: true } };
  assert.equal(matchTaskWaitFastPath(timer, emptyPrCtx), false);
  const inProgressCtx = makeCtx('workflow_run', { action: 'in_progress', workflow_run: { id: 7001, status: 'in_progress' } });
  assert.equal(matchTaskWaitFastPath({ events: ['workflow_run'], hints: { run_id: 7001 } }, inProgressCtx), false);
  assert.equal(matchTaskWaitFastPath({ events: ['workflow_run'], hints: { run_id: 7001, action: 'in_progress' } }, inProgressCtx), true);
  assert.equal(matchTaskWaitFastPath({ events: ['workflow_run'], hints: { run_id: 7001, action: '*' } }, inProgressCtx), true);
});

test('matchTaskWaitSubscriptions runs QuickJS filter_script deterministically with four-state handling, fingerprint dedup, and hot-path budget (#309)', async t => {
  t.after(() => closeEventFilterSandbox());
  const baseMs = Date.parse('2026-12-23T09:00:00.000Z');
  const ctx = makeCtx(
    'workflow_run',
    {
      action: 'completed',
      sender: { login: 'github-actions[bot]' },
      workflow: { name: 'Nightly E2E', path: '.github/workflows/e2e.yml' },
      workflow_run: {
        id: 8802,
        name: 'Nightly E2E',
        display_title: 'L3 UI E2E for PR #42',
        run_number: 55,
        run_attempt: 1,
        status: 'completed',
        conclusion: 'failure',
        event: 'workflow_dispatch',
        head_branch: 'main',
        head_sha: 'b'.repeat(40),
        pull_requests: [],
      },
    },
    { nowMs: baseMs },
  );

  // 1) match -> webhook_script_matched
  const hit = await evaluateTaskWaitSubscription(
    {
      id: 'sub-match',
      events: ['workflow_run'],
      hints: { workflow: 'e2e.yml' },
      filter_script: `
        function filter(event, helpers) {
          if (helpers.glob(event.data.display_title || '', '*PR #42*') && event.data.conclusion === 'failure') {
            return { decision: 'match', reason: 'matched nightly E2E failure for PR #42', tags: ['e2e', 'pr-42'] };
          }
          return { decision: 'ignore', reason: 'not PR #42' };
        }
      `,
    },
    ctx,
    { nowMs: baseMs },
  );
  assert.equal(hit.outcome, 'match');
  assert.equal(hit.stage, 'script');
  assert.equal(hit.wake_reason, 'webhook_script_matched');
  assert.match(hit.script_reason, /matched nightly E2E failure/);
  assert.deepEqual(hit.script_tags, ['e2e', 'pr-42']);

  // 2) ignore -> deterministic skip
  const ignored = await evaluateTaskWaitSubscription(
    {
      id: 'sub-ignore',
      events: ['workflow_run'],
      hints: { workflow: 'e2e.yml' },
      filter_script: `function filter(event) { return { decision: 'ignore', reason: 'different target' }; }`,
    },
    ctx,
    { nowMs: baseMs },
  );
  assert.equal(ignored.outcome, 'ignore');
  assert.equal(ignored.stage, 'script');

  // 3) unknown & runtime error -> zero LLM, sanitized diagnostic with fingerprint rate limiting
  const errScript = `function filter(event) {\n  return brokenReference.value;\n}`;
  const err1 = await evaluateTaskWaitSubscription(
    { id: 'sub-err', events: ['workflow_run'], hints: { workflow: 'e2e.yml' }, filter_script: errScript },
    ctx,
    { nowMs: baseMs, diagnosticRateLimitMs: 60_000 },
  );
  assert.equal(err1.outcome, 'error');
  assert.equal(err1.should_persist_diagnostic, true);
  assert.equal(err1.diagnostic.decision, 'error');
  assert.equal(err1.diagnostic.error_code, 'runtime_error');
  assert.equal(err1.diagnostic.occurrences, 1);
  assert.ok(err1.diagnostic.fingerprint.length >= 8);
  assert.match(formatTaskWaitFilterDiagnostic(err1.diagnostic), /\[error:runtime_error/);
  assert.deepEqual(parseTaskWaitFilterDiagnostic(err1.serialized_diagnostic), err1.diagnostic);

  // Same fingerprint within rate-limit window -> suppressed (no redundant DB write)
  const err2 = await evaluateTaskWaitSubscription(
    {
      id: 'sub-err',
      events: ['workflow_run'],
      hints: { workflow: 'e2e.yml' },
      filter_script: errScript,
      last_filter_error: err1.serialized_diagnostic,
    },
    ctx,
    { nowMs: baseMs + 10_000, diagnosticRateLimitMs: 60_000 },
  );
  assert.equal(err2.outcome, 'error');
  assert.equal(err2.diagnostic.fingerprint, err1.diagnostic.fingerprint);
  assert.equal(err2.should_persist_diagnostic, false);

  // Same fingerprint AFTER rate-limit window -> persisted with incremented occurrences
  const err3 = await evaluateTaskWaitSubscription(
    {
      id: 'sub-err',
      events: ['workflow_run'],
      hints: { workflow: 'e2e.yml' },
      filter_script: errScript,
      last_filter_error: err1.serialized_diagnostic,
    },
    ctx,
    { nowMs: baseMs + 65_000, diagnosticRateLimitMs: 60_000 },
  );
  assert.equal(err3.outcome, 'error');
  assert.equal(err3.should_persist_diagnostic, true);
  assert.equal(err3.diagnostic.occurrences, 2);

  // 4) Non-canonical event/action combo: fast-path without script still matches, while filter_script records canonical_envelope_unavailable
  const nonCanonicalCtx = makeCtx('workflow_run', {
    action: 'in_progress',
    workflow_run: { id: 8803, name: 'Nightly E2E', path: '.github/workflows/e2e.yml', status: 'in_progress' },
  }, { nowMs: baseMs });
  assert.equal(nonCanonicalCtx.canonicalEventType, null);
  const nonCanonicalRes = await matchTaskWaitSubscriptions(
    [
      { id: 'fast-only', events: ['workflow_run'], hints: { workflow: 'e2e.yml', action: 'in_progress' } },
      {
        id: 'script-noncanon',
        events: ['workflow_run'],
        hints: { workflow: 'e2e.yml', action: 'in_progress' },
        filter_script: `function filter(event) { return { decision: 'match', reason: 'yes' }; }`,
      },
    ],
    nonCanonicalCtx,
    { nowMs: baseMs },
  );
  assert.equal(nonCanonicalRes.find(o => o.subscription_id === 'fast-only')?.outcome, 'match');
  const nonCanonScript = nonCanonicalRes.find(o => o.subscription_id === 'script-noncanon');
  assert.equal(nonCanonScript?.outcome, 'unknown');
  assert.equal(nonCanonScript?.diagnostic.error_code, 'canonical_envelope_unavailable');

  // 5) Per-webhook hot-path script budget never blocks fast-path matches and skips excess scripts with zero DB diagnostic writes
  const budgetRes = await matchTaskWaitSubscriptions(
    [
      { id: 's1', events: ['workflow_run'], hints: { workflow: 'e2e.yml' }, filter_script: `function filter() { return { decision: 'ignore', reason: 'skip' }; }` },
      {
        id: 's2',
        events: ['workflow_run'],
        hints: { workflow: 'e2e.yml' },
        filter_script: `function filter() { return { decision: 'match', reason: 'over budget' }; }`,
        last_filter_error: err1.serialized_diagnostic,
      },
      {
        id: 's3-clean',
        events: ['workflow_run'],
        hints: { workflow: 'e2e.yml' },
        filter_script: `function filter() { return { decision: 'match', reason: 'over budget clean' }; }`,
        last_filter_error: null,
      },
      { id: 'fast-hit', events: ['workflow_run'], hints: { workflow: 'e2e.yml' } },
    ],
    ctx,
    { nowMs: baseMs, maxScriptsPerWebhook: 1 },
  );
  assert.equal(budgetRes.find(o => o.subscription_id === 'fast-hit')?.outcome, 'match');
  assert.equal(budgetRes.find(o => o.subscription_id === 's1')?.outcome, 'ignore');
  const skipped = budgetRes.find(o => o.subscription_id === 's2');
  assert.equal(skipped?.outcome, 'budget_skipped');
  assert.equal(skipped?.diagnostic.error_code, 'webhook_script_budget_exceeded');
  assert.equal(skipped?.should_persist_diagnostic, false, 'budget skip must preserve prior concrete script diagnostic');
  const skippedClean = budgetRes.find(o => o.subscription_id === 's3-clean');
  assert.equal(skippedClean?.outcome, 'budget_skipped');
  assert.equal(skippedClean?.should_persist_diagnostic, false, 'budget skip must not trigger per-row DB writes on hot path');
});
