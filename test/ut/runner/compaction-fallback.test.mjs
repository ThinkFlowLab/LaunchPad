import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPACTION_SUMMARY_MAX_TOKENS,
  MAX_FALLBACK_SUMMARY_CHARS,
  SERVICE_COMPACTION_SUMMARY_MAX_TOKENS,
  SERVICE_TURN_MAX_CONTEXT_TOKENS,
  buildDeterministicFallbackCompaction,
  classifyCompactionError,
  computeCompactionSettings,
  computeCompactionSummaryReserve,
  installCompactionSafeguard,
  isEmptyCompactionSummary,
  selectCompactionModelOptions,
  supportsCompactionThinkingBound,
} from '../../../runner/compaction-fallback.mjs';

test('computeCompactionSettings coordinates reserveTokens and keepRecentTokens with output reserve while respecting explicit overrides', () => {
  // Default 128k context + 32768 output reserve raises proactive compaction reserve to 32768.
  const std = computeCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, {
    contextWindow: 128000,
    outputReserve: 32768,
  });
  assert.equal(std.reserveTokens, 32768);
  assert.equal(std.keepRecentTokens, 20000);

  // Huge 1M context + 393216 output reserve caps proactive reserve at 32768 (does not compact prematurely at 600k).
  const huge = computeCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, {
    contextWindow: 1048576,
    outputReserve: 393216,
  });
  assert.equal(huge.reserveTokens, 32768);
  assert.equal(huge.keepRecentTokens, 20000);

  // Small 32k context caps reserveTokens to 30% (9600) and keepRecentTokens to 40% of remaining (8960).
  const small = computeCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, {
    contextWindow: 32000,
    outputReserve: 16000,
  });
  assert.equal(small.reserveTokens, 9600);
  assert.equal(small.keepRecentTokens, 8960);

  // Explicit user settings are preserved verbatim.
  const explicit = computeCompactionSettings({ enabled: true, reserveTokens: 12000, keepRecentTokens: 9000 }, {
    contextWindow: 128000,
    outputReserve: 32768,
    hasExplicitReserve: true,
    hasExplicitKeepRecent: true,
  });
  assert.equal(explicit.reserveTokens, 12000);
  assert.equal(explicit.keepRecentTokens, 9000);

  // Summary reserve coordinates cleanly across window sizes.
  assert.equal(computeCompactionSummaryReserve({ contextWindow: 128000, outputReserve: 32768 }), 16384);
  assert.equal(computeCompactionSummaryReserve({ contextWindow: 32768, outputReserve: 16384 }), 4096);
});

test('computeCompactionSettings bounds proactive compaction trigger on wide-context service turns while keeping explicit overrides authoritative (#537)', () => {
  assert.equal(SERVICE_TURN_MAX_CONTEXT_TOKENS, 160000);
  assert.equal(COMPACTION_SUMMARY_MAX_TOKENS, 32768);
  assert.equal(SERVICE_COMPACTION_SUMMARY_MAX_TOKENS, 12288);

  // 600K and 1M wide-context service turns trigger proactive compaction at 160K instead of waiting until ~567K–1M.
  for (const [contextWindow, outputReserve] of [[600000, 65536], [1048576, 393216]]) {
    const wide = computeCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, {
      contextWindow,
      outputReserve,
      serviceTurn: true,
    });
    assert.equal(contextWindow - wide.reserveTokens, SERVICE_TURN_MAX_CONTEXT_TOKENS);
    assert.equal(wide.keepRecentTokens, 20000);
  }

  // Standard 128K and small 32K service turns keep existing reserves unchanged.
  const stdService = computeCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, {
    contextWindow: 128000,
    outputReserve: 32768,
    serviceTurn: true,
  });
  assert.equal(stdService.reserveTokens, 32768);
  assert.equal(stdService.keepRecentTokens, 20000);

  const smallService = computeCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, {
    contextWindow: 32000,
    outputReserve: 16000,
    serviceTurn: true,
  });
  assert.equal(smallService.reserveTokens, 9600);
  assert.equal(smallService.keepRecentTokens, 8960);

  // Explicit user/modelOverrides settings always override the service-turn ceiling.
  const explicitWide = computeCompactionSettings({ enabled: true, reserveTokens: 24000, keepRecentTokens: 15000 }, {
    contextWindow: 1048576,
    outputReserve: 65536,
    hasExplicitReserve: true,
    hasExplicitKeepRecent: true,
    serviceTurn: true,
  });
  assert.equal(explicitWide.reserveTokens, 24000);
  assert.equal(explicitWide.keepRecentTokens, 15000);

  // Custom maxContextTokens overrides the default trigger cap cleanly.
  const customCap = computeCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, {
    contextWindow: 600000,
    outputReserve: 32768,
    maxContextTokens: 128000,
  });
  assert.equal(600000 - customCap.reserveTokens, 128000);
  assert.equal(customCap.keepRecentTokens, 20000);
});

