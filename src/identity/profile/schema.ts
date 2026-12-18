import { fail } from '../../core/security.js';

export type ProfileLanguage = 'zh-CN' | 'en';
export type ProfileDetail = 'concise' | 'standard' | 'thorough';
export interface QuietWindow { start: string; end: string; days: number[] }
export interface UserProfileV1 {
  language?: ProfileLanguage;
  timezone?: string;
  address?: string;
  background?: string;
  reporting?: { detail?: ProfileDetail };
  quiet_hours?: QuietWindow[];
  focus?: { topics?: string[]; repository_ids?: string[] };
}
export interface ProfilePatch {
  language?: ProfileLanguage | null;
  timezone?: string | null;
  address?: string | null;
  background?: string | null;
  reporting?: { detail?: ProfileDetail | null } | null;
  quiet_hours?: QuietWindow[] | null;
  focus?: { topics?: string[] | null; repository_ids?: string[] | null } | null;
}

export const profileTopLevelFields = ['language', 'timezone', 'address', 'background', 'reporting', 'quiet_hours', 'focus'] as const;
const forbiddenKeys = new Set(['__proto__', 'prototype', 'constructor']);
const controlOrFormat = /[\p{Cc}\p{Cf}]/u;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const invalid = (): never => fail(400, 'profile_invalid');
const invalidQuiet = (): never => fail(400, 'profile_quiet_hours_invalid');
const deepEqual = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const clone = <T>(value: T): T => value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;

function checkKeys(value: Record<string, unknown>, allowed: readonly string[], code: 'profile_invalid' | 'profile_quiet_hours_invalid' = 'profile_invalid'): void {
  const bad = (): never => fail(400, code);
  for (const key of Object.keys(value)) if (forbiddenKeys.has(key) || !allowed.includes(key)) bad();
  // An own property named __proto__ is enumerated above; a literal prototype change is caught by isPlainObject.
}

/** NFC-normalizes and trims a user-written string; rejects empty, over-long, control/format characters and non-strings. */
export function profileString(value: unknown, maxCodePoints: number, code: 'profile_invalid' | 'profile_quiet_hours_invalid' = 'profile_invalid'): string {
  if (typeof value !== 'string') return fail(400, code);
  const normalized = value.normalize('NFC').trim();
  if (!normalized || controlOrFormat.test(normalized) || Array.from(normalized).length > maxCodePoints) return fail(400, code);
  return normalized;
}

/** Validates an IANA timezone name, rejects raw UTC offsets and returns the canonical identifier. */
export function validateTimezone(value: unknown): string {
  if (typeof value !== 'string') return fail(400, 'profile_timezone_invalid');
  const candidate = value.normalize('NFC').trim();
  if (!candidate || controlOrFormat.test(candidate) || candidate.length > 100) return fail(400, 'profile_timezone_invalid');
  if (/^[+-]/.test(candidate) || /^(?:UTC|GMT)\s*[+-]/i.test(candidate) || /^Etc\/GMT[+-]/i.test(candidate)) {
    return fail(400, 'profile_timezone_invalid');
  }
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: candidate }).resolvedOptions().timeZone;
    // Some ICU builds canonicalize renamed IANA zones to their legacy identifiers; present the current name.
    const renamed: Record<string, string> = {
      'Asia/Calcutta': 'Asia/Kolkata', 'Asia/Saigon': 'Asia/Ho_Chi_Minh', 'Asia/Katmandu': 'Asia/Kathmandu',
      'Asia/Rangoon': 'Asia/Yangon', 'Europe/Kiev': 'Europe/Kyiv', 'America/Godthab': 'America/Nuuk',
    };
    return renamed[resolved] ?? resolved;
  } catch {
    return fail(400, 'profile_timezone_invalid');
  }
}

const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const minutesOf = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));

function windowCoverage(windows: readonly QuietWindow[]): boolean {
  const covered = new Uint8Array(7 * 1440);
  for (const window of windows) {
    const start = minutesOf(window.start), end = minutesOf(window.end);
    for (const day of window.days) {
      const base = (day - 1) * 1440;
      let cursor = start;
      let guard = 0;
      while (cursor !== end && guard++ < 1440) {
        covered[(base + cursor) % (7 * 1440)] = 1;
        cursor = (cursor + 1) % 1440;
      }
    }
  }
  for (let i = 0; i < covered.length; i++) if (!covered[i]) return false;
  return true;
}

