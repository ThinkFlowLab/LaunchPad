export const DEFAULT_MODEL_MAX_OUTPUT_TOKENS = 32768;
export const COMPACTION_SUMMARY_MAX_TOKENS = 8192;
export const SERVICE_TURN_MAX_CONTEXT_TOKENS = 256000;
export const SERVICE_TURN_KEEP_RECENT_TOKENS = 12000;
export const MAX_COMPACTION_SUMMARY_CHARS = 12000;
export const MAX_PRIOR_SUMMARY_INPUT_CHARS = 8000;
export const MAX_FALLBACK_SUMMARY_CHARS = MAX_COMPACTION_SUMMARY_CHARS;
export const COMPACTION_TRANSIENT_EXTRA_RETRIES = 1;
export const COMPACTION_TRANSIENT_RETRY_DELAY_MS = 1500;

export const COMPACTION_OVERWRITE_INSTRUCTIONS = [
  'IMPORTANT OVERRIDE — Overwrite-in-place compact checkpoint (prevent summary snowballing):',
  '- Rewrite this summary as a bounded current-state snapshot, NOT an append-only history log. Ignore any rule above that asks to preserve all previous items or accumulate previously done items.',
  '- Use ONLY this compact fixed structure (omit empty items; keep each bullet to 1-2 short lines):',
  '  ## Open Items & Current Goal',
  '  - Unresolved user requests, active questions, or current task objective.',
  '  ## Key Conclusions & Entity IDs',
  '  - Verified decisions/facts and exact identifiers still needed to continue (issue/PR/task/commit IDs, file paths, symbol names, preserved /results/ handles).',
  '  ## Group / Project Conventions & Constraints',
  '  - Standing preferences, group/project agreements, guardrails, and explicit user constraints.',
  '  ## Todo & Status',
  '  - Active in-progress work, current blockers, and concrete next steps (drop finished turns once no longer needed, or collapse to one short line).',
  '- Actively discard completed-turn troubleshooting logs, intermediate search/inspection trails, verbose tool outputs, superseded hypotheses, and resolved chatter.',
  '- Strict length budget: keep the entire summary body concise (target <= 4000 chars, hard ceiling <= 8000 chars; never copy or monotonically grow <previous-summary> across compactions).',
].join('\n');

const FATAL_COMPACTION_ERROR_RE = new RegExp(
  [
    '(?<![a-z0-9])(?:401|403)(?![a-z0-9])',
    'model_authentication_failed',
    'authentication_error',
    'run_token_invalid',
    'run_token_revoked',
    'lease_epoch_stale',
    'repository_policy_disabled',
    'model_not_allowed',
    'model_protocol_mismatch',
    'role_revision_checkpoint',
    'agent_turn_limit',
    'role_budget_exhausted',
    'stage_budget_exhausted',
    'maintenance_paused',
    'model_configuration_changed',
    'model_not_configured',
    'model_not_available',
    'insufficient_quota',
    'quota exceeded',
    'out of budget',
    '\\bbilling\\b',
    'GoUsageLimitError',
    'FreeUsageLimitError',
    'Monthly usage limit reached',
    'subscription_sharing_usage_limit_exceeded',
    'subscription_sharing_workplace_individual_usage_limit_exceeded',
  ].join('|'),
  'i',
);

const TRANSIENT_UNRETRIED_ERROR_RE = new RegExp(
  [
    '(?<![a-z0-9])(?:408|529)(?![a-z0-9])',
    'request[_ ]timeout',
    'model_unavailable',
  ].join('|'),
  'i',
);

const SUMMARY_LENGTH_OR_EMPTY_RE = /hit the token cap|summary is incomplete|empty summary|attempted to call a tool/i;
const FILE_TAGS_RE = /(?:^|\r?\n)[ \t]*<(read-files|modified-files)>[ \t]*(?:\r?\n((?:(?!<\/?\1>)[\s\S])*?))?\r?\n?[ \t]*<\/\1>[ \t]*(?=\r?\n|$)/gi;

