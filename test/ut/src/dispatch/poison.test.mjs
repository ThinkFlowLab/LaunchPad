import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDegradedDispatchRecovery,
  classifyDispatchPoisonFailure,
  compactDispatchRecoveryForPrompt,
  DEGRADED_INSTRUCTION_MAX_CHARS,
  degradeDispatchFacts,
  evaluatePoisonCircuitBreaker,
  FAST_POISON_MAX_ATTEMPTS,
  isContentModerationDetail,
  PROMPT_RECOVERY_MAX_BYTES,
  shouldDegradeDispatchAttempt,
  SLOW_POISON_MAX_ATTEMPTS,
} from '../../../../dist/dispatch/poison.js';
import { claudeMessage } from '../../../../dist/harness/claude-code-protocol.js';
import { turnFailure } from '../../../../dist/harness/app-server.js';

test('classifyDispatchPoisonFailure separates fast poison, slow poison, harness rejections, and protected transient/account errors', () => {
  // Fast poison: permanent model 4xx (excluding 402 billing and 408/429 transient)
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

  // Fast poison via Codex / Claude Code harnesses when deterministic 4xx, context-limit, or moderation is present
  assert.equal(
    classifyDispatchPoisonFailure('codex_turn_failed', 'badRequest (HTTP 400): invalid request body', 'retry_wait').reason,
    'permanent_model_4xx',
  );
  assert.equal(
    classifyDispatchPoisonFailure('codex_turn_failed', 'contextWindowExceeded: maximum context length exceeded', 'retry_wait').reason,
    'context_too_large',
  );
  assert.equal(
    classifyDispatchPoisonFailure('codex_turn_failed', 'other: DataInspectionFailed', 'retry_wait').reason,
    'content_moderation_rejected',
  );
  assert.equal(
    classifyDispatchPoisonFailure('claude_execution_failed', 'HTTP 400 Bad Request: malformed content', 'retry_wait').reason,
    'permanent_model_4xx',
  );
  assert.equal(
    classifyDispatchPoisonFailure('claude_execution_failed', 'prompt is too long: 250000 tokens > 200000 maximum', 'retry_wait').reason,
    'context_too_large',
  );
  assert.equal(
    classifyDispatchPoisonFailure('claude_execution_failed', 'Output blocked by content_filter', 'retry_wait').reason,
    'content_moderation_rejected',
  );
  assert.equal(
    classifyDispatchPoisonFailure('claude_model_unavailable', 'invalid_request HTTP 400: prompt is too long', 'waiting_configuration').reason,
    'context_too_large',
  );
  assert.equal(
    classifyDispatchPoisonFailure('claude_model_unavailable', 'invalid_request DataInspectionFailed', 'waiting_configuration').reason,
    'content_moderation_rejected',
  );

  // Slow poison safety net: persistent non-transient model/output/decision failures (including agent_turn_limit)
  for (const code of [
    'model_response_invalid',
    'dispatch_decision_invalid',
    'agent_output_invalid',
    'manager_dispatch_failed',
    'model_request_invalid',
    'agent_turn_limit',
  ]) {
    const res = classifyDispatchPoisonFailure(code, 'malformed json payload', 'failed');
    assert.equal(res.tier, 'slow', code);
    assert.equal(res.reason, 'persistent_model_output_failure', code);
    assert.equal(res.maxAttempts, SLOW_POISON_MAX_ATTEMPTS, code);
  }

  // Strictly protected: transient external, infra, environment, billing/auth/config, and cancellation
  const protectedCases = [
    ['model_http_402', 'insufficient balance', 'failed'],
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
    ['dispatch_cancelled', 'cancelled', 'cancelled'],
    ['model_request_invalid', 'waiting config', 'waiting_configuration'],
    ['codex_turn_failed', 'usageLimitExceeded (HTTP 429): too many requests', 'retry_wait'],
    ['codex_turn_failed', 'serverError (HTTP 503): service unavailable', 'retry_wait'],
    ['codex_turn_failed', 'other (HTTP 402): payment required', 'retry_wait'],
    ['codex_turn_failed', 'unknown: connection reset by peer', 'retry_wait'],
    ['claude_execution_failed', 'API overloaded (HTTP 529)', 'retry_wait'],
    ['claude_execution_failed', 'HTTP 429 rate_limit exceeded', 'retry_wait'],
    ['claude_execution_failed', 'billing insufficient_quota HTTP 402', 'retry_wait'],
    ['claude_execution_failed', '', 'retry_wait'],
    ['claude_model_unavailable', 'model not found: claude-unknown', 'waiting_configuration'],
    ['claude_model_unavailable', 'Fixture provider failure', 'waiting_configuration'],
  ];
  for (const [code, detail, state] of protectedCases) {
    const res = classifyDispatchPoisonFailure(code, detail, state);
    assert.equal(res.tier, 'none', `${code} (${state}): ${detail}`);
    assert.equal(res.degradeOnRetry, false, `${code} (${state}): ${detail}`);
  }
});

