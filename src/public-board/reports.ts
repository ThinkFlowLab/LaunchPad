import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { Row, Store } from '../storage/database.js';
import { configuredRedactor } from '../core/redaction.js';
import { fail, fields, object, randomId, type Json } from '../core/security.js';
import { oldRow, oldRows } from '../tasks/repo/shape.js';
import { listBoardExtensions, RESERVED_SLUGS } from './extensions.js';
import { hasPresignedUrlParameter, scanPublicBoardBuffer } from './security-scan.js';

export const BOARD_REPORT_HEALTH_STATUSES = ['on_track', 'at_risk', 'attention'] as const;
export type BoardReportHealthStatus = (typeof BOARD_REPORT_HEALTH_STATUSES)[number];

export const BOARD_REPORT_ROADMAP_STATUSES = ['done', 'on_track', 'at_risk', 'delayed', 'not_started'] as const;
export type BoardReportRoadmapStatus = (typeof BOARD_REPORT_ROADMAP_STATUSES)[number];

export const BOARD_REPORT_WEEKLY_STATUSES = ['done', 'in_progress', 'at_risk', 'blocked', 'not_started', 'adjusted', 'closed'] as const;
export type BoardReportWeeklyStatus = (typeof BOARD_REPORT_WEEKLY_STATUSES)[number];

export const BOARD_REPORT_TASK_STATUSES = ['done', 'in_progress', 'at_risk', 'blocked', 'not_started', 'closed'] as const;
export type BoardReportTaskStatus = (typeof BOARD_REPORT_TASK_STATUSES)[number];

export const BOARD_REPORT_PR_FILTER_SCOPES = ['open', 'recent_merged', 'all'] as const;
export type BoardReportPrFilterScope = (typeof BOARD_REPORT_PR_FILTER_SCOPES)[number];

export const BOARD_REPORT_ISSUE_FILTER_SCOPES = ['open', 'closed_recent', 'all'] as const;
export type BoardReportIssueFilterScope = (typeof BOARD_REPORT_ISSUE_FILTER_SCOPES)[number];

export const BOARD_REPORT_CHANGE_ACTIONS = ['adjust', 'defer', 'close'] as const;
export type BoardReportChangeAction = (typeof BOARD_REPORT_CHANGE_ACTIONS)[number];

export type NextWeekPlanLockReason = 'period_elapsed' | 'superseded_by_newer_period' | null;

export const BOARD_REPORT_BADGE_TONES = ['good', 'info', 'warn', 'bad', 'neutral'] as const;
export type BoardReportBadgeTone = (typeof BOARD_REPORT_BADGE_TONES)[number];

export const BOARD_REPORT_SECTION_LAYOUTS = ['items', 'markdown'] as const;
export type BoardReportSectionLayout = (typeof BOARD_REPORT_SECTION_LAYOUTS)[number];

export const BOARD_REPORT_LIMITS = {
  max_periods_per_repo: 104,
  max_payload_bytes: 256 * 1024,
  max_roadmap_items: 50,
  max_weekly_plan_items: 50,
  max_next_week_plan_items: 50,
  max_legacy_issues: 50,
  max_quality_tasks: 50,
  max_filter_groups_per_kind: 12,
  max_filter_rule_depth: 5,
  max_filter_rule_nodes: 32,
  max_filter_label_length: 100,
  max_filter_group_items: 100,
  max_custom_sections: 20,
  max_custom_section_items: 50,
  max_custom_section_badges: 8,
  max_refs_per_item: 10,
  max_highlights_per_kind: 10,
  max_extension_summary_bytes: 32 * 1024,
  max_period_key_length: 24,
  max_period_label_length: 64,
  max_executive_summary_length: 2000,
  max_title_length: 160,
  max_subtitle_length: 240,
  max_note_length: 1000,
  max_owner_length: 64,
  max_url_length: 500,
  max_markdown_length: 64_000,
  max_progress_updates_per_item: 50,
  max_change_log_per_item: 30,
  max_progress_update_length: 500,
  max_change_reason_length: 500,
} as const;

export const ISO_WEEK_PERIOD_RE = /^[0-9]{4}-W(?:0[1-9]|[1-4][0-9]|5[0-3])$/;
export const BOARD_REPORT_PERIOD_KEY_RE = /^(?:[0-9]{4}-W(?:0[1-9]|[1-4][0-9]|5[0-3])|[A-Za-z0-9][A-Za-z0-9._-]{1,23})$/;

const HEALTH_SET = new Set<string>(BOARD_REPORT_HEALTH_STATUSES);
const ROADMAP_STATUS_SET = new Set<string>(BOARD_REPORT_ROADMAP_STATUSES);
const WEEKLY_STATUS_SET = new Set<string>(BOARD_REPORT_WEEKLY_STATUSES);
const TASK_STATUS_SET = new Set<string>(BOARD_REPORT_TASK_STATUSES);
const PR_FILTER_SCOPE_SET = new Set<string>(BOARD_REPORT_PR_FILTER_SCOPES);
const ISSUE_FILTER_SCOPE_SET = new Set<string>(BOARD_REPORT_ISSUE_FILTER_SCOPES);
const CHANGE_ACTION_SET = new Set<string>(BOARD_REPORT_CHANGE_ACTIONS);
const TONE_SET = new Set<string>(BOARD_REPORT_BADGE_TONES);
const LAYOUT_SET = new Set<string>(BOARD_REPORT_SECTION_LAYOUTS);
const REF_TOKEN_RE = /^(?:#[1-9]\d{0,7}|[A-Za-z0-9][A-Za-z0-9._/@-]{0,63})$/;
const ITEM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface BoardReportRoadmapItem {
  id: string;
  title: string;
  target_date: string;
  status: BoardReportRoadmapStatus;
  progress: number;
  summary: string;
}

export interface BoardReportDefaults {
  show_roadmap?: boolean;
  default_window?: '7d' | '30d';
}

export type BoardReportLabelRule =
  | { op: 'label'; label: string }
  | { op: 'and'; rules: BoardReportLabelRule[] }
  | { op: 'or'; rules: BoardReportLabelRule[] }
  | { op: 'not'; rule: BoardReportLabelRule };

export interface BoardReportLabelFilterGroup<S extends string = string> {
  id: string;
  title: string;
  scope: S;
  rule: BoardReportLabelRule;
  max_items: number;
}

export interface BoardReportFilterGroups {
  prs: BoardReportLabelFilterGroup<BoardReportPrFilterScope>[];
  issues: BoardReportLabelFilterGroup<BoardReportIssueFilterScope>[];
}

export interface BoardReportTaskItem {
  id: string;
  title: string;
  status: BoardReportTaskStatus;
  progress: number;
  owner: string;
  note: string;
  refs: string[];
}

export interface BoardReportSettingsView {
  repository_id: string;
  roadmap: BoardReportRoadmapItem[];
  defaults: BoardReportDefaults;
  filter_groups: BoardReportFilterGroups;
  revision: number;
  updated_at: string | null;
  updated_by: string | null;
}

export interface BoardReportHighlights {
  prs: number[];
  issues: number[];
}

export interface BoardReportProgressUpdate {
  id: string;
  at: string;
  text: string;
}

export interface BoardReportPlanChangeLog {
  id: string;
  at: string;
  action: BoardReportChangeAction;
  reason: string;
  adjusted_title?: string;
}

export interface BoardReportWeeklyItem {
  id: string;
  title: string;
  status: BoardReportWeeklyStatus;
  progress: number;
  note: string;
  refs: string[];
  locked_plan?: boolean;
  origin_period_key?: string | null;
  origin_item_id?: string | null;
  original_title?: string;
  original_target?: string;
  original_owner?: string;
  progress_updates?: BoardReportProgressUpdate[];
  change_log?: BoardReportPlanChangeLog[];
}

export interface BoardReportNextWeekItem {
  id: string;
  title: string;
  target: string;
  owner: string;
}

export interface BoardReportBadge {
  text: string;
  tone: BoardReportBadgeTone;
}

export interface BoardReportCustomItem {
  id: string;
  title: string;
  status_label: string;
  tone: BoardReportBadgeTone;
  detail: string;
  owner: string;
  url: string | null;
}

export interface BoardReportCustomSection {
  id: string;
  title: string;
  subtitle: string;
  enabled: boolean;
  layout: BoardReportSectionLayout;
  badges: BoardReportBadge[];
  items: BoardReportCustomItem[];
  markdown: string;
}

export interface BoardReportPeriodSummary {
  period_key: string;
  period_label: string;
  health_status: BoardReportHealthStatus;
  revision: number;
  updated_at: string;
}

export interface BoardReportPeriodView {
  repository_id: string;
  period_key: string;
  period_label: string;
  health_status: BoardReportHealthStatus;
  executive_summary: string;
  highlights: BoardReportHighlights;
  legacy_issues: BoardReportTaskItem[];
  weekly_plan: BoardReportWeeklyItem[];
  next_week_plan: BoardReportNextWeekItem[];
  quality_tasks: BoardReportTaskItem[];
  custom_sections: BoardReportCustomSection[];
  roadmap_snapshot: BoardReportRoadmapItem[] | null;
  next_week_plan_locked: boolean;
  next_week_plan_lock_reason: NextWeekPlanLockReason;
  revision: number;
  created_at: string;
  updated_at: string;
  updated_by: string | null;
}

export interface BoardExtensionSummaryItem {
  slug: string;
  tab_title: string;
  title: string;
  status: BoardReportBadgeTone;
  headline: { value: string; label: string } | null;
  badges: BoardReportBadge[];
  notes: string[];
  updated_at: string | null;
  href: string;
}

export interface PublicBoardReportPayload {
  schema: 'launchpad.board-report/v1';
  repository: string;
  generated_at: string;
  roadmap: BoardReportRoadmapItem[];
  roadmap_updated_at: string | null;
  defaults: BoardReportDefaults;
  filter_groups: BoardReportFilterGroups;
  periods: BoardReportPeriodSummary[];
  selected_period_key: string | null;
  requested_period_missing?: boolean;
  report: Omit<BoardReportPeriodView, 'repository_id' | 'updated_by'> | null;
  extension_summaries: BoardExtensionSummaryItem[];
}

type CacheInvalidator = (store: Store, repositoryId?: string) => void;
const cacheInvalidators = new Set<CacheInvalidator>();

/** Registers a process-local cache invalidation hook (used by serve.ts to avoid circular imports). */
export function registerBoardReportCacheInvalidator(fn: CacheInvalidator): void {
  cacheInvalidators.add(fn);
}

/** Immediately invalidates cached dynamic `data/report.json` responses for a repository (or all). */
export function invalidateBoardReportCache(store: Store, repositoryId?: string): void {
  for (const fn of cacheInvalidators) {
    try { fn(store, repositoryId); } catch { /* ignore */ }
  }
}

function collectRedactorValues(store: Store, repositoryId: string): string[] {
  const values = new Set<string>();
  for (const v of configuredRedactor(store).values) values.add(v);
  for (const v of configuredRedactor(store, repositoryId).values) values.add(v);
  return [...values];
}

function assertCleanPayload(store: Store, repositoryId: string, payload: unknown): void {
  const serialized = JSON.stringify(payload);
  const bytes = Buffer.from(serialized, 'utf8');
  if (bytes.length > BOARD_REPORT_LIMITS.max_payload_bytes) {
    fail(400, 'board_report_too_large', undefined, {
      bytes: bytes.length,
      limit: BOARD_REPORT_LIMITS.max_payload_bytes,
    });
  }
  const violation = scanPublicBoardBuffer(bytes, 'board-report.json', collectRedactorValues(store, repositoryId));
  if (violation) {
    fail(400, 'board_report_secret_blocked', undefined, {
      reason: violation.reason,
      violation_code: violation.code,
    });
  }
}

function hasDisallowedControlChars(value: string, allowNewlines: boolean): boolean {
  return allowNewlines ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) : /[\x00-\x1f\x7f]/.test(value);
}

