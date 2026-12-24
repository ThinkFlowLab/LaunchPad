import { fail, fields, type Json } from '../core/security.js';

export const PERSONAL_EVENT_FILTER_KEYS = [
  'mentions_me',
  'review_requested_for_me',
  'assigned_to_me',
  'codeowner_me',
  'authored_by_me',
  'exclude_self',
] as const;

export type PersonalEventFilterKey = (typeof PERSONAL_EVENT_FILTER_KEYS)[number];

export const PERSONAL_MATCH_REASONS = [
  'mentions_me',
  'review_requested_for_me',
  'assigned_to_me',
  'codeowner_me',
  'authored_by_me',
] as const;

export type PersonalMatchReason = (typeof PERSONAL_MATCH_REASONS)[number];

export const PERSONAL_MATCH_REASON_LABELS: Readonly<Record<PersonalMatchReason, string>> = {
  mentions_me: '@你',
  review_requested_for_me: '请求你检视',
  assigned_to_me: '指派给你',
  codeowner_me: '命中 CODEOWNERS',
  authored_by_me: '你创建的 PR/Issue',
};

export interface PersonalEventFilters {
  mentions_me?: boolean;
  review_requested_for_me?: boolean;
  assigned_to_me?: boolean;
  codeowner_me?: boolean;
  authored_by_me?: boolean;
  /** Defaults to `true` when positive personal conditions are active; set to `false` to include self-triggered events. */
  exclude_self?: boolean;
}

export const PERSONAL_EVENT_FILTERS_SCHEMA: Json = {
  type: 'object',
  properties: {
    mentions_me: {
      type: 'boolean',
      description: 'Match when your bound GitHub login or a GitHub team you belong to is @mentioned in the title, body, comment, review, or inline review comment.',
    },
    review_requested_for_me: {
      type: 'boolean',
      description: 'Match when a PR requests review from your bound GitHub account or a GitHub team you belong to.',
    },
    assigned_to_me: {
      type: 'boolean',
      description: 'Match when an Issue or PR is assigned to your bound GitHub account.',
    },
    codeowner_me: {
      type: 'boolean',
      description: 'Match when changed files of a PR match a CODEOWNERS rule pointing to you or your GitHub team on the trusted base branch (fetched lazily only when active).',
    },
    authored_by_me: {
      type: 'boolean',
      description: 'Match when an Issue or PR authored by you receives updates, comments, reviews, or inline comments.',
    },
    exclude_self: {
      type: 'boolean',
      description: 'Exclude events triggered by your own GitHub account (defaults to true when any personal condition is enabled).',
    },
  },
  additionalProperties: false,
};

/** Validates and normalizes `personal_filters` for personal subscriptions. */
export function validatePersonalEventFilters(raw: unknown): PersonalEventFilters {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(400, 'personal_event_filter_invalid', 'personal_filters');
  }
  const input = raw as Json;
  fields(input, [...PERSONAL_EVENT_FILTER_KEYS]);

  const out: PersonalEventFilters = {};
  for (const key of PERSONAL_EVENT_FILTER_KEYS) {
    const val = input[key];
    if (val === undefined || val === null) continue;
    if (typeof val !== 'boolean') {
      return fail(400, 'personal_event_filter_invalid', `personal_filters.${key}`);
    }
    if (key === 'exclude_self') {
      out.exclude_self = val;
    } else if (val === true) {
      out[key as Exclude<PersonalEventFilterKey, 'exclude_self'>] = true;
    }
  }
  return out;
}

/** Returns true when at least one positive personal matching condition is enabled. */
export function hasPositivePersonalFilters(filters?: PersonalEventFilters | null): boolean {
  if (!filters) return false;
  return Boolean(
    filters.mentions_me
    || filters.review_requested_for_me
    || filters.assigned_to_me
    || filters.codeowner_me
    || filters.authored_by_me,
  );
}

/** Returns true when personal-filter evaluation should run (any positive personal condition or explicit `exclude_self: true`). */
export function isPersonalMatcherActive(filters?: PersonalEventFilters | null): boolean {
  if (!filters) return false;
  return hasPositivePersonalFilters(filters) || filters.exclude_self === true;
}

/** Returns true when `personal_filters` contains any configured key at all. */
export function hasAnyPersonalFilterKey(filters?: PersonalEventFilters | null): boolean {
  if (!filters || typeof filters !== 'object') return false;
  return Object.keys(filters).length > 0;
}

/** Returns true when a rule requires lazy PR changed-files + trusted base CODEOWNERS resolution. */
export function requiresCodeownersResolution(filters?: PersonalEventFilters | null): boolean {
  return filters?.codeowner_me === true;
}
