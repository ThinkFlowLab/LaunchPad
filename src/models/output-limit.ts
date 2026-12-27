import type { ModelInterfaceType } from './catalog.js';

export const OUTPUT_TOKEN_FALLBACK_LADDER = [16384, 8192, 4096, 2048, 1024] as const;
export const MAX_OUTPUT_LIMIT_DOWNGRADES = OUTPUT_TOKEN_FALLBACK_LADDER.length;

export const CACHE_TTL_MS = 60 * 60 * 1000;
export const GUESSED_CAP_CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 256;

const OUTPUT_FIELD_RE = /\b(?:max_tokens|max_completion_tokens|max_output_tokens|maxOutputTokens)\b|(?:output|completion)\s+tokens?/i;
const HARD_CONTEXT_OVERFLOW_RE = /maximum context length|context[_ ]length[_ ]exceeded|context length exceeded|prompt (?:is )?too long|input length and max_tokens|messages resulted in|exceeds?\s+(?:the\s+)?(?:model'?s?\s+)?(?:maximum\s+)?context(?:\s+(?:length|window))?/i;
const EXTRA_CONTEXT_OVERFLOW_RE = /context\s+window\s+(?:exceeded|limit)|too\s+many\s+(?:input\s+)?tokens|request\s+exceeds?\s+(?:the\s+)?(?:maximum\s+)?(?:context|token)\s+limit/i;
const CONTEXT_WINDOW_MENTION_RE = /\bcontext window\b/i;

export function isContextOverflowMessage(rawMessage: unknown): boolean {
  const message = String(rawMessage ?? '').trim();
  if (!message) return false;
  return HARD_CONTEXT_OVERFLOW_RE.test(message) || EXTRA_CONTEXT_OVERFLOW_RE.test(message);
}
const UPPER_BOUND_SIGNAL_RE = /too large|exceed|above maximum|at most|less than or equal|<=|valid range|range of|between\s+\d+\s+and\s+\d+|maximum(?:\s+allowed)?(?:\s+(?:value|number|limit|is|of|output|completion))|\b\d+\s*>\s*\d+\b|invalid\s+['"`]?max_(?:completion_|output_)?tokens['"`]?|out of range/i;
const LOWER_BOUND_ONLY_RE = /(?:must be|expected|should be|needs? to be)\s*(?:>=|greater than|at least|positive|>\s*0)/i;

const positiveInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;

export function extractRequestOutputTokens(format: ModelInterfaceType, body: Record<string, any>): number | null {
  if (!body || typeof body !== 'object') return null;
  if (format === 'anthropic-messages') return positiveInt(body.max_tokens);
  if (format === 'openai-responses') return positiveInt(body.max_output_tokens);
  return positiveInt(body.max_completion_tokens) ?? positiveInt(body.max_tokens);
}

function parseProviderOutputCap(message: string, requestedOutputTokens: number): number | null {
  const valid = (raw: string | undefined): number | null => {
    if (!raw) return null;
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 16 || parsed >= requestedOutputTokens) return null;
    return parsed;
  };

  // e.g. "valid range of max_tokens is [1, 8192]" or "(1, 8192]"
  const bracketRange = /[\[\(]\s*\d+\s*,\s*(\d+)\s*[\]\)]/.exec(message);
  const fromBracket = valid(bracketRange?.[1]);
  if (fromBracket !== null) return fromBracket;

  // e.g. "must be between 1 and 8192"
  const betweenRange = /\bbetween\s+\d+\s+and\s+(\d+)\b/i.exec(message);
  const fromBetween = valid(betweenRange?.[1]);
  if (fromBetween !== null) return fromBetween;

  // e.g. Anthropic: "max_tokens: 32768 > 8192, which is the maximum allowed..."
  const gtMatch = /\b(\d+)\s*>\s*(\d+)\b/.exec(message);
  if (gtMatch) {
    const left = Number(gtMatch[1]);
    const right = valid(gtMatch[2]);
    if (right !== null && Number.isSafeInteger(left) && left >= requestedOutputTokens) return right;
  }

  // e.g. "Expected a value <= 8192", "supports at most 4096 completion tokens", "cannot exceed 8192"
  const upperBoundPatterns = [
    /(?:<=|less than or equal(?:\s+to)?|at most|cannot exceed|can(?:'t| not) exceed|up to|no more than)\s*(\d+)\b/i,
    /\bmaximum(?:\s+allowed)?(?:\s+(?:value|limit|number|output|completion|tokens?|of|for\s+[\w.:/-]+))*\s*(?:is|of|:)?\s*(\d+)\b/i,
    /\bexceeds?(?:\s+the)?\s+(?:model'?s?\s+)?(?:max(?:imum)?(?:\s+allowed)?\s+(?:output\s+|completion\s+)?(?:tokens?|value|limit)?(?:\s+of)?\s*)(\d+)\b/i,
  ];
  for (const pattern of upperBoundPatterns) {
    const match = pattern.exec(message);
    const candidate = valid(match?.[1]);
    if (candidate !== null) return candidate;
  }

  return null;
}

/**
 * Detects an upstream HTTP 400/422 rejection caused specifically by an output-token limit
 * (`max_tokens`, `max_completion_tokens`, `max_output_tokens`) exceeding the model's ceiling,
 * and computes the next lower limit to retry with.
 *
 * Explicitly ignores context-window overflow rejections so Pi/callers compact history instead.
 */
export function parseOutputTokenLimitError(
  status: number,
  rawMessage: string,
  requestedOutputTokens: number,
): { nextMaxOutputTokens: number; providerCap: number | null } | null {
  if (status !== 400 && status !== 422) return null;
  if (!Number.isSafeInteger(requestedOutputTokens) || requestedOutputTokens <= 1) return null;
  const message = String(rawMessage ?? '').trim();
  if (!message) return null;
  if (HARD_CONTEXT_OVERFLOW_RE.test(message)) return null;
  if (!OUTPUT_FIELD_RE.test(message)) return null;
  if (!UPPER_BOUND_SIGNAL_RE.test(message)) return null;

  const providerCap = parseProviderOutputCap(message, requestedOutputTokens);
  if (providerCap !== null) {
    return { nextMaxOutputTokens: providerCap, providerCap };
  }

  // Without an explicit output-field ceiling, treat any mention of context window as
  // context overflow so Pi/callers compact history instead of blindly stepping down.
  if (CONTEXT_WINDOW_MENTION_RE.test(message)) return null;

  // Avoid stepping down on lower-bound validation messages (e.g. "max_tokens must be >= 1")
  // that happen to contain "invalid max_tokens".
  if (LOWER_BOUND_ONLY_RE.test(message) && !/(?:too large|above maximum|exceed|at most|<=|\d+\s*>\s*\d+)/i.test(message)) {
    return null;
  }

  const stepped = OUTPUT_TOKEN_FALLBACK_LADDER.find(step => step < requestedOutputTokens);
  if (stepped !== undefined) {
    return { nextMaxOutputTokens: stepped, providerCap: null };
  }
  if (requestedOutputTokens >= 32) {
    return { nextMaxOutputTokens: Math.floor(requestedOutputTokens / 2), providerCap: null };
  }
  return null;
}

interface CachedOutputCap {
  cap: number;
  expiresAt: number;
}

const discoveredCaps = new Map<string, CachedOutputCap>();

/**
 * Key binds the discovered provider cap to model identity, version, URL, model name, and
 * configured ceiling so any capability or endpoint edit bypasses stale entries immediately.
 */
export function outputLimitCacheKey(model: {
  id: string;
  version?: number;
  url: string;
  model: string;
  configuredMaxOutputTokens: number;
}): string {
  return JSON.stringify([model.id, model.version ?? 0, model.url, model.model, model.configuredMaxOutputTokens]);
}

export function effectiveOutputTokenCap(key: string, configuredMaxOutputTokens: number, now = Date.now()): number {
  const entry = discoveredCaps.get(key);
  if (!entry) return configuredMaxOutputTokens;
  if (entry.expiresAt <= now) {
    discoveredCaps.delete(key);
    return configuredMaxOutputTokens;
  }
  return Math.min(configuredMaxOutputTokens, entry.cap);
}

export function recordDiscoveredOutputTokenCap(
  key: string,
  cap: number,
  now = Date.now(),
  ttlMs = CACHE_TTL_MS,
): void {
  if (!Number.isSafeInteger(cap) || cap < 1) return;
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : CACHE_TTL_MS;
  const existing = discoveredCaps.get(key);
  const nextCap = existing && existing.expiresAt > now ? Math.min(existing.cap, cap) : cap;
  if (discoveredCaps.has(key)) discoveredCaps.delete(key);
  discoveredCaps.set(key, { cap: nextCap, expiresAt: now + ttl });
  while (discoveredCaps.size > CACHE_MAX_ENTRIES) {
    const oldest = discoveredCaps.keys().next().value;
    if (oldest === undefined) break;
    discoveredCaps.delete(oldest);
  }
}

export function clearOutputTokenCapCache(): void {
  discoveredCaps.clear();
}