function parseTextField(
  raw: unknown,
  field: string,
  options: { required?: boolean; maxLength: number; allowNewlines?: boolean; fallback?: string },
): string {
  if (raw === undefined || raw === null) {
    if (options.required) return fail(400, 'invalid_board_report_field', field);
    return options.fallback ?? '';
  }
  if (typeof raw !== 'string') return fail(400, 'invalid_board_report_field', field);
  const trimmed = raw.trim();
  if (options.required && !trimmed) return fail(400, 'invalid_board_report_field', field);
  if (trimmed.length > options.maxLength || hasDisallowedControlChars(trimmed, Boolean(options.allowNewlines))) {
    return fail(400, 'invalid_board_report_field', field);
  }
  return trimmed;
}

function parseItemId(raw: unknown, prefix: string, field: string): string {
  if (raw === undefined || raw === null || raw === '') {
    return `${prefix}_${randomId().slice(0, 12)}`;
  }
  if (typeof raw !== 'string') return fail(400, 'invalid_board_report_field', field);
  const trimmed = raw.trim();
  if (!ITEM_ID_RE.test(trimmed)) return fail(400, 'invalid_board_report_field', field);
  return trimmed;
}

function parseProgress(raw: unknown, field: string, fallback = 0): number {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 100) {
    return fail(400, 'invalid_board_report_field', field);
  }
  return Math.round(raw);
}

function parseSafePublicUrl(raw: unknown, field: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') return fail(400, 'invalid_board_report_url', field);
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > BOARD_REPORT_LIMITS.max_url_length || hasDisallowedControlChars(trimmed, false)) {
    return fail(400, 'invalid_board_report_url', field);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return fail(400, 'invalid_board_report_url', field);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return fail(400, 'invalid_board_report_url', field);
  }
  if (parsed.username || parsed.password) {
    return fail(400, 'invalid_board_report_url', field);
  }
  if (hasPresignedUrlParameter(trimmed)) {
    return fail(400, 'board_report_secret_blocked', field, { reason: 'presigned_url_parameter' });
  }
  return trimmed;
}

export function validatePeriodKey(raw: unknown, field = 'period_key'): string {
  if (typeof raw !== 'string') return fail(400, 'invalid_board_report_period_key', field);
  const key = raw.trim();
  if (!key || key.length > BOARD_REPORT_LIMITS.max_period_key_length || !BOARD_REPORT_PERIOD_KEY_RE.test(key)) {
    return fail(400, 'invalid_board_report_period_key', field);
  }
  if (key === 'roadmap' || key === '.' || key === '..') {
    return fail(400, 'invalid_board_report_period_key', field);
  }
  return key;
}

/**
 * Returns the exclusive UTC end timestamp (Monday 00:00:00Z of the following week) for an ISO week
 * key (`YYYY-Www`), or `null` when `periodKey` is not a valid ISO week.
 */
export function isoWeekEndUtcMs(periodKey: string): number | null {
  const m = /^([0-9]{4})-W(0[1-9]|[1-4][0-9]|5[0-3])$/.exec(periodKey);
  if (!m) return null;
  const year = Number(m[1]);
  const week = Number(m[2]);
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Dow = jan4.getUTCDay() || 7;
  const week1MonMs = jan4.getTime() - (jan4Dow - 1) * 86_400_000;
  const thuMs = week1MonMs + (week - 1) * 7 * 86_400_000 + 3 * 86_400_000;
  if (new Date(thuMs).getUTCFullYear() !== year) return null;
  return week1MonMs + week * 7 * 86_400_000;
}

/**
 * Determines whether a period's `next_week_plan` is frozen because the period has already elapsed
 * or a newer period has superseded it. Frozen next-week plans cannot be silently edited.
 */
export function computeNextWeekPlanLock(
  periodKey: string,
  options: { hasNewerPeriod: boolean; nowMs?: number },
): { locked: boolean; reason: NextWeekPlanLockReason } {
  if (options.hasNewerPeriod) {
    return { locked: true, reason: 'superseded_by_newer_period' };
  }
  const endMs = isoWeekEndUtcMs(periodKey);
  const nowMs = options.nowMs ?? Date.now();
  if (endMs !== null && nowMs >= endMs) {
    return { locked: true, reason: 'period_elapsed' };
  }
  return { locked: false, reason: null };
}

function nextWeekPlansEqual(a: BoardReportNextWeekItem[], b: BoardReportNextWeekItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.id !== y.id || x.title !== y.title || x.target !== y.target || x.owner !== y.owner) {
      return false;
    }
  }
  return true;
}

function parseIsoTimestampField(raw: unknown, field: string, fallbackIso: string): string {
  if (raw === undefined || raw === null || raw === '') return fallbackIso;
  if (typeof raw !== 'string') return fail(400, 'invalid_board_report_field', field);
  const ms = Date.parse(raw.trim());
  if (!Number.isFinite(ms)) return fail(400, 'invalid_board_report_field', field);
  return new Date(ms).toISOString();
}

function parseProgressUpdatesInput(raw: unknown, field: string, nowIso: string): BoardReportProgressUpdate[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > BOARD_REPORT_LIMITS.max_progress_updates_per_item) {
    return fail(400, 'invalid_board_report_field', field, { limit: BOARD_REPORT_LIMITS.max_progress_updates_per_item });
  }
  const seen = new Set<string>();
  return raw.map((entry, idx) => {
    const item = object(entry);
    fields(item, ['id', 'at', 'text']);
    let id = parseItemId(item.id, 'pu', `${field}[${idx}].id`);
    while (seen.has(id)) id = `pu_${randomId().slice(0, 12)}`;
    seen.add(id);
    const at = parseIsoTimestampField(item.at, `${field}[${idx}].at`, nowIso);
    const text = parseTextField(item.text, `${field}[${idx}].text`, {
      required: true,
      maxLength: BOARD_REPORT_LIMITS.max_progress_update_length,
      allowNewlines: true,
    });
    return { id, at, text };
  });
}

function parseChangeLogInput(raw: unknown, field: string, nowIso: string): BoardReportPlanChangeLog[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > BOARD_REPORT_LIMITS.max_change_log_per_item) {
    return fail(400, 'invalid_board_report_field', field, { limit: BOARD_REPORT_LIMITS.max_change_log_per_item });
  }
  const seen = new Set<string>();
  return raw.map((entry, idx) => {
    const item = object(entry);
    fields(item, ['id', 'at', 'action', 'reason', 'adjusted_title']);
    let id = parseItemId(item.id, 'cl', `${field}[${idx}].id`);
    while (seen.has(id)) id = `cl_${randomId().slice(0, 12)}`;
    seen.add(id);
    const at = parseIsoTimestampField(item.at, `${field}[${idx}].at`, nowIso);
    if (typeof item.action !== 'string' || !CHANGE_ACTION_SET.has(item.action)) {
      return fail(400, 'invalid_board_report_field', `${field}[${idx}].action`);
    }
    const reason = parseTextField(item.reason, `${field}[${idx}].reason`, {
      required: true,
      maxLength: BOARD_REPORT_LIMITS.max_change_reason_length,
      allowNewlines: true,
    });
    const adjusted_title = parseTextField(item.adjusted_title, `${field}[${idx}].adjusted_title`, {
      maxLength: BOARD_REPORT_LIMITS.max_title_length,
    });
    return {
      id,
      at,
      action: item.action as BoardReportChangeAction,
      reason,
      ...(adjusted_title ? { adjusted_title } : {}),
    };
  });
}

/**
 * Enforces plan commitment & audit trail invariants:
 * - Any item marked `adjusted` or `closed` must include a matching non-empty change_log entry.
 * - Committed items (`locked_plan: true`) carried over from an earlier period's `next_week_plan`
 *   cannot be silently deleted, unlocked, or have their original commitment title/baseline edited;
 *   existing progress_updates and change_log entries are strictly append-only.
 */
function assertWeeklyPlanGovernance(
  existing: BoardReportWeeklyItem[] | null,
  incoming: BoardReportWeeklyItem[],
): void {
  for (const item of incoming) {
    const logs = item.change_log ?? [];
    if (item.status === 'adjusted') {
      const ok = logs.some(e => (e.action === 'adjust' || e.action === 'defer') && e.reason.trim().length > 0);
      if (!ok) {
        return fail(400, 'board_report_adjustment_reason_required', 'weekly_plan', {
          item_id: item.id,
          status: item.status,
        });
      }
    } else if (item.status === 'closed') {
      const ok = logs.some(e => e.action === 'close' && e.reason.trim().length > 0);
      if (!ok) {
        return fail(400, 'board_report_adjustment_reason_required', 'weekly_plan', {
          item_id: item.id,
          status: item.status,
        });
      }
    }
  }

  if (!existing?.length) return;
  const byId = new Map(incoming.map(it => [it.id, it]));
  for (const prev of existing) {
    if (!prev.locked_plan) continue;
    const next = byId.get(prev.id);
    if (!next) {
      return fail(400, 'board_report_committed_item_delete_forbidden', 'weekly_plan', {
        item_id: prev.id,
        title: prev.original_title || prev.title,
      });
    }
    const expectedTitle = prev.original_title || prev.title;
    if (
      next.locked_plan !== true
      || next.title !== expectedTitle
      || (next.original_title || next.title) !== expectedTitle
      || (next.original_target || '') !== (prev.original_target || '')
      || (next.original_owner || '') !== (prev.original_owner || '')
      || (next.origin_period_key || null) !== (prev.origin_period_key || null)
      || (next.origin_item_id || null) !== (prev.origin_item_id || null)
    ) {
      return fail(400, 'board_report_committed_item_edit_forbidden', 'weekly_plan', {
        item_id: prev.id,
        title: expectedTitle,
      });
    }
    const prevUpdates = prev.progress_updates ?? [];
    const nextUpdates = next.progress_updates ?? [];
    if (nextUpdates.length < prevUpdates.length) {
      return fail(400, 'board_report_audit_log_tampered', 'weekly_plan', { item_id: prev.id });
    }
    for (let i = 0; i < prevUpdates.length; i++) {
      const pu = prevUpdates[i]!;
      const nu = nextUpdates[i]!;
      if (nu.id !== pu.id || nu.at !== pu.at || nu.text !== pu.text) {
        return fail(400, 'board_report_audit_log_tampered', 'weekly_plan', { item_id: prev.id });
      }
    }
    const prevLogs = prev.change_log ?? [];
    const nextLogs = next.change_log ?? [];
    if (nextLogs.length < prevLogs.length) {
      return fail(400, 'board_report_audit_log_tampered', 'weekly_plan', { item_id: prev.id });
    }
    for (let i = 0; i < prevLogs.length; i++) {
      const pl = prevLogs[i]!;
      const nl = nextLogs[i]!;
      if (
        nl.id !== pl.id
        || nl.at !== pl.at
        || nl.action !== pl.action
        || nl.reason !== pl.reason
        || (nl.adjusted_title || '') !== (pl.adjusted_title || '')
      ) {
        return fail(400, 'board_report_audit_log_tampered', 'weekly_plan', { item_id: prev.id });
      }
    }
  }
}

