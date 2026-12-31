import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDegradedDispatchRecovery,
  classifyDispatchPoisonFailure,
  compactDispatchRecoveryForPrompt,
  degradeDispatchFacts,
  evaluatePoisonCircuitBreaker,
  FAST_POISON_MAX_ATTEMPTS,
  isContentModerationDetail,
  PROMPT_RECOVERY_MAX_BYTES,
  shouldDegradeDispatchAttempt,
  SLOW_POISON_MAX_ATTEMPTS,
} from '../../../../dist/dispatch/poison.js';

test('classifyDispatchPoisonFailure separates fast poison, slow poison, and strictly protected transient/config errors', () => {
  // Fast poison: permanent model 4xx (excluding 408/429)
  for (const code of ['model_http_400', 'model_http_404', 'model_http_413', 'model_http_422']) {
    const res = classifyDispatchPoisonFailure(code, 'Bad Request', 'failed');
    assert.equal(res.tier, 'fast', code);
    assert.equal(res.reason, 'permanent_model_4xx', code);
    assert.equal(res.maxAttempts, FAST_POISON_MAX_ATTEMPTS, code);
    assert.equal(res.degradeOnRetry, true, code);
  }

  // Fast poison: context limit (even when raised with waiting_configuration)
  for (const state of ['failed', 'waiting_configuration', undefined]) {
    const res = classifyDispatchPoisonFailure('agent_context_too_large', 'exceeds 2 MiB', state);
    assert.equal(res.tier, 'fast');
    assert.equal(res.reason, 'context_too_large');
  }

  // Fast poison: content moderation / safety rejection in model_response_invalid / model_request_invalid
  for (const detail of [
    'OpenAIException - Output data may contain inappropriate content.',
    'Error: DataInspectionFailed for input prompt',
    'Blocked by content_filter policy',
    'Upstream safety_violation triggered',
    'Request rejected by moderation check',
    '上游内容安全审核未通过',
  ]) {
    assert.equal(isContentModerationDetail(detail), true, detail);
    const res = classifyDispatchPoisonFailure('model_response_invalid', detail, 'retry_wait');
    assert.equal(res.tier, 'fast', detail);
    assert.equal(res.reason, 'content_moderation_rejected', detail);
  }

  // Slow poison safety net: persistent non-transient model/output failures
  for (const code of ['model_response_invalid', 'dispatch_decision_invalid', 'agent_output_invalid', 'manager_dispatch_failed', 'model_request_invalid']) {
    const res = classifyDispatchPoisonFailure(code, 'malformed json payload', 'failed');
    assert.equal(res.tier, 'slow', code);
    assert.equal(res.reason, 'persistent_model_output_failure', code);
    assert.equal(res.maxAttempts, SLOW_POISON_MAX_ATTEMPTS, code);
  }

  // Strictly protected: transient external, infra, environment, auth/config, turn limit, and cancellation
  const protectedCases = [
    ['model_http_408', 'timeout', 'retry_wait'],
    ['model_http_429', 'rate limited', 'retry_wait'],
    ['model_http_500', 'internal error', 'retry_wait'],
    ['model_http_502', 'bad gateway', 'retry_wait'],
    ['model_http_503', 'service unavailable', 'retry_wait'],
    ['model_unavailable', 'connection reset', 'retry_wait'],
    ['github_unavailable', 'network failure', 'retry_wait'],
    ['github_rate_limited', 'secondary rate limit', 'retry_wait'],
    ['environment_not_ready', 'container starting', 'waiting_environment'],
    ['controller_workspace_unavailable', 'workspace busy', 'waiting_environment'],
    ['execution_interrupted', 'process killed', 'waiting_environment'],
    ['harness_timeout', 'timed out', 'waiting_environment'],
    ['dispatch_lease_lost', 'lease expired', undefined],
    ['role_authority_revoked', 'revoked', 'waiting_configuration'],
    ['model_authentication_failed', 'HTTP 401 invalid key', 'waiting_configuration'],
    ['model_not_configured', 'no model', 'waiting_configuration'],
    ['agent_turn_limit', 'ran out of turns', 'failed'],
    ['dispatch_cancelled', 'cancelled', 'cancelled'],
    ['model_request_invalid', 'waiting config', 'waiting_configuration'],
  ];
  for (const [code, detail, state] of protectedCases) {
    const res = classifyDispatchPoisonFailure(code, detail, state);
    assert.equal(res.tier, 'none', `${code} (${state})`);
    assert.equal(res.degradeOnRetry, false, `${code} (${state})`);
  }
});