/** Validates quiet-hours windows: at most 7, HH:mm 24h, non-empty sorted unique ISO weekdays, equal rejected, not all week. */
export function parseQuietHours(value: unknown): QuietWindow[] {
  if (!Array.isArray(value) || value.length > 7) return invalidQuiet();
  const parsed: QuietWindow[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (!isPlainObject(raw)) return invalidQuiet();
    checkKeys(raw, ['start', 'end', 'days'], 'profile_quiet_hours_invalid');
    if (!own(raw, 'start') || !own(raw, 'end') || !own(raw, 'days')) return invalidQuiet();
    if (typeof raw.start !== 'string' || typeof raw.end !== 'string') return invalidQuiet();
    if (!timePattern.test(raw.start) || !timePattern.test(raw.end)) return invalidQuiet();
    if (raw.start === raw.end) return invalidQuiet();
    if (!Array.isArray(raw.days) || !raw.days.length || raw.days.length > 7) return invalidQuiet();
    const days: number[] = [];
    for (const day of raw.days) {
      if (typeof day !== 'number' || !Number.isInteger(day) || day < 1 || day > 7 || days.includes(day)) return invalidQuiet();
      days.push(day);
    }
    days.sort((a, b) => a - b);
    const window = { start: raw.start, end: raw.end, days };
    const key = JSON.stringify(window);
    if (seen.has(key)) continue;
    seen.add(key);
    parsed.push(window);
  }
  if (windowCoverage(parsed)) return invalidQuiet();
  parsed.sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end) || a.days.join(',').localeCompare(b.days.join(',')));
  return parsed;
}

function parseLanguages(value: unknown): ProfileLanguage {
  if (typeof value !== 'string') return invalid();
  const normalized = value.normalize('NFC').trim();
  if (normalized !== 'zh-CN' && normalized !== 'en') return invalid();
  return normalized;
}
function parseDetail(value: unknown): ProfileDetail {
  if (value !== 'concise' && value !== 'standard' && value !== 'thorough') return invalid();
  return value;
}
function parseTopics(value: unknown): string[] {
  if (!Array.isArray(value)) return invalid();
  const topics: string[] = [];
  for (const item of value) {
    const topic = profileString(item, 40);
    if (!topics.includes(topic)) topics.push(topic);
  }
  if (topics.length > 10) return invalid();
  return topics;
}
function parseRepositoryIds(value: unknown): string[] {
  if (!Array.isArray(value)) return invalid();
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !/^[1-9]\d{0,19}$/.test(item)) return invalid();
    if (!ids.includes(item)) ids.push(item);
  }
  if (ids.length > 10) return invalid();
  return ids;
}

function parseField(key: string, value: unknown): unknown {
  if (key === 'language') return parseLanguages(value);
  if (key === 'timezone') return validateTimezone(value);
  if (key === 'address') return profileString(value, 40);
  if (key === 'background') return profileString(value, 200);
  if (key === 'quiet_hours') return parseQuietHours(value);
  return invalid();
}

/** Parses a normalized PATCH body. Omitted fields stay absent, null clears, objects merge field by field, arrays replace. */
export function parseProfilePatch(raw: unknown): ProfilePatch {
  if (!isPlainObject(raw)) return invalid();
  checkKeys(raw, profileTopLevelFields);
  const keys = Object.keys(raw);
  if (!keys.length) return invalid();
  const patch: ProfilePatch = {};
  for (const key of keys) {
    const value = raw[key];
    if (value === undefined) return invalid();
    if (key === 'reporting') {
      if (value === null) { patch.reporting = null; continue; }
      if (!isPlainObject(value)) return invalid();
      checkKeys(value, ['detail']);
      if (!Object.keys(value).length) return invalid();
      const reporting: { detail?: ProfileDetail | null } = {};
      if (own(value, 'detail')) {
        if (value.detail === undefined) return invalid();
        reporting.detail = value.detail === null ? null : parseDetail(value.detail);
      }
      patch.reporting = reporting;
      continue;
    }
    if (key === 'focus') {
      if (value === null) { patch.focus = null; continue; }
      if (!isPlainObject(value)) return invalid();
      checkKeys(value, ['topics', 'repository_ids']);
      if (!Object.keys(value).length) return invalid();
      const focus: { topics?: string[] | null; repository_ids?: string[] | null } = {};
      if (own(value, 'topics')) {
        if (value.topics === undefined) return invalid();
        focus.topics = value.topics === null ? null : parseTopics(value.topics);
      }
      if (own(value, 'repository_ids')) {
        if (value.repository_ids === undefined) return invalid();
        focus.repository_ids = value.repository_ids === null ? null : parseRepositoryIds(value.repository_ids);
      }
      patch.focus = focus;
      continue;
    }
    if (value === null) { (patch as Record<string, unknown>)[key] = null; continue; }
    (patch as Record<string, unknown>)[key] = parseField(key, value);
  }
  return patch;
}