export function parseRoadmapInput(raw: unknown, field = 'roadmap'): BoardReportRoadmapItem[] {
  if (!Array.isArray(raw) || raw.length > BOARD_REPORT_LIMITS.max_roadmap_items) {
    return fail(400, 'invalid_board_report_roadmap', field, { limit: BOARD_REPORT_LIMITS.max_roadmap_items });
  }
  const seen = new Set<string>();
  return raw.map((entry, idx) => {
    const item = object(entry);
    fields(item, ['id', 'title', 'target_date', 'status', 'progress', 'summary']);
    let id = parseItemId(item.id, 'rm', `${field}[${idx}].id`);
    while (seen.has(id)) id = `rm_${randomId().slice(0, 12)}`;
    seen.add(id);
    const title = parseTextField(item.title, `${field}[${idx}].title`, {
      required: true,
      maxLength: BOARD_REPORT_LIMITS.max_title_length,
    });
    const target_date = parseTextField(item.target_date, `${field}[${idx}].target_date`, {
      maxLength: 40,
    });
    const statusRaw = item.status === undefined ? 'on_track' : item.status;
    if (typeof statusRaw !== 'string' || !ROADMAP_STATUS_SET.has(statusRaw)) {
      return fail(400, 'invalid_board_report_field', `${field}[${idx}].status`);
    }
    const status = statusRaw as BoardReportRoadmapStatus;
    const defaultProgress = status === 'done' ? 100 : 0;
    const progress = parseProgress(item.progress, `${field}[${idx}].progress`, defaultProgress);
    const summary = parseTextField(item.summary, `${field}[${idx}].summary`, {
      maxLength: BOARD_REPORT_LIMITS.max_note_length,
      allowNewlines: true,
    });
    return { id, title, target_date, status, progress, summary };
  });
}

export function parseDefaultsInput(raw: unknown, current: BoardReportDefaults = {}, field = 'defaults'): BoardReportDefaults {
  if (raw === undefined) return current;
  const item = object(raw);
  fields(item, ['show_roadmap', 'default_window']);
  const out: BoardReportDefaults = { ...current };
  if (item.show_roadmap !== undefined) {
    if (typeof item.show_roadmap !== 'boolean') return fail(400, 'invalid_board_report_field', `${field}.show_roadmap`);
    out.show_roadmap = item.show_roadmap;
  }
  if (item.default_window !== undefined) {
    if (item.default_window !== '7d' && item.default_window !== '30d') {
      return fail(400, 'invalid_board_report_field', `${field}.default_window`);
    }
    out.default_window = item.default_window;
  }
  return out;
}

export function parseHighlightsInput(raw: unknown, field = 'highlights'): BoardReportHighlights {
  if (raw === undefined || raw === null) return { prs: [], issues: [] };
  const item = object(raw);
  fields(item, ['prs', 'issues']);
  const parseNums = (val: unknown, sub: string): number[] => {
    if (val === undefined || val === null) return [];
    if (!Array.isArray(val) || val.length > BOARD_REPORT_LIMITS.max_highlights_per_kind) {
      return fail(400, 'invalid_board_report_field', sub);
    }
    const seen = new Set<number>();
    const out: number[] = [];
    for (const num of val) {
      if (typeof num !== 'number' || !Number.isSafeInteger(num) || num < 1 || num > 99_999_999) {
        return fail(400, 'invalid_board_report_field', sub);
      }
      if (!seen.has(num)) {
        seen.add(num);
        out.push(num);
      }
    }
    return out;
  };
  return {
    prs: parseNums(item.prs, `${field}.prs`),
    issues: parseNums(item.issues, `${field}.issues`),
  };
}

export function parseWeeklyPlanInput(raw: unknown, field = 'weekly_plan', nowIso = new Date().toISOString()): BoardReportWeeklyItem[] {
  if (!Array.isArray(raw) || raw.length > BOARD_REPORT_LIMITS.max_weekly_plan_items) {
    return fail(400, 'invalid_board_report_field', field, { limit: BOARD_REPORT_LIMITS.max_weekly_plan_items });
  }
  const seen = new Set<string>();
  return raw.map((entry, idx) => {
    const item = object(entry);
    fields(item, [
      'id',
      'title',
      'status',
      'progress',
      'note',
      'refs',
      'locked_plan',
      'origin_period_key',
      'origin_item_id',
      'original_title',
      'original_target',
      'original_owner',
      'progress_updates',
      'change_log',
    ]);
    let id = parseItemId(item.id, 'wp', `${field}[${idx}].id`);
    while (seen.has(id)) id = `wp_${randomId().slice(0, 12)}`;
    seen.add(id);
    const title = parseTextField(item.title, `${field}[${idx}].title`, {
      required: true,
      maxLength: BOARD_REPORT_LIMITS.max_title_length,
    });
    const statusRaw = item.status === undefined ? 'in_progress' : item.status;
    if (typeof statusRaw !== 'string' || !WEEKLY_STATUS_SET.has(statusRaw)) {
      return fail(400, 'invalid_board_report_field', `${field}[${idx}].status`);
    }
    const status = statusRaw as BoardReportWeeklyStatus;
    const defaultProgress = status === 'done' ? 100 : 0;
    const progress = parseProgress(item.progress, `${field}[${idx}].progress`, defaultProgress);
    const note = parseTextField(item.note, `${field}[${idx}].note`, {
      maxLength: BOARD_REPORT_LIMITS.max_note_length,
      allowNewlines: true,
    });
    const refs: string[] = [];
    if (item.refs !== undefined && item.refs !== null) {
      if (!Array.isArray(item.refs) || item.refs.length > BOARD_REPORT_LIMITS.max_refs_per_item) {
        return fail(400, 'invalid_board_report_field', `${field}[${idx}].refs`);
      }
      const seenRef = new Set<string>();
      for (const r of item.refs) {
        if (typeof r !== 'string') return fail(400, 'invalid_board_report_field', `${field}[${idx}].refs`);
        const clean = r.trim();
        if (!clean) continue;
        if (!REF_TOKEN_RE.test(clean)) return fail(400, 'invalid_board_report_field', `${field}[${idx}].refs`);
        if (!seenRef.has(clean)) {
          seenRef.add(clean);
          refs.push(clean);
        }
      }
    }
    const locked_plan = item.locked_plan === true;
    const origin_period_key = item.origin_period_key === undefined || item.origin_period_key === null || item.origin_period_key === ''
      ? null
      : validatePeriodKey(item.origin_period_key, `${field}[${idx}].origin_period_key`);
    const origin_item_id = item.origin_item_id === undefined || item.origin_item_id === null || item.origin_item_id === ''
      ? null
      : parseItemId(item.origin_item_id, 'nw', `${field}[${idx}].origin_item_id`);
    const original_title = parseTextField(item.original_title, `${field}[${idx}].original_title`, {
      maxLength: BOARD_REPORT_LIMITS.max_title_length,
      fallback: locked_plan ? title : '',
    });
    const original_target = parseTextField(item.original_target, `${field}[${idx}].original_target`, {
      maxLength: BOARD_REPORT_LIMITS.max_note_length,
    });
    const original_owner = parseTextField(item.original_owner, `${field}[${idx}].original_owner`, {
      maxLength: BOARD_REPORT_LIMITS.max_owner_length,
    });
    const progress_updates = parseProgressUpdatesInput(item.progress_updates, `${field}[${idx}].progress_updates`, nowIso);
    const change_log = parseChangeLogInput(item.change_log, `${field}[${idx}].change_log`, nowIso);

    return {
      id,
      title,
      status,
      progress,
      note,
      refs,
      ...(locked_plan ? {
        locked_plan: true,
        origin_period_key,
        origin_item_id,
        original_title: original_title || title,
        original_target,
        original_owner,
      } : {}),
      ...(progress_updates.length ? { progress_updates } : {}),
      ...(change_log.length ? { change_log } : {}),
    };
  });
}

export function parseNextWeekPlanInput(raw: unknown, field = 'next_week_plan'): BoardReportNextWeekItem[] {
  if (!Array.isArray(raw) || raw.length > BOARD_REPORT_LIMITS.max_next_week_plan_items) {
    return fail(400, 'invalid_board_report_field', field, { limit: BOARD_REPORT_LIMITS.max_next_week_plan_items });
  }
  const seen = new Set<string>();
  return raw.map((entry, idx) => {
    const item = object(entry);
    fields(item, ['id', 'title', 'target', 'owner']);
    let id = parseItemId(item.id, 'nw', `${field}[${idx}].id`);
    while (seen.has(id)) id = `nw_${randomId().slice(0, 12)}`;
    seen.add(id);
    const title = parseTextField(item.title, `${field}[${idx}].title`, {
      required: true,
      maxLength: BOARD_REPORT_LIMITS.max_title_length,
    });
    const target = parseTextField(item.target, `${field}[${idx}].target`, {
      maxLength: BOARD_REPORT_LIMITS.max_note_length,
    });
    const owner = parseTextField(item.owner, `${field}[${idx}].owner`, {
      maxLength: BOARD_REPORT_LIMITS.max_owner_length,
    });
    return { id, title, target, owner };
  });
}

export function parseTaskItemsInput(
  raw: unknown,
  prefix: 'leg' | 'qt',
  field: string,
  maxItems: number,
): BoardReportTaskItem[] {
  if (!Array.isArray(raw) || raw.length > maxItems) {
    return fail(400, 'invalid_board_report_field', field, { limit: maxItems });
  }
  const seen = new Set<string>();
  return raw.map((entry, idx) => {
    const item = object(entry);
    fields(item, ['id', 'title', 'status', 'progress', 'owner', 'note', 'refs']);
    let id = parseItemId(item.id, prefix, `${field}[${idx}].id`);
    while (seen.has(id)) id = `${prefix}_${randomId().slice(0, 12)}`;
    seen.add(id);
    const title = parseTextField(item.title, `${field}[${idx}].title`, {
      required: true,
      maxLength: BOARD_REPORT_LIMITS.max_title_length,
    });
    const statusRaw = item.status === undefined ? 'in_progress' : item.status;
    if (typeof statusRaw !== 'string' || !TASK_STATUS_SET.has(statusRaw)) {
      return fail(400, 'invalid_board_report_field', `${field}[${idx}].status`);
    }
    const status = statusRaw as BoardReportTaskStatus;
    const defaultProgress = status === 'done' ? 100 : 0;
    const progress = parseProgress(item.progress, `${field}[${idx}].progress`, defaultProgress);
    const owner = parseTextField(item.owner, `${field}[${idx}].owner`, {
      maxLength: BOARD_REPORT_LIMITS.max_owner_length,
    });
    const note = parseTextField(item.note, `${field}[${idx}].note`, {
      maxLength: BOARD_REPORT_LIMITS.max_note_length,
      allowNewlines: true,
    });
    const refs: string[] = [];
    if (item.refs !== undefined && item.refs !== null) {
      if (!Array.isArray(item.refs) || item.refs.length > BOARD_REPORT_LIMITS.max_refs_per_item) {
        return fail(400, 'invalid_board_report_field', `${field}[${idx}].refs`);
      }
      const seenRef = new Set<string>();
      for (const r of item.refs) {
        if (typeof r !== 'string') return fail(400, 'invalid_board_report_field', `${field}[${idx}].refs`);
        const clean = r.trim();
        if (!clean) continue;
        if (!REF_TOKEN_RE.test(clean)) return fail(400, 'invalid_board_report_field', `${field}[${idx}].refs`);
        if (!seenRef.has(clean)) {
          seenRef.add(clean);
          refs.push(clean);
        }
      }
    }
    return { id, title, status, progress, owner, note, refs };
  });
}

