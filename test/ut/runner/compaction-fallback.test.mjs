import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPACTION_OVERWRITE_INSTRUCTIONS,
  COMPACTION_SUMMARY_MAX_TOKENS,
  MAX_COMPACTION_SUMMARY_CHARS,
  MAX_FALLBACK_SUMMARY_CHARS,
  MAX_PRIOR_SUMMARY_INPUT_CHARS,
  SERVICE_TURN_KEEP_RECENT_TOKENS,
  SERVICE_TURN_MAX_CONTEXT_TOKENS,
  boundCompactionSummary,
  buildCompactionCustomInstructions,
  buildDeterministicFallbackCompaction,
  classifyCompactionError,
  computeCompactionSettings,
  computeCompactionSummaryReserve,
  installCompactionSafeguard,
  isEmptyCompactionSummary,
  sanitizeCompactionPreparation,
  selectCompactionModelOptions,
  supportsCompactionThinkingBound,
} from '../../../runner/compaction-fallback.mjs';
import { DEFAULT_COMPACTION_SUMMARY_TOKENS } from '../../../runner/repository-context.mjs';

test('computeCompactionSettings coordinates reserveTokens and keepRecentTokens with output reserve while respecting explicit overrides', () => {
  // Default 128k context + 32768 output reserve raises proactive compaction reserve to 32768.
  const std = computeCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, {
    contextWindow: 128000,
    outputReserve: 32768,
  });
  assert.equal(std.reserveTokens, 32768);
  assert.equal(std.keepRecentTokens, 20000);

  // Huge 1M context + 393216 output reserve caps proactive reserve at 32768 (project role keeps full window and 20K keepRecent).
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

  // Summary reserve coordinates cleanly across window sizes with unified 2 * 8192 = 16384.
  assert.equal(DEFAULT_COMPACTION_SUMMARY_TOKENS, 2 * COMPACTION_SUMMARY_MAX_TOKENS);
  assert.equal(computeCompactionSummaryReserve({ contextWindow: 128000, outputReserve: 32768 }), 16384);
  assert.equal(computeCompactionSummaryReserve({ contextWindow: 32768, outputReserve: 16384 }), 4096);
});