/** Parses a stored profile document back into its canonical form. */
export function parseProfile(raw: unknown): UserProfileV1 {
  if (!isPlainObject(raw)) return invalid();
  checkKeys(raw, profileTopLevelFields);
  const profile: UserProfileV1 = {};
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (value === undefined) continue;
    if (key === 'reporting') {
      if (!isPlainObject(value)) return invalid();
      checkKeys(value, ['detail']);
      const reporting: { detail?: ProfileDetail } = {};
      if (own(value, 'detail') && value.detail !== undefined) reporting.detail = parseDetail(value.detail);
      if (Object.keys(reporting).length) profile.reporting = reporting;
      continue;
    }
    if (key === 'focus') {
      if (!isPlainObject(value)) return invalid();
      checkKeys(value, ['topics', 'repository_ids']);
      const focus: { topics?: string[]; repository_ids?: string[] } = {};
      if (own(value, 'topics') && value.topics !== undefined) focus.topics = parseTopics(value.topics);
      if (own(value, 'repository_ids') && value.repository_ids !== undefined) focus.repository_ids = parseRepositoryIds(value.repository_ids);
      if (Object.keys(focus).length) profile.focus = focus;
      continue;
    }
    if (value === null) return invalid();
    (profile as Record<string, unknown>)[key] = parseField(key, value);
  }
  return profile;
}

export interface PatchResult { profile: UserProfileV1; changed: string[]; removed: string[] }

/** Applies a normalized patch to a canonical profile. Returns the next profile and top-level fields changed/removed. */
export function applyProfilePatch(current: UserProfileV1, patch: ProfilePatch): PatchResult {
  const profile = clone(current) ?? {};
  const changed = new Set<string>(), removed = new Set<string>();
  for (const key of profileTopLevelFields) {
    if (!own(patch, key)) continue;
    const value = (patch as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (key === 'reporting') {
      if (value === null) {
        if (own(profile, 'reporting')) { delete profile.reporting; changed.add('reporting'); removed.add('reporting'); }
        continue;
      }
      const piece = value as { detail?: ProfileDetail | null };
      const hadReporting = own(profile, 'reporting');
      const previous = hadReporting ? clone(profile.reporting!) : undefined;
      const next = previous ? clone(previous) : {};
      let removedInner = false;
      if (own(piece, 'detail')) {
        if (piece.detail === null) {
          if (own(next, 'detail')) { delete next.detail; removedInner = true; }
        } else if (piece.detail !== undefined && next.detail !== piece.detail) next.detail = piece.detail;
      }
      if (!Object.keys(next).length) {
        if (hadReporting) { delete profile.reporting; changed.add('reporting'); }
        if (removedInner) removed.add('reporting');
      } else if (!deepEqual(previous, next) || removedInner) {
        profile.reporting = next; changed.add('reporting');
        if (removedInner) removed.add('reporting');
      }
      continue;
    }
    if (key === 'focus') {
      if (value === null) {
        if (own(profile, 'focus')) { delete profile.focus; changed.add('focus'); removed.add('focus'); }
        continue;
      }
      const piece = value as { topics?: string[] | null; repository_ids?: string[] | null };
      const hadFocus = own(profile, 'focus');
      const previous = hadFocus ? clone(profile.focus!) : undefined;
      const next = previous ? clone(previous) : {};
      let removedInner = false;
      for (const sub of ['topics', 'repository_ids'] as const) {
        if (!own(piece, sub)) continue;
        const subValue = piece[sub];
        if (subValue === null) {
          if (own(next, sub)) { delete next[sub]; removedInner = true; }
        } else if (subValue !== undefined && !deepEqual(next[sub], subValue)) next[sub] = clone(subValue);
      }
      if (!Object.keys(next).length) {
        if (hadFocus) { delete profile.focus; changed.add('focus'); }
        if (removedInner) removed.add('focus');
      } else if (!deepEqual(previous, next) || removedInner) {
        profile.focus = next; changed.add('focus');
        if (removedInner) removed.add('focus');
      }
      continue;
    }
    if (value === null) {
      if (own(profile, key)) { delete (profile as Record<string, unknown>)[key]; changed.add(key); removed.add(key); }
      continue;
    }
    if (!deepEqual((profile as Record<string, unknown>)[key], value)) {
      (profile as Record<string, unknown>)[key] = clone(value);
      changed.add(key);
    }
  }
  return { profile, changed: [...changed], removed: [...removed] };
}

/** Canonical effective defaults (address defaults to the current display name, background to null). */
export function profileDefaults(): {
  language: ProfileLanguage; timezone: string; reporting: { detail: ProfileDetail }; quiet_hours: QuietWindow[];
  focus: { topics: string[]; repository_ids: string[] };
} {
  return { language: 'zh-CN', timezone: 'Asia/Shanghai', reporting: { detail: 'standard' }, quiet_hours: [], focus: { topics: [], repository_ids: [] } };
}

/** Whether a patch clears meaningful content (a removed value or replacing a non-empty array with an empty one). */
export function patchClearsContent(current: UserProfileV1, patch: ProfilePatch, removed: readonly string[]): boolean {
  if (removed.length) return true;
  if (patch.quiet_hours && patch.quiet_hours.length === 0 && (current.quiet_hours?.length ?? 0) > 0) return true;
  if (patch.focus && patch.focus.topics && patch.focus.topics.length === 0 && (current.focus?.topics?.length ?? 0) > 0) return true;
  if (patch.focus && patch.focus.repository_ids && patch.focus.repository_ids.length === 0 && (current.focus?.repository_ids?.length ?? 0) > 0) return true;
  return false;
}