function parseLabelRuleNode(
  raw: unknown,
  field: string,
  depth: number,
  counter: { nodes: number },
): BoardReportLabelRule {
  if (depth > BOARD_REPORT_LIMITS.max_filter_rule_depth) {
    return fail(400, 'invalid_board_report_field', field, { max_depth: BOARD_REPORT_LIMITS.max_filter_rule_depth });
  }
  counter.nodes += 1;
  if (counter.nodes > BOARD_REPORT_LIMITS.max_filter_rule_nodes) {
    return fail(400, 'invalid_board_report_field', field, { max_nodes: BOARD_REPORT_LIMITS.max_filter_rule_nodes });
  }
  const node = object(raw);
  const op = node.op;
  if (op === 'label') {
    fields(node, ['op', 'label']);
    const label = parseTextField(node.label, `${field}.label`, {
      required: true,
      maxLength: BOARD_REPORT_LIMITS.max_filter_label_length,
    });
    return { op: 'label', label };
  }
  if (op === 'and' || op === 'or') {
    fields(node, ['op', 'rules']);
    if (!Array.isArray(node.rules) || node.rules.length === 0 || node.rules.length > 16) {
      return fail(400, 'invalid_board_report_field', `${field}.rules`);
    }
    const rules = node.rules.map((child, idx) => parseLabelRuleNode(child, `${field}.rules[${idx}]`, depth + 1, counter));
    return { op, rules };
  }
  if (op === 'not') {
    fields(node, ['op', 'rule']);
    const rule = parseLabelRuleNode(node.rule, `${field}.rule`, depth + 1, counter);
    return { op: 'not', rule };
  }
  return fail(400, 'invalid_board_report_field', `${field}.op`);
}

function parseFilterGroupList<S extends string>(
  raw: unknown,
  prefix: 'prg' | 'isg',
  allowedScopes: Set<string>,
  field: string,
): BoardReportLabelFilterGroup<S>[] {
  if (!Array.isArray(raw) || raw.length > BOARD_REPORT_LIMITS.max_filter_groups_per_kind) {
    return fail(400, 'invalid_board_report_field', field, { limit: BOARD_REPORT_LIMITS.max_filter_groups_per_kind });
  }
  const seen = new Set<string>();
  return raw.map((entry, idx) => {
    const item = object(entry);
    fields(item, ['id', 'title', 'scope', 'rule', 'max_items']);
    let id = parseItemId(item.id, prefix, `${field}[${idx}].id`);
    while (seen.has(id)) id = `${prefix}_${randomId().slice(0, 12)}`;
    seen.add(id);
    const title = parseTextField(item.title, `${field}[${idx}].title`, {
      required: true,
      maxLength: BOARD_REPORT_LIMITS.max_title_length,
    });
    const scopeRaw = item.scope === undefined ? 'open' : item.scope;
    if (typeof scopeRaw !== 'string' || !allowedScopes.has(scopeRaw)) {
      return fail(400, 'invalid_board_report_field', `${field}[${idx}].scope`);
    }
    const rule = parseLabelRuleNode(item.rule, `${field}[${idx}].rule`, 1, { nodes: 0 });
    let max_items = 20;
    if (item.max_items !== undefined && item.max_items !== null) {
      if (
        typeof item.max_items !== 'number'
        || !Number.isSafeInteger(item.max_items)
        || item.max_items < 1
        || item.max_items > BOARD_REPORT_LIMITS.max_filter_group_items
      ) {
        return fail(400, 'invalid_board_report_field', `${field}[${idx}].max_items`);
      }
      max_items = item.max_items;
    }
    return { id, title, scope: scopeRaw as S, rule, max_items };
  });
}

export function parseFilterGroupsInput(
  raw: unknown,
  current: BoardReportFilterGroups = { prs: [], issues: [] },
  field = 'filter_groups',
): BoardReportFilterGroups {
  if (raw === undefined) return current;
  const objVal = object(raw);
  fields(objVal, ['prs', 'issues']);
  return {
    prs: objVal.prs !== undefined
      ? parseFilterGroupList<BoardReportPrFilterScope>(objVal.prs, 'prg', PR_FILTER_SCOPE_SET, `${field}.prs`)
      : current.prs,
    issues: objVal.issues !== undefined
      ? parseFilterGroupList<BoardReportIssueFilterScope>(objVal.issues, 'isg', ISSUE_FILTER_SCOPE_SET, `${field}.issues`)
      : current.issues,
  };
}

/** Evaluates a boolean label rule AST (AND / OR / NOT) against an item's label names (case-insensitive). */
export function evaluateBoardReportLabelRule(rule: BoardReportLabelRule, labels: Iterable<string>): boolean {
  const normalized = new Set<string>();
  for (const label of labels) {
    const clean = String(label ?? '').trim().toLowerCase();
    if (clean) normalized.add(clean);
  }
  const visit = (node: BoardReportLabelRule): boolean => {
    if (node.op === 'label') return normalized.has(node.label.trim().toLowerCase());
    if (node.op === 'and') return node.rules.length > 0 && node.rules.every(visit);
    if (node.op === 'or') return node.rules.some(visit);
    if (node.op === 'not') return !visit(node.rule);
    return false;
  };
  return visit(rule);
}

function parseBadgesInput(raw: unknown, field: string): BoardReportBadge[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > BOARD_REPORT_LIMITS.max_custom_section_badges) {
    return fail(400, 'invalid_board_report_field', field);
  }
  return raw.map((entry, idx) => {
    const b = object(entry);
    fields(b, ['text', 'tone']);
    const text = parseTextField(b.text, `${field}[${idx}].text`, { required: true, maxLength: 48 });
    const toneRaw = b.tone === undefined ? 'neutral' : b.tone;
    if (typeof toneRaw !== 'string' || !TONE_SET.has(toneRaw)) {
      return fail(400, 'invalid_board_report_field', `${field}[${idx}].tone`);
    }
    return { text, tone: toneRaw as BoardReportBadgeTone };
  });
}

function parseCustomItemsInput(raw: unknown, field: string): BoardReportCustomItem[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > BOARD_REPORT_LIMITS.max_custom_section_items) {
    return fail(400, 'invalid_board_report_field', field, { limit: BOARD_REPORT_LIMITS.max_custom_section_items });
  }
  const seen = new Set<string>();
  return raw.map((entry, idx) => {
    const item = object(entry);
    fields(item, ['id', 'title', 'status_label', 'tone', 'detail', 'owner', 'url']);
    let id = parseItemId(item.id, 'ci', `${field}[${idx}].id`);
    while (seen.has(id)) id = `ci_${randomId().slice(0, 12)}`;
    seen.add(id);
    const title = parseTextField(item.title, `${field}[${idx}].title`, {
      required: true,
      maxLength: BOARD_REPORT_LIMITS.max_title_length,
    });
    const status_label = parseTextField(item.status_label, `${field}[${idx}].status_label`, { maxLength: 40 });
    const toneRaw = item.tone === undefined ? 'neutral' : item.tone;
    if (typeof toneRaw !== 'string' || !TONE_SET.has(toneRaw)) {
      return fail(400, 'invalid_board_report_field', `${field}[${idx}].tone`);
    }
    const detail = parseTextField(item.detail, `${field}[${idx}].detail`, {
      maxLength: BOARD_REPORT_LIMITS.max_note_length,
      allowNewlines: true,
    });
    const owner = parseTextField(item.owner, `${field}[${idx}].owner`, {
      maxLength: BOARD_REPORT_LIMITS.max_owner_length,
    });
    const url = parseSafePublicUrl(item.url, `${field}[${idx}].url`);
    return { id, title, status_label, tone: toneRaw as BoardReportBadgeTone, detail, owner, url };
  });
}

export function parseCustomSectionsInput(raw: unknown, field = 'custom_sections'): BoardReportCustomSection[] {
  if (!Array.isArray(raw) || raw.length > BOARD_REPORT_LIMITS.max_custom_sections) {
    return fail(400, 'invalid_board_report_field', field, { limit: BOARD_REPORT_LIMITS.max_custom_sections });
  }
  const seen = new Set<string>();
  return raw.map((entry, idx) => {
    const sec = object(entry);
    fields(sec, ['id', 'title', 'subtitle', 'enabled', 'layout', 'badges', 'items', 'markdown']);
    let id = parseItemId(sec.id, 'sec', `${field}[${idx}].id`);
    while (seen.has(id)) id = `sec_${randomId().slice(0, 12)}`;
    seen.add(id);
    const title = parseTextField(sec.title, `${field}[${idx}].title`, {
      required: true,
      maxLength: BOARD_REPORT_LIMITS.max_title_length,
    });
    const subtitle = parseTextField(sec.subtitle, `${field}[${idx}].subtitle`, {
      maxLength: BOARD_REPORT_LIMITS.max_subtitle_length,
    });
    const enabled = sec.enabled === undefined
      ? true
      : (typeof sec.enabled === 'boolean' ? sec.enabled : fail(400, 'invalid_board_report_field', `${field}[${idx}].enabled`));
    const layoutRaw = sec.layout === undefined ? 'items' : sec.layout;
    if (typeof layoutRaw !== 'string' || !LAYOUT_SET.has(layoutRaw)) {
      return fail(400, 'invalid_board_report_field', `${field}[${idx}].layout`);
    }
    const layout = layoutRaw as BoardReportSectionLayout;
    const badges = parseBadgesInput(sec.badges, `${field}[${idx}].badges`);
    const items = parseCustomItemsInput(sec.items, `${field}[${idx}].items`);
    const markdown = parseTextField(sec.markdown, `${field}[${idx}].markdown`, {
      maxLength: BOARD_REPORT_LIMITS.max_markdown_length,
      allowNewlines: true,
    });
    return { id, title, subtitle, enabled, layout, badges, items, markdown };
  });
}

// ---------------------------------------------------------------- safe persisted row readers

function safeJsonParse(raw: unknown): unknown {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function safeStr(raw: unknown, maxLength: number): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, maxLength);
}

function safeTone(raw: unknown): BoardReportBadgeTone {
  return typeof raw === 'string' && TONE_SET.has(raw) ? (raw as BoardReportBadgeTone) : 'neutral';
}