test('claudeMessage and turnFailure wire shapes map real Claude Code 2.1.319 and Codex 0.166.0 rejections accurately', () => {
  const sid = '11111111-1111-4111-8111-111111111111';

  // Real Claude Code 2.1.319 HTTP 400 wire shape (`error: "unknown"` + `api_error_status: 400` + `"API Error: 400 ..."`)
  const claude400 = claudeMessage({
    type: 'assistant',
    session_id: sid,
    error: 'unknown',
    api_error_status: 400,
    message: { id: 'm-400', content: [{ type: 'text', text: 'API Error: 400 Bad Request' }] },
  });
  assert.equal(claude400.error, 'execution');
  assert.equal(claude400.error_status, 400);
  assert.equal(
    classifyDispatchPoisonFailure('claude_execution_failed', claude400.error_detail, 'retry_wait').reason,
    'permanent_model_4xx',
  );

  // Real Claude Code 2.1.319 HTTP 400 moderation rejection
  const claudeMod = claudeMessage({
    type: 'assistant',
    session_id: sid,
    error: 'unknown',
    api_error_status: 400,
    message: { id: 'm-mod', content: [{ type: 'text', text: 'API Error: 400 Output data may contain inappropriate content.' }] },
  });
  assert.equal(claudeMod.error, 'execution');
  assert.equal(
    classifyDispatchPoisonFailure('claude_execution_failed', claudeMod.error_detail, 'retry_wait').reason,
    'content_moderation_rejected',
  );

  // Claude Code `result` frame without `api_error_status` carrying `"API Error: 400 ..."`
  const claudeResult400 = claudeMessage({
    type: 'result',
    session_id: sid,
    subtype: 'success',
    is_error: true,
    num_turns: 1,
    result: 'API Error: 400 Bad Request',
  });
  assert.equal(claudeResult400.fault, 'execution');
  assert.equal(
    classifyDispatchPoisonFailure('claude_execution_failed', claudeResult400.fault_detail, 'retry_wait').reason,
    'permanent_model_4xx',
  );

  // Claude Code protected statuses via `api_error_status` (429 / 500 / 402 / 404 model not found)
  const claude429 = claudeMessage({
    type: 'assistant',
    session_id: sid,
    error: 'unknown',
    api_error_status: 429,
    message: { id: 'm-429', content: [{ type: 'text', text: 'API Error: 429 Too Many Requests' }] },
  });
  assert.equal(claude429.error, 'rate_limit');
  assert.equal(classifyDispatchPoisonFailure('claude_rate_limited', claude429.error_detail, 'retry_wait').tier, 'none');

  const claude500 = claudeMessage({
    type: 'assistant',
    session_id: sid,
    error: 'unknown',
    api_error_status: 500,
    message: { id: 'm-500', content: [{ type: 'text', text: 'API Error: 500 Internal Server Error' }] },
  });
  assert.equal(claude500.error, 'transport');
  assert.equal(classifyDispatchPoisonFailure('claude_transport_error', claude500.error_detail, 'retry_wait').tier, 'none');

  const claude402 = claudeMessage({
    type: 'assistant',
    session_id: sid,
    error: 'unknown',
    api_error_status: 402,
    message: { id: 'm-402', content: [{ type: 'text', text: 'API Error: 402 Payment Required' }] },
  });
  assert.equal(claude402.error, 'authentication');
  assert.equal(classifyDispatchPoisonFailure('claude_authentication_failed', claude402.error_detail, 'waiting_configuration').tier, 'none');

  const claude404Model = claudeMessage({
    type: 'assistant',
    session_id: sid,
    error: 'unknown',
    api_error_status: 404,
    message: { id: 'm-404', content: [{ type: 'text', text: 'API Error: 404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-missing"}}' }] },
  });
  assert.equal(claude404Model.error, 'model');
  assert.equal(classifyDispatchPoisonFailure('claude_model_unavailable', claude404Model.error_detail, 'waiting_configuration').tier, 'none');

  // Legacy fixture `invalid_request` without `api_error_status` keeps `claude_model_unavailable`
  const assistantErr = claudeMessage({
    type: 'assistant',
    session_id: sid,
    error: 'invalid_request',
    message: { id: 'm1', content: [{ type: 'text', text: 'Fixture provider failure' }] },
  });
  assert.equal(assistantErr.error, 'model');
  assert.equal(classifyDispatchPoisonFailure('claude_model_unavailable', assistantErr.error_detail, 'waiting_configuration').tier, 'none');

  // Real Codex 0.166.0 wire shapes via `turnFailure()`
  // 1) Generic HTTP 400 collapsed to `other` with gateway fallback status
  const codex400Gateway = turnFailure(
    { error: { message: '{"error":{"message":"Bad Request"}}', codexErrorInfo: 'other' } },
    s => s,
    { status: 400, detail: 'Bad Request' },
  );
  assert.equal(codex400Gateway.code, 'codex_turn_failed');
  assert.match(codex400Gateway.detail, /^other \(HTTP 400\):/);
  assert.equal(classifyDispatchPoisonFailure(codex400Gateway.code, codex400Gateway.detail, codex400Gateway.state).reason, 'permanent_model_4xx');

  // 2) Generic HTTP 400 collapsed to `other` in local_config mode (no gateway fallback)
  const codex400Local = turnFailure(
    { error: { message: '{"error":{"message":"Bad Request"}}', codexErrorInfo: 'other' } },
    s => s,
  );
  assert.equal(classifyDispatchPoisonFailure(codex400Local.code, codex400Local.detail, codex400Local.state).reason, 'permanent_model_4xx');

  // 3) Unexpected 422 wrapped as `httpConnectionFailed: { httpStatusCode: 422 }` (must NOT be shadowed by `connection`)
  const codex422 = turnFailure(
    { error: { message: 'unexpected status 422 Unprocessable Entity', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 422 } } } },
    s => s,
  );
  assert.match(codex422.detail, /^httpConnectionFailed \(HTTP 422\):/);
  assert.equal(classifyDispatchPoisonFailure(codex422.code, codex422.detail, codex422.state).reason, 'permanent_model_4xx');

  // 4) 422 with moderation body maps to content_moderation_rejected
  const codex422Mod = turnFailure(
    { error: { message: 'DataInspectionFailed', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 422 } } } },
    s => s,
  );
  assert.equal(classifyDispatchPoisonFailure(codex422Mod.code, codex422Mod.detail, codex422Mod.state).reason, 'content_moderation_rejected');

  // 5) 503 wrapped as `httpConnectionFailed: { httpStatusCode: 503 }` stays protected
  const codex503 = turnFailure(
    { error: { message: 'Service Unavailable', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } } },
    s => s,
  );
  assert.equal(classifyDispatchPoisonFailure(codex503.code, codex503.detail, codex503.state).tier, 'none');

  // 6) Pure transport disconnect `httpConnectionFailed` (no httpStatusCode) ignores gateway fallback and stays protected
  const codexDisconnect = turnFailure(
    { error: { message: 'error sending request for url', codexErrorInfo: 'httpConnectionFailed' } },
    s => s,
    { status: 400, detail: 'stale' },
  );
  assert.ok(!codexDisconnect.detail.includes('HTTP 400'));
  assert.equal(classifyDispatchPoisonFailure(codexDisconnect.code, codexDisconnect.detail, codexDisconnect.state).tier, 'none');

  // 7) `invalidPrompt` and `contextWindowExceeded` (no HTTP status) classify as fast poison
  const codexInvalidPrompt = turnFailure({ error: { message: 'invalid request payload', codexErrorInfo: 'invalidPrompt' } }, s => s);
  assert.equal(classifyDispatchPoisonFailure(codexInvalidPrompt.code, codexInvalidPrompt.detail, codexInvalidPrompt.state).reason, 'permanent_model_4xx');

  const codexCtx = turnFailure({ error: { message: 'too many tokens', codexErrorInfo: 'contextWindowExceeded' } }, s => s);
  assert.equal(classifyDispatchPoisonFailure(codexCtx.code, codexCtx.detail, codexCtx.state).reason, 'context_too_large');

  // 8) Auth / billing via gateway fallback on `other` remain strictly protected
  const codex401 = turnFailure({ error: { message: 'Unauthorized', codexErrorInfo: 'other' } }, s => s, { status: 401, detail: 'bad key' });
  assert.equal(codex401.code, 'codex_authentication_failed');
  assert.equal(classifyDispatchPoisonFailure(codex401.code, codex401.detail, codex401.state).tier, 'none');

  const codex402 = turnFailure({ error: { message: 'Payment Required', codexErrorInfo: 'other' } }, s => s, { status: 402, detail: 'no balance' });
  assert.equal(classifyDispatchPoisonFailure(codex402.code, codex402.detail, codex402.state).tier, 'none');
});