test('computeCompactionSettings sets wide-context service-turn trigger to 384K and tightens default keepRecentTokens to 12K while keeping explicit overrides authoritative (#575)', () => {
  assert.equal(SERVICE_TURN_MAX_CONTEXT_TOKENS, 384000);
  assert.equal(SERVICE_TURN_KEEP_RECENT_TOKENS, 12000);
  assert.equal(COMPACTION_SUMMARY_MAX_TOKENS, 8192);
  assert.equal(MAX_COMPACTION_SUMMARY_CHARS, 12000);
  assert.equal(MAX_FALLBACK_SUMMARY_CHARS, 12000);

  // 420K, 600K and 1M wide-context service turns trigger proactive compaction at 384K and keep 12K recent tokens.
  for (const [contextWindow, outputReserve] of [[420000, 32768], [600000, 65536], [1048576, 393216]]) {
    const wide = computeCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, {
      contextWindow,
      outputReserve,
      serviceTurn: true,
    });
    assert.equal(contextWindow - wide.reserveTokens, SERVICE_TURN_MAX_CONTEXT_TOKENS);
    assert.equal(wide.keepRecentTokens, SERVICE_TURN_KEEP_RECENT_TOKENS);
  }

  // Models where ctx - baseComputedReserve <= 384K clamp automatically via min(384K, ctx - baseComputedReserve)
  // while still tightening service-turn keepRecentTokens to 12K.
  for (const [contextWindow, outputReserve] of [[400000, 32768], [384000, 32768], [262144, 32768], [200000, 32768], [128000, 32768]]) {
    const midService = computeCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, {
      contextWindow,
      outputReserve,
      serviceTurn: true,
    });
    assert.equal(midService.reserveTokens, 32768);
    assert.equal(midService.keepRecentTokens, SERVICE_TURN_KEEP_RECENT_TOKENS);
  }

  // Project roles (serviceTurn: false) on 600K/1M windows remain uncapped by the 384K service ceiling and keep 20K recent tokens.
  for (const [contextWindow, outputReserve] of [[600000, 65536], [1048576, 393216]]) {
    const projectWide = computeCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, {
      contextWindow,
      outputReserve,
      serviceTurn: false,
    });
    assert.equal(projectWide.reserveTokens, 32768);
    assert.equal(projectWide.keepRecentTokens, 20000);
  }

  // Small 32K service turn still clamps reserveTokens to 30% (9600) and keepRecentTokens to 40% of remaining (8960 < 12000).
  const smallService = computeCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, {
    contextWindow: 32000,
    outputReserve: 16000,
    serviceTurn: true,
  });
  assert.equal(smallService.reserveTokens, 9600);
  assert.equal(smallService.keepRecentTokens, 8960);

  // Explicit user/modelOverrides settings always override both the 384K trigger ceiling and 12K keepRecentTokens.
  const explicitWide = computeCompactionSettings({ enabled: true, reserveTokens: 24000, keepRecentTokens: 18000 }, {
    contextWindow: 1048576,
    outputReserve: 65536,
    hasExplicitReserve: true,
    hasExplicitKeepRecent: true,
    serviceTurn: true,
  });
  assert.equal(explicitWide.reserveTokens, 24000);
  assert.equal(explicitWide.keepRecentTokens, 18000);

  // Custom maxContextTokens overrides the default trigger cap cleanly while keeping project role keepRecent=20K.
  const customCap = computeCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, {
    contextWindow: 600000,
    outputReserve: 32768,
    maxContextTokens: 128000,
  });
  assert.equal(600000 - customCap.reserveTokens, 128000);
  assert.equal(customCap.keepRecentTokens, 20000);
});

test('selectCompactionModelOptions enforces a single unified 8192 output cap across all roles/protocols and lowers reasoning effort only when wire-supported (#575)', () => {
  // Project role with huge catalog output limit caps cleanly at unified 8192 and lowers wire-supported reasoning to 'low'.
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

  // Wire-bounded reasoning APIs (anthropic-messages, openai-responses) use unified 8192 + low thinking.
  for (const api of ['anthropic-messages', 'openai-responses']) {
    const wireBounded = selectCompactionModelOptions(
      { id: 'reasoning-model', api, maxTokens: 65536, reasoning: true },
      undefined,
      undefined,
    );
    assert.equal(wireBounded.model.maxTokens, COMPACTION_SUMMARY_MAX_TOKENS);
    assert.equal(wireBounded.thinkingLevel, 'low');
  }

  // Runtime-observed thinking on a wire-bounded API promotes model.reasoning=true and lowers thinkingLevel to low.
  const observed = selectCompactionModelOptions(
    { id: 'custom-v1', api: 'anthropic-messages', maxTokens: 32768, reasoning: false },
    'high',
    undefined,
    { observedReasoning: true },
  );
  assert.equal(observed.model.maxTokens, COMPACTION_SUMMARY_MAX_TOKENS);
  assert.equal(observed.model.reasoning, true);
  assert.equal(observed.thinkingLevel, 'low');

  // Default openai-completions with supportsReasoningEffort: false STILL enforces unified 8192 cap
  // (no 32768 escape hatch) and passes thinkingLevel through untouched.
  const unboundedChatModel = {
    id: 'deepseek-flash',
    api: 'openai-completions',
    maxTokens: 65536,
    reasoning: true,
    compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false },
  };
  assert.equal(supportsCompactionThinkingBound(unboundedChatModel), false);
  const unboundedReasoning = selectCompactionModelOptions(unboundedChatModel, 'medium', undefined);
  assert.equal(unboundedReasoning.model.maxTokens, COMPACTION_SUMMARY_MAX_TOKENS);
  assert.equal(unboundedReasoning.thinkingLevel, 'medium');

  const unboundedObserved = selectCompactionModelOptions(
    { ...unboundedChatModel, reasoning: false },
    'medium',
    undefined,
    { observedReasoning: true },
  );
  assert.equal(unboundedObserved.model.maxTokens, COMPACTION_SUMMARY_MAX_TOKENS);
  assert.equal(unboundedObserved.model.reasoning, false);
  assert.equal(unboundedObserved.thinkingLevel, 'medium');

  const nonReasoningChat = selectCompactionModelOptions(
    { ...unboundedChatModel, reasoning: false },
    undefined,
    undefined,
    { observedReasoning: false },
  );
  assert.equal(nonReasoningChat.model.maxTokens, COMPACTION_SUMMARY_MAX_TOKENS);

  // Explicit off/minimal/low thinking levels are preserved on wire-bounded reasoning models.
  for (const level of ['off', 'minimal', 'low']) {
    const kept = selectCompactionModelOptions(
      { id: 'r1', api: 'anthropic-messages', maxTokens: 65536, reasoning: true },
      level,
      undefined,
    );
    assert.equal(kept.thinkingLevel, level, `explicit thinkingLevel=${level} must not be inflated`);
  }
});