/**
 * Composes the built-in overwrite-in-place compact summary instructions with any caller-supplied focus.
 */
export function buildCompactionCustomInstructions(customInstructions) {
  const caller = typeof customInstructions === 'string' ? customInstructions.trim() : '';
  return caller ? `${COMPACTION_OVERWRITE_INSTRUCTIONS}\n\nCaller focus: ${caller}` : COMPACTION_OVERWRITE_INSTRUCTIONS;
}

/**
 * Coordinates Pi's proactive compaction thresholds with the model's context window and output reserve.
 * For wide-context conversational service turns (`serviceTurn: true`), caps the proactive compaction trigger
 * at `SERVICE_TURN_MAX_CONTEXT_TOKENS` (256K, clamped automatically to `ctx - baseComputedReserve` on smaller
 * windows) and tightens default `keepRecentTokens` to `SERVICE_TURN_KEEP_RECENT_TOKENS` (12K) so post-compaction
 * baseline stays compact while keeping healthy headroom before re-compaction.
 * Project roles (`serviceTurn: false`) keep their existing 20K `keepRecentTokens` and full-window trigger.
 * Explicit user/modelOverrides settings in SettingsManager always take precedence.
 */
export function computeCompactionSettings(
  baseSettings,
  {
    contextWindow,
    outputReserve,
    hasExplicitReserve = false,
    hasExplicitKeepRecent = false,
    serviceTurn = false,
    maxContextTokens,
  },
) {
  const ctx = Number.isSafeInteger(contextWindow) && contextWindow > 0 ? contextWindow : 128000;
  const out = Number.isSafeInteger(outputReserve) && outputReserve > 0 ? outputReserve : DEFAULT_MODEL_MAX_OUTPUT_TOKENS;
  const baseReserve = Number.isSafeInteger(baseSettings?.reserveTokens) ? baseSettings.reserveTokens : 16384;
  const baseKeepRecent = Number.isSafeInteger(baseSettings?.keepRecentTokens) ? baseSettings.keepRecentTokens : 20000;

  const baseComputedReserve = Math.min(
    Math.max(baseReserve, Math.min(DEFAULT_MODEL_MAX_OUTPUT_TOKENS, out)),
    Math.max(4096, Math.floor(ctx * 0.3)),
  );
  const effectiveMaxContext = Number.isSafeInteger(maxContextTokens) && maxContextTokens > 0
    ? maxContextTokens
    : serviceTurn
      ? SERVICE_TURN_MAX_CONTEXT_TOKENS
      : null;
  const computedReserve = effectiveMaxContext !== null && ctx - baseComputedReserve > effectiveMaxContext
    ? ctx - effectiveMaxContext
    : baseComputedReserve;

  const reserveTokens = hasExplicitReserve ? baseReserve : computedReserve;

  const defaultKeepRecent = serviceTurn
    ? Math.min(baseKeepRecent, SERVICE_TURN_KEEP_RECENT_TOKENS)
    : baseKeepRecent;
  const keepRecentTokens = hasExplicitKeepRecent
    ? baseKeepRecent
    : Math.min(defaultKeepRecent, Math.max(2048, Math.floor(Math.max(0, ctx - reserveTokens) * 0.4)));

  return {
    ...baseSettings,
    reserveTokens,
    keepRecentTokens,
  };
}

/**
 * Coordinates runner/repository-context.mjs compactionSummaryTokens with context window and output reserve.
 * Persisted compaction summaries store visible checkpoint text only (never thinking blocks), bounded to
 * at most 2 * COMPACTION_SUMMARY_MAX_TOKENS (16384) tokens across history + split-turn prefix, and scaled
 * down for small contexts.
 */
export function computeCompactionSummaryReserve({ contextWindow, outputReserve }) {
  const ctx = Number.isSafeInteger(contextWindow) && contextWindow > 0 ? contextWindow : 128000;
  const out = Number.isSafeInteger(outputReserve) && outputReserve > 0 ? outputReserve : DEFAULT_MODEL_MAX_OUTPUT_TOKENS;
  const remaining = Math.max(0, ctx - out);
  return Math.min(2 * COMPACTION_SUMMARY_MAX_TOKENS, Math.max(2048, Math.floor(remaining * 0.25)));
}