test('selectCompactionModelOptions scopes lower summary cap to service turns with bounded or non-reasoning output and keeps 32K headroom for project roles and unbounded chat-completions reasoning', () => {
  // Project role (serviceTurn: false) retains 32768 headroom while capping runaway catalog ceilings.
  const highCap = selectCompactionModelOptions(
    { id: 'deepseek-flash', api: 'openai-completions', maxTokens: 393216, reasoning: true },
    'medium',
    { 'x-custom': '1' },
  );
  assert.equal(highCap.model.maxTokens, COMPACTION_SUMMARY_MAX_TOKENS);
  assert.equal(highCap.thinkingLevel, 'low');
  assert.deepEqual(highCap.headers, { 'x-custom': '1', 'x-bot-compaction': '1' });

  // Smaller admin/catalog ceiling is preserved, not inflated.
  const smallCap = selectCompactionModelOptions(
    { id: 'small', api: 'openai-completions', maxTokens: 4096, reasoning: false },
    'medium',
    undefined,
  );
  assert.equal(smallCap.model.maxTokens, 4096);
  assert.equal(smallCap.thinkingLevel, 'medium');

  // Service turn on a wire-bounded reasoning API (anthropic-messages / openai-responses) uses 12288 + low thinking.
  const svcAnthropic = selectCompactionModelOptions(
    { id: 'claude-sonnet', api: 'anthropic-messages', maxTokens: 65536, reasoning: true },
    undefined,
    undefined,
    { serviceTurn: true },
  );
  assert.equal(svcAnthropic.model.maxTokens, SERVICE_COMPACTION_SUMMARY_MAX_TOKENS);
  assert.equal(svcAnthropic.thinkingLevel, 'low');

  // Runtime-observed thinking on a wire-bounded API promotes model.reasoning=true and lowers thinkingLevel to low.
  const observed = selectCompactionModelOptions(
    { id: 'custom-v1', api: 'anthropic-messages', maxTokens: 32768, reasoning: false },
    'high',
    undefined,
    { observedReasoning: true, serviceTurn: true },
  );
  assert.equal(observed.model.maxTokens, SERVICE_COMPACTION_SUMMARY_MAX_TOKENS);
  assert.equal(observed.model.reasoning, true);
  assert.equal(observed.thinkingLevel, 'low');

  // Default openai-completions with supportsReasoningEffort: false cannot enforce reasoning_effort='low' on the wire:
  // reasoning and observed-reasoning models keep full 32768 summary room so unbounded chain-of-thought does not truncate summaries.
  const unboundedChatModel = {
    id: 'deepseek-flash',
    api: 'openai-completions',
    maxTokens: 65536,
    reasoning: true,
    compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false },
  };
  assert.equal(supportsCompactionThinkingBound(unboundedChatModel), false);
  const svcUnboundedReasoning = selectCompactionModelOptions(unboundedChatModel, 'medium', undefined, { serviceTurn: true });
  assert.equal(svcUnboundedReasoning.model.maxTokens, COMPACTION_SUMMARY_MAX_TOKENS);
  assert.equal(svcUnboundedReasoning.thinkingLevel, 'medium');

  const svcUnboundedObserved = selectCompactionModelOptions(
    { ...unboundedChatModel, reasoning: false },
    'medium',
    undefined,
    { observedReasoning: true, serviceTurn: true },
  );
  assert.equal(svcUnboundedObserved.model.maxTokens, COMPACTION_SUMMARY_MAX_TOKENS);
  assert.equal(svcUnboundedObserved.model.reasoning, false);

  // Non-reasoning model on openai-completions (supportsReasoningEffort: false) in a serviceTurn safely uses the tighter 12288 cap.
  const svcNonReasoningChat = selectCompactionModelOptions(
    { ...unboundedChatModel, reasoning: false },
    undefined,
    undefined,
    { observedReasoning: false, serviceTurn: true },
  );
  assert.equal(svcNonReasoningChat.model.maxTokens, SERVICE_COMPACTION_SUMMARY_MAX_TOKENS);

  // Explicit off/minimal/low thinking levels are preserved on wire-bounded reasoning models.
  for (const level of ['off', 'minimal', 'low']) {
    const kept = selectCompactionModelOptions(
      { id: 'r1', api: 'anthropic-messages', maxTokens: 65536, reasoning: true },
      level,
      undefined,
      { serviceTurn: true },
    );
    assert.equal(kept.thinkingLevel, level, `explicit thinkingLevel=${level} must not be inflated`);
  }
});