test('buildCompactionCustomInstructions, sanitizeCompactionPreparation, and boundCompactionSummary prevent summary snowballing (#575)', () => {
  const defaultInstructions = buildCompactionCustomInstructions();
  assert.equal(defaultInstructions, COMPACTION_OVERWRITE_INSTRUCTIONS);
  assert.match(defaultInstructions, /Overwrite-in-place compact checkpoint/i);
  assert.match(defaultInstructions, /## Open Items & Current Goal/);
  assert.match(defaultInstructions, /## Key Conclusions & Entity IDs/);
  assert.match(defaultInstructions, /## Group \/ Project Conventions & Constraints/);
  assert.match(defaultInstructions, /## Todo & Status/);
  assert.match(defaultInstructions, /discard completed-turn troubleshooting logs/i);
  assert.match(defaultInstructions, /<= 4000 chars/);

  const composed = buildCompactionCustomInstructions('Keep PR #575 checklist');
  assert.match(composed, /Overwrite-in-place compact checkpoint/i);
  assert.match(composed, /Caller focus: Keep PR #575 checklist/);

  // Clean short preparation is returned untouched.
  const shortPrep = { firstKeptEntryId: 'k1', previousSummary: '## Open Items & Current Goal\nKeep it concise.' };
  assert.equal(sanitizeCompactionPreparation(shortPrep), shortPrep);

  // Strips embedded <read-files>/<modified-files> tags from previousSummary to avoid duplicate XML blocks on split turns.
  const taggedPrep = {
    firstKeptEntryId: 'k2',
    previousSummary: '## Open Items & Current Goal\nActive task\n\n<read-files>\nsrc/a.ts\n</read-files>\n\n<modified-files>\nsrc/b.ts\n</modified-files>',
  };
  const sanitizedTagged = sanitizeCompactionPreparation(taggedPrep);
  assert.equal(sanitizedTagged.previousSummary, '## Open Items & Current Goal\nActive task');
  assert.notEqual(sanitizedTagged, taggedPrep, 'does not mutate input preparation');

  // Tag-only previousSummary collapses to undefined.
  assert.equal(
    sanitizeCompactionPreparation({ previousSummary: '<read-files>\nsrc/a.ts\n</read-files>' }).previousSummary,
    undefined,
  );

  // Legacy bloated 25K-char previousSummary is trimmed to <= MAX_PRIOR_SUMMARY_INPUT_CHARS preserving head, tail, and UTF-16 surrogates.
  const bloatedPrior = 'HEAD_MARKER ' + '🚀'.repeat(12000) + ' TAIL_MARKER';
  const sanitizedBloated = sanitizeCompactionPreparation({ previousSummary: bloatedPrior });
  assert.ok(sanitizedBloated.previousSummary.length <= MAX_PRIOR_SUMMARY_INPUT_CHARS);
  assert.match(sanitizedBloated.previousSummary, /HEAD_MARKER/);
  assert.match(sanitizedBloated.previousSummary, /TAIL_MARKER/);
  assert.match(sanitizedBloated.previousSummary, /earlier summary content trimmed/);
  assert.equal(Buffer.from(sanitizedBloated.previousSummary, 'utf8').toString('utf8'), sanitizedBloated.previousSummary, 'valid UTF-16 surrogate boundaries');

  // Inline prose mention of `<read-files>` must not swallow prose between it and the trailing XML block.
  const inlineMention = '## Open Items & Current Goal\nFixed <read-files> parsing bug.\n\n## Todo & Status\n- Verify\n\n<read-files>\nsrc/a.ts\n</read-files>';
  const sanitizedInline = sanitizeCompactionPreparation({ previousSummary: inlineMention });
  assert.equal(sanitizedInline.previousSummary, '## Open Items & Current Goal\nFixed <read-files> parsing bug.\n\n## Todo & Status\n- Verify');
  const boundedInline = boundCompactionSummary(inlineMention);
  assert.equal(boundedInline.trimmed, false);
  assert.equal(boundedInline.summary, inlineMention);

  // Normal short summary passes through boundCompactionSummary untouched.
  const normalSummary = '## Open Items & Current Goal\nDone.\n\n<read-files>\nsrc/a.ts\n</read-files>';
  const normalBounded = boundCompactionSummary(normalSummary);
  assert.equal(normalBounded.trimmed, false);
  assert.equal(normalBounded.summary, normalSummary);

  // Duplicate file tags inside an otherwise short summary are deduplicated.
  const dupTagsSummary = '## Open Items & Current Goal\nCheck\n\n<read-files>\nsrc/a.ts\n</read-files>\n\n<read-files>\nsrc/a.ts\nsrc/b.ts\n</read-files>';
  const deduped = boundCompactionSummary(dupTagsSummary);
  assert.equal((deduped.summary.match(/<read-files>/g) ?? []).length, 1);
  assert.match(deduped.summary, /src\/b\.ts/);

  // Oversized 25K-char summary with huge file lists is strictly bounded to <= MAX_COMPACTION_SUMMARY_CHARS while preserving head + tail + valid UTF-16.
  const manyFiles = Array.from({ length: 150 }, (_, i) => `src/deep/module-${i}/file-${i}.ts`);
  const snowballSummary = [
    '## Open Items & Current Goal\nTOP_CRITICAL_GOAL',
    '🔍'.repeat(11000),
    '## Todo & Status\nLATEST_SPLIT_TURN_NEXT_STEP',
    `<read-files>\n${manyFiles.join('\n')}\n</read-files>`,
  ].join('\n\n');
  const clamped = boundCompactionSummary(snowballSummary, { readFiles: manyFiles, modifiedFiles: ['runner/compaction-fallback.mjs'] });
  assert.equal(clamped.trimmed, true);
  assert.equal(clamped.originalChars, snowballSummary.length);
  assert.ok(clamped.summary.length <= MAX_COMPACTION_SUMMARY_CHARS, `expected <= ${MAX_COMPACTION_SUMMARY_CHARS}, got ${clamped.summary.length}`);
  assert.match(clamped.summary, /TOP_CRITICAL_GOAL/);
  assert.match(clamped.summary, /LATEST_SPLIT_TURN_NEXT_STEP/);
  assert.match(clamped.summary, /compaction summary trimmed to stay bounded/);
  assert.match(clamped.summary, /<modified-files>\nrunner\/compaction-fallback\.mjs\n<\/modified-files>/);
  assert.equal(Buffer.from(clamped.summary, 'utf8').toString('utf8'), clamped.summary, 'valid UTF-16 surrogate boundaries');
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

test('installCompactionSafeguard injects overwrite instructions, enforces unified 8192 cap, trims oversized summaries, retries thinking-off/529, falls back deterministically, and never masks fatal errors', async () => {
  const basePrep = {
    firstKeptEntryId: 'keep-42',
    tokensBefore: 110000,
    previousSummary: '## Open Items & Current Goal\nPrior state\n\n<read-files>\nold.ts\n</read-files>',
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

  // 1. Anthropic reasoning model hits empty summary at 8192 -> retries once with thinkingLevel='off' STILL at 8192,
  // receiving sanitized previousSummary and built-in overwrite instructions composed with caller instructions.
  {
    const { session, settingsManager, events, model } = makeSession('anthropic-messages', true);
    const seenCalls = [];
    installCompactionSafeguard({
      session,
      settingsManager,
      modelCapabilities: { context_window: 128000, max_output_tokens: 65536, reasoning: true },
      outputReserve: 32768,
      writeEvent: e => { events.push(e); },
      compactFn: async (prep, m, _k, headers, ci, _sig, thinkingLevel) => {
        seenCalls.push({
          maxTokens: m.maxTokens,
          thinkingLevel,
          header: headers['x-bot-compaction'],
          hasOverwrite: typeof ci === 'string' && ci.includes('Overwrite-in-place compact checkpoint'),
          hasCaller: typeof ci === 'string' && ci.includes('Caller focus: preserve deploy status'),
          priorHasTag: typeof prep.previousSummary === 'string' && prep.previousSummary.includes('<read-files>'),
        });
        if (seenCalls.length === 1) return { summary: '<read-files>\nsrc/x.ts\n</read-files>', firstKeptEntryId: 'keep-42', tokensBefore: 110000, details: {} };
        return { summary: '## Open Items & Current Goal\nClean summary without thinking', firstKeptEntryId: 'keep-42', tokensBefore: 110000, details: {} };
      },
      sleepFn: async () => {},
    });
    assert.equal(settingsManager.getCompactionSettings(model).reserveTokens, 32768);
    const res = await session._runDefaultCompaction(basePrep, model, 'preserve deploy status', new AbortController().signal, 'overflow');
    assert.match(res.summary, /Clean summary without thinking/);
    assert.deepEqual(seenCalls, [
      { maxTokens: COMPACTION_SUMMARY_MAX_TOKENS, thinkingLevel: 'low', header: '1', hasOverwrite: true, hasCaller: true, priorHasTag: false },
      { maxTokens: COMPACTION_SUMMARY_MAX_TOKENS, thinkingLevel: 'off', header: '1', hasOverwrite: true, hasCaller: true, priorHasTag: false },
    ]);
    assert.deepEqual(events.map(e => e.type), ['compaction_retry']);
    assert.equal(events[0].max_tokens, COMPACTION_SUMMARY_MAX_TOKENS);
  }

  // 2. OpenAI-completions reasoning model (supportsReasoningEffort: false) hits token cap at unified 8192 ->
  // never expands to 32768 and degrades immediately to deterministic fallback.
  {
    const { session, settingsManager, events, model } = makeSession('openai-completions', true);
    model.compat = { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false };
    let calls = 0;
    installCompactionSafeguard({
      session,
      settingsManager,
      modelCapabilities: { context_window: 128000, max_output_tokens: 32768, reasoning: true },
      outputReserve: 32768,
      serviceTurn: true,
      writeEvent: e => { events.push(e); },
      compactFn: async (_prep, m) => {
        calls++;
        assert.equal(m.maxTokens, COMPACTION_SUMMARY_MAX_TOKENS);
        throw new Error('Summarization failed: generation hit the token cap and the summary is incomplete');
      },
      sleepFn: async () => {},
    });
    const res = await session._runDefaultCompaction(basePrep, model, undefined, new AbortController().signal, 'overflow');
    assert.equal(calls, 1, 'no wasted duplicate call or 32K expansion on openai-completions');
    assert.equal(res.firstKeptEntryId, 'keep-42');
    assert.equal(res.details.fallback, true);
    assert.match(res.summary, /Context Compaction Fallback Notice/);
    assert.match(res.summary, /results\/big\.utf8/);
    assert.ok(res.summary.length <= MAX_FALLBACK_SUMMARY_CHARS);
    assert.deepEqual(events.map(e => e.type), ['compaction_fallback']);
  }

  // 2b. Non-reasoning model hitting token cap at 8192 (even on wire-bounded API) degrades directly without pointless thinking-off retry or 32K expansion.
  {
    const { session, settingsManager, events, model } = makeSession('anthropic-messages', false);
    let calls = 0;
    installCompactionSafeguard({
      session,
      settingsManager,
      modelCapabilities: { context_window: 600000, max_output_tokens: 65536, reasoning: false },
      outputReserve: 65536,
      serviceTurn: true,
      writeEvent: e => { events.push(e); },
      compactFn: async (_prep, m) => {
        calls++;
        assert.equal(m.maxTokens, COMPACTION_SUMMARY_MAX_TOKENS);
        throw new Error('Summarization failed: generation hit the token cap and the summary is incomplete');
      },
      sleepFn: async () => {},
    });
    const res = await session._runDefaultCompaction(basePrep, model, undefined, new AbortController().signal, 'threshold');
    assert.equal(calls, 1);
    assert.equal(res.details.fallback, true);
    assert.deepEqual(events.map(e => e.type), ['compaction_fallback']);
  }

  // 2c. Oversized LLM summary (> MAX_COMPACTION_SUMMARY_CHARS) is bounded before persistence and records compaction_summary_trimmed.
  {
    const { session, settingsManager, events, model } = makeSession('openai-completions', false);
    installCompactionSafeguard({
      session,
      settingsManager,
      modelCapabilities: { context_window: 600000, max_output_tokens: 65536, reasoning: false },
      outputReserve: 65536,
      serviceTurn: true,
      writeEvent: e => { events.push(e); },
      compactFn: async () => ({
        summary: `## Open Items & Current Goal\nKEEP_HEAD\n\n${'x'.repeat(24000)}\n\n## Todo & Status\nKEEP_TAIL`,
        firstKeptEntryId: 'keep-42',
        tokensBefore: 384000,
        details: { readFiles: ['src/x.ts'], modifiedFiles: [] },
      }),
      sleepFn: async () => {},
    });
    const res = await session._runDefaultCompaction(basePrep, model, undefined, new AbortController().signal, 'threshold');
    assert.ok(res.summary.length <= MAX_COMPACTION_SUMMARY_CHARS);
    assert.match(res.summary, /KEEP_HEAD/);
    assert.match(res.summary, /KEEP_TAIL/);
    assert.equal(res.details.summaryTrimmed, true);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'compaction_summary_trimmed');
    assert.ok(events[0].original_chars > 24000);
    assert.equal(events[0].trimmed_chars, res.summary.length);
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
        return { summary: '## Open Items & Current Goal\nRecovered after transient 529', firstKeptEntryId: 'keep-42', tokensBefore: 110000, details: {} };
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

  // 5. serviceTurn: true bounds wide-context proactive threshold to 384K and tightens keepRecentTokens to 12K while honoring modelOverrides.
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
    assert.equal(bounded.keepRecentTokens, SERVICE_TURN_KEEP_RECENT_TOKENS);

    rawCompaction.modelOverrides['department-proxy/wide-600k'] = { reserveTokens: 30000, keepRecentTokens: 18000 };
    settingsManager.getCompactionSettings = () => ({ enabled: true, reserveTokens: 30000, keepRecentTokens: 18000 });
    installCompactionSafeguard({
      session: {},
      settingsManager,
      modelCapabilities: { context_window: 600000, max_output_tokens: 65536, reasoning: true },
      outputReserve: 65536,
      serviceTurn: true,
    });
    const overridden = settingsManager.getCompactionSettings(wideModel);
    assert.equal(overridden.reserveTokens, 30000);
    assert.equal(overridden.keepRecentTokens, 18000);
  }
});