/**
 * Returns whether Pi actually transmits a thinking/reasoning effort bound on the wire for this model.
 * Notably, LaunchPad registers default `openai-chat-completions` (`api: 'openai-completions'`) models with
 * `compat.supportsReasoningEffort: false`, so Pi omits `reasoning_effort` for those endpoints.
 */
export function supportsCompactionThinkingBound(model) {
  if (!model || typeof model !== 'object') return false;
  if (model.api === 'openai-completions') {
    return model.compat?.supportsReasoningEffort !== false;
  }
  return true;
}

/**
 * Prepares the compaction summarization model and request options:
 * - Applies a single unified output ceiling `COMPACTION_SUMMARY_MAX_TOKENS` (8192) across all roles,
 *   reasoning modes, and API protocols (`Math.min(configuredMax, 8192)`), never expanding to 32K when
 *   an endpoint omits `reasoning_effort`.
 * - Lowers reasoning effort to 'low' during compaction whenever reasoning is declared or observed AND the provider
 *   forwards the bound (including when thinkingLevel is unset, while preserving explicit 'off'/'minimal'/'low'),
 *   promoting `model.reasoning = true` on the summary copy when reasoning was observed in-session.
 * - Marks the request with `x-bot-compaction: 1` for control-plane gateway awareness (not forwarded upstream).
 */
export function selectCompactionModelOptions(
  requestModel,
  thinkingLevel,
  requestHeaders,
  { observedReasoning = false, summaryMaxTokens } = {},
) {
  const configuredMax = Number.isSafeInteger(requestModel?.maxTokens) && requestModel.maxTokens > 0
    ? requestModel.maxTokens
    : DEFAULT_MODEL_MAX_OUTPUT_TOKENS;
  const isReasoning = Boolean(requestModel?.reasoning || observedReasoning);
  const thinkingBoundSupported = supportsCompactionThinkingBound(requestModel);
  const cap = Number.isSafeInteger(summaryMaxTokens) && summaryMaxTokens > 0
    ? summaryMaxTokens
    : COMPACTION_SUMMARY_MAX_TOKENS;
  const maxTokens = Math.min(configuredMax, cap);
  const model = requestModel
    ? { ...requestModel, maxTokens, ...(isReasoning && thinkingBoundSupported && !requestModel.reasoning ? { reasoning: true } : {}) }
    : requestModel;
  const shouldLowerThinking = !thinkingLevel || thinkingLevel === 'medium' || thinkingLevel === 'high' || thinkingLevel === 'xhigh' || thinkingLevel === 'max';
  const effectiveThinking = isReasoning && thinkingBoundSupported && shouldLowerThinking ? 'low' : thinkingLevel;
  const headers = { ...(requestHeaders && typeof requestHeaders === 'object' ? requestHeaders : {}), 'x-bot-compaction': '1' };
  return { model, thinkingLevel: effectiveThinking, headers };
}

/**
 * Returns true if the compaction summary has no meaningful visible prose (for example, a reasoning model
 * emitted only thinking tokens and empty content).
 */
export function isEmptyCompactionSummary(summary) {
  if (typeof summary !== 'string') return true;
  const stripped = summary
    .replace(FILE_TAGS_RE, '')
    .replace(/\*\*Turn Context \(split turn\):\*\*/gi, '')
    .replace(/^\s*---+\s*$/gm, '')
    .trim();
  return stripped.length === 0;
}

/**
 * Classifies a compaction failure into:
 * - 'abort': caller/session cancelled -> rethrow immediately
 * - 'fatal': auth/config/budget/maintenance/quota error -> rethrow immediately (never degrade)
 * - 'summary_length_or_empty': summary truncated at token cap, empty text, or invalid tool call
 * - 'transient_unretried': transient error not matched by Pi's built-in retryAssistantCall (e.g. 408/529)
 * - 'fallbackable': exhausted 429/5xx/network error, oversized summarization prompt (413/context overflow), etc.
 */