test('isEmptyCompactionSummary and classifyCompactionError separate fallback-eligible failures from fatal and abort errors', () => {
  assert.equal(isEmptyCompactionSummary(''), true);
  assert.equal(isEmptyCompactionSummary('\n\n<read-files>\nsrc/a.ts\n</read-files>'), true);
  assert.equal(isEmptyCompactionSummary('---\n\n**Turn Context (split turn):**\n\n'), true);
  assert.equal(isEmptyCompactionSummary('## Goal\nFix issue #1517'), false);

  const aborted = new AbortController();
  aborted.abort();
  assert.equal(classifyCompactionError(new Error('anything'), aborted.signal), 'abort');
  assert.equal(classifyCompactionError(new Error('Compaction cancelled')), 'abort');

  // Fatal errors MUST NOT degrade.
  for (const msg of [
    '401 Unauthorized',
    '403 Forbidden: model_authentication_failed',
    'insufficient_quota: billing limit reached',
    'agent_turn_limit exceeded',
    'role_budget_exhausted',
    'maintenance_paused',
    'run_token_revoked',
    'model_configuration_changed',
  ]) {
    assert.equal(classifyCompactionError(new Error(msg)), 'fatal', msg);
  }

  assert.equal(classifyCompactionError(new Error('Summarization failed: generation hit the token cap and the summary is incomplete')), 'summary_length_or_empty');
  assert.equal(classifyCompactionError(new Error('Summarization returned empty summary text')), 'summary_length_or_empty');
  assert.equal(classifyCompactionError(new Error('Summarization failed: 529 overloaded')), 'transient_unretried');
  assert.equal(classifyCompactionError(new Error('Summarization failed: 408 request timeout')), 'transient_unretried');
  assert.equal(classifyCompactionError(new Error('Summarization failed: 503 service unavailable')), 'fallbackable');
  assert.equal(classifyCompactionError(new Error('Summarization failed: 413 context_length_exceeded')), 'fallbackable');
});