test('shouldDegradeDispatchAttempt and evaluatePoisonCircuitBreaker enforce budgets, require degraded rescue, and reset across transient faults', () => {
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
  const legacyNoDegrade = evaluatePoisonCircuitBreaker(legacyHist, { code: 'model_http_400', detail: 'DataInspectionFailed', errorState: 'failed', degraded: false });
  assert.deepEqual([legacyNoDegrade.trip, legacyNoDegrade.nextAttemptDegraded], [false, true]);
  const legacyDegradedFail = evaluatePoisonCircuitBreaker(legacyHist, { code: 'model_http_400', detail: 'DataInspectionFailed', errorState: 'failed', degraded: true });
  assert.deepEqual([legacyDegradedFail.trip, legacyDegradedFail.degradedAttempts], [true, 1]);

  // Slow tier lifecycle: 1 normal -> 2 normal -> 3 degraded -> 4 degraded -> 5 degraded -> trip
  let slowHist = [];
  for (let attempt = 1; attempt <= 5; attempt++) {
    const hint = shouldDegradeDispatchAttempt(slowHist);
    assert.equal(hint.degraded, attempt >= 3, `attempt ${attempt} degraded`);
    const evalRes = evaluatePoisonCircuitBreaker(slowHist, {
      code: 'agent_turn_limit',
      detail: 'ran out of turns',
      errorState: 'failed',
      degraded: hint.degraded,
    });
    assert.equal(evalRes.trip, attempt === 5, `attempt ${attempt} trip`);
    slowHist = [
      { attempt, error: { code: 'agent_turn_limit', detail: 'ran out of turns', poison_tier: 'slow', ...(hint.degraded ? { degraded: true } : {}) } },
      ...slowHist,
    ];
  }
});