export function classifyCompactionError(error, signal) {
  if (signal?.aborted) return 'abort';
  if (error?.name === 'AbortError') return 'abort';
  const message = String(error?.message || error || '');
  if (/compaction cancelled|aborted/i.test(message)) return 'abort';
  if (FATAL_COMPACTION_ERROR_RE.test(message)) return 'fatal';
  if (SUMMARY_LENGTH_OR_EMPTY_RE.test(message)) return 'summary_length_or_empty';
  if (TRANSIENT_UNRETRIED_ERROR_RE.test(message)) return 'transient_unretried';
  return 'fallbackable';
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(block => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n');
}

function safeSliceHead(text, maxChars) {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return text.slice(0, Math.max(0, end));
}

function safeSliceTail(text, maxChars) {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start++;
  return text.slice(Math.min(text.length, start));
}

function trimMiddle(text, maxChars, notice) {
  if (text.length <= maxChars) return text;
  if (maxChars <= notice.length + 32) {
    return safeSliceHead(text, maxChars);
  }
  const budget = maxChars - notice.length;
  const headLen = Math.floor(budget * 0.55);
  const tailLen = budget - headLen;
  return safeSliceHead(text, headLen).trimEnd() + notice + safeSliceTail(text, tailLen).trimStart();
}

function stripAndCollectFileTags(summary) {
  const read = new Set();
  const modified = new Set();
  let readTagCount = 0;
  let modifiedTagCount = 0;
  const body = String(summary ?? '').replace(FILE_TAGS_RE, (_full, tag, inner) => {
    const isModified = String(tag).toLowerCase() === 'modified-files';
    if (isModified) modifiedTagCount++;
    else readTagCount++;
    const target = isModified ? modified : read;
    for (const line of String(inner ?? '').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) target.add(trimmed);
    }
    return '';
  }).trim();
  return { body, read, modified, readTagCount, modifiedTagCount };
}

function truncateLine(text, maxChars) {
  const compact = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (compact.length <= maxChars) return compact;
  return safeSliceHead(compact, Math.max(0, maxChars - 1)) + '…';
}

function collectFileOps(preparation, droppedMessages) {
  const read = new Set(preparation?.fileOps?.read ?? []);
  const modified = new Set([
    ...(preparation?.fileOps?.written ?? []),
    ...(preparation?.fileOps?.edited ?? []),
  ]);
  for (const msg of droppedMessages) {
    if (msg?.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (!block || block.type !== 'toolCall') continue;
      const path = typeof block.arguments?.path === 'string' ? block.arguments.path.trim() : '';
      if (!path) continue;
      if (block.name === 'read' || block.name === 'read_file') read.add(path);
      else if (block.name === 'write' || block.name === 'write_file' || block.name === 'edit') modified.add(path);
    }
  }
  const readFiles = [...read].filter(path => !modified.has(path)).sort();
  const modifiedFiles = [...modified].sort();
  return { readFiles, modifiedFiles };
}