test('shouldDegradeDispatchAttempt and evaluatePoisonCircuitBreaker enforce budgets, require degraded rescue, and reset across transient faults', () => {
  // Fast tier lifecycle: 1 normal -> 2 degraded -> 3 degraded -> trip
  assert.equal(shouldDegradeDispatchAttempt([]).degraded, false);

  const f1 = evaluatePoisonCircuitBreaker([], { code: 'model_http_400', detail: '400', errorState: 'failed', degraded: false });
  assert.deepEqual([f1.trip, f1.nextAttemptDegraded, f1.consecutiveFast, f1.degradedAttempts], [false, true, 1, 0]);

  const hist1 = [{ attempt: 1, error: { code: 'model_http_400', detail: '400', poison_tier: 'fast' } }];
  assert.equal(shouldDegradeDispatchAttempt(hist1).degraded, true);

  const f2 = evaluatePoisonCircuitBreaker(hist1, { code: 'model_http_400', detail: '400', errorState: 'failed', degraded: true });
  assert.deepEqual([f2.trip, f2.nextAttemptDegraded, f2.consecutiveFast, f2.degradedAttempts], [false, true, 2, 1]);

  const hist2 = [
    { attempt: 2, error: { code: 'model_http_400', detail: '400', poison_tier: 'fast', degraded: true } },
    ...hist1,
  ];
  assert.equal(shouldDegradeDispatchAttempt(hist2).degraded, true);

  const f3 = evaluatePoisonCircuitBreaker(hist2, { code: 'model_http_400', detail: '400', errorState: 'failed', degraded: true });
  assert.deepEqual([f3.trip, f3.nextAttemptDegraded, f3.consecutiveFast, f3.degradedAttempts], [true, false, 3, 2]);

  // Transient error breaks the streak and never trips or spends poison budget
  const transient = evaluatePoisonCircuitBreaker(hist2, { code: 'model_http_429', detail: 'too many requests', errorState: 'retry_wait', degraded: true });
  assert.deepEqual([transient.trip, transient.nextAttemptDegraded, transient.consecutivePoison], [false, false, 0]);

  const histAfterTransient = [
    { attempt: 3, error: { code: 'model_http_429', detail: 'too many requests', poison_tier: 'none' } },
    ...hist2,
  ];
  assert.equal(shouldDegradeDispatchAttempt(histAfterTransient).degraded, false);
  const fAfterTransient = evaluatePoisonCircuitBreaker(histAfterTransient, { code: 'model_http_400', detail: '400', errorState: 'failed', degraded: false });
  assert.deepEqual([fAfterTransient.trip, fAfterTransient.consecutiveFast], [false, 1]);

  // Legacy poison rows (no poison_tier and no degraded=true yet) get one degraded rescue attempt before tripping
  const legacyHist = [
    { attempt: 55, error: { code: 'model_http_400', detail: 'DataInspectionFailed' } },
    { attempt: 54, error: { code: 'model_http_400', detail: 'DataInspectionFailed' } },
    { attempt: 53, error: { code: 'model_http_400', detail: 'DataInspectionFailed' } },
  ];
  assert.equal(shouldDegradeDispatchAttempt(legacyHist).degraded, true);
  // If somehow evaluated without degraded=true, it still demands a degraded rescue first
  const legacyNoDegrade = evaluatePoisonCircuitBreaker(legacyHist, { code: 'model_http_400', detail: 'DataInspectionFailed', errorState: 'failed', degraded: false });
  assert.deepEqual([legacyNoDegrade.trip, legacyNoDegrade.nextAttemptDegraded], [false, true]);
  // Once the degraded rescue also fails, it trips immediately
  const legacyDegradedFail = evaluatePoisonCircuitBreaker(legacyHist, { code: 'model_http_400', detail: 'DataInspectionFailed', errorState: 'failed', degraded: true });
  assert.deepEqual([legacyDegradedFail.trip, legacyDegradedFail.degradedAttempts], [true, 1]);

  // Slow tier lifecycle: 1 normal -> 2 normal -> 3 degraded -> 4 degraded -> 5 degraded -> trip
  let slowHist = [];
  for (let attempt = 1; attempt <= 5; attempt++) {
    const hint = shouldDegradeDispatchAttempt(slowHist);
    assert.equal(hint.degraded, attempt >= 3, `attempt ${attempt} degraded`);
    const evalRes = evaluatePoisonCircuitBreaker(slowHist, {
      code: 'dispatch_decision_invalid',
      detail: 'bad output',
      errorState: 'failed',
      degraded: hint.degraded,
    });
    assert.equal(evalRes.trip, attempt === 5, `attempt ${attempt} trip`);
    slowHist = [
      { attempt, error: { code: 'dispatch_decision_invalid', detail: 'bad output', poison_tier: 'slow', ...(hint.degraded ? { degraded: true } : {}) } },
      ...slowHist,
    ];
  }
});