test('degradeDispatchFacts preserves exact structured facts across all real event producers while stripping free text', () => {
  // 1. Event trigger (`src/triggers/engine.ts`) with long operator-authored instruction
  const longInstruction = 'Check release readiness: ' + 'step '.repeat(500); // ~2525 chars (< 4000)
  const triggerDegraded = degradeDispatchFacts({
    event_type: 'issue_comment.created',
    repository: 'owner/repo',
    actor: 'alice',
    issue_number: 88,
    body_excerpt: 'STRIP_TRIGGER_BODY',
    comment_body_excerpt: 'STRIP_TRIGGER_COMMENT',
    trigger_id: 'trig-9',
    trigger_name: 'Release triage rule',
    instruction: longInstruction,
  });
  assert.equal(triggerDegraded.trigger_id, 'trig-9');
  assert.equal(triggerDegraded.trigger_name, 'Release triage rule');
  assert.equal(triggerDegraded.instruction, longInstruction.trim());
  assert.equal(triggerDegraded.instruction_truncated, undefined);
  assert.ok(!JSON.stringify(triggerDegraded).includes('STRIP_TRIGGER_'));

  // Instruction over 4000 chars is explicitly marked truncated
  const overInstruction = degradeDispatchFacts({ instruction: 'A'.repeat(DEGRADED_INSTRUCTION_MAX_CHARS + 50) });
  assert.equal(overInstruction.instruction.length, DEGRADED_INSTRUCTION_MAX_CHARS);
  assert.equal(overInstruction.instruction_truncated, true);

  // 2. Bot PR checks_failed, conflicted, patrol (`src/review/bot-pr-wake.ts`)
  const checksDegraded = degradeDispatchFacts({
    event: 'workflow_run',
    action: 'completed',
    actor: 'alice',
    bot_pull_request: true,
    pr_number: 77,
    head_sha: 'b'.repeat(40),
    root_issue_number: 12,
    merge_group: true,
    merge_group_sha: 'c'.repeat(40),
    merge_group_branch: 'gh-readonly-queue/main/pr-77-ccccccc',
    merge_group_base_ref: 'main',
    dequeued_reason: 'CI_FAILURE',
    object: { number: 77, title: 'Fix bug', state: 'open', body_excerpt: 'STRIP_PR_BODY' },
    check: {
      source: 'workflow_run',
      name: 'CI / unit',
      workflow_name: 'CI',
      run_or_suite_id: '555',
      workflow_run_id: 555,
      check_suite_id: 666,
      check_run_id: null,
      attempt: 2,
      conclusion: 'failure',
      url: 'https://github.example/runs/555',
      summary: 'Unit shard failed',
      failed_jobs: [{ id: 10, name: 'unit-1', conclusion: 'failure', failed_steps: ['npm test'] }],
    },
    revisions: {
      for_checks_or_conflicts: 3,
      for_checks_failed: 2,
      for_conflicts: 1,
      for_patrol: 1,
      for_requests: 2,
      for_this_author: 0,
      rounds_truncated: false,
      rounds: [{
        round: 1,
        task_id: 't-1',
        task_round: 2,
        status: 'pr_opened',
        role: 'dev',
        triggers: ['pull_request.checks_failed', 'pull_request.conflicted'],
        head_sha: 'b'.repeat(40),
        published_sha: 'e'.repeat(40),
        no_changes: false,
        error_code: null,
        goal: 'STRIP_ROUND_GOAL',
        summary: 'STRIP_ROUND_SUMMARY',
        created_at: '2026-12-31T00:00:00.000Z',
        updated_at: '2026-12-31T00:05:00.000Z',
      }],
      has_new_human_comments: true,
      human_comments_since_first_revision: 1,
      new_human_comments: [{ type: 'comment', id: 'c1', author: 'bob', body_excerpt: 'STRIP_HUMAN_COMMENT' }],
    },
  });
  assert.equal(checksDegraded.pr_number, 77);
  assert.equal(checksDegraded.root_issue_number, 12);
  assert.equal(checksDegraded.merge_group_base_ref, 'main');
  assert.equal(checksDegraded.dequeued_reason, 'CI_FAILURE');
  assert.equal(checksDegraded.check.workflow_run_id, 555);
  assert.equal(checksDegraded.check.failed_jobs[0].name, 'unit-1');
  assert.deepEqual(checksDegraded.check.failed_jobs[0].failed_steps, ['npm test']);
  assert.equal(checksDegraded.revisions.for_checks_or_conflicts, 3);
  assert.equal(checksDegraded.revisions.for_checks_failed, 2);
  assert.equal(checksDegraded.revisions.for_conflicts, 1);
  assert.equal(checksDegraded.revisions.for_patrol, 1);
  assert.equal(checksDegraded.revisions.rounds[0].task_round, 2);
  assert.equal(checksDegraded.revisions.rounds[0].role, 'dev');
  assert.deepEqual(checksDegraded.revisions.rounds[0].triggers, ['pull_request.checks_failed', 'pull_request.conflicted']);
  assert.equal(checksDegraded.revisions.rounds[0].published_sha, 'e'.repeat(40));
  assert.equal(checksDegraded.revisions.rounds[0].no_changes, false);
  assert.equal(checksDegraded.revisions.rounds[0].error_code, null);
  assert.equal(checksDegraded.revisions.has_new_human_comments, true);
  assert.equal(checksDegraded.revisions.new_human_comments[0].body_omitted, true);
  assert.ok(!JSON.stringify(checksDegraded).includes('STRIP_PR_BODY'));
  assert.ok(!JSON.stringify(checksDegraded).includes('STRIP_ROUND_GOAL'));
  assert.ok(!JSON.stringify(checksDegraded).includes('STRIP_ROUND_SUMMARY'));
  assert.ok(!JSON.stringify(checksDegraded).includes('STRIP_HUMAN_COMMENT'));

  const conflictAndPatrol = degradeDispatchFacts({
    pr_number: 77,
    root_issue_number: 12,
    internal_patrol: true,
    no_external_notifications: true,
    changes_since_last_check: ['conflicted', 'environment_or_policy_changed'],
    environment_changes: ['capability_ceiling:comment->develop'],
    conflict: {
      pr_number: 77,
      head_sha: 'b'.repeat(40),
      head_ref: 'bot/issue-12',
      base_sha: 'd'.repeat(40),
      base_ref: 'main',
      mergeable: false,
      mergeable_state: 'dirty',
      detected_via: 'reconcile',
      url: 'https://github.example/pull/77',
    },
    patrol: {
      is_conflicted: true,
      mergeable: false,
      mergeable_state: 'dirty',
      base_moved: true,
      previous_base_sha: 'e'.repeat(40),
      current_base_sha: 'd'.repeat(40),
      checks_pending: false,
      failed_checks: [{ name: 'unit', conclusion: 'failure', url: 'https://github.example/runs/1' }],
      unresolved_changes_requested: [{ id: 91, author: 'bob', body: 'STRIP_REVIEW_BODY' }],
      stalled_tasks: [{ task_id: 't-stalled', status: 'retry_wait' }],
      last_pr_task: { task_id: 't-last', status: 'pr_opened' },
    },
  });
  assert.equal(conflictAndPatrol.conflict.base_ref, 'main');
  assert.equal(conflictAndPatrol.conflict.mergeable_state, 'dirty');
  assert.equal(conflictAndPatrol.patrol.base_moved, true);
  assert.equal(conflictAndPatrol.patrol.failed_checks[0].name, 'unit');
  assert.equal(conflictAndPatrol.patrol.unresolved_changes_requested[0].body_omitted, true);
  assert.equal(conflictAndPatrol.patrol.stalled_tasks[0].task_id, 't-stalled');
  assert.deepEqual(conflictAndPatrol.environment_changes, ['capability_ceiling:comment->develop']);
  assert.ok(!JSON.stringify(conflictAndPatrol).includes('STRIP_REVIEW_BODY'));

  // 3. Actions failure (`src/actions/analysis.ts`) with real `job_id`, `log_problem`, `output_tail`
  const actionsDegraded = degradeDispatchFacts({
    run: { id: 901, attempt: 2, workflow: 'Release', tag_run: true, tag: 'v1.2.3', head_sha: 'a'.repeat(40), url: 'https://github.example/runs/901' },
    failed_jobs: [{ job_id: 444555, name: 'build-linux', log_problem: 'truncated', output_tail: 'STRIP_RAW_JOB_LOG_OUTPUT' }],
  });
  assert.equal(actionsDegraded.run.tag_run, true);
  assert.equal(actionsDegraded.run.tag, 'v1.2.3');
  assert.equal(actionsDegraded.failed_jobs[0].job_id, 444555);
  assert.equal(actionsDegraded.failed_jobs[0].log_problem, 'truncated');
  assert.equal(actionsDegraded.failed_jobs[0].output_tail_omitted, true);
  assert.ok(!JSON.stringify(actionsDegraded).includes('STRIP_RAW_JOB_LOG_OUTPUT'));

  // 4. Same-head blocking (`src/review/blocking-state.ts`) with real `needs_human` & `pending_blockers_total`
  const blockingDegraded = degradeDispatchFacts({
    bot_review_blocking: {
      blocking: true,
      head_sha: 'a'.repeat(40),
      has_changes_requested: true,
      has_blocking_check_run: true,
      pending_blockers_total: 7,
      pending_blockers: [{ title: 'STRIP_BLOCKER_TITLE', severity: 'high', needs_human: true, path: 'src/a.ts' }],
    },
  });
  assert.equal(blockingDegraded.bot_review_blocking.pending_blockers_total, 7);
  assert.equal(blockingDegraded.bot_review_blocking.pending_blockers[0].needs_human, true);
  assert.equal(blockingDegraded.bot_review_blocking.pending_blockers[0].severity, 'high');
  assert.equal(blockingDegraded.bot_review_blocking.pending_blockers[0].path, 'src/a.ts');
  assert.equal(blockingDegraded.bot_review_blocking.pending_blockers[0].title_omitted, true);
  assert.ok(!JSON.stringify(blockingDegraded).includes('STRIP_BLOCKER_TITLE'));

  // 5. PR overlap (`src/review/pr-overlap.ts`) with real `active_development_tasks` / `task_id` / `open_bot_pull_requests`
  const overlapDegraded = degradeDispatchFacts({
    event: 'review_overlap',
    review_task_id: 'rev-task-1',
    overlap_reasons: ['Both PRs modify src/dispatch/worker.ts'],
    linked_pull_request: {
      number: 205,
      title: 'Human fix',
      state: 'open',
      author: 'carol',
      body_excerpt: 'STRIP_OVERLAP_PR_BODY',
      draft: false,
      head: 'f'.repeat(40),
      base: 'main',
      url: 'https://github.example/pull/205',
      matched_by: 'review_overlap',
      linked_issue_number: 58,
    },
    active_development_tasks: [{
      task_id: 'dev-task-9',
      status: 'running',
      kind: 'task.request',
      object_type: 'issue',
      object_number: 58,
      target_ref: 'main',
      summary: 'STRIP_LONG_TASK_SUMMARY',
      bot_pr_number: 201,
      root_issue_number: 58,
      created_at: '2026-12-31T00:00:00.000Z',
    }],
    open_bot_pull_requests: [{
      number: 201,
      branch: 'bot/issue-58',
      head_sha: 'a'.repeat(40),
      base_ref: 'main',
      title: 'STRIP_BOT_PR_TITLE',
      html_url: 'https://github.example/pull/201',
      draft: false,
      root_issue_number: 58,
      source_task_id: 'dev-task-9',
      source_task_status: 'running',
    }],
    repository_active_work: {
      active_development_tasks: [{ task_id: 'dev-task-9', status: 'running', object_number: 58 }],
      open_bot_pull_requests: [{ number: 201, branch: 'bot/issue-58', root_issue_number: 58 }],
    },
  });
  assert.equal(overlapDegraded.review_task_id, 'rev-task-1');
  assert.deepEqual(overlapDegraded.overlap_reasons, ['Both PRs modify src/dispatch/worker.ts']);
  assert.equal(overlapDegraded.linked_pull_request.matched_by, 'review_overlap');
  assert.equal(overlapDegraded.linked_pull_request.linked_issue_number, 58);
  assert.equal(overlapDegraded.linked_pull_request.body_omitted, true);
  assert.equal(overlapDegraded.active_development_tasks[0].task_id, 'dev-task-9');
  assert.equal(overlapDegraded.active_development_tasks[0].bot_pr_number, 201);
  assert.equal(overlapDegraded.open_bot_pull_requests[0].number, 201);
  assert.equal(overlapDegraded.repository_active_work.active_development_tasks[0].task_id, 'dev-task-9');
  assert.ok(!JSON.stringify(overlapDegraded).includes('STRIP_OVERLAP_PR_BODY'));
  assert.ok(!JSON.stringify(overlapDegraded).includes('STRIP_LONG_TASK_SUMMARY'));

  // 6. Review published, development stopped & carried requests (`src/review/development.ts`)
  const devLifecycle = degradeDispatchFacts({
    review_task: 'rev-10',
    carried_from: 'dev-10',
    review: {
      summary: 'STRIP_REV_SUMMARY',
      recommendation: 'STRIP_REV_REC',
      conclusion: 'ready_for_development',
      actionable_findings: 3,
    },
    development: {
      task_id: 'dev-10',
      status: 'waiting_permission',
      label: 'bot-develop',
      labeled_by: 'alice',
      bot_pull_request: false,
      detail: '开发标签已移除',
      assignees: ['alice'],
      claims: {
        assignees: [{ login: 'alice', assigned_by: 'bot', by_bot: true }],
        pull_requests: [{
          number: 309,
          repository: 'other/fork',
          title: 'External fix PR',
          author: 'carol',
          draft: false,
          url: 'https://github.example/other/fork/pull/309',
          closes: true,
        }],
        unavailable: 'comments: github_rate_limited',
        comments: [{ id: 'c1', author: 'bob', body: 'STRIP_CLAIM_COMMENT' }],
      },
    },
    requests: [{ type: 'comment', id: '777', author: 'bob', author_id: '42', body: 'STRIP_CARRIED_REQ_BODY', url: 'https://github.example/c/777' }],
  });
  assert.equal(devLifecycle.review_task, 'rev-10');
  assert.equal(devLifecycle.carried_from, 'dev-10');
  assert.equal(devLifecycle.review.conclusion, 'ready_for_development');
  assert.equal(devLifecycle.review.actionable_findings, 3);
  assert.equal(devLifecycle.review.body_omitted, true);
  assert.equal(devLifecycle.development.task_id, 'dev-10');
  assert.equal(devLifecycle.development.status, 'waiting_permission');
  assert.equal(devLifecycle.development.bot_pull_request, false);
  assert.equal(devLifecycle.development.claims.assignees[0].by_bot, true);
  assert.equal(devLifecycle.development.claims.pull_requests[0].number, 309);
  assert.equal(devLifecycle.development.claims.pull_requests[0].repository, 'other/fork');
  assert.equal(devLifecycle.development.claims.pull_requests[0].title, 'External fix PR');
  assert.equal(devLifecycle.development.claims.pull_requests[0].closes, true);
  assert.equal(devLifecycle.development.claims.unavailable, 'comments: github_rate_limited');
  assert.equal(devLifecycle.development.claims.comments_omitted, true);
  assert.equal(devLifecycle.requests[0].id, '777');
  assert.equal(devLifecycle.requests[0].body_omitted, true);
  assert.ok(!JSON.stringify(devLifecycle).includes('STRIP_'));
});