function extractToolResultHandles(droppedMessages, cleanText) {
  const handles = new Map();
  const record = (key, line) => {
    if (!key) return;
    // Keep most recent entry for a given handle key.
    if (handles.has(key)) handles.delete(key);
    handles.set(key, line);
  };
  for (const msg of droppedMessages) {
    if (msg?.role !== 'toolResult') continue;
    const toolName = String(msg.toolName || 'tool');
    const raw = messageText(msg.content);
    if (!raw) continue;
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch {}
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const file = typeof parsed.file === 'string' ? parsed.file.trim() : '';
      const resultRef = typeof parsed.result_ref === 'string' ? parsed.result_ref.trim() : '';
      const outputFile = typeof parsed.output_file === 'string' ? parsed.output_file.trim() : '';
      const path = typeof parsed.path === 'string' ? parsed.path.trim() : '';
      const handle = file || resultRef || (outputFile && outputFile !== 'journal' ? outputFile : '') || path;
      if (handle) {
        const meta = [];
        if (Number.isInteger(parsed.exit_code)) meta.push(`exit_code=${parsed.exit_code}`);
        if (Number.isSafeInteger(parsed.bytes)) meta.push(`${parsed.bytes} bytes`);
        if (parsed.truncated === true) meta.push('truncated');
        if (typeof parsed.error === 'string' && parsed.error) meta.push(`error=${parsed.error}`);
        const suffix = meta.length ? ` (${meta.join(', ')})` : '';
        record(handle, `- [${toolName}] ${cleanText(handle)}${suffix}`);
      }
    }
    for (const match of raw.matchAll(/(?:\/results\/[a-f0-9_-]+\.utf8|\.\.\/(?:notes|context)\/[^\s"'<>|,;)\]}]+)/g)) {
      const ref = match[0];
      record(ref, `- [${toolName}] ${cleanText(ref)}`);
    }
  }
  return [...handles.values()].slice(-40);
}

function summarizeDroppedSteps(droppedMessages, cleanText) {
  const steps = [];
  for (const msg of droppedMessages) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'user') {
      const text = truncateLine(cleanText(messageText(msg.content)), 220);
      if (text) steps.push(`- User: ${text}`);
    } else if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      const calls = [];
      for (const block of msg.content) {
        if (block?.type === 'toolCall') {
          const argPreview = typeof block.arguments?.path === 'string'
            ? block.arguments.path
            : typeof block.arguments?.command === 'string'
              ? truncateLine(cleanText(block.arguments.command), 100)
              : typeof block.arguments?.ref === 'string'
                ? block.arguments.ref
                : typeof block.arguments?.query === 'string'
                  ? truncateLine(cleanText(block.arguments.query), 80)
                  : '';
          calls.push(argPreview ? `${block.name}(${cleanText(argPreview)})` : `${block.name}()`);
        }
      }
      const text = truncateLine(cleanText(messageText(msg.content)), 220);
      if (calls.length) steps.push(`- Assistant called: ${calls.slice(0, 6).join(', ')}${calls.length > 6 ? ` (+${calls.length - 6} more)` : ''}`);
      if (text) steps.push(`- Assistant: ${text}`);
    }
  }
  return steps.slice(-20);
}

function formatFileTags(readFiles, modifiedFiles) {
  const blocks = [];
  if (readFiles.length) blocks.push(`<read-files>\n${readFiles.join('\n')}\n</read-files>`);
  if (modifiedFiles.length) blocks.push(`<modified-files>\n${modifiedFiles.join('\n')}\n</modified-files>`);
  return blocks.length ? `\n\n${blocks.join('\n\n')}` : '';
}

function boundedFileTags(readFiles, modifiedFiles, maxChars = 3000) {
  let reads = readFiles.slice(-100);
  let mods = modifiedFiles.slice(-100);
  let out = formatFileTags(reads, mods);
  while (out.length > maxChars && (reads.length > 0 || mods.length > 0)) {
    if (reads.length >= mods.length && reads.length > 0) reads = reads.slice(Math.ceil(reads.length / 2));
    else mods = mods.slice(Math.ceil(mods.length / 2));
    out = formatFileTags(reads, mods);
  }
  return out.length <= maxChars ? out : '';
}

/**
 * Strips accumulated `<read-files>` / `<modified-files>` tags from `preparation.previousSummary` (already
 * carried in `preparation.fileOps` by Pi's `prepareCompaction`) and bounds oversized prior summaries so
 * split-turn compactions or legacy pre-upgrade checkpoints cannot snowball across rounds.
 */
export function sanitizeCompactionPreparation(preparation, maxPriorChars = MAX_PRIOR_SUMMARY_INPUT_CHARS) {
  if (!preparation || typeof preparation !== 'object' || typeof preparation.previousSummary !== 'string') {
    return preparation;
  }
  const { body, readTagCount, modifiedTagCount } = stripAndCollectFileTags(preparation.previousSummary);
  const needsTrim = body.length > maxPriorChars;
  if (readTagCount === 0 && modifiedTagCount === 0 && !needsTrim) {
    return preparation;
  }
  const boundedPrior = needsTrim
    ? trimMiddle(body, maxPriorChars, '\n\n[... earlier summary content trimmed ...]\n\n')
    : body;
  return {
    ...preparation,
    previousSummary: boundedPrior || undefined,
  };
}