function safeProgress(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function normalizeRoadmapSafe(raw: unknown): BoardReportRoadmapItem[] {
  const list = Array.isArray(raw) ? raw : safeJsonParse(raw);
  if (!Array.isArray(list)) return [];
  const out: BoardReportRoadmapItem[] = [];
  for (const entry of list) {
    if (out.length >= BOARD_REPORT_LIMITS.max_roadmap_items) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const o = entry as Record<string, unknown>;
    const title = safeStr(o.title, BOARD_REPORT_LIMITS.max_title_length);
    if (!title) continue;
    const status: BoardReportRoadmapStatus = typeof o.status === 'string' && ROADMAP_STATUS_SET.has(o.status)
      ? (o.status as BoardReportRoadmapStatus)
      : 'on_track';
    out.push({
      id: safeStr(o.id, 64) || `rm_${out.length + 1}`,
      title,
      target_date: safeStr(o.target_date, 40),
      status,
      progress: safeProgress(o.progress),
      summary: safeStr(o.summary, BOARD_REPORT_LIMITS.max_note_length),
    });
  }
  return out;
}

function normalizeDefaultsSafe(raw: unknown): BoardReportDefaults {
  const objVal = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : safeJsonParse(raw);
  if (!objVal || typeof objVal !== 'object' || Array.isArray(objVal)) return {};
  const o = objVal as Record<string, unknown>;
  const out: BoardReportDefaults = {};
  if (typeof o.show_roadmap === 'boolean') out.show_roadmap = o.show_roadmap;
  if (o.default_window === '7d' || o.default_window === '30d') out.default_window = o.default_window;
  return out;
}

function normalizeHighlightsSafe(raw: unknown): BoardReportHighlights {
  const objVal = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : safeJsonParse(raw);
  if (!objVal || typeof objVal !== 'object' || Array.isArray(objVal)) return { prs: [], issues: [] };
  const o = objVal as Record<string, unknown>;
  const pick = (v: unknown) => Array.isArray(v)
    ? v.filter((x): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0).slice(0, BOARD_REPORT_LIMITS.max_highlights_per_kind)
    : [];
  return { prs: pick(o.prs), issues: pick(o.issues) };
}

function normalizeWeeklyPlanSafe(raw: unknown): BoardReportWeeklyItem[] {
  const list = Array.isArray(raw) ? raw : safeJsonParse(raw);
  if (!Array.isArray(list)) return [];
  const out: BoardReportWeeklyItem[] = [];
  for (const entry of list) {
    if (out.length >= BOARD_REPORT_LIMITS.max_weekly_plan_items) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const o = entry as Record<string, unknown>;
    const title = safeStr(o.title, BOARD_REPORT_LIMITS.max_title_length);
    if (!title) continue;
    const status: BoardReportWeeklyStatus = typeof o.status === 'string' && WEEKLY_STATUS_SET.has(o.status)
      ? (o.status as BoardReportWeeklyStatus)
      : 'in_progress';
    const refs = Array.isArray(o.refs)
      ? o.refs.filter((r): r is string => typeof r === 'string' && REF_TOKEN_RE.test(r.trim())).map(r => r.trim()).slice(0, BOARD_REPORT_LIMITS.max_refs_per_item)
      : [];
    const locked_plan = o.locked_plan === true;
    const origin_period_key = typeof o.origin_period_key === 'string' && BOARD_REPORT_PERIOD_KEY_RE.test(o.origin_period_key.trim())
      ? o.origin_period_key.trim()
      : null;
    const origin_item_id = typeof o.origin_item_id === 'string' && ITEM_ID_RE.test(o.origin_item_id.trim())
      ? o.origin_item_id.trim()
      : null;
    const original_title = safeStr(o.original_title, BOARD_REPORT_LIMITS.max_title_length) || (locked_plan ? title : '');
    const original_target = safeStr(o.original_target, BOARD_REPORT_LIMITS.max_note_length);
    const original_owner = safeStr(o.original_owner, BOARD_REPORT_LIMITS.max_owner_length);
    const progress_updates: BoardReportProgressUpdate[] = Array.isArray(o.progress_updates)
      ? o.progress_updates
          .filter((u): u is Record<string, unknown> => Boolean(u && typeof u === 'object' && !Array.isArray(u)))
          .map((u, idx) => {
            const text = safeStr(u.text, BOARD_REPORT_LIMITS.max_progress_update_length);
            const ms = typeof u.at === 'string' ? Date.parse(u.at) : NaN;
            return {
              id: safeStr(u.id, 64) || `pu_${idx + 1}`,
              at: Number.isFinite(ms) ? new Date(ms).toISOString() : '',
              text,
            };
          })
          .filter(u => u.text.length > 0 && u.at.length > 0)
          .slice(0, BOARD_REPORT_LIMITS.max_progress_updates_per_item)
      : [];
    const change_log: BoardReportPlanChangeLog[] = Array.isArray(o.change_log)
      ? o.change_log
          .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object' && !Array.isArray(c)))
          .map((c, idx) => {
            const action = typeof c.action === 'string' && CHANGE_ACTION_SET.has(c.action)
              ? (c.action as BoardReportChangeAction)
              : null;
            const reason = safeStr(c.reason, BOARD_REPORT_LIMITS.max_change_reason_length);
            const adjusted_title = safeStr(c.adjusted_title, BOARD_REPORT_LIMITS.max_title_length);
            const ms = typeof c.at === 'string' ? Date.parse(c.at) : NaN;
            if (!action || !reason || !Number.isFinite(ms)) return null;
            return {
              id: safeStr(c.id, 64) || `cl_${idx + 1}`,
              at: new Date(ms).toISOString(),
              action,
              reason,
              ...(adjusted_title ? { adjusted_title } : {}),
            };
          })
          .filter((c): c is BoardReportPlanChangeLog => c !== null)
          .slice(0, BOARD_REPORT_LIMITS.max_change_log_per_item)
      : [];
    out.push({
      id: safeStr(o.id, 64) || `wp_${out.length + 1}`,
      title,
      status,
      progress: safeProgress(o.progress),
      note: safeStr(o.note, BOARD_REPORT_LIMITS.max_note_length),
      refs,
      ...(locked_plan ? {
        locked_plan: true,
        origin_period_key,
        origin_item_id,
        original_title,
        original_target,
        original_owner,
      } : {}),
      ...(progress_updates.length ? { progress_updates } : {}),
      ...(change_log.length ? { change_log } : {}),
    });
  }
  return out;
}

function normalizeNextWeekPlanSafe(raw: unknown): BoardReportNextWeekItem[] {
  const list = Array.isArray(raw) ? raw : safeJsonParse(raw);
  if (!Array.isArray(list)) return [];
  const out: BoardReportNextWeekItem[] = [];
  for (const entry of list) {
    if (out.length >= BOARD_REPORT_LIMITS.max_next_week_plan_items) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const o = entry as Record<string, unknown>;
    const title = safeStr(o.title, BOARD_REPORT_LIMITS.max_title_length);
    if (!title) continue;
    out.push({
      id: safeStr(o.id, 64) || `nw_${out.length + 1}`,
      title,
      target: safeStr(o.target, BOARD_REPORT_LIMITS.max_note_length),
      owner: safeStr(o.owner, BOARD_REPORT_LIMITS.max_owner_length),
    });
  }
  return out;
}

function normalizeSafeUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > BOARD_REPORT_LIMITS.max_url_length) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    if (hasPresignedUrlParameter(trimmed)) return null;
    return trimmed;
  } catch {
    return null;
  }
}

function normalizeCustomSectionsSafe(raw: unknown): BoardReportCustomSection[] {
  const list = Array.isArray(raw) ? raw : safeJsonParse(raw);
  if (!Array.isArray(list)) return [];
  const out: BoardReportCustomSection[] = [];
  for (const entry of list) {
    if (out.length >= BOARD_REPORT_LIMITS.max_custom_sections) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const o = entry as Record<string, unknown>;
    const title = safeStr(o.title, BOARD_REPORT_LIMITS.max_title_length);
    if (!title) continue;
    const layout: BoardReportSectionLayout = typeof o.layout === 'string' && LAYOUT_SET.has(o.layout)
      ? (o.layout as BoardReportSectionLayout)
      : 'items';
    const badges: BoardReportBadge[] = Array.isArray(o.badges)
      ? o.badges
          .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === 'object' && !Array.isArray(b)))
          .map(b => ({ text: safeStr(b.text, 48), tone: safeTone(b.tone) }))
          .filter(b => b.text.length > 0)
          .slice(0, BOARD_REPORT_LIMITS.max_custom_section_badges)
      : [];
    const items: BoardReportCustomItem[] = Array.isArray(o.items)
      ? o.items
          .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === 'object' && !Array.isArray(it)))
          .map((it, idx) => ({
            id: safeStr(it.id, 64) || `ci_${idx + 1}`,
            title: safeStr(it.title, BOARD_REPORT_LIMITS.max_title_length),
            status_label: safeStr(it.status_label, 40),
            tone: safeTone(it.tone),
            detail: safeStr(it.detail, BOARD_REPORT_LIMITS.max_note_length),
            owner: safeStr(it.owner, BOARD_REPORT_LIMITS.max_owner_length),
            url: normalizeSafeUrl(it.url),
          }))
          .filter(it => it.title.length > 0)
          .slice(0, BOARD_REPORT_LIMITS.max_custom_section_items)
      : [];
    out.push({
      id: safeStr(o.id, 64) || `sec_${out.length + 1}`,
      title,
      subtitle: safeStr(o.subtitle, BOARD_REPORT_LIMITS.max_subtitle_length),
      enabled: o.enabled !== false,
      layout,
      badges,
      items,
      markdown: typeof o.markdown === 'string' ? o.markdown.trim().slice(0, BOARD_REPORT_LIMITS.max_markdown_length) : '',
    });
  }
  return out;
}

function normalizeTaskItemsSafe(raw: unknown, prefix: string, maxItems: number): BoardReportTaskItem[] {
  const list = Array.isArray(raw) ? raw : safeJsonParse(raw);
  if (!Array.isArray(list)) return [];
  const out: BoardReportTaskItem[] = [];
  for (const entry of list) {
    if (out.length >= maxItems) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const o = entry as Record<string, unknown>;
    const title = safeStr(o.title, BOARD_REPORT_LIMITS.max_title_length);
    if (!title) continue;
    const status: BoardReportTaskStatus = typeof o.status === 'string' && TASK_STATUS_SET.has(o.status)
      ? (o.status as BoardReportTaskStatus)
      : 'in_progress';
    const refs = Array.isArray(o.refs)
      ? o.refs.filter((r): r is string => typeof r === 'string' && REF_TOKEN_RE.test(r.trim())).map(r => r.trim()).slice(0, BOARD_REPORT_LIMITS.max_refs_per_item)
      : [];
    out.push({
      id: safeStr(o.id, 64) || `${prefix}_${out.length + 1}`,
      title,
      status,
      progress: safeProgress(o.progress),
      owner: safeStr(o.owner, BOARD_REPORT_LIMITS.max_owner_length),
      note: safeStr(o.note, BOARD_REPORT_LIMITS.max_note_length),
      refs,
    });
  }
  return out;
}