test('degradeDispatchFacts strips free-form bodies while preserving structured decision facts', () => {
  const raw = {
    event: 'issue_comment',
    action: 'edited',
    actor: 'alice',
    bot_pull_request: false,
    body_excerpt: 'TOP_LEVEL_SECRET_TEXT',
    object: {
      number: 42,
      title: 'Fix parser crash',
      state: 'open',
      author: 'alice',
      labels: ['bug', { name: 'bot-develop' }],
      body_excerpt: 'LONG_SENSITIVE_ISSUE_BODY_THAT_TRIGGERS_400',
      head: 'a'.repeat(40),
      base: 'main',
      url: 'https://github.example/o/r/pull/42',
    },
    trigger: {
      event: 'issue_comment',
      action: 'edited',
      reason: 'comment',
      actor: 'alice',
      edited: true,
      previous: { body: 'PREVIOUS_LONG_COMMENT_TEXT' },
    },
    comment: {
      id: '9001',
      author: 'alice',
      association: 'MEMBER',
      body: 'SENSITIVE_COMMENT_BODY_CONTENT',
      url: 'https://github.example/o/r/issues/42#issuecomment-9001',
    },
    review: {
      id: '7001',
      author: 'bob',
      state: 'APPROVED',
      body: 'LONG_REVIEW_TEXT_CONTENT',
    },
    bot_review_blocking: {
      blocking: true,
      head_sha: 'a'.repeat(40),
      has_changes_requested: true,
      has_blocking_check_run: true,
      pending_blockers: [{ id: 'f1', severity: 'high', path: 'src/a.ts', title: 'SENSITIVE_EXCERPT' }],
    },
    development: {
      label: 'bot-develop',
      labeled_by: 'alice',
      assignees: ['alice'],
      review: { task_id: 't1', conclusion: 'ready', summary: 'HUGE_REVIEW_SUMMARY', recommendation: 'HUGE_REC' },
    },
    revisions: { for_requests: 2, for_this_author: 1 },
    run: { id: 99, attempt: 1, head_sha: 'a'.repeat(40), workflow: 'CI', display_title: 'Build' },
    failed_jobs: [{ id: 1, name: 'unit', conclusion: 'failure' }],
  };

  const degraded = degradeDispatchFacts(raw);
  const serialized = JSON.stringify(degraded);
  for (const forbidden of [
    'TOP_LEVEL_SECRET_TEXT',
    'LONG_SENSITIVE_ISSUE_BODY_THAT_TRIGGERS_400',
    'PREVIOUS_LONG_COMMENT_TEXT',
    'SENSITIVE_COMMENT_BODY_CONTENT',
    'LONG_REVIEW_TEXT_CONTENT',
    'HUGE_REVIEW_SUMMARY',
    'HUGE_REC',
    'SENSITIVE_EXCERPT',
  ]) {
    assert.ok(!serialized.includes(forbidden), `must omit ${forbidden}`);
  }
  assert.equal(degraded.degraded_omitted_text, true);
  assert.equal(degraded.object.number, 42);
  assert.equal(degraded.object.body_omitted, true);
  assert.deepEqual(degraded.object.labels, ['bug', 'bot-develop']);
  assert.equal(degraded.trigger.edited, true);
  assert.equal(degraded.trigger.previous_omitted, true);
  assert.equal(degraded.comment.id, '9001');
  assert.equal(degraded.comment.body_omitted, true);
  assert.equal(degraded.review.state, 'APPROVED');
  assert.equal(degraded.review.body_omitted, true);
  assert.equal(degraded.bot_review_blocking.blocking, true);
  assert.equal(degraded.bot_review_blocking.pending_blockers_count, 1);
  assert.equal(degraded.development.label, 'bot-develop');
  assert.equal(degraded.development.review.conclusion, 'ready');
  assert.deepEqual(degraded.revisions, { for_requests: 2, for_this_author: 1 });
  assert.equal(degraded.run.workflow, 'CI');
  assert.equal(degraded.failed_jobs.length, 1);
});