test('buildDeterministicFallbackCompaction preserves original request, prior summary, tool result handles, file lists, redaction and size cap', () => {
  const secret = 'super-secret-token-value';
  const preparation = {
    firstKeptEntryId: 'entry-keep-1',
    tokensBefore: 142000,
    previousSummary: '## Goal\nEarlier checkpoint summary\n\n<read-files>\nold.ts\n</read-files>',
    fileOps: { read: new Set(['src/a.ts']), written: new Set(['src/b.ts']), edited: new Set() },
    messagesToSummarize: [
      { role: 'user', content: [{ type: 'text', text: `Fix issue #1517 without leaking ${secret}` }] },
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'c1', name: 'read_file', arguments: { path: 'src/c.ts' } },
          { type: 'toolCall', id: 'c2', name: 'write_file', arguments: { path: 'src/d.ts', content: '...' } },
        ],
      },
      {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'run_command',
        content: [{ type: 'text', text: JSON.stringify({ file: 'results/cmd-1.utf8', exit_code: 0, bytes: 90000, truncated: true, note: 'See ../notes/env.md and /results/deadbeef.utf8' }) }],
      },
    ],
    turnPrefixMessages: [
      { role: 'assistant', content: [{ type: 'text', text: 'Investigated compaction timeout in runner/pi-entry.mjs.' }] },
    ],
  };

  const { result, stats } = buildDeterministicFallbackCompaction(
    preparation,
    `Summarization failed: generation hit the token cap (${secret})`,
    text => String(text).replaceAll(secret, '[REDACTED]'),
  );

  assert.equal(result.firstKeptEntryId, 'entry-keep-1');
  assert.equal(result.tokensBefore, 142000);
  assert.equal(result.details.fallback, true);
  assert.ok(!result.summary.includes(secret), 'fallback summary redacts secrets');
  assert.match(result.summary, /Context Compaction Fallback Notice/);
  assert.match(result.summary, /Fix issue #1517/);
  assert.match(result.summary, /Earlier checkpoint summary/);
  assert.match(result.summary, /results\/cmd-1\.utf8/);
  assert.match(result.summary, /\.\.\/notes\/env\.md/);
  assert.match(result.summary, /\/results\/deadbeef\.utf8/);
  assert.deepEqual(result.details.readFiles, ['src/a.ts', 'src/c.ts']);
  assert.deepEqual(result.details.modifiedFiles, ['src/b.ts', 'src/d.ts']);
  assert.ok(result.summary.length <= MAX_FALLBACK_SUMMARY_CHARS);
  assert.equal(stats.dropped_messages, 4);
  assert.ok(stats.preserved_handles >= 3);
});