function normalizeLabelRuleSafe(
  raw: unknown,
  depth: number,
  counter: { nodes: number },
): BoardReportLabelRule | null {
  if (depth > BOARD_REPORT_LIMITS.max_filter_rule_depth || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  counter.nodes += 1;
  if (counter.nodes > BOARD_REPORT_LIMITS.max_filter_rule_nodes) return null;
  const o = raw as Record<string, unknown>;
  if (o.op === 'label') {
    const label = safeStr(o.label, BOARD_REPORT_LIMITS.max_filter_label_length);
    return label ? { op: 'label', label } : null;
  }
  if (o.op === 'and' || o.op === 'or') {
    if (!Array.isArray(o.rules)) return null;
    const rules = o.rules
      .slice(0, 16)
      .map(child => normalizeLabelRuleSafe(child, depth + 1, counter))
      .filter((r): r is BoardReportLabelRule => r !== null);
    return rules.length ? { op: o.op, rules } : null;
  }
  if (o.op === 'not') {
    const rule = normalizeLabelRuleSafe(o.rule, depth + 1, counter);
    return rule ? { op: 'not', rule } : null;
  }
  return null;
}

function normalizeFilterGroupListSafe<S extends string>(
  raw: unknown,
  prefix: string,
  allowedScopes: Set<string>,
): BoardReportLabelFilterGroup<S>[] {
  if (!Array.isArray(raw)) return [];
  const out: BoardReportLabelFilterGroup<S>[] = [];
  for (const entry of raw) {
    if (out.length >= BOARD_REPORT_LIMITS.max_filter_groups_per_kind) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const o = entry as Record<string, unknown>;
    const title = safeStr(o.title, BOARD_REPORT_LIMITS.max_title_length);
    const rule = normalizeLabelRuleSafe(o.rule, 1, { nodes: 0 });
    if (!title || !rule) continue;
    const scope = (typeof o.scope === 'string' && allowedScopes.has(o.scope) ? o.scope : 'open') as S;
    const maxItemsNum = Number(o.max_items);
    const max_items = Number.isSafeInteger(maxItemsNum) && maxItemsNum >= 1 && maxItemsNum <= BOARD_REPORT_LIMITS.max_filter_group_items
      ? maxItemsNum
      : 20;
    out.push({
      id: safeStr(o.id, 64) || `${prefix}_${out.length + 1}`,
      title,
      scope,
      rule,
      max_items,
    });
  }
  return out;
}

function normalizeFilterGroupsSafe(raw: unknown): BoardReportFilterGroups {
  const objVal = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : safeJsonParse(raw);
  if (!objVal || typeof objVal !== 'object' || Array.isArray(objVal)) return { prs: [], issues: [] };
  const o = objVal as Record<string, unknown>;
  return {
    prs: normalizeFilterGroupListSafe<BoardReportPrFilterScope>(o.prs, 'prg', PR_FILTER_SCOPE_SET),
    issues: normalizeFilterGroupListSafe<BoardReportIssueFilterScope>(o.issues, 'isg', ISSUE_FILTER_SCOPE_SET),
  };
}

function projectSettingsRow(repositoryId: string, row: Row | undefined): BoardReportSettingsView {
  if (!row) {
    return {
      repository_id: repositoryId,
      roadmap: [],
      defaults: {},
      filter_groups: { prs: [], issues: [] },
      revision: 1,
      updated_at: null,
      updated_by: null,
    };
  }
  return {
    repository_id: repositoryId,
    roadmap: normalizeRoadmapSafe(row.roadmap_json),
    defaults: normalizeDefaultsSafe(row.defaults_json),
    filter_groups: normalizeFilterGroupsSafe(row.filter_groups_json),
    revision: Number.isSafeInteger(Number(row.revision)) && Number(row.revision) >= 1 ? Number(row.revision) : 1,
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : null,
    updated_by: typeof row.updated_by === 'string' ? row.updated_by : null,
  };
}

function projectReportRow(
  row: Row,
  lockOpts: { hasNewerPeriod?: boolean; nowMs?: number } = {},
): BoardReportPeriodView {
  const period_key = String(row.period_key);
  const healthRaw = String(row.health_status || 'on_track');
  const health_status: BoardReportHealthStatus = HEALTH_SET.has(healthRaw) ? (healthRaw as BoardReportHealthStatus) : 'on_track';
  const snapshotRaw = row.roadmap_snapshot_json;
  const roadmap_snapshot = typeof snapshotRaw === 'string' && snapshotRaw.trim()
    ? normalizeRoadmapSafe(snapshotRaw)
    : null;
  const lock = computeNextWeekPlanLock(period_key, {
    hasNewerPeriod: Boolean(lockOpts.hasNewerPeriod),
    nowMs: lockOpts.nowMs,
  });
  return {
    repository_id: String(row.repository_id),
    period_key,
    period_label: typeof row.period_label === 'string' ? row.period_label : '',
    health_status,
    executive_summary: typeof row.executive_summary === 'string' ? row.executive_summary : '',
    highlights: normalizeHighlightsSafe(row.highlights_json),
    legacy_issues: normalizeTaskItemsSafe(row.legacy_issues_json, 'leg', BOARD_REPORT_LIMITS.max_legacy_issues),
    weekly_plan: normalizeWeeklyPlanSafe(row.weekly_plan_json),
    next_week_plan: normalizeNextWeekPlanSafe(row.next_week_plan_json),
    quality_tasks: normalizeTaskItemsSafe(row.quality_tasks_json, 'qt', BOARD_REPORT_LIMITS.max_quality_tasks),
    custom_sections: normalizeCustomSectionsSafe(row.custom_sections_json),
    roadmap_snapshot,
    next_week_plan_locked: lock.locked,
    next_week_plan_lock_reason: lock.reason,
    revision: Number.isSafeInteger(Number(row.revision)) && Number(row.revision) >= 1 ? Number(row.revision) : 1,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    updated_by: typeof row.updated_by === 'string' ? row.updated_by : null,
  };
}

function projectPeriodSummaryRow(row: Row): BoardReportPeriodSummary {
  const healthRaw = String(row.health_status || 'on_track');
  return {
    period_key: String(row.period_key),
    period_label: typeof row.period_label === 'string' ? row.period_label : '',
    health_status: HEALTH_SET.has(healthRaw) ? (healthRaw as BoardReportHealthStatus) : 'on_track',
    revision: Number.isSafeInteger(Number(row.revision)) && Number(row.revision) >= 1 ? Number(row.revision) : 1,
    updated_at: String(row.updated_at),
  };
}

// ---------------------------------------------------------------- PostgreSQL CRUD

export async function readBoardReportSettings(store: Store, repositoryId: string): Promise<BoardReportSettingsView> {
  const [row] = await store.pg.sql`
    SELECT repository_id, roadmap_json, defaults_json, filter_groups_json, revision, updated_at, updated_by
      FROM public_board_report_settings
     WHERE repository_id=${repositoryId}`;
  return projectSettingsRow(repositoryId, row ? (oldRow(row) as Row) : undefined);
}

export async function listBoardReportPeriods(store: Store, repositoryId: string): Promise<BoardReportPeriodSummary[]> {
  const rows = oldRows(await store.pg.sql`
    SELECT period_key, period_label, health_status, revision, updated_at
      FROM public_board_reports
     WHERE repository_id=${repositoryId}
     ORDER BY period_key DESC
     LIMIT ${BOARD_REPORT_LIMITS.max_periods_per_repo}`) as Row[];
  return rows.map(projectPeriodSummaryRow);
}

export async function readBoardReportPeriod(
  store: Store,
  repositoryId: string,
  periodKey: string,
  options: { hasNewerPeriod?: boolean; nowMs?: number } = {},
): Promise<BoardReportPeriodView | null> {
  const cleanKey = validatePeriodKey(periodKey);
  const [row] = await store.pg.sql`
    SELECT * FROM public_board_reports
     WHERE repository_id=${repositoryId} AND period_key=${cleanKey}`;
  if (!row) return null;
  let hasNewer = options.hasNewerPeriod;
  if (hasNewer === undefined) {
    const [newer] = await store.pg.sql`
      SELECT 1 AS hit FROM public_board_reports
       WHERE repository_id=${repositoryId} AND period_key > ${cleanKey}
       LIMIT 1`;
    hasNewer = Boolean(newer);
  }
  return projectReportRow(oldRow(row) as Row, { hasNewerPeriod: hasNewer, nowMs: options.nowMs });
}

export async function readBoardReportBundle(
  store: Store,
  repositoryId: string,
  requestedPeriodKey?: string | null,
  options: { nowMs?: number } = {},
): Promise<{
  settings: BoardReportSettingsView;
  periods: BoardReportPeriodSummary[];
  selected_period_key: string | null;
  requested_period_missing: boolean;
  report: BoardReportPeriodView | null;
}> {
  const [settings, periods] = await Promise.all([
    readBoardReportSettings(store, repositoryId),
    listBoardReportPeriods(store, repositoryId),
  ]);
  const cleanRequested = typeof requestedPeriodKey === 'string' && requestedPeriodKey.trim()
    ? requestedPeriodKey.trim()
    : null;
  if (cleanRequested) {
    if (!BOARD_REPORT_PERIOD_KEY_RE.test(cleanRequested) || cleanRequested === 'roadmap') {
      return {
        settings,
        periods,
        selected_period_key: periods[0]?.period_key ?? null,
        requested_period_missing: true,
        report: null,
      };
    }
    const hasNewer = periods.some(p => p.period_key > cleanRequested);
    const found = await readBoardReportPeriod(store, repositoryId, cleanRequested, {
      hasNewerPeriod: hasNewer,
      nowMs: options.nowMs,
    });
    return {
      settings,
      periods,
      selected_period_key: found ? found.period_key : (periods[0]?.period_key ?? null),
      requested_period_missing: !found,
      report: found,
    };
  }
  const latestKey = periods[0]?.period_key ?? null;
  const report = latestKey
    ? await readBoardReportPeriod(store, repositoryId, latestKey, { hasNewerPeriod: false, nowMs: options.nowMs })
    : null;
  return {
    settings,
    periods,
    selected_period_key: latestKey,
    requested_period_missing: false,
    report,
  };
}

export async function saveBoardReportRoadmap(
  store: Store,
  repositoryId: string,
  rawInput: unknown,
  actorId: string,
  options: { requireExpectedRevision?: boolean } = {},
): Promise<BoardReportSettingsView> {
  const input = object(rawInput);
  fields(input, ['expected_revision', 'roadmap', 'defaults', 'filter_groups']);
  let expectedRevision: number | undefined;
  if (input.expected_revision !== undefined) {
    if (typeof input.expected_revision !== 'number' || !Number.isSafeInteger(input.expected_revision) || input.expected_revision < 1) {
      return fail(400, 'expected_revision_required', 'expected_revision');
    }
    expectedRevision = input.expected_revision;
  } else if (options.requireExpectedRevision) {
    return fail(400, 'expected_revision_required', 'expected_revision');
  }

  const saved = await store.pg.transaction(async sql => {
    const [repo] = await sql`SELECT id FROM repositories WHERE id=${repositoryId} FOR NO KEY UPDATE`;
    if (!repo) return fail(404, 'repository_not_found');
    const [existingRow] = oldRows(await sql`
      SELECT repository_id, roadmap_json, defaults_json, filter_groups_json, revision, updated_at, updated_by
        FROM public_board_report_settings
       WHERE repository_id=${repositoryId}
       FOR UPDATE`) as Row[];
    const current = projectSettingsRow(repositoryId, existingRow);
    if (expectedRevision !== undefined && current.revision !== expectedRevision) {
      return fail(409, 'board_report_revision_conflict', 'expected_revision', {
        current_revision: current.revision,
      });
    }
    const roadmap = input.roadmap !== undefined ? parseRoadmapInput(input.roadmap, 'roadmap') : current.roadmap;
    const defaults = parseDefaultsInput(input.defaults, current.defaults, 'defaults');
    const filter_groups = input.filter_groups !== undefined
      ? parseFilterGroupsInput(input.filter_groups, current.filter_groups, 'filter_groups')
      : current.filter_groups;
    assertCleanPayload(store, repositoryId, { roadmap, defaults, filter_groups });

    const nextRevision = existingRow ? current.revision + 1 : 2;
    const now = new Date();
    const [written] = await sql`
      INSERT INTO public_board_report_settings (repository_id, roadmap_json, defaults_json, filter_groups_json, revision, updated_at, updated_by)
      VALUES (${repositoryId}, ${JSON.stringify(roadmap)}, ${JSON.stringify(defaults)}, ${JSON.stringify(filter_groups)}, ${nextRevision}, ${now}, ${actorId})
      ON CONFLICT (repository_id) DO UPDATE SET
        roadmap_json = excluded.roadmap_json,
        defaults_json = excluded.defaults_json,
        filter_groups_json = excluded.filter_groups_json,
        revision = excluded.revision,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
      RETURNING repository_id, roadmap_json, defaults_json, filter_groups_json, revision, updated_at, updated_by`;
    store.audit(actorId, 'repository.board.report_roadmap_updated', repositoryId, repositoryId);
    return projectSettingsRow(repositoryId, oldRow(written!) as Row);
  });

  invalidateBoardReportCache(store, repositoryId);
  return saved;
}

export async function saveBoardReportPeriod(
  store: Store,
  repositoryId: string,
  rawPeriodKey: string,
  rawInput: unknown,
  actorId: string,
  options: { partial?: boolean; nowMs?: number } = {},
): Promise<{ report: BoardReportPeriodView; created: boolean }> {
  const periodKey = validatePeriodKey(rawPeriodKey, 'period_key');
  const input = object(rawInput);
  fields(input, [
    'expected_revision',
    'period_label',
    'health_status',
    'executive_summary',
    'highlights',
    'legacy_issues',
    'weekly_plan',
    'next_week_plan',
    'quality_tasks',
    'custom_sections',
    'roadmap_snapshot',
  ]);
  let expectedRevision: number | undefined;
  if (input.expected_revision !== undefined) {
    if (typeof input.expected_revision !== 'number' || !Number.isSafeInteger(input.expected_revision) || input.expected_revision < 0) {
      return fail(400, 'invalid_board_report_field', 'expected_revision');
    }
    expectedRevision = input.expected_revision;
  }

  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const saved = await store.pg.transaction(async sql => {
    const [repo] = await sql`SELECT id FROM repositories WHERE id=${repositoryId} FOR NO KEY UPDATE`;
    if (!repo) return fail(404, 'repository_not_found');
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'board-reports:' + repositoryId}, 0))`;
    const [existingRow] = oldRows(await sql`
      SELECT * FROM public_board_reports
       WHERE repository_id=${repositoryId} AND period_key=${periodKey}
       FOR UPDATE`) as Row[];
    const [newerRow] = await sql`
      SELECT 1 AS hit FROM public_board_reports
       WHERE repository_id=${repositoryId} AND period_key > ${periodKey}
       LIMIT 1`;
    const hasNewerPeriod = Boolean(newerRow);
    const current = existingRow ? projectReportRow(existingRow, { hasNewerPeriod, nowMs }) : null;

    if (current) {
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        return fail(409, 'board_report_revision_conflict', 'expected_revision', {
          current_revision: current.revision,
        });
      }
    } else {
      if (expectedRevision !== undefined && expectedRevision !== 0) {
        return fail(409, 'board_report_revision_conflict', 'expected_revision', {
          current_revision: 0,
        });
      }
      const [counted] = await sql`SELECT count(*)::int AS count FROM public_board_reports WHERE repository_id=${repositoryId}`;
      if (Number(counted?.count ?? 0) >= BOARD_REPORT_LIMITS.max_periods_per_repo) {
        return fail(400, 'board_report_period_limit_reached', 'period_key', {
          limit: BOARD_REPORT_LIMITS.max_periods_per_repo,
        });
      }
    }

    const keepExisting = Boolean(current && options.partial);
    const period_label = input.period_label !== undefined
      ? parseTextField(input.period_label, 'period_label', { maxLength: BOARD_REPORT_LIMITS.max_period_label_length })
      : (keepExisting ? current!.period_label : '');
    const healthRaw = input.health_status !== undefined
      ? input.health_status
      : (keepExisting ? current!.health_status : 'on_track');
    if (typeof healthRaw !== 'string' || !HEALTH_SET.has(healthRaw)) {
      return fail(400, 'invalid_board_report_field', 'health_status');
    }
    const health_status = healthRaw as BoardReportHealthStatus;
    const executive_summary = input.executive_summary !== undefined
      ? parseTextField(input.executive_summary, 'executive_summary', {
          maxLength: BOARD_REPORT_LIMITS.max_executive_summary_length,
          allowNewlines: true,
        })
      : (keepExisting ? current!.executive_summary : '');
    const highlights = input.highlights !== undefined
      ? parseHighlightsInput(input.highlights, 'highlights')
      : (keepExisting ? current!.highlights : { prs: [], issues: [] });
    const legacy_issues = input.legacy_issues !== undefined
      ? parseTaskItemsInput(input.legacy_issues, 'leg', 'legacy_issues', BOARD_REPORT_LIMITS.max_legacy_issues)
      : (keepExisting ? current!.legacy_issues : []);
    const weekly_plan = input.weekly_plan !== undefined
      ? parseWeeklyPlanInput(input.weekly_plan, 'weekly_plan', nowIso)
      : (keepExisting ? current!.weekly_plan : []);

    // Enforce plan commitment & adjustment audit trail governance
    assertWeeklyPlanGovernance(current ? current.weekly_plan : null, weekly_plan);

    // Enforce next_week_plan freeze once a saved period has elapsed or been superseded by a newer period
    let next_week_plan: BoardReportNextWeekItem[];
    if (current && current.next_week_plan_locked) {
      if (input.next_week_plan !== undefined) {
        const parsedNext = parseNextWeekPlanInput(input.next_week_plan, 'next_week_plan');
        if (!nextWeekPlansEqual(parsedNext, current.next_week_plan)) {
          return fail(400, 'board_report_next_week_plan_locked', 'next_week_plan', {
            reason: current.next_week_plan_lock_reason,
          });
        }
      }
      next_week_plan = current.next_week_plan;
    } else {
      next_week_plan = input.next_week_plan !== undefined
        ? parseNextWeekPlanInput(input.next_week_plan, 'next_week_plan')
        : (keepExisting ? current!.next_week_plan : []);
    }

    const quality_tasks = input.quality_tasks !== undefined
      ? parseTaskItemsInput(input.quality_tasks, 'qt', 'quality_tasks', BOARD_REPORT_LIMITS.max_quality_tasks)
      : (keepExisting ? current!.quality_tasks : []);
    const custom_sections = input.custom_sections !== undefined
      ? parseCustomSectionsInput(input.custom_sections, 'custom_sections')
      : (keepExisting ? current!.custom_sections : []);
    const roadmap_snapshot = input.roadmap_snapshot === null
      ? null
      : input.roadmap_snapshot !== undefined
        ? parseRoadmapInput(input.roadmap_snapshot, 'roadmap_snapshot')
        : (current ? current.roadmap_snapshot : null);

    assertCleanPayload(store, repositoryId, {
      period_key: periodKey,
      period_label,
      health_status,
      executive_summary,
      highlights,
      legacy_issues,
      weekly_plan,
      next_week_plan,
      quality_tasks,
      custom_sections,
      roadmap_snapshot,
    });

    const now = new Date(nowMs);
    const nextRevision = current ? current.revision + 1 : 1;
    const snapshotJson = roadmap_snapshot ? JSON.stringify(roadmap_snapshot) : null;
    const [written] = await sql`
      INSERT INTO public_board_reports
        (repository_id, period_key, period_label, health_status, executive_summary,
         highlights_json, legacy_issues_json, weekly_plan_json, next_week_plan_json, quality_tasks_json,
         custom_sections_json, roadmap_snapshot_json, revision, created_at, updated_at, updated_by)
      VALUES
        (${repositoryId}, ${periodKey}, ${period_label}, ${health_status}, ${executive_summary},
         ${JSON.stringify(highlights)}, ${JSON.stringify(legacy_issues)}, ${JSON.stringify(weekly_plan)},
         ${JSON.stringify(next_week_plan)}, ${JSON.stringify(quality_tasks)},
         ${JSON.stringify(custom_sections)}, ${snapshotJson}, ${nextRevision}, ${now}, ${now}, ${actorId})
      ON CONFLICT (repository_id, period_key) DO UPDATE SET
        period_label = excluded.period_label,
        health_status = excluded.health_status,
        executive_summary = excluded.executive_summary,
        highlights_json = excluded.highlights_json,
        legacy_issues_json = excluded.legacy_issues_json,
        weekly_plan_json = excluded.weekly_plan_json,
        next_week_plan_json = excluded.next_week_plan_json,
        quality_tasks_json = excluded.quality_tasks_json,
        custom_sections_json = excluded.custom_sections_json,
        roadmap_snapshot_json = excluded.roadmap_snapshot_json,
        revision = excluded.revision,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
      RETURNING *`;
    store.audit(actorId, 'repository.board.report_period_saved', `${repositoryId}/${periodKey}`, repositoryId);
    return { report: projectReportRow(oldRow(written!) as Row, { hasNewerPeriod, nowMs }), created: !current };
  });

  invalidateBoardReportCache(store, repositoryId);
  return saved;
}

export async function rolloverBoardReportPeriod(
  store: Store,
  repositoryId: string,
  rawTargetPeriodKey: string,
  rawInput: unknown,
  actorId: string,
): Promise<{ report: BoardReportPeriodView; source_period_key: string | null; carried_items: number; carried_sections: number }> {
  const targetPeriodKey = validatePeriodKey(rawTargetPeriodKey, 'period_key');
  const input = object(rawInput ?? {});
  fields(input, ['source_period_key', 'period_label', 'overwrite', 'clear_section_content']);
  const requestedSource = input.source_period_key === undefined || input.source_period_key === null || input.source_period_key === ''
    ? null
    : validatePeriodKey(input.source_period_key, 'source_period_key');
  const periodLabel = parseTextField(input.period_label, 'period_label', {
    maxLength: BOARD_REPORT_LIMITS.max_period_label_length,
  });
  const overwrite = input.overwrite === true;
  const clearSectionContent = input.clear_section_content === true;

  if (requestedSource && requestedSource === targetPeriodKey) {
    return fail(400, 'invalid_board_report_rollover_source', 'source_period_key');
  }

  const rolled = await store.pg.transaction(async sql => {
    const [repo] = await sql`SELECT id FROM repositories WHERE id=${repositoryId} FOR NO KEY UPDATE`;
    if (!repo) return fail(404, 'repository_not_found');
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'board-reports:' + repositoryId}, 0))`;

    const [existingTarget] = oldRows(await sql`
      SELECT * FROM public_board_reports
       WHERE repository_id=${repositoryId} AND period_key=${targetPeriodKey}
       FOR UPDATE`) as Row[];
    if (existingTarget) {
      if (!overwrite) {
        return fail(409, 'board_report_period_exists', 'period_key');
      }
      const existingProjected = projectReportRow(existingTarget);
      const hasRecordedTrail = existingProjected.weekly_plan.some(
        it => (it.progress_updates?.length ?? 0) > 0 || (it.change_log?.length ?? 0) > 0,
      );
      if (hasRecordedTrail) {
        return fail(409, 'board_report_committed_item_delete_forbidden', 'period_key');
      }
    }
    if (!existingTarget) {
      const [counted] = await sql`SELECT count(*)::int AS count FROM public_board_reports WHERE repository_id=${repositoryId}`;
      if (Number(counted?.count ?? 0) >= BOARD_REPORT_LIMITS.max_periods_per_repo) {
        return fail(400, 'board_report_period_limit_reached', 'period_key', {
          limit: BOARD_REPORT_LIMITS.max_periods_per_repo,
        });
      }
    }

    let sourceRow: Row | undefined;
    if (requestedSource) {
      const [found] = oldRows(await sql`
        SELECT * FROM public_board_reports
         WHERE repository_id=${repositoryId} AND period_key=${requestedSource}`) as Row[];
      if (!found) return fail(404, 'board_report_source_not_found', 'source_period_key');
      sourceRow = found;
    } else {
      // Pick the newest period strictly earlier than targetPeriodKey when possible, otherwise the newest other period.
      const [earlier] = oldRows(await sql`
        SELECT * FROM public_board_reports
         WHERE repository_id=${repositoryId} AND period_key < ${targetPeriodKey}
         ORDER BY period_key DESC
         LIMIT 1`) as Row[];
      if (earlier) {
        sourceRow = earlier;
      } else {
        const [latestOther] = oldRows(await sql`
          SELECT * FROM public_board_reports
           WHERE repository_id=${repositoryId} AND period_key <> ${targetPeriodKey}
           ORDER BY period_key DESC
           LIMIT 1`) as Row[];
        sourceRow = latestOther;
      }
    }

    const source = sourceRow ? projectReportRow(sourceRow) : null;
    const weekly_plan: BoardReportWeeklyItem[] = source
      ? source.next_week_plan.map(item => {
          const noteParts: string[] = [];
          if (item.target) noteParts.push(`目标：${item.target}`);
          if (item.owner) noteParts.push(`负责：${item.owner}`);
          return {
            id: `wp_${randomId().slice(0, 12)}`,
            title: item.title,
            status: 'in_progress' as const,
            progress: 0,
            note: noteParts.join(' · ').slice(0, BOARD_REPORT_LIMITS.max_note_length),
            refs: [],
            locked_plan: true,
            origin_period_key: source.period_key,
            origin_item_id: item.id,
            original_title: item.title,
            original_target: item.target,
            original_owner: item.owner,
            progress_updates: [],
            change_log: [],
          };
        })
      : [];

    const legacy_issues: BoardReportTaskItem[] = source && !clearSectionContent
      ? source.legacy_issues
          .filter(it => it.status !== 'done' && it.status !== 'closed')
          .map(it => ({ ...it, refs: [...it.refs] }))
      : [];

    const quality_tasks: BoardReportTaskItem[] = source && !clearSectionContent
      ? source.quality_tasks
          .filter(it => it.status !== 'done' && it.status !== 'closed')
          .map(it => ({ ...it, refs: [...it.refs] }))
      : [];

    const custom_sections: BoardReportCustomSection[] = source
      ? source.custom_sections.map(sec => ({
          id: sec.id,
          title: sec.title,
          subtitle: sec.subtitle,
          enabled: sec.enabled,
          layout: sec.layout,
          badges: clearSectionContent ? [] : sec.badges.map(b => ({ ...b })),
          items: clearSectionContent ? [] : sec.items.map(it => ({ ...it })),
          markdown: clearSectionContent ? '' : sec.markdown,
        }))
      : [];

    assertCleanPayload(store, repositoryId, {
      period_key: targetPeriodKey,
      period_label: periodLabel,
      health_status: 'on_track',
      executive_summary: '',
      highlights: { prs: [], issues: [] },
      legacy_issues,
      weekly_plan,
      next_week_plan: [],
      quality_tasks,
      custom_sections,
    });

    const now = new Date();
    const nextRevision = existingTarget ? Number(existingTarget.revision || 1) + 1 : 1;
    const [written] = await sql`
      INSERT INTO public_board_reports
        (repository_id, period_key, period_label, health_status, executive_summary,
         highlights_json, legacy_issues_json, weekly_plan_json, next_week_plan_json, quality_tasks_json,
         custom_sections_json, roadmap_snapshot_json, revision, created_at, updated_at, updated_by)
      VALUES
        (${repositoryId}, ${targetPeriodKey}, ${periodLabel}, 'on_track', '',
         '{"prs":[],"issues":[]}', ${JSON.stringify(legacy_issues)}, ${JSON.stringify(weekly_plan)}, '[]',
         ${JSON.stringify(quality_tasks)}, ${JSON.stringify(custom_sections)}, NULL, ${nextRevision}, ${now}, ${now}, ${actorId})
      ON CONFLICT (repository_id, period_key) DO UPDATE SET
        period_label = excluded.period_label,
        health_status = excluded.health_status,
        executive_summary = excluded.executive_summary,
        highlights_json = excluded.highlights_json,
        legacy_issues_json = excluded.legacy_issues_json,
        weekly_plan_json = excluded.weekly_plan_json,
        next_week_plan_json = excluded.next_week_plan_json,
        quality_tasks_json = excluded.quality_tasks_json,
        custom_sections_json = excluded.custom_sections_json,
        roadmap_snapshot_json = excluded.roadmap_snapshot_json,
        revision = excluded.revision,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
      RETURNING *`;
    store.audit(actorId, 'repository.board.report_period_rolled_over', `${repositoryId}/${targetPeriodKey}`, repositoryId);
    const [newerRow] = await sql`
      SELECT 1 AS hit FROM public_board_reports
       WHERE repository_id=${repositoryId} AND period_key > ${targetPeriodKey}
       LIMIT 1`;
    return {
      report: projectReportRow(oldRow(written!) as Row, { hasNewerPeriod: Boolean(newerRow) }),
      source_period_key: source?.period_key ?? null,
      carried_items: weekly_plan.length,
      carried_sections: custom_sections.length,
    };
  });

  invalidateBoardReportCache(store, repositoryId);
  return rolled;
}