test('compactDispatchRecoveryForPrompt bounds bloated failure history and buildDegradedDispatchRecovery omits error details', () => {
  const hugeDetail = 'X'.repeat(2000);
  const bloated = {
    failures: Array.from({ length: 8 }, (_, idx) => ({
      attempt: 20 - idx,
      created_at: '2026-12-31T00:00:00.000Z',
      error: { code: 'model_http_503', detail: hugeDetail },
      next_run_at: 123456,
      report: idx % 3 === 0 ? 1 : 0,
      ref: `dispatch_failures:e1:${20 - idx}`,
    })),
    next_before_attempt: 13,
    history_entry: '/api/repositories/101/dispatch/e1',
    reports: Array.from({ length: 10 }, (_, idx) => ({
      attempt: 18 - idx,
      created_at: '2026-12-31T00:00:00.000Z',
      error: { code: 'model_http_503', detail: hugeDetail },
      next_run_at: 123456,
      ref: `dispatch_failures:e1:${18 - idx}`,
    })),
    instruction: 'Prior attempts failed.',
  };

  assert.ok(Buffer.byteLength(JSON.stringify(bloated)) > 30_000);
  const compacted = compactDispatchRecoveryForPrompt(bloated);
  assert.ok(Buffer.byteLength(JSON.stringify(compacted)) <= PROMPT_RECOVERY_MAX_BYTES);
  assert.equal(compacted.failures[0].attempt, 20);
  assert.equal(compacted.failures[0].error.code, 'model_http_503');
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