test('compactDispatchRecoveryForPrompt bounds bloated failure history and buildDegradedDispatchRecovery omits error details', () => {
  const hugeDetail = 'X'.repeat(2000);
  const bloated = {
    failures: Array.from({ length: 8 }, (_, idx) => ({
      attempt: 20 - idx,
      created_at: '2026-12-31T00:00:00.000Z',
      error: { code: 'agent_turn_limit', detail: hugeDetail },
      next_run_at: 123456,
      report: idx % 3 === 0 ? 1 : 0,
      ref: `dispatch_failures:e1:${20 - idx}`,
    })),
    next_before_attempt: 13,
    history_entry: '/api/repositories/101/dispatch/e1',
    reports: Array.from({ length: 10 }, (_, idx) => ({
      attempt: 18 - idx,
      created_at: '2026-12-31T00:00:00.000Z',
      error: { code: 'agent_turn_limit', detail: hugeDetail },
      next_run_at: 123456,
      ref: `dispatch_failures:e1:${18 - idx}`,
    })),
    instruction: 'Prior attempts failed.',
  };

  assert.ok(Buffer.byteLength(JSON.stringify(bloated)) > 30_000);
  const compacted = compactDispatchRecoveryForPrompt(bloated);
  assert.ok(Buffer.byteLength(JSON.stringify(compacted)) <= PROMPT_RECOVERY_MAX_BYTES);
  assert.equal(compacted.failures[0].attempt, 20);
  assert.equal(compacted.failures[0].error.code, 'agent_turn_limit');
  assert.ok(compacted.failures[0].error.detail.length < 320);

  const degradedRecovery = buildDegradedDispatchRecovery({
    repositoryId: '101',
    eventId: 'e1',
    hint: {
      degraded: true,
      consecutivePoison: 2,
      consecutiveFast: 2,
      degradedAttempts: 1,
      totalFailures: 2,
      lastAttempt: 2,
      lastErrorCode: 'model_http_400',
    },
  });
  assert.equal(degradedRecovery.degraded_retry, true);
  assert.equal(degradedRecovery.last_error_code, 'model_http_400');
  assert.ok(!('failures' in degradedRecovery));
});