export async function deleteBoardReportPeriod(
  store: Store,
  repositoryId: string,
  rawPeriodKey: string,
  actorId: string,
): Promise<{ deleted: true; period_key: string }> {
  const periodKey = validatePeriodKey(rawPeriodKey, 'period_key');
  const deleted = await store.pg.transaction(async sql => {
    const [existing] = await sql`
      DELETE FROM public_board_reports
       WHERE repository_id=${repositoryId} AND period_key=${periodKey}
       RETURNING period_key`;
    if (!existing) return fail(404, 'board_report_not_found');
    store.audit(actorId, 'repository.board.report_period_deleted', `${repositoryId}/${periodKey}`, repositoryId);
    return { deleted: true as const, period_key: String(existing.period_key) };
  });
  invalidateBoardReportCache(store, repositoryId);
  return deleted;
}

// ---------------------------------------------------------------- extension summary.json aggregation

function normalizeExtensionSummaryJson(
  slug: string,
  tabTitle: string,
  raw: unknown,
): BoardExtensionSummaryItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const title = safeStr(o.title, 64) || tabTitle || slug;
  const status = safeTone(o.status);
  let headline: { value: string; label: string } | null = null;
  if (o.headline && typeof o.headline === 'object' && !Array.isArray(o.headline)) {
    const h = o.headline as Record<string, unknown>;
    const val = safeStr(h.value, 32);
    const lbl = safeStr(h.label, 80);
    if (val) headline = { value: val, label: lbl };
  }
  const badges: BoardReportBadge[] = Array.isArray(o.badges)
    ? o.badges
        .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === 'object' && !Array.isArray(b)))
        .map(b => ({ text: safeStr(b.text, 40), tone: safeTone(b.tone) }))
        .filter(b => b.text.length > 0)
        .slice(0, 4)
    : [];
  const notes: string[] = Array.isArray(o.notes)
    ? o.notes
        .filter((n): n is string => typeof n === 'string')
        .map(n => n.trim().slice(0, 200))
        .filter(Boolean)
        .slice(0, 4)
    : [];
  let updated_at: string | null = null;
  if (typeof o.updated_at === 'string' && o.updated_at.trim()) {
    const ms = Date.parse(o.updated_at.trim());
    if (Number.isFinite(ms)) updated_at = new Date(ms).toISOString();
  }
  if (!headline && !badges.length && !notes.length) return null;
  return {
    slug,
    tab_title: tabTitle || slug,
    title,
    status,
    headline,
    badges,
    notes,
    updated_at,
    href: `#${slug}`,
  };
}