/**
 * Enforces a hard protective length boundary and deduplicates file tags on persisted compaction summaries,
 * preserving both the top sections (open items / goal / conclusions) and bottom sections (todo / latest
 * split-turn context) if an LLM ignores the compact prompt target or repeats split-turn merges.
 */
export function boundCompactionSummary(summary, details = {}, maxChars = MAX_COMPACTION_SUMMARY_CHARS) {
  const raw = typeof summary === 'string' ? summary : '';
  const originalChars = raw.length;
  const { body: strippedBody, read, modified, readTagCount, modifiedTagCount } = stripAndCollectFileTags(raw);
  const hasDuplicateFileTags = readTagCount > 1 || modifiedTagCount > 1;
  if (originalChars <= maxChars && !hasDuplicateFileTags) {
    return { summary: raw, trimmed: false, originalChars };
  }

  for (const path of Array.isArray(details?.readFiles) ? details.readFiles : []) {
    if (typeof path === 'string' && path.trim()) read.add(path.trim());
  }
  for (const path of Array.isArray(details?.modifiedFiles) ? details.modifiedFiles : []) {
    if (typeof path === 'string' && path.trim()) modified.add(path.trim());
  }
  const readFiles = [...read].filter(path => !modified.has(path)).sort();
  const modifiedFiles = [...modified].sort();
  const fileTags = boundedFileTags(readFiles, modifiedFiles, Math.min(3000, Math.floor(maxChars * 0.25)));
  const maxBodyChars = Math.max(0, maxChars - fileTags.length);
  const boundedBody = strippedBody.length > maxBodyChars
    ? trimMiddle(strippedBody, maxBodyChars, '\n\n[... compaction summary trimmed to stay bounded ...]\n\n')
    : strippedBody;
  const boundedSummary = boundedBody + fileTags;
  return {
    summary: boundedSummary,
    trimmed: boundedSummary.length < originalChars || strippedBody.length > maxBodyChars,
    originalChars,
  };
}

/**
 * Deterministically builds a bounded English checkpoint summary when LLM compaction fails,
 * so long sessions keep running with their system prompt, recent turns, original goal,
 * file operations, and tool result handles intact instead of aborting the entire run.
 */