test('installCompactionSafeguard retries thinking-off on Anthropic length/empty, retries once on 529, falls back deterministically, and never masks fatal errors', async () => {
  const basePrep = {
    firstKeptEntryId: 'keep-42',
    tokensBefore: 110000,
    previousSummary: undefined,
    fileOps: { read: new Set(['src/x.ts']), written: new Set(), edited: new Set() },
    messagesToSummarize: [
      { role: 'user', content: [{ type: 'text', text: 'Do long refactor' }] },
      { role: 'toolResult', toolName: 'read_file', content: [{ type: 'text', text: JSON.stringify({ file: 'results/big.utf8', truncated: true }) }] },
    ],
    turnPrefixMessages: [],
  };

  const makeSession = (api, reasoning = true) => {
    const events = [];
    const settingsManager = {
      getSettings: () => ({ compaction: {} }),
      getCompactionSettings: () => ({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }),
      getRetrySettings: () => ({ enabled: true, maxRetries: 3, baseDelayMs: 10 }),
    };
    const session = {
      settingsManager,
      agent: { streamFunction: undefined },
      async _getSummarizationRequestAuth(model) {
        return { model, apiKey: 'k', headers: {}, env: {}, thinkingLevel: 'medium' };
      },
      _summarizationRetryCallbacks: () => ({}),
      async _runDefaultCompaction() { throw new Error('must be wrapped'); },
    };
    return { session, settingsManager, events, model: { provider: 'department-proxy', id: 'm', api, contextWindow: 128000, maxTokens: 65536, reasoning } };
  };

  // 1. Anthropic reasoning model hits empty summary -> retries once with thinkingLevel='off' and succeeds!
  {
    const { session, settingsManager, events, model } = makeSession('anthropic-messages', true);
    const seenCalls = [];
    installCompactionSafeguard({
      session,
      settingsManager,
      modelCapabilities: { context_window: 128000, max_output_tokens: 65536, reasoning: true },
      outputReserve: 32768,
      writeEvent: e => { events.push(e); },
      compactFn: async (_prep, m, _k, headers, _ci, _sig, thinkingLevel) => {
        seenCalls.push({ maxTokens: m.maxTokens, thinkingLevel, header: headers['x-bot-compaction'] });
        if (seenCalls.length === 1) return { summary: '<read-files>\nsrc/x.ts\n</read-files>', firstKeptEntryId: 'keep-42', tokensBefore: 110000, details: {} };
        return { summary: '## Goal\nClean summary without thinking', firstKeptEntryId: 'keep-42', tokensBefore: 110000, details: {} };
      },
      sleepFn: async () => {},
    });
    assert.equal(settingsManager.getCompactionSettings(model).reserveTokens, 32768);
    const res = await session._runDefaultCompaction(basePrep, model, undefined, new AbortController().signal, 'overflow');
    assert.match(res.summary, /Clean summary without thinking/);
    assert.deepEqual(seenCalls, [
      { maxTokens: COMPACTION_SUMMARY_MAX_TOKENS, thinkingLevel: 'low', header: '1' },
      { maxTokens: COMPACTION_SUMMARY_MAX_TOKENS, thinkingLevel: 'off', header: '1' },
    ]);
    assert.deepEqual(events.map(e => e.type), ['compaction_retry']);
  }

  // 2. OpenAI-completions reasoning model (supportsReasoningEffort: false) hits token cap at 32768 -> skips duplicate call and degrades immediately to deterministic fallback.
  {
    const { session, settingsManager, events, model } = makeSession('openai-completions', true);
    model.compat = { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false };
    let calls = 0;
    installCompactionSafeguard({
      session,
      settingsManager,
      modelCapabilities: { context_window: 128000, max_output_tokens: 32768, reasoning: true },
      outputReserve: 32768,
      writeEvent: e => { events.push(e); },
      compactFn: async (_prep, m) => {
        calls++;
        assert.equal(m.maxTokens, COMPACTION_SUMMARY_MAX_TOKENS);
        throw new Error('Summarization failed: generation hit the token cap and the summary is incomplete');
      },
      sleepFn: async () => {},
    });
    const res = await session._runDefaultCompaction(basePrep, model, undefined, new AbortController().signal, 'overflow');
    assert.equal(calls, 1, 'no wasted duplicate call on openai-completions');
    assert.equal(res.firstKeptEntryId, 'keep-42');
    assert.equal(res.details.fallback, true);
    assert.match(res.summary, /Context Compaction Fallback Notice/);
    assert.match(res.summary, /results\/big\.utf8/);
    assert.deepEqual(events.map(e => e.type), ['compaction_fallback']);
  }

  // 2b. Service turn capped at 12288 retries once with expanded 32768 cap (and thinking off when wire-bounded) before falling back.
  {
    const { session, settingsManager, events, model } = makeSession('anthropic-messages', true);
    const seen = [];
    installCompactionSafeguard({
      session,
      settingsManager,
      modelCapabilities: { context_window: 600000, max_output_tokens: 65536, reasoning: true },
      outputReserve: 65536,
      serviceTurn: true,
      writeEvent: e => { events.push(e); },
      compactFn: async (_prep, m, _k, _h, _ci, _sig, thinkingLevel) => {
        seen.push({ maxTokens: m.maxTokens, thinkingLevel });
        if (seen.length === 1) throw new Error('Summarization failed: generation hit the token cap and the summary is incomplete');
        return { summary: '## Goal\nExpanded 32K retry summary', firstKeptEntryId: 'keep-42', tokensBefore: 160000, details: {} };
      },
      sleepFn: async () => {},
    });
    const res = await session._runDefaultCompaction(basePrep, model, undefined, new AbortController().signal, 'threshold');
    assert.match(res.summary, /Expanded 32K retry summary/);
    assert.deepEqual(seen, [
      { maxTokens: SERVICE_COMPACTION_SUMMARY_MAX_TOKENS, thinkingLevel: 'low' },
      { maxTokens: COMPACTION_SUMMARY_MAX_TOKENS, thinkingLevel: 'off' },
    ]);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'compaction_retry');
    assert.equal(events[0].max_tokens, COMPACTION_SUMMARY_MAX_TOKENS);
  }

  // 3. Transient unretried 529 error retries once with delay and succeeds.
  {
    const { session, settingsManager, events, model } = makeSession('openai-completions', false);
    let calls = 0, slept = 0;
    installCompactionSafeguard({
      session,
      settingsManager,
      modelCapabilities: { context_window: 128000, max_output_tokens: 32768, reasoning: false },
      outputReserve: 32768,
      writeEvent: e => { events.push(e); },
      compactFn: async () => {
        calls++;
        if (calls === 1) throw new Error('Summarization failed: 529 overloaded');
        return { summary: '## Goal\nRecovered after transient 529', firstKeptEntryId: 'keep-42', tokensBefore: 110000, details: {} };
      },
      sleepFn: async ms => { slept += ms; },
      transientRetryDelayMs: 50,
    });
    const res = await session._runDefaultCompaction(basePrep, model, undefined, new AbortController().signal, 'threshold');
    assert.equal(calls, 2);
    assert.equal(slept, 50);
    assert.match(res.summary, /Recovered after transient 529/);
    assert.deepEqual(events.map(e => e.type), ['compaction_retry']);
  }

  // 4. Fatal auth error (401) MUST NOT fall back.
  {
    const { session, settingsManager, events, model } = makeSession('openai-completions', true);
    installCompactionSafeguard({
      session,
      settingsManager,
      modelCapabilities: { context_window: 128000, max_output_tokens: 32768, reasoning: true },
      outputReserve: 32768,
      writeEvent: e => { events.push(e); },
      compactFn: async () => { throw new Error('Summarization failed: 401 model_authentication_failed'); },
      sleepFn: async () => {},
    });
    await assert.rejects(
      session._runDefaultCompaction(basePrep, model, undefined, new AbortController().signal, 'overflow'),
      /401 model_authentication_failed/,
    );
    assert.deepEqual(events, []);
  }

  // 5. serviceTurn: true bounds wide-context proactive threshold in settingsManager while honoring modelOverrides.
  {
    const rawCompaction = { modelOverrides: {} };
    const settingsManager = {
      getSettings: () => ({ compaction: rawCompaction }),
      getCompactionSettings: () => ({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }),
    };
    installCompactionSafeguard({
      session: {},
      settingsManager,
      modelCapabilities: { context_window: 600000, max_output_tokens: 65536, reasoning: true },
      outputReserve: 65536,
      serviceTurn: true,
    });
    const wideModel = { provider: 'department-proxy', id: 'wide-600k', contextWindow: 600000, maxTokens: 65536 };
    const bounded = settingsManager.getCompactionSettings(wideModel);
    assert.equal(600000 - bounded.reserveTokens, SERVICE_TURN_MAX_CONTEXT_TOKENS);
    assert.equal(bounded.keepRecentTokens, 20000);

    rawCompaction.modelOverrides['department-proxy/wide-600k'] = { reserveTokens: 30000, keepRecentTokens: 12000 };
    settingsManager.getCompactionSettings = () => ({ enabled: true, reserveTokens: 30000, keepRecentTokens: 12000 });
    installCompactionSafeguard({
      session: {},
      settingsManager,
      modelCapabilities: { context_window: 600000, max_output_tokens: 65536, reasoning: true },
      outputReserve: 65536,
      serviceTurn: true,
    });
    const overridden = settingsManager.getCompactionSettings(wideModel);
    assert.equal(overridden.reserveTokens, 30000);
    assert.equal(overridden.keepRecentTokens, 12000);
  }
});
