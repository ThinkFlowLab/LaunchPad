import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * What a private management turn may expose to the model but must never persist outside that private conversation:
 * profile-derived free-text values and their serialized projection. Model request trajectories, harness state,
 * task/service-harness traces and feedback snapshots scrub these strings at their write boundary.
 */
export interface ProfileIsolationContext {
  readonly injected: boolean;
  /** Exact free-text values from the explicit profile (address if explicit, background, focus topics/repositories). */
  readonly values: readonly string[];
  /** The serialized private presentation context, if any. */
  readonly projection: string | null;
  readonly revision: string;
  readonly privacyEpoch: string;
  readonly language: 'zh-CN' | 'en';
  readonly detail: string;
}

const storage = new AsyncLocalStorage<ProfileIsolationContext>();
const placeholder = '[profile]';

/** Sets the profile isolation context for this turn and every async child it starts. */
export function enterProfileIsolation(context: ProfileIsolationContext): void {
  storage.enterWith(context);
}

export function withProfileIsolation<T>(context: ProfileIsolationContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function currentProfileIsolation(): ProfileIsolationContext | undefined {
  return storage.getStore();
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const asciiWord = (value: string) => /^[A-Za-z0-9_]+$/.test(value);

/** Whether a token-boundary match sits inside a path-like token such as src/api/x.ts or api.ts (sentence punctuation is not). */
function insidePath(whole: string, start: number, end: number): boolean {
  const prev = start > 0 ? whole[start - 1] : '';
  const next = end < whole.length ? whole[end] : '';
  if (prev === '/' || prev === '\\' || next === '/' || next === '\\') return true;
  if (prev === '.' && start > 1 && /[A-Za-z0-9_]/.test(whole[start - 2]!)) return true;
  if (next === '.' && end + 1 < whole.length && /[A-Za-z0-9_]/.test(whole[end + 1]!)) return true;
  return false;
}

function replaceNeedle(text: string, needle: string): string {
  // Exact values are always private. Multi-character ASCII values are scrubbed at token boundaries (including 2-3 char
  // names/topics), except inside path-like tokens such as src/api/x.ts; single characters only match the exact value.
  if (text === needle) return placeholder;
  if (!text.includes(needle)) return text;
  // Numeric repository ids are matched as whole numbers so "101" never corrupts a longer id, date or line number.
  if (/^\d+$/.test(needle)) return text.replace(new RegExp(`(?<!\\d)${needle}(?!\\d)`, 'g'), placeholder);
  if (Array.from(needle).length < 2) return text;
  if (asciiWord(needle)) {
    return text.replace(new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(needle)}(?![A-Za-z0-9_])`, 'g'), (match, offset, whole) =>
      insidePath(whole, offset, offset + match.length) ? match : placeholder);
  }
  return text.split(needle).join(placeholder);
}

function scrubText(text: string, needles: readonly string[]): string {
  let result = text;
  for (const needle of needles) {
    if (needle && result.includes(needle)) result = replaceNeedle(result, needle);
  }
  return result;
}

/**
 * Scrubs a persisted management event: user-visible reply/text events belong to the user's own 1:1 conversation and
 * keep personalization, while traces, tool events, retries, errors and state events are scrubbed.
 */
export function scrubManagementEvent(type: string, data: unknown, context: ProfileIsolationContext | undefined = storage.getStore()): unknown {
  if (type === 'reply' || type === 'text') return data;
  return scrubProfileData(data, context);
}

/**
 * Replaces occurrences of the active turn's profile projection values in persisted data. Strings that look like JSON
 * are parsed and scrubbed recursively so escaped copies are caught too; object keys stay intact so structured tool
 * arguments are not corrupted, and any parse failure falls back to raw replacement.
 */
export function scrubProfileText(text: string, context: ProfileIsolationContext | undefined = storage.getStore()): string {
  if (!context) return text;
  const needles = [...context.values, ...(context.projection ? [context.projection] : [])]
    .filter(value => typeof value === 'string' && value.length > 0)
    .sort((a, b) => b.length - a.length);
  if (!needles.length) return text;
  return scrubText(text, needles);
}

export function scrubProfileData<T>(value: T, context: ProfileIsolationContext | undefined = storage.getStore()): T {
  if (!context) return value;
  const needles = [...context.values, ...(context.projection ? [context.projection] : [])]
    .filter(item => typeof item === 'string' && item.length > 0)
    .sort((a, b) => b.length - a.length);
  if (!needles.length) return value;
  const visit = (item: unknown): unknown => {
    if (typeof item === 'string') {
      if (/^\s*[[{]/.test(item)) {
        try {
          const parsed = JSON.parse(item);
          const scrubbed = visit(parsed);
          const next = JSON.stringify(scrubbed);
          if (next !== JSON.stringify(parsed)) return next;
        } catch { /* Not JSON: fall through to raw substring replacement. */ }
      }
      return scrubText(item, needles);
    }
    if (Array.isArray(item)) return item.map(visit);
    if (item && typeof item === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(item as Record<string, unknown>)) out[key] = visit(child);
      return out;
    }
    return item;
  };
  return visit(value) as T;
}

/**
 * The values a private turn may not copy into shared write tool arguments by accident. The person's current message is
 * also offered: a value the user typed explicitly in this turn is intentional sharing and stays allowed.
 */
export function sensitiveProfileValues(context: ProfileIsolationContext | undefined = storage.getStore()): readonly string[] {
  if (!context?.injected) return [];
  return [...new Set(context.values)].filter(value => typeof value === 'string' && value.length > 0);
}

/** Sanitizes shared tool arguments for one turn, keeping values the current user message explicitly contains. */
export function sanitizeToolArguments<T>(value: T, currentMessage: string, context: ProfileIsolationContext | undefined = storage.getStore()): T {
  if (!context?.injected) return value;
  const allowed = new Set(context.values.filter(item => item.length > 0 && currentMessage.includes(item)));
  const needles = context.values.filter(item => item.length > 0 && !allowed.has(item)).sort((a, b) => b.length - a.length);
  if (!needles.length) return value;
  const visit = (item: unknown): unknown => {
    if (typeof item === 'string') return scrubText(item, needles);
    if (Array.isArray(item)) return item.map(visit);
    if (item && typeof item === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(item as Record<string, unknown>)) out[key] = visit(child);
      return out;
    }
    return item;
  };
  return visit(value) as T;
}