export function buildDeterministicFallbackCompaction(preparation, errorMessage, cleanText = value => String(value ?? '')) {
  const historyMessages = Array.isArray(preparation?.messagesToSummarize) ? preparation.messagesToSummarize : [];
  const prefixMessages = Array.isArray(preparation?.turnPrefixMessages) ? preparation.turnPrefixMessages : [];
  const droppedMessages = [...historyMessages, ...prefixMessages];
  const reason = truncateLine(cleanText(errorMessage || 'LLM summarization failed'), 260);
  const tokensBefore = Number.isSafeInteger(preparation?.tokensBefore) ? preparation.tokensBefore : 0;

  const { readFiles, modifiedFiles } = collectFileOps(preparation, droppedMessages);
  const handles = extractToolResultHandles(droppedMessages, cleanText);
  const recentSteps = summarizeDroppedSteps(droppedMessages, cleanText);

  const firstUser = droppedMessages.find(msg => msg?.role === 'user' && messageText(msg.content).trim());
  const originalRequest = firstUser ? truncateLine(cleanText(messageText(firstUser.content)), 1200) : '';

  const priorRaw = typeof preparation?.previousSummary === 'string'
    ? stripAndCollectFileTags(preparation.previousSummary).body
    : '';
  const priorExcerpt = priorRaw ? safeSliceHead(cleanText(priorRaw), 3000) : '';

  const sections = [
    [
      '## Context Compaction Fallback Notice',
      `Automatic LLM context summarization failed (${reason}).`,
      `To keep this session running without discarding progress, ${droppedMessages.length} older message(s) (~${tokensBefore} tokens before compaction) were deterministically trimmed.`,
      'The system prompt and the most recent turns are preserved verbatim immediately after this checkpoint. Do not repeat completed work; inspect modified files or preserved tool result handles below if exact earlier output is needed.',
    ].join('\n'),
  ];

  if (originalRequest) {
    sections.push(`## Original Request Excerpt\n${originalRequest}`);
  }
  if (priorExcerpt) {
    sections.push(`## Prior Checkpoint Summary\n${priorExcerpt}${priorRaw.length > 3000 ? '\n[... prior summary truncated]' : ''}`);
  }
  if (handles.length) {
    sections.push(`## Preserved Tool Result Handles\n${handles.join('\n')}`);
  }
  if (recentSteps.length) {
    sections.push(`## Recent Dropped Steps\n${recentSteps.join('\n')}`);
  }

  const fileTags = boundedFileTags(readFiles, modifiedFiles);
  let body = sections.join('\n\n');
  const maxBodyChars = Math.max(1024, MAX_FALLBACK_SUMMARY_CHARS - fileTags.length);
  if (body.length > maxBodyChars) {
    body = safeSliceHead(body, maxBodyChars - 48).trimEnd() + '\n\n[... fallback checkpoint truncated to stay bounded]';
  }
  const summary = body + fileTags;

  return {
    result: {
      summary,
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore,
      usage: undefined,
      details: {
        readFiles,
        modifiedFiles,
        fallback: true,
        fallbackReason: reason,
      },
    },
    stats: {
      dropped_messages: droppedMessages.length,
      tokens_before: tokensBefore,
      summary_chars: summary.length,
      read_files: readFiles.length,
      modified_files: modifiedFiles.length,
      preserved_handles: handles.length,
    },
  };
}