/**
 * Safely aggregates optional `board/apps/<slug>/summary.json` files from enabled custom static tabs.
 * Missing, symlinked, oversized (>32 KiB), secret-bearing, or malformed JSON files are silently skipped
 * so a broken extension never degrades the main management report tab.
 */
export async function readPublishedExtensionSummaries(
  store: Store,
  repositoryId: string,
  activePath: string | null | undefined,
): Promise<BoardExtensionSummaryItem[]> {
  if (!activePath) return [];
  const extensions = await listBoardExtensions(store, repositoryId);
  const enabled = extensions.filter(ext => ext.enabled && !RESERVED_SLUGS.has(ext.slug));
  if (!enabled.length) return [];

  const redactorValues = collectRedactorValues(store, repositoryId);
  const results = await Promise.all(enabled.map(async ext => {
    const summaryPath = join(activePath, 'board/apps', ext.slug, 'summary.json');
    let fh: Awaited<ReturnType<typeof open>> | null = null;
    try {
      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
      fh = await open(summaryPath, flags);
      const info = await fh.stat();
      if (!info.isFile()) return null;
      if (info.size <= 0 || info.size > BOARD_REPORT_LIMITS.max_extension_summary_bytes) return null;
      const bytes = await fh.readFile();
      if (bytes.length > BOARD_REPORT_LIMITS.max_extension_summary_bytes) return null;
      if (scanPublicBoardBuffer(bytes, `apps/${ext.slug}/summary.json`, redactorValues)) return null;
      const parsed = JSON.parse(bytes.toString('utf8'));
      return normalizeExtensionSummaryJson(ext.slug, ext.title, parsed);
    } catch {
      return null;
    } finally {
      await fh?.close().catch(() => {});
    }
  }));
  return results.filter((item): item is BoardExtensionSummaryItem => item !== null);
}

/** Builds the public `data/report.json` response payload (caller applies live redaction). */
export async function buildPublicBoardReportPayload(
  store: Store,
  repositoryId: string,
  fullName: string,
  activePath: string | null | undefined,
  requestedPeriodKey?: string | null,
): Promise<PublicBoardReportPayload> {
  const [bundle, extensionSummaries] = await Promise.all([
    readBoardReportBundle(store, repositoryId, requestedPeriodKey),
    readPublishedExtensionSummaries(store, repositoryId, activePath),
  ]);
  const publicReport = bundle.report
    ? {
        period_key: bundle.report.period_key,
        period_label: bundle.report.period_label,
        health_status: bundle.report.health_status,
        executive_summary: bundle.report.executive_summary,
        highlights: bundle.report.highlights,
        legacy_issues: bundle.report.legacy_issues,
        weekly_plan: bundle.report.weekly_plan,
        next_week_plan: bundle.report.next_week_plan,
        quality_tasks: bundle.report.quality_tasks,
        custom_sections: bundle.report.custom_sections.filter(sec => sec.enabled !== false),
        roadmap_snapshot: bundle.report.roadmap_snapshot,
        next_week_plan_locked: bundle.report.next_week_plan_locked,
        next_week_plan_lock_reason: bundle.report.next_week_plan_lock_reason,
        revision: bundle.report.revision,
        created_at: bundle.report.created_at,
        updated_at: bundle.report.updated_at,
      }
    : null;
  return {
    schema: 'launchpad.board-report/v1',
    repository: fullName,
    generated_at: new Date().toISOString(),
    roadmap: bundle.settings.roadmap,
    roadmap_updated_at: bundle.settings.updated_at,
    defaults: bundle.settings.defaults,
    filter_groups: bundle.settings.filter_groups,
    periods: bundle.periods,
    selected_period_key: bundle.selected_period_key,
    ...(bundle.requested_period_missing ? { requested_period_missing: true } : {}),
    report: publicReport,
    extension_summaries: extensionSummaries,
  };
}

export type BoardReportJson = Json;