function abortableSleep(ms, signal, sleepFn) {
  if (sleepFn) return sleepFn(ms, signal);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Installs output-budget coordination and deterministic fallback protection on a Pi 1.4.0 AgentSession.
 * Safe no-op on lightweight mock sessions used in unit tests.
 */
export function installCompactionSafeguard({
  session,
  settingsManager,
  modelCapabilities,
  outputReserve,
  serviceTurn = false,
  maxContextTokens,
  isReasoningObserved,
  cleanText = value => String(value ?? ''),
  writeEvent,
  compactFn,
  sleepFn,
  transientRetryDelayMs = COMPACTION_TRANSIENT_RETRY_DELAY_MS,
}) {
  if (typeof settingsManager?.getCompactionSettings === 'function') {
    const origGetCompactionSettings = settingsManager.getCompactionSettings.bind(settingsManager);
    settingsManager.getCompactionSettings = model => {
      const base = origGetCompactionSettings(model);
      const rawSettings = typeof settingsManager.getSettings === 'function' ? settingsManager.getSettings()?.compaction : undefined;
      const modelKey = model ? `${model.provider}/${model.id}` : undefined;
      const modelOverride = modelKey ? rawSettings?.modelOverrides?.[modelKey] : undefined;
      const hasExplicitReserve = modelOverride?.reserveTokens !== undefined || rawSettings?.reserveTokens !== undefined;
      const hasExplicitKeepRecent = modelOverride?.keepRecentTokens !== undefined || rawSettings?.keepRecentTokens !== undefined;
      const contextWindow = model?.contextWindow || modelCapabilities?.context_window || 128000;
      return computeCompactionSettings(base, {
        contextWindow,
        outputReserve,
        hasExplicitReserve,
        hasExplicitKeepRecent,
        serviceTurn,
        maxContextTokens,
      });
    };
  }

  if (
    typeof session?._runDefaultCompaction !== 'function'
    || typeof session?._getSummarizationRequestAuth !== 'function'
    || typeof compactFn !== 'function'
  ) {
    return;
  }

  session._runDefaultCompaction = async (preparation, model, customInstructions, signal, reason) => {
    const request = await session._getSummarizationRequestAuth(model, signal);
    const retrySettings = typeof session.settingsManager?.getRetrySettings === 'function'
      ? session.settingsManager.getRetrySettings()
      : undefined;
    const retryCallbacks = typeof session._summarizationRetryCallbacks === 'function'
      ? session._summarizationRetryCallbacks({ source: 'compaction', reason })
      : undefined;
    const initial = selectCompactionModelOptions(request.model, request.thinkingLevel, request.headers, {
      observedReasoning: Boolean(isReasoningObserved?.()),
    });
    const effectiveCustomInstructions = buildCompactionCustomInstructions(customInstructions);
    const sanitizedPreparation = sanitizeCompactionPreparation(preparation);

    const runAttempt = async (summaryModel, thinkingLevel) => {
      const result = await compactFn(
        sanitizedPreparation,
        summaryModel,
        request.apiKey,
        initial.headers,
        effectiveCustomInstructions,
        signal,
        thinkingLevel,
        session.agent?.streamFunction,
        request.env,
        retrySettings,
        retryCallbacks,
        undefined,
      );
      if (!result || isEmptyCompactionSummary(result.summary)) {
        throw new Error('Summarization returned empty summary text');
      }
      const bounded = boundCompactionSummary(result.summary, result.details);
      if (!bounded.trimmed) return result;
      await writeEvent?.({
        type: 'compaction_summary_trimmed',
        reason,
        original_chars: bounded.originalChars,
        trimmed_chars: bounded.summary.length,
      });
      return {
        ...result,
        summary: bounded.summary,
        details: {
          ...(result.details && typeof result.details === 'object' ? result.details : {}),
          summaryTrimmed: true,
        },
      };
    };

    let lastError;
    try {
      return await runAttempt(initial.model, initial.thinkingLevel);
    } catch (error) {
      lastError = error;
      const kind = classifyCompactionError(error, signal);
      if (kind === 'abort' || kind === 'fatal') throw error;

      let retryThinkingLevel = initial.thinkingLevel;
      let shouldRetry = false;
      let retryDelayMs = 0;

      if (kind === 'summary_length_or_empty') {
        const canDisableThinking = Boolean(initial.model?.reasoning)
          && supportsCompactionThinkingBound(initial.model)
          && Boolean(initial.thinkingLevel && initial.thinkingLevel !== 'off');
        if (canDisableThinking) {
          retryThinkingLevel = 'off';
          shouldRetry = true;
        }
      } else if (kind === 'transient_unretried' && COMPACTION_TRANSIENT_EXTRA_RETRIES > 0) {
        retryDelayMs = transientRetryDelayMs;
        shouldRetry = true;
      }

      if (shouldRetry) {
        const errMsg = truncateLine(cleanText(String(error?.message || error || 'compaction failed')), 300);
        await writeEvent?.({
          type: 'compaction_retry',
          reason,
          attempt: 1,
          delay_ms: retryDelayMs,
          thinking_level: retryThinkingLevel ?? 'off',
          ...(initial.model?.maxTokens ? { max_tokens: initial.model.maxTokens } : {}),
          error: errMsg,
        });
        if (retryDelayMs > 0) await abortableSleep(retryDelayMs, signal, sleepFn);
        try {
          return await runAttempt(initial.model, retryThinkingLevel);
        } catch (retryError) {
          lastError = retryError;
          const retryKind = classifyCompactionError(retryError, signal);
          if (retryKind === 'abort' || retryKind === 'fatal') throw retryError;
        }
      }
    }

    if (!preparation?.firstKeptEntryId) throw lastError;
    const finalReason = truncateLine(cleanText(String(lastError?.message || lastError || 'compaction failed')), 300);
    const fallback = buildDeterministicFallbackCompaction(preparation, finalReason, cleanText);
    await writeEvent?.({
      type: 'compaction_fallback',
      reason,
      error: finalReason,
      ...fallback.stats,
    });
    return fallback.result;
  };
}
