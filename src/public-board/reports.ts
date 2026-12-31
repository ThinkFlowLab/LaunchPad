import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Row, Store } from '../storage/database.js';
import { configuredRedactor, publicContent } from '../core/redaction.js';
import { fail, fields, object, randomId, type Json } from '../core/security.js';
import { localParts } from '../schedules/time.js';
import {
  getRepositoryDeliverySnapshot,
  getRepositoryDeliveryTimeseries,
  sanitizeDeliverySnapshotForPublicBoard,
} from '../pr-metrics/snapshot.js';
import { oldRow, oldRows } from '../tasks/repo/shape.js';
import { listBoardExtensions, RESERVED_SLUGS } from './extensions.js';
import { hasPresignedUrlParameter, scanPublicBoardBuffer } from './security-scan.js';
import { BOARD_REPORT_ASSET_LIMITS } from './report-assets.js';
import {
  cleanupStagedWidgetArchives,
  publishStagedWidgetArchives,
  removePeriodWidgetArchives,
  stageMountedWidgetsForPeriod,
  type BoardArchivedWidgetRecord,
  type StagedWidgetArchive,
  type WidgetArchiveRequestItem,
} from './widget-archive.js';

export const BOARD_REPORT_SCHEDULE_KEY = 'public_board.report_schedule' as const;

export interface BoardReportSchedule {
  /** IANA timezone identifier, e.g. `Asia/Shanghai`. */
  timezone: string;
  /** ISO weekday (`1` = Monday .. `7` = Sunday) in the following week when the previous week seals & rolls over. */
  weekday: number;
  /** 24-hour local wall-clock time `HH:MM`. */
  time: string;
  /** Whether the control plane automatically seals elapsed weeks and rolls over into the new ISO week. */
  auto_rollover: boolean;
}

export interface BoardReportScheduleView extends BoardReportSchedule {
  current_period_key: string;
  current_period_label: string;
  current_period_locks_at: string | null;
}

export const DEFAULT_BOARD_REPORT_SCHEDULE: BoardReportSchedule = {
  timezone: 'Asia/Shanghai',
  weekday: 2,
  time: '00:00',
  auto_rollover: true,
};

/**
 * Maximum delay after a period's configured seal cutoff during which live Roadmap / snapshot.json /
 * delivery metrics may still be captured (or retried after a transient capture failure) as that
 * period's frozen archive snapshot. Beyond this window, overdue periods are sealed cleanly without
 * fabricating current live metrics onto historical weeks.
 */
export const BOARD_REPORT_ARCHIVE_CAPTURE_GRACE_MS = 6 * 60 * 60 * 1000;

export const BOARD_REPORT_CYCLE_STATES = ['draft', 'active', 'archived'] as const;
export type BoardReportCycleState = (typeof BOARD_REPORT_CYCLE_STATES)[number];

export type PeriodLockReason = 'sealed' | 'period_elapsed' | 'superseded_by_newer_period' | null;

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

export const BOARD_REPORT_WIDGET_PLACEMENTS = ['section', 'replace_scheduled_ci'] as const;
export type BoardReportWidgetPlacement = (typeof BOARD_REPORT_WIDGET_PLACEMENTS)[number];

export const BOARD_REPORT_LIMITS = {
  max_periods_per_repo: 5200,
  max_payload_bytes: 256 * 1024,
  max_archive_snapshot_bytes: 1024 * 1024,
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
  max_embedded_widgets: 6,
  max_refs_per_item: 10,
  max_highlights_per_kind: 10,
  max_extension_summary_bytes: 32 * 1024,
  max_extension_summary_metrics: 6,
  max_extension_summary_calendar_days: 31,
  max_report_asset_bytes: BOARD_REPORT_ASSET_LIMITS.max_file_bytes,
  max_period_key_length: 24,
  max_period_label_length: 64,
  max_executive_summary_length: 16_000,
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

const CYCLE_STATE_SET = new Set<string>(BOARD_REPORT_CYCLE_STATES);
const HEALTH_SET = new Set<string>(BOARD_REPORT_HEALTH_STATUSES);
const ROADMAP_STATUS_SET = new Set<string>(BOARD_REPORT_ROADMAP_STATUSES);
const WEEKLY_STATUS_SET = new Set<string>(BOARD_REPORT_WEEKLY_STATUSES);
const TASK_STATUS_SET = new Set<string>(BOARD_REPORT_TASK_STATUSES);
const PR_FILTER_SCOPE_SET = new Set<string>(BOARD_REPORT_PR_FILTER_SCOPES);
const ISSUE_FILTER_SCOPE_SET = new Set<string>(BOARD_REPORT_ISSUE_FILTER_SCOPES);
const CHANGE_ACTION_SET = new Set<string>(BOARD_REPORT_CHANGE_ACTIONS);
const TONE_SET = new Set<string>(BOARD_REPORT_BADGE_TONES);
const LAYOUT_SET = new Set<string>(BOARD_REPORT_SECTION_LAYOUTS);
const WIDGET_PLACEMENT_SET = new Set<string>(BOARD_REPORT_WIDGET_PLACEMENTS);
const WIDGET_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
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

export interface BoardReportEmbeddedWidget {
  id: string;
  slug: string;
  title: string;
  entry: string;
  placement: BoardReportWidgetPlacement;
  height?: number;
}

export interface BoardReportDefaults {
  show_roadmap?: boolean;
  default_window?: '7d' | '30d';
  embedded_widgets?: BoardReportEmbeddedWidget[];
}

export interface BoardReportEcosystemSection {
  layout: BoardReportSectionLayout;
  badges: BoardReportBadge[];
  items: BoardReportCustomItem[];
  markdown: string;
  inherited_from?: string | null;
  inherited_untouched?: boolean;
}

export const EMPTY_ECOSYSTEM_SECTION: BoardReportEcosystemSection = {
  layout: 'items',
  badges: [],
  items: [],
  markdown: '',
};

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
  lineage_id?: string | null;
  inherited_from?: string | null;
  inherited_untouched?: boolean;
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
  roadmap_id?: string | null;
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
  closed?: boolean;
  lineage_id?: string | null;
  inherited_from?: string | null;
  inherited_untouched?: boolean;
}

export interface BoardReportCustomSection {
  id: string;
  title: string;
  subtitle: string;
  enabled: boolean;
  layout: BoardReportSectionLayout;
  carry_forward?: boolean;
  lineage_id?: string | null;
  inherited_from?: string | null;
  inherited_untouched?: boolean;
  badges: BoardReportBadge[];
  items: BoardReportCustomItem[];
  markdown: string;
}

export interface BoardReportArchiveSnapshot {
  captured_at: string;
  snapshot_generated_at: string | null;
  delivery_sampled_at: string | null;
  filter_groups: BoardReportFilterGroups;
  extension_summaries: BoardExtensionSummaryItem[];
  archived_widgets?: BoardArchivedWidgetRecord[];
  snapshot_slice: Record<string, unknown> | null;
  delivery_7d: Record<string, unknown> | null;
  delivery_30d: Record<string, unknown> | null;
}

export interface BoardReportPeriodSummary {
  period_key: string;
  period_label: string;
  health_status: BoardReportHealthStatus;
  cycle_state: BoardReportCycleState;
  started_at: string | null;
  revision: number;
  updated_at: string;
  sealed_at: string | null;
  period_locked: boolean;
  period_lock_reason: PeriodLockReason;
  has_archive_snapshot: boolean;
}

export interface BoardReportPreviousCycleView {
  period_key: string;
  period_label: string;
  health_status: BoardReportHealthStatus;
  cycle_state: BoardReportCycleState;
  sealed_at: string | null;
  executive_summary?: string;
  weekly_plan: BoardReportWeeklyItem[];
}

export interface BoardReportPeriodView {
  repository_id: string;
  period_key: string;
  period_label: string;
  health_status: BoardReportHealthStatus;
  cycle_state: BoardReportCycleState;
  started_at: string | null;
  started_by: string | null;
  executive_summary: string;
  highlights: BoardReportHighlights;
  legacy_issues: BoardReportTaskItem[];
  weekly_plan: BoardReportWeeklyItem[];
  next_week_plan: BoardReportNextWeekItem[];
  quality_tasks: BoardReportTaskItem[];
  ecosystem_section: BoardReportEcosystemSection;
  custom_sections: BoardReportCustomSection[];
  roadmap_snapshot: BoardReportRoadmapItem[] | null;
  archive_snapshot: BoardReportArchiveSnapshot | null;
  period_locked: boolean;
  period_lock_reason: PeriodLockReason;
  locks_at: string | null;
  sealed_at: string | null;
  sealed_by: string | null;
  next_week_plan_locked: boolean;
  next_week_plan_lock_reason: NextWeekPlanLockReason;
  revision: number;
  created_at: string;
  updated_at: string;
  updated_by: string | null;
}

export interface BoardExtensionSummaryMetric {
  label: string;
  value: string;
  delta?: string;
  delta_tone?: BoardReportBadgeTone;
  sub?: string;
}

export interface BoardExtensionSummaryCalendarDay {
  date: string;
  status: BoardReportBadgeTone;
  label?: string;
  detail?: string;
}

export interface BoardExtensionSummaryItem {
  slug: string;
  tab_title: string;
  title: string;
  status: BoardReportBadgeTone;
  headline: { value: string; label: string } | null;
  badges: BoardReportBadge[];
  notes: string[];
  metrics?: BoardExtensionSummaryMetric[];
  calendar?: BoardExtensionSummaryCalendarDay[];
  updated_at: string | null;
  href: string;
}

export interface BoardAvailableWidgetItem {
  slug: string;
  title: string;
  routing_mode: 'static' | 'spa';
  published: boolean;
  has_widget_entry: boolean;
  revision: number;
  last_collected_at: number | null;
}

export interface PublicBoardReportPayload {
  schema: 'launchpad.board-report/v1';
  repository: string;
  generated_at: string;
  schedule: BoardReportScheduleView;
  roadmap: BoardReportRoadmapItem[];
  roadmap_updated_at: string | null;
  defaults: BoardReportDefaults;
  filter_groups: BoardReportFilterGroups;
  periods: BoardReportPeriodSummary[];
  selected_period_key: string | null;
  requested_period_missing?: boolean;
  report: Omit<BoardReportPeriodView, 'repository_id' | 'updated_by' | 'sealed_by' | 'started_by'> | null;
  previous_cycle: Omit<BoardReportPreviousCycleView, 'executive_summary'> | null;
  extension_summaries: BoardExtensionSummaryItem[];
  available_widgets: BoardAvailableWidgetItem[];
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

const DRAFT_PAYLOAD_HEADROOM_BYTES = 8 * 1024;
const DRAFT_MAX_PAYLOAD_BYTES = BOARD_REPORT_LIMITS.max_payload_bytes - DRAFT_PAYLOAD_HEADROOM_BYTES;

function assertCleanPayload(
  store: Store,
  repositoryId: string,
  payload: unknown,
  options: { maxBytes?: number } = {},
): void {
  const limit = options.maxBytes ?? BOARD_REPORT_LIMITS.max_payload_bytes;
  const serialized = JSON.stringify(payload);
  const bytes = Buffer.from(serialized, 'utf8');
  if (bytes.length > limit) {
    fail(400, 'board_report_too_large', undefined, {
      bytes: bytes.length,
      limit,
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

const SCHEDULE_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function wallClockUtcMs(parts: number[]): number {
  return Date.UTC(parts[0]!, parts[1]! - 1, parts[2]!, parts[3]!, parts[4]!);
}

/**
 * Converts a local wall-clock `(year, month, day, hour, minute)` in `timezone` into UTC epoch ms.
 * Reuses `localParts` from `src/schedules/time.ts` with DST-safe fold/gap handling.
 */
function zonedWallClockToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string,
): number {
  const localTarget = Date.UTC(year, month - 1, day, hour, minute);
  const offsets = new Set<number>();
  for (const delta of [-36, -12, 0, 12, 36]) {
    const probe = localTarget + delta * 3_600_000;
    offsets.add(wallClockUtcMs(localParts(probe, timezone)) - probe);
  }
  const exact = [...offsets]
    .map(offset => localTarget - offset)
    .filter(candidate => wallClockUtcMs(localParts(candidate, timezone)) === localTarget);
  if (exact.length) return Math.min(...exact);
  // DST spring-forward gap: advance to the first valid local wall-clock instant >= target.
  const base = Math.min(...[...offsets].map(offset => localTarget - offset));
  for (let step = 1; step <= 180; step++) {
    const candidate = base + step * 60_000;
    if (wallClockUtcMs(localParts(candidate, timezone)) >= localTarget) return candidate;
  }
  return base;
}

function isoWeekMondayDate(periodKey: string): Date | null {
  const m = /^([0-9]{4})-W(0[1-9]|[1-4][0-9]|5[0-3])$/.exec(periodKey);
  if (!m) return null;
  const year = Number(m[1]);
  const week = Number(m[2]);
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Dow = jan4.getUTCDay() || 7;
  const week1MonMs = jan4.getTime() - (jan4Dow - 1) * 86_400_000;
  const monMs = week1MonMs + (week - 1) * 7 * 86_400_000;
  const thuMs = monMs + 3 * 86_400_000;
  if (new Date(thuMs).getUTCFullYear() !== year) return null;
  return new Date(monMs);
}

export function normalizeBoardReportScheduleSafe(raw: unknown): BoardReportSchedule {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_BOARD_REPORT_SCHEDULE };
  }
  const o = raw as Record<string, unknown>;
  let timezone = DEFAULT_BOARD_REPORT_SCHEDULE.timezone;
  if (typeof o.timezone === 'string' && o.timezone.trim()) {
    const candidate = o.timezone.trim();
    try {
      localParts(Date.now(), candidate);
      timezone = candidate;
    } catch { /* fallback to default */ }
  }
  const weekday = typeof o.weekday === 'number' && Number.isSafeInteger(o.weekday) && o.weekday >= 1 && o.weekday <= 7
    ? o.weekday
    : DEFAULT_BOARD_REPORT_SCHEDULE.weekday;
  const time = typeof o.time === 'string' && SCHEDULE_TIME_RE.test(o.time.trim())
    ? o.time.trim()
    : DEFAULT_BOARD_REPORT_SCHEDULE.time;
  const auto_rollover = typeof o.auto_rollover === 'boolean'
    ? o.auto_rollover
    : DEFAULT_BOARD_REPORT_SCHEDULE.auto_rollover;
  return { timezone, weekday, time, auto_rollover };
}

export function parseBoardReportScheduleInput(raw: unknown, current: BoardReportSchedule): BoardReportSchedule {
  const input = object(raw);
  fields(input, ['timezone', 'weekday', 'time', 'auto_rollover']);
  if (
    input.timezone === undefined
    && input.weekday === undefined
    && input.time === undefined
    && input.auto_rollover === undefined
  ) {
    return fail(400, 'invalid_board_report_schedule');
  }
  let timezone = current.timezone;
  if (input.timezone !== undefined) {
    if (typeof input.timezone !== 'string' || !input.timezone.trim() || input.timezone.trim().length > 100) {
      return fail(400, 'invalid_board_report_schedule_timezone', 'timezone');
    }
    const candidate = input.timezone.trim();
    try {
      localParts(Date.now(), candidate);
    } catch {
      return fail(400, 'invalid_board_report_schedule_timezone', 'timezone');
    }
    timezone = candidate;
  }
  let weekday = current.weekday;
  if (input.weekday !== undefined) {
    if (typeof input.weekday !== 'number' || !Number.isSafeInteger(input.weekday) || input.weekday < 1 || input.weekday > 7) {
      return fail(400, 'invalid_board_report_schedule_weekday', 'weekday');
    }
    weekday = input.weekday;
  }
  let time = current.time;
  if (input.time !== undefined) {
    if (typeof input.time !== 'string' || !SCHEDULE_TIME_RE.test(input.time.trim())) {
      return fail(400, 'invalid_board_report_schedule_time', 'time');
    }
    time = input.time.trim();
  }
  let auto_rollover = current.auto_rollover;
  if (input.auto_rollover !== undefined) {
    if (typeof input.auto_rollover !== 'boolean') {
      return fail(400, 'invalid_board_report_schedule', 'auto_rollover');
    }
    auto_rollover = input.auto_rollover;
  }
  return { timezone, weekday, time, auto_rollover };
}

export function readBoardReportSchedule(store: Store): BoardReportSchedule {
  try {
    return normalizeBoardReportScheduleSafe(store.settings.get(BOARD_REPORT_SCHEDULE_KEY));
  } catch {
    return { ...DEFAULT_BOARD_REPORT_SCHEDULE };
  }
}

export function currentIsoWeekPeriod(
  nowMs: number = Date.now(),
  schedule: BoardReportSchedule = DEFAULT_BOARD_REPORT_SCHEDULE,
): { period_key: string; period_label: string; locks_at: string | null } {
  const [y, m, d] = localParts(nowMs, schedule.timezone);
  const localMidnight = new Date(Date.UTC(y!, m! - 1, d!));
  const dow = localMidnight.getUTCDay() || 7;
  const monday = new Date(localMidnight.getTime() - (dow - 1) * 86_400_000);
  const sunday = new Date(monday.getTime() + 6 * 86_400_000);
  const thursday = new Date(monday.getTime() + 3 * 86_400_000);
  const yearStart = Date.UTC(thursday.getUTCFullYear(), 0, 1);
  const weekNo = Math.ceil((((thursday.getTime() - yearStart) / 86_400_000) + 1) / 7);
  const period_key = `${thursday.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
  const fmt = (dt: Date) => `${dt.getUTCMonth() + 1}/${dt.getUTCDate()}`;
  const sealMs = isoWeekEndUtcMs(period_key, schedule);
  return {
    period_key,
    period_label: `${fmt(monday)} – ${fmt(sunday)}`,
    locks_at: sealMs !== null ? new Date(sealMs).toISOString() : null,
  };
}

export function buildBoardReportScheduleView(
  schedule: BoardReportSchedule,
  nowMs: number = Date.now(),
): BoardReportScheduleView {
  const cur = currentIsoWeekPeriod(nowMs, schedule);
  return {
    ...schedule,
    current_period_key: cur.period_key,
    current_period_label: cur.period_label,
    current_period_locks_at: cur.locks_at,
  };
}

export async function saveBoardReportSchedule(
  store: Store,
  rawInput: unknown,
  actorId: string,
  options: { nowMs?: number } = {},
): Promise<BoardReportScheduleView> {
  const current = readBoardReportSchedule(store);
  const next = parseBoardReportScheduleInput(rawInput, current);
  await store.settings.set(BOARD_REPORT_SCHEDULE_KEY, { ...next }, actorId);
  store.audit(actorId, 'public_board.report_schedule.updated', BOARD_REPORT_SCHEDULE_KEY);
  invalidateBoardReportCache(store);
  return buildBoardReportScheduleView(next, options.nowMs);
}

/**
 * Returns the exclusive UTC seal timestamp for an ISO week key (`YYYY-Www`) under the configured
 * global schedule (default: following Tuesday 00:00 Asia/Shanghai = Monday 16:00:00Z), or `null`
 * when `periodKey` is not a valid ISO week.
 */
export function isoWeekEndUtcMs(
  periodKey: string,
  schedule: BoardReportSchedule = DEFAULT_BOARD_REPORT_SCHEDULE,
): number | null {
  const monday = isoWeekMondayDate(periodKey);
  if (!monday) return null;
  const weekdayOffset = Math.max(1, Math.min(7, Math.trunc(schedule.weekday || 1))) - 1;
  const cutoffDate = new Date(monday.getTime() + (7 + weekdayOffset) * 86_400_000);
  const tm = SCHEDULE_TIME_RE.exec(schedule.time || '00:00');
  const hour = tm ? Number(tm[1]) : 0;
  const minute = tm ? Number(tm[2]) : 0;
  return zonedWallClockToUtcMs(
    cutoffDate.getUTCFullYear(),
    cutoffDate.getUTCMonth() + 1,
    cutoffDate.getUTCDate(),
    hour,
    minute,
    schedule.timezone || DEFAULT_BOARD_REPORT_SCHEDULE.timezone,
  );
}

/**
 * Returns the immediately following ISO week key (e.g. `2026-W52` → `2026-W53`, `2026-W53` → `2027-W01`),
 * or `null` when `periodKey` is not a valid ISO week.
 */
export function nextIsoWeekKey(periodKey: string): string | null {
  const monday = isoWeekMondayDate(periodKey);
  if (!monday) return null;
  const nextThu = new Date(monday.getTime() + 10 * 86_400_000);
  const yearStart = Date.UTC(nextThu.getUTCFullYear(), 0, 1);
  const weekNo = Math.ceil((((nextThu.getTime() - yearStart) / 86_400_000) + 1) / 7);
  return `${nextThu.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

/**
 * Returns true when `nowMs` is still before or within the bounded grace window after `periodKey`'s
 * configured seal cutoff, so live Roadmap and R&D/test metrics truthfully represent that week.
 */
export function isWithinArchiveCaptureWindow(
  periodKey: string,
  nowMs: number = Date.now(),
  schedule: BoardReportSchedule = DEFAULT_BOARD_REPORT_SCHEDULE,
): boolean {
  const sealMs = isoWeekEndUtcMs(periodKey, schedule);
  if (sealMs === null) return true;
  return nowMs <= sealMs + BOARD_REPORT_ARCHIVE_CAPTURE_GRACE_MS;
}

/** Returns a compact Monday–Sunday date span label (e.g. `1/4 – 1/10`) for an ISO week key. */
export function isoWeekDateSpanLabel(periodKey: string): string {
  const monday = isoWeekMondayDate(periodKey);
  if (!monday) return '';
  const sunday = new Date(monday.getTime() + 6 * 86_400_000);
  const fmt = (dt: Date) => `${dt.getUTCMonth() + 1}/${dt.getUTCDate()}`;
  return `${fmt(monday)} – ${fmt(sunday)}`;
}

/**
 * Determines whether a period is frozen read-only because it has elapsed past the configured
 * seal cutoff, has been superseded by a newer non-draft period, or was explicitly sealed.
 * `draft` cycles are always freely editable until explicitly started (or auto-promoted at fallback).
 */
export function computePeriodLock(
  periodKey: string,
  options: {
    hasNewerPeriod: boolean;
    sealedAt?: string | null;
    cycleState?: BoardReportCycleState;
    nowMs?: number;
    schedule?: BoardReportSchedule;
  },
): { locked: boolean; reason: PeriodLockReason; locks_at: string | null } {
  const schedule = options.schedule ?? DEFAULT_BOARD_REPORT_SCHEDULE;
  const sealMs = isoWeekEndUtcMs(periodKey, schedule);
  const locks_at = sealMs !== null ? new Date(sealMs).toISOString() : null;
  if (options.cycleState === 'draft') {
    return { locked: false, reason: null, locks_at };
  }
  if (options.hasNewerPeriod) {
    return { locked: true, reason: 'superseded_by_newer_period', locks_at };
  }
  const nowMs = options.nowMs ?? Date.now();
  if (sealMs !== null && nowMs >= sealMs) {
    return { locked: true, reason: 'period_elapsed', locks_at };
  }
  if (options.sealedAt || options.cycleState === 'archived') {
    return { locked: true, reason: 'sealed', locks_at };
  }
  return { locked: false, reason: null, locks_at };
}

/**
 * Legacy helper retained for callers/tests inspecting next-week-plan lock state; delegates to
 * `computePeriodLock` under the configured global schedule (default: Beijing Tuesday 00:00).
 */
export function computeNextWeekPlanLock(
  periodKey: string,
  options: {
    hasNewerPeriod: boolean;
    sealedAt?: string | null;
    cycleState?: BoardReportCycleState;
    nowMs?: number;
    schedule?: BoardReportSchedule;
  },
): { locked: boolean; reason: NextWeekPlanLockReason } {
  const lock = computePeriodLock(periodKey, options);
  const legacyReason: NextWeekPlanLockReason = lock.reason === 'sealed' ? 'superseded_by_newer_period' : lock.reason;
  return { locked: lock.locked, reason: legacyReason };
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
  cycleState: BoardReportCycleState = 'active',
): void {
  // Draft cycles are freely editable until explicitly started (or auto-promoted at fallback cutoff):
  // items may carry `origin_period_key` when deferred from last week, but cannot forge `locked_plan: true`.
  if (cycleState === 'draft') {
    for (const item of incoming) {
      if (item.locked_plan === true) {
        return fail(400, 'invalid_board_report_field', 'weekly_plan', {
          item_id: item.id,
          reason: 'draft_cannot_lock_plan',
        });
      }
    }
    return;
  }

  const prevById = new Map((existing ?? []).map(it => [it.id, it]));
  for (const item of incoming) {
    const prev = prevById.get(item.id);
    if (prev?.locked_plan !== true && (item.locked_plan === true || Boolean(item.origin_period_key) || Boolean(item.origin_item_id))) {
      return fail(400, 'invalid_board_report_field', 'weekly_plan', {
        item_id: item.id,
        reason: 'committed_origin_rollover_only',
      });
    }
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

function parseWidgetEntryPath(raw: unknown, field: string): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') return fail(400, 'invalid_board_report_field', field);
  let trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('./')) trimmed = trimmed.slice(2);
  if (
    trimmed.length > 240
    || trimmed.startsWith('/')
    || trimmed.startsWith('//')
    || trimmed.includes('\\')
    || /[\x00-\x1f\x7f\s]/.test(trimmed)
    || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
    || hasPresignedUrlParameter(trimmed)
  ) {
    return fail(400, 'invalid_board_report_field', field);
  }
  const pathOnly = trimmed.split(/[?#]/)[0] || '';
  if (pathOnly.split('/').some(seg => seg === '..' || seg === '.' || seg.startsWith('.') || /^%2e%2e$/i.test(seg))) {
    return fail(400, 'invalid_board_report_field', field);
  }
  return trimmed;
}

export function parseEmbeddedWidgetsInput(raw: unknown, field = 'defaults.embedded_widgets'): BoardReportEmbeddedWidget[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > BOARD_REPORT_LIMITS.max_embedded_widgets) {
    return fail(400, 'invalid_board_report_field', field, { limit: BOARD_REPORT_LIMITS.max_embedded_widgets });
  }
  const seenIds = new Set<string>();
  let replaceCount = 0;
  return raw.map((entry, idx) => {
    const item = object(entry);
    fields(item, ['id', 'slug', 'title', 'entry', 'placement', 'height']);
    let id = parseItemId(item.id, 'ew', `${field}[${idx}].id`);
    while (seenIds.has(id)) id = `ew_${randomId().slice(0, 12)}`;
    seenIds.add(id);
    if (typeof item.slug !== 'string') return fail(400, 'invalid_board_report_field', `${field}[${idx}].slug`);
    const slug = item.slug.trim().toLowerCase();
    if (!WIDGET_SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) {
      return fail(400, 'invalid_board_report_field', `${field}[${idx}].slug`);
    }
    const title = parseTextField(item.title, `${field}[${idx}].title`, {
      maxLength: BOARD_REPORT_LIMITS.max_title_length,
    });
    const entryPath = parseWidgetEntryPath(item.entry, `${field}[${idx}].entry`);
    const placementRaw = item.placement === undefined ? 'section' : item.placement;
    if (typeof placementRaw !== 'string' || !WIDGET_PLACEMENT_SET.has(placementRaw)) {
      return fail(400, 'invalid_board_report_field', `${field}[${idx}].placement`);
    }
    const placement = placementRaw as BoardReportWidgetPlacement;
    if (placement === 'replace_scheduled_ci') {
      replaceCount++;
      if (replaceCount > 1) {
        return fail(400, 'invalid_board_report_field', `${field}[${idx}].placement`);
      }
    }
    let height: number | undefined;
    if (item.height !== undefined && item.height !== null) {
      if (typeof item.height !== 'number' || !Number.isFinite(item.height) || item.height < 240 || item.height > 2400) {
        return fail(400, 'invalid_board_report_field', `${field}[${idx}].height`);
      }
      height = Math.round(item.height);
    }
    return {
      id,
      slug,
      title,
      entry: entryPath,
      placement,
      ...(height !== undefined ? { height } : {}),
    };
  });
}

export function parseDefaultsInput(raw: unknown, current: BoardReportDefaults = {}, field = 'defaults'): BoardReportDefaults {
  if (raw === undefined) return current;
  const item = object(raw);
  fields(item, ['show_roadmap', 'default_window', 'embedded_widgets']);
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
  if (item.embedded_widgets !== undefined) {
    const parsed = parseEmbeddedWidgetsInput(item.embedded_widgets, `${field}.embedded_widgets`);
    if (parsed.length) out.embedded_widgets = parsed;
    else delete out.embedded_widgets;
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
      'roadmap_id',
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
    const roadmap_id = item.roadmap_id === undefined || item.roadmap_id === null || item.roadmap_id === ''
      ? null
      : parseItemId(item.roadmap_id, 'rm', `${field}[${idx}].roadmap_id`);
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
      ...(roadmap_id ? { roadmap_id } : {}),
      ...(locked_plan ? {
        locked_plan: true,
        origin_period_key,
        origin_item_id,
        original_title: original_title || title,
        original_target,
        original_owner,
      } : {
        ...(origin_period_key ? { origin_period_key } : {}),
        ...(origin_item_id ? { origin_item_id } : {}),
        ...(original_target ? { original_target } : {}),
        ...(original_owner ? { original_owner } : {}),
      }),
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
    fields(item, ['id', 'title', 'status', 'progress', 'owner', 'note', 'refs', 'lineage_id', 'inherited_from', 'inherited_untouched']);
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
    const lineage_id = item.lineage_id === undefined || item.lineage_id === null || item.lineage_id === ''
      ? null
      : parseItemId(item.lineage_id, prefix, `${field}[${idx}].lineage_id`);
    const inherited_from = item.inherited_from === undefined || item.inherited_from === null || item.inherited_from === ''
      ? null
      : validatePeriodKey(item.inherited_from, `${field}[${idx}].inherited_from`);
    const inherited_untouched = item.inherited_untouched === true;
    return {
      id,
      title,
      status,
      progress,
      owner,
      note,
      refs,
      ...(lineage_id ? { lineage_id } : {}),
      ...(inherited_from ? { inherited_from } : {}),
      ...(inherited_untouched ? { inherited_untouched: true } : {}),
    };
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
    fields(item, ['id', 'title', 'status_label', 'tone', 'detail', 'owner', 'url', 'closed', 'lineage_id', 'inherited_from', 'inherited_untouched']);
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
    const closed = item.closed === true;
    const lineage_id = item.lineage_id === undefined || item.lineage_id === null || item.lineage_id === ''
      ? null
      : parseItemId(item.lineage_id, 'ci', `${field}[${idx}].lineage_id`);
    const inherited_from = item.inherited_from === undefined || item.inherited_from === null || item.inherited_from === ''
      ? null
      : validatePeriodKey(item.inherited_from, `${field}[${idx}].inherited_from`);
    const inherited_untouched = item.inherited_untouched === true;
    return {
      id,
      title,
      status_label,
      tone: toneRaw as BoardReportBadgeTone,
      detail,
      owner,
      url,
      ...(closed ? { closed: true } : {}),
      ...(lineage_id ? { lineage_id } : {}),
      ...(inherited_from ? { inherited_from } : {}),
      ...(inherited_untouched ? { inherited_untouched: true } : {}),
    };
  });
}

export function parseEcosystemSectionInput(raw: unknown, field = 'ecosystem_section'): BoardReportEcosystemSection {
  if (raw === undefined || raw === null) {
    return { layout: 'items', badges: [], items: [], markdown: '' };
  }
  const sec = object(raw);
  fields(sec, ['layout', 'badges', 'items', 'markdown', 'inherited_from', 'inherited_untouched']);
  const layoutRaw = sec.layout === undefined ? 'items' : sec.layout;
  if (typeof layoutRaw !== 'string' || !LAYOUT_SET.has(layoutRaw)) {
    return fail(400, 'invalid_board_report_field', `${field}.layout`);
  }
  const layout = layoutRaw as BoardReportSectionLayout;
  const badges = parseBadgesInput(sec.badges, `${field}.badges`);
  const items = parseCustomItemsInput(sec.items, `${field}.items`);
  const markdown = parseTextField(sec.markdown, `${field}.markdown`, {
    maxLength: BOARD_REPORT_LIMITS.max_markdown_length,
    allowNewlines: true,
  });
  const inherited_from = sec.inherited_from === undefined || sec.inherited_from === null || sec.inherited_from === ''
    ? null
    : validatePeriodKey(sec.inherited_from, `${field}.inherited_from`);
  const inherited_untouched = sec.inherited_untouched === true;
  return {
    layout,
    badges,
    items,
    markdown,
    ...(inherited_from ? { inherited_from } : {}),
    ...(inherited_untouched ? { inherited_untouched: true } : {}),
  };
}

export function parseCustomSectionsInput(raw: unknown, field = 'custom_sections'): BoardReportCustomSection[] {
  if (!Array.isArray(raw) || raw.length > BOARD_REPORT_LIMITS.max_custom_sections) {
    return fail(400, 'invalid_board_report_field', field, { limit: BOARD_REPORT_LIMITS.max_custom_sections });
  }
  const seen = new Set<string>();
  return raw.map((entry, idx) => {
    const sec = object(entry);
    fields(sec, ['id', 'title', 'subtitle', 'enabled', 'layout', 'carry_forward', 'lineage_id', 'inherited_from', 'inherited_untouched', 'badges', 'items', 'markdown']);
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
    const carry_forward = sec.carry_forward === undefined
      ? true
      : (typeof sec.carry_forward === 'boolean' ? sec.carry_forward : fail(400, 'invalid_board_report_field', `${field}[${idx}].carry_forward`));
    const lineage_id = sec.lineage_id === undefined || sec.lineage_id === null || sec.lineage_id === ''
      ? null
      : parseItemId(sec.lineage_id, 'sec', `${field}[${idx}].lineage_id`);
    const inherited_from = sec.inherited_from === undefined || sec.inherited_from === null || sec.inherited_from === ''
      ? null
      : validatePeriodKey(sec.inherited_from, `${field}[${idx}].inherited_from`);
    const inherited_untouched = sec.inherited_untouched === true;
    const badges = parseBadgesInput(sec.badges, `${field}[${idx}].badges`);
    const items = parseCustomItemsInput(sec.items, `${field}[${idx}].items`);
    const markdown = parseTextField(sec.markdown, `${field}[${idx}].markdown`, {
      maxLength: BOARD_REPORT_LIMITS.max_markdown_length,
      allowNewlines: true,
    });
    return {
      id,
      title,
      subtitle,
      enabled,
      layout,
      ...(carry_forward === false ? { carry_forward: false } : { carry_forward: true }),
      ...(lineage_id ? { lineage_id } : {}),
      ...(inherited_from ? { inherited_from } : {}),
      ...(inherited_untouched ? { inherited_untouched: true } : {}),
      badges,
      items,
      markdown,
    };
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

function normalizeEmbeddedWidgetsSafe(raw: unknown): BoardReportEmbeddedWidget[] {
  if (!Array.isArray(raw)) return [];
  const out: BoardReportEmbeddedWidget[] = [];
  let replaceSeen = false;
  for (const entry of raw) {
    if (out.length >= BOARD_REPORT_LIMITS.max_embedded_widgets) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const o = entry as Record<string, unknown>;
    const slug = typeof o.slug === 'string' ? o.slug.trim().toLowerCase() : '';
    if (!WIDGET_SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) continue;
    let placement: BoardReportWidgetPlacement = typeof o.placement === 'string' && WIDGET_PLACEMENT_SET.has(o.placement)
      ? (o.placement as BoardReportWidgetPlacement)
      : 'section';
    if (placement === 'replace_scheduled_ci') {
      if (replaceSeen) placement = 'section';
      else replaceSeen = true;
    }
    let entryPath = '';
    if (typeof o.entry === 'string' && o.entry.trim()) {
      try { entryPath = parseWidgetEntryPath(o.entry, 'entry'); } catch { entryPath = ''; }
    }
    const rawH = Number(o.height);
    const height = Number.isFinite(rawH) && rawH >= 240 && rawH <= 2400 ? Math.round(rawH) : undefined;
    out.push({
      id: safeStr(o.id, 64) || `ew_${out.length + 1}`,
      slug,
      title: safeStr(o.title, BOARD_REPORT_LIMITS.max_title_length),
      entry: entryPath,
      placement,
      ...(height !== undefined ? { height } : {}),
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
  const widgets = normalizeEmbeddedWidgetsSafe(o.embedded_widgets);
  if (widgets.length) out.embedded_widgets = widgets;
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
    const roadmap_id = typeof o.roadmap_id === 'string' && ITEM_ID_RE.test(o.roadmap_id.trim())
      ? o.roadmap_id.trim()
      : null;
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
      ...(roadmap_id ? { roadmap_id } : {}),
      ...(locked_plan ? {
        locked_plan: true,
        origin_period_key,
        origin_item_id,
        original_title,
        original_target,
        original_owner,
      } : {
        ...(origin_period_key ? { origin_period_key } : {}),
        ...(origin_item_id ? { origin_item_id } : {}),
        ...(original_target ? { original_target } : {}),
        ...(original_owner ? { original_owner } : {}),
      }),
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

function normalizeCustomItemSafe(it: Record<string, unknown>, prefix: string, idx: number): BoardReportCustomItem {
  const lineage_id = typeof it.lineage_id === 'string' && ITEM_ID_RE.test(it.lineage_id.trim()) ? it.lineage_id.trim() : null;
  const inherited_from = typeof it.inherited_from === 'string' && BOARD_REPORT_PERIOD_KEY_RE.test(it.inherited_from.trim())
    ? it.inherited_from.trim()
    : null;
  return {
    id: safeStr(it.id, 64) || `${prefix}_${idx + 1}`,
    title: safeStr(it.title, BOARD_REPORT_LIMITS.max_title_length),
    status_label: safeStr(it.status_label, 40),
    tone: safeTone(it.tone),
    detail: safeStr(it.detail, BOARD_REPORT_LIMITS.max_note_length),
    owner: safeStr(it.owner, BOARD_REPORT_LIMITS.max_owner_length),
    url: normalizeSafeUrl(it.url),
    ...(it.closed === true ? { closed: true } : {}),
    ...(lineage_id ? { lineage_id } : {}),
    ...(inherited_from ? { inherited_from } : {}),
    ...(it.inherited_untouched === true ? { inherited_untouched: true } : {}),
  };
}

function normalizeEcosystemSectionSafe(raw: unknown): BoardReportEcosystemSection {
  const objVal = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : safeJsonParse(raw);
  if (!objVal || typeof objVal !== 'object' || Array.isArray(objVal)) {
    return { layout: 'items', badges: [], items: [], markdown: '' };
  }
  const o = objVal as Record<string, unknown>;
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
        .map((it, idx) => normalizeCustomItemSafe(it, 'eco', idx))
        .filter(it => it.title.length > 0)
        .slice(0, BOARD_REPORT_LIMITS.max_custom_section_items)
    : [];
  const markdown = typeof o.markdown === 'string' ? o.markdown.trim().slice(0, BOARD_REPORT_LIMITS.max_markdown_length) : '';
  const inherited_from = typeof o.inherited_from === 'string' && BOARD_REPORT_PERIOD_KEY_RE.test(o.inherited_from.trim())
    ? o.inherited_from.trim()
    : null;
  return {
    layout,
    badges,
    items,
    markdown,
    ...(inherited_from ? { inherited_from } : {}),
    ...(o.inherited_untouched === true ? { inherited_untouched: true } : {}),
  };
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
          .map((it, idx) => normalizeCustomItemSafe(it, 'ci', idx))
          .filter(it => it.title.length > 0)
          .slice(0, BOARD_REPORT_LIMITS.max_custom_section_items)
      : [];
    const lineage_id = typeof o.lineage_id === 'string' && ITEM_ID_RE.test(o.lineage_id.trim()) ? o.lineage_id.trim() : null;
    const inherited_from = typeof o.inherited_from === 'string' && BOARD_REPORT_PERIOD_KEY_RE.test(o.inherited_from.trim())
      ? o.inherited_from.trim()
      : null;
    out.push({
      id: safeStr(o.id, 64) || `sec_${out.length + 1}`,
      title,
      subtitle: safeStr(o.subtitle, BOARD_REPORT_LIMITS.max_subtitle_length),
      enabled: o.enabled !== false,
      layout,
      carry_forward: o.carry_forward !== false,
      ...(lineage_id ? { lineage_id } : {}),
      ...(inherited_from ? { inherited_from } : {}),
      ...(o.inherited_untouched === true ? { inherited_untouched: true } : {}),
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
    const lineage_id = typeof o.lineage_id === 'string' && ITEM_ID_RE.test(o.lineage_id.trim()) ? o.lineage_id.trim() : null;
    const inherited_from = typeof o.inherited_from === 'string' && BOARD_REPORT_PERIOD_KEY_RE.test(o.inherited_from.trim())
      ? o.inherited_from.trim()
      : null;
    out.push({
      id: safeStr(o.id, 64) || `${prefix}_${out.length + 1}`,
      title,
      status,
      progress: safeProgress(o.progress),
      owner: safeStr(o.owner, BOARD_REPORT_LIMITS.max_owner_length),
      note: safeStr(o.note, BOARD_REPORT_LIMITS.max_note_length),
      refs,
      ...(lineage_id ? { lineage_id } : {}),
      ...(inherited_from ? { inherited_from } : {}),
      ...(o.inherited_untouched === true ? { inherited_untouched: true } : {}),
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

function normalizeArchiveSnapshotSafe(raw: unknown): BoardReportArchiveSnapshot | null {
  const parsed = typeof raw === 'string' && raw.trim() ? safeJsonParse(raw) : raw;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  const captured_at = typeof o.captured_at === 'string' && o.captured_at.trim() ? o.captured_at.trim() : null;
  if (!captured_at) return null;
  const archived_widgets: BoardArchivedWidgetRecord[] | undefined = Array.isArray(o.archived_widgets)
    ? (o.archived_widgets as BoardArchivedWidgetRecord[])
    : undefined;
  return {
    captured_at,
    snapshot_generated_at: typeof o.snapshot_generated_at === 'string' ? o.snapshot_generated_at : null,
    delivery_sampled_at: typeof o.delivery_sampled_at === 'string' ? o.delivery_sampled_at : null,
    filter_groups: normalizeFilterGroupsSafe(o.filter_groups),
    extension_summaries: Array.isArray(o.extension_summaries) ? (o.extension_summaries as BoardExtensionSummaryItem[]) : [],
    ...(archived_widgets?.length ? { archived_widgets } : {}),
    snapshot_slice: o.snapshot_slice && typeof o.snapshot_slice === 'object' && !Array.isArray(o.snapshot_slice)
      ? (o.snapshot_slice as Record<string, unknown>)
      : null,
    delivery_7d: o.delivery_7d && typeof o.delivery_7d === 'object' && !Array.isArray(o.delivery_7d)
      ? (o.delivery_7d as Record<string, unknown>)
      : null,
    delivery_30d: o.delivery_30d && typeof o.delivery_30d === 'object' && !Array.isArray(o.delivery_30d)
      ? (o.delivery_30d as Record<string, unknown>)
      : null,
  };
}

function parseStoredCycleState(raw: unknown, sealedAt: string | null): BoardReportCycleState {
  if (typeof raw === 'string' && CYCLE_STATE_SET.has(raw)) {
    if (raw === 'draft') return 'draft';
    if (sealedAt) return 'archived';
    return raw as BoardReportCycleState;
  }
  return sealedAt ? 'archived' : 'active';
}

function projectReportRow(
  row: Row,
  lockOpts: { hasNewerPeriod?: boolean; nowMs?: number; schedule?: BoardReportSchedule } = {},
): BoardReportPeriodView {
  const period_key = String(row.period_key);
  const healthRaw = String(row.health_status || 'on_track');
  const health_status: BoardReportHealthStatus = HEALTH_SET.has(healthRaw) ? (healthRaw as BoardReportHealthStatus) : 'on_track';
  const snapshotRaw = row.roadmap_snapshot_json;
  const roadmap_snapshot = typeof snapshotRaw === 'string' && snapshotRaw.trim()
    ? normalizeRoadmapSafe(snapshotRaw)
    : null;
  const archive_snapshot = normalizeArchiveSnapshotSafe(row.archive_snapshot_json);
  const sealed_at = typeof row.sealed_at === 'string' && row.sealed_at.trim() ? row.sealed_at : null;
  const sealed_by = typeof row.sealed_by === 'string' && row.sealed_by.trim() ? row.sealed_by : null;
  const started_at = typeof row.started_at === 'string' && row.started_at.trim() ? row.started_at : null;
  const started_by = typeof row.started_by === 'string' && row.started_by.trim() ? row.started_by : null;
  const rawState = parseStoredCycleState(row.cycle_state, sealed_at);
  const lock = computePeriodLock(period_key, {
    hasNewerPeriod: rawState !== 'draft' && Boolean(lockOpts.hasNewerPeriod),
    sealedAt: sealed_at,
    cycleState: rawState,
    nowMs: lockOpts.nowMs,
    schedule: lockOpts.schedule,
  });
  const cycle_state: BoardReportCycleState = rawState === 'draft'
    ? 'draft'
    : (lock.locked ? 'archived' : 'active');
  const legacyLockReason: NextWeekPlanLockReason = lock.reason === 'sealed' ? 'superseded_by_newer_period' : lock.reason;
  return {
    repository_id: String(row.repository_id),
    period_key,
    period_label: typeof row.period_label === 'string' ? row.period_label : '',
    health_status,
    cycle_state,
    started_at,
    started_by,
    executive_summary: typeof row.executive_summary === 'string' ? row.executive_summary : '',
    highlights: normalizeHighlightsSafe(row.highlights_json),
    legacy_issues: normalizeTaskItemsSafe(row.legacy_issues_json, 'leg', BOARD_REPORT_LIMITS.max_legacy_issues),
    weekly_plan: normalizeWeeklyPlanSafe(row.weekly_plan_json),
    next_week_plan: normalizeNextWeekPlanSafe(row.next_week_plan_json),
    quality_tasks: normalizeTaskItemsSafe(row.quality_tasks_json, 'qt', BOARD_REPORT_LIMITS.max_quality_tasks),
    ecosystem_section: normalizeEcosystemSectionSafe(row.ecosystem_section_json),
    custom_sections: normalizeCustomSectionsSafe(row.custom_sections_json),
    roadmap_snapshot,
    archive_snapshot,
    period_locked: lock.locked,
    period_lock_reason: lock.reason,
    locks_at: lock.locks_at,
    sealed_at,
    sealed_by,
    next_week_plan_locked: lock.locked,
    next_week_plan_lock_reason: legacyLockReason,
    revision: Number.isSafeInteger(Number(row.revision)) && Number(row.revision) >= 1 ? Number(row.revision) : 1,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    updated_by: typeof row.updated_by === 'string' ? row.updated_by : null,
  };
}

function projectPeriodSummaryRow(
  row: Row,
  lockOpts: { hasNewerPeriod: boolean; nowMs?: number; schedule?: BoardReportSchedule },
): BoardReportPeriodSummary {
  const period_key = String(row.period_key);
  const healthRaw = String(row.health_status || 'on_track');
  const sealed_at = typeof row.sealed_at === 'string' && row.sealed_at.trim() ? row.sealed_at : null;
  const started_at = typeof row.started_at === 'string' && row.started_at.trim() ? row.started_at : null;
  const rawState = parseStoredCycleState(row.cycle_state, sealed_at);
  const lock = computePeriodLock(period_key, {
    hasNewerPeriod: rawState !== 'draft' && lockOpts.hasNewerPeriod,
    sealedAt: sealed_at,
    cycleState: rawState,
    nowMs: lockOpts.nowMs,
    schedule: lockOpts.schedule,
  });
  const cycle_state: BoardReportCycleState = rawState === 'draft'
    ? 'draft'
    : (lock.locked ? 'archived' : 'active');
  return {
    period_key,
    period_label: typeof row.period_label === 'string' ? row.period_label : '',
    health_status: HEALTH_SET.has(healthRaw) ? (healthRaw as BoardReportHealthStatus) : 'on_track',
    cycle_state,
    started_at,
    revision: Number.isSafeInteger(Number(row.revision)) && Number(row.revision) >= 1 ? Number(row.revision) : 1,
    updated_at: String(row.updated_at),
    sealed_at,
    period_locked: lock.locked,
    period_lock_reason: lock.reason,
    has_archive_snapshot: Boolean(row.has_archive_snapshot),
  };
}

function projectPreviousCycleRow(
  row: Row,
  options: { includeExecutiveSummary?: boolean; hasNewerPeriod?: boolean; nowMs?: number; schedule?: BoardReportSchedule } = {},
): BoardReportPreviousCycleView {
  const projected = projectReportRow(row, {
    hasNewerPeriod: options.hasNewerPeriod ?? true,
    nowMs: options.nowMs,
    schedule: options.schedule,
  });
  return {
    period_key: projected.period_key,
    period_label: projected.period_label,
    health_status: projected.health_status,
    cycle_state: projected.cycle_state,
    sealed_at: projected.sealed_at,
    ...(options.includeExecutiveSummary ? { executive_summary: projected.executive_summary } : {}),
    weekly_plan: projected.weekly_plan,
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

export async function listBoardReportPeriods(
  store: Store,
  repositoryId: string,
  options: { includeDrafts?: boolean; nowMs?: number; schedule?: BoardReportSchedule } = {},
): Promise<BoardReportPeriodSummary[]> {
  const schedule = options.schedule ?? readBoardReportSchedule(store);
  const nowMs = options.nowMs ?? Date.now();
  const includeDrafts = options.includeDrafts !== false;
  const rows = oldRows(includeDrafts
    ? await store.pg.sql`
        SELECT period_key, period_label, health_status, cycle_state, started_at, revision, updated_at, sealed_at,
               (archive_snapshot_json IS NOT NULL AND archive_snapshot_json <> '') AS has_archive_snapshot
          FROM public_board_reports
         WHERE repository_id=${repositoryId}
         ORDER BY period_key DESC
         LIMIT ${BOARD_REPORT_LIMITS.max_periods_per_repo}`
    : await store.pg.sql`
        SELECT period_key, period_label, health_status, cycle_state, started_at, revision, updated_at, sealed_at,
               (archive_snapshot_json IS NOT NULL AND archive_snapshot_json <> '') AS has_archive_snapshot
          FROM public_board_reports
         WHERE repository_id=${repositoryId} AND cycle_state <> 'draft'
         ORDER BY period_key DESC
         LIMIT ${BOARD_REPORT_LIMITS.max_periods_per_repo}`) as Row[];
  const maxNonDraftRow = rows.find(r => String(r.cycle_state || 'active') !== 'draft');
  const maxNonDraftKey = maxNonDraftRow ? String(maxNonDraftRow.period_key) : null;
  return rows.map(r => projectPeriodSummaryRow(r, {
    hasNewerPeriod: String(r.cycle_state || 'active') !== 'draft' && maxNonDraftKey !== null && String(r.period_key) < maxNonDraftKey,
    nowMs,
    schedule,
  }));
}

export async function readBoardReportPeriod(
  store: Store,
  repositoryId: string,
  periodKey: string,
  options: { includeDrafts?: boolean; hasNewerPeriod?: boolean; nowMs?: number; schedule?: BoardReportSchedule } = {},
): Promise<BoardReportPeriodView | null> {
  const cleanKey = validatePeriodKey(periodKey);
  const schedule = options.schedule ?? readBoardReportSchedule(store);
  const [row] = await store.pg.sql`
    SELECT * FROM public_board_reports
     WHERE repository_id=${repositoryId} AND period_key=${cleanKey}`;
  if (!row) return null;
  const oldR = oldRow(row) as Row;
  const rawState = parseStoredCycleState(oldR.cycle_state, typeof oldR.sealed_at === 'string' ? oldR.sealed_at : null);
  if (options.includeDrafts === false && rawState === 'draft') return null;
  let hasNewer = options.hasNewerPeriod;
  if (hasNewer === undefined) {
    if (rawState === 'draft') {
      hasNewer = false;
    } else {
      const [newer] = await store.pg.sql`
        SELECT 1 AS hit FROM public_board_reports
         WHERE repository_id=${repositoryId} AND period_key > ${cleanKey} AND cycle_state <> 'draft'
         LIMIT 1`;
      hasNewer = Boolean(newer);
    }
  }
  return projectReportRow(oldR, { hasNewerPeriod: hasNewer, nowMs: options.nowMs, schedule });
}

async function readPreviousNonDraftCycle(
  store: Store,
  repositoryId: string,
  beforePeriodKey: string,
  options: { includeExecutiveSummary?: boolean; latestNonDraftKey?: string | null; nowMs?: number; schedule?: BoardReportSchedule } = {},
): Promise<BoardReportPreviousCycleView | null> {
  const [row] = await store.pg.sql`
    SELECT * FROM public_board_reports
     WHERE repository_id=${repositoryId}
       AND period_key < ${beforePeriodKey}
       AND cycle_state <> 'draft'
     ORDER BY period_key DESC
     LIMIT 1`;
  if (!row) return null;
  const oldR = oldRow(row) as Row;
  const prevKey = String(oldR.period_key);
  const hasNewerPeriod = options.latestNonDraftKey !== undefined
    ? (options.latestNonDraftKey !== null && prevKey < options.latestNonDraftKey)
    : true;
  return projectPreviousCycleRow(oldR, {
    includeExecutiveSummary: options.includeExecutiveSummary,
    hasNewerPeriod,
    nowMs: options.nowMs,
    schedule: options.schedule,
  });
}

export async function readBoardReportBundle(
  store: Store,
  repositoryId: string,
  requestedPeriodKey?: string | null,
  options: { includeDrafts?: boolean; nowMs?: number } = {},
): Promise<{
  schedule: BoardReportScheduleView;
  settings: BoardReportSettingsView;
  periods: BoardReportPeriodSummary[];
  selected_period_key: string | null;
  draft_period_key: string | null;
  requested_period_missing: boolean;
  report: BoardReportPeriodView | null;
  previous_cycle: BoardReportPreviousCycleView | null;
}> {
  const includeDrafts = options.includeDrafts !== false;
  const schedule = readBoardReportSchedule(store);
  const nowMs = options.nowMs ?? Date.now();
  const scheduleView = buildBoardReportScheduleView(schedule, nowMs);
  const [settings, periods] = await Promise.all([
    readBoardReportSettings(store, repositoryId),
    listBoardReportPeriods(store, repositoryId, { includeDrafts, nowMs, schedule }),
  ]);
  const latestNonDraftKey = periods.find(p => p.cycle_state !== 'draft')?.period_key ?? null;
  const draftPeriodKey = includeDrafts
    ? (periods.find(p => p.cycle_state === 'draft')?.period_key ?? null)
    : null;
  const defaultPeriod = periods.find(p => p.cycle_state === 'active')
    || (includeDrafts ? periods.find(p => p.cycle_state === 'draft') : null)
    || periods[0]
    || null;
  const cleanRequested = typeof requestedPeriodKey === 'string' && requestedPeriodKey.trim()
    ? requestedPeriodKey.trim()
    : null;
  if (cleanRequested) {
    if (!BOARD_REPORT_PERIOD_KEY_RE.test(cleanRequested) || cleanRequested === 'roadmap') {
      return {
        schedule: scheduleView,
        settings,
        periods,
        selected_period_key: defaultPeriod?.period_key ?? null,
        draft_period_key: draftPeriodKey,
        requested_period_missing: true,
        report: null,
        previous_cycle: null,
      };
    }
    const hasNewer = periods.some(p => p.cycle_state !== 'draft' && p.period_key > cleanRequested);
    const found = await readBoardReportPeriod(store, repositoryId, cleanRequested, {
      includeDrafts,
      hasNewerPeriod: hasNewer,
      nowMs,
      schedule,
    });
    const previous_cycle = found
      ? await readPreviousNonDraftCycle(store, repositoryId, found.period_key, {
          includeExecutiveSummary: includeDrafts,
          latestNonDraftKey,
          nowMs,
          schedule,
        })
      : null;
    return {
      schedule: scheduleView,
      settings,
      periods,
      selected_period_key: found ? found.period_key : (defaultPeriod?.period_key ?? null),
      draft_period_key: draftPeriodKey,
      requested_period_missing: !found,
      report: found,
      previous_cycle,
    };
  }
  const selectedKey = defaultPeriod?.period_key ?? null;
  const hasNewerForSelected = selectedKey
    ? periods.some(p => p.cycle_state !== 'draft' && p.period_key > selectedKey)
    : false;
  const report = selectedKey
    ? await readBoardReportPeriod(store, repositoryId, selectedKey, {
        includeDrafts,
        hasNewerPeriod: hasNewerForSelected,
        nowMs,
        schedule,
      })
    : null;
  const previous_cycle = report
    ? await readPreviousNonDraftCycle(store, repositoryId, report.period_key, {
        includeExecutiveSummary: includeDrafts,
        latestNonDraftKey,
        nowMs,
        schedule,
      })
    : null;
  return {
    schedule: scheduleView,
    settings,
    periods,
    selected_period_key: selectedKey,
    draft_period_key: draftPeriodKey,
    requested_period_missing: false,
    report,
    previous_cycle,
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

interface PreCapturedPriorPeriod {
  priorKey: string;
  settings: BoardReportSettingsView;
  archive: BoardReportArchiveSnapshot | null;
  staged: StagedWidgetArchive[];
}

const ARCHIVE_RETRY_BACKOFF_MS = [5 * 60_000, 10 * 60_000, 15 * 60_000] as const;
const archiveRetryBackoff = new WeakMap<Store, Map<string, { attempts: number; nextRetryAt: number }>>();

function getArchiveRetryMap(store: Store): Map<string, { attempts: number; nextRetryAt: number }> {
  let map = archiveRetryBackoff.get(store);
  if (!map) {
    map = new Map();
    archiveRetryBackoff.set(store, map);
  }
  return map;
}

function recordArchiveRetryFailure(store: Store, key: string, nowMs: number): void {
  const map = getArchiveRetryMap(store);
  const prev = map.get(key);
  const attempts = (prev?.attempts ?? 0) + 1;
  const delay = ARCHIVE_RETRY_BACKOFF_MS[Math.min(attempts - 1, ARCHIVE_RETRY_BACKOFF_MS.length - 1)]!;
  map.set(key, { attempts, nextRetryAt: nowMs + delay });
}

async function prepareSupersededPeriodSnapshot(
  store: Store,
  repositoryId: string,
  newPeriodKey: string,
  nowMs: number,
  schedule: BoardReportSchedule,
  activePath?: string | null,
  boardDirectory?: string,
): Promise<PreCapturedPriorPeriod | null> {
  const [priorMeta] = await store.pg.sql`
    SELECT period_key, sealed_at,
           (roadmap_snapshot_json IS NULL) AS missing_roadmap,
           (archive_snapshot_json IS NULL OR archive_snapshot_json = '') AS missing_archive
      FROM public_board_reports
     WHERE repository_id=${repositoryId} AND period_key < ${newPeriodKey} AND cycle_state <> 'draft'
     ORDER BY period_key DESC
     LIMIT 1`;
  if (!priorMeta) return null;
  const priorKey = String(priorMeta.period_key);
  const [newerThanPrior] = await store.pg.sql`
    SELECT 1 AS hit FROM public_board_reports
     WHERE repository_id=${repositoryId}
       AND period_key > ${priorKey}
       AND period_key <> ${newPeriodKey}
       AND cycle_state <> 'draft'
     LIMIT 1`;
  if (
    newerThanPrior
    || !isWithinArchiveCaptureWindow(priorKey, nowMs, schedule)
    || (priorMeta.sealed_at && !Boolean(priorMeta.missing_roadmap) && !Boolean(priorMeta.missing_archive))
  ) {
    return null;
  }
  const settings = await readBoardReportSettings(store, repositoryId);
  const captured = await captureBoardReportArchiveSnapshotWithStage(store, repositoryId, {
    activePath,
    boardDirectory,
    periodKey: priorKey,
    filterGroups: settings.filter_groups,
    embeddedWidgets: settings.defaults.embedded_widgets,
    nowMs,
  });
  return { priorKey, settings, archive: captured.snapshot, staged: captured.staged };
}

async function sealSupersededPriorPeriodTx(
  sql: Parameters<Parameters<Store['pg']['transaction']>[0]>[0],
  repositoryId: string,
  newPeriodKey: string,
  now: Date,
  nowMs: number,
  schedule: BoardReportSchedule,
  options: {
    sealedBy: string;
    preCaptured: PreCapturedPriorPeriod | null;
  },
): Promise<{ priorKey: string; wroteArchive: boolean } | null> {
  const [priorRow] = await sql`
    SELECT period_key, sealed_at, cycle_state,
           (roadmap_snapshot_json IS NULL) AS missing_roadmap,
           (archive_snapshot_json IS NULL OR archive_snapshot_json = '') AS missing_archive
      FROM public_board_reports
     WHERE repository_id=${repositoryId} AND period_key < ${newPeriodKey} AND cycle_state <> 'draft'
     ORDER BY period_key DESC
     LIMIT 1
     FOR UPDATE`;
  if (!priorRow) return null;
  const priorKey = String(priorRow.period_key);
  const [newerThanPrior] = await sql`
    SELECT 1 AS hit FROM public_board_reports
     WHERE repository_id=${repositoryId}
       AND period_key > ${priorKey}
       AND period_key <> ${newPeriodKey}
       AND cycle_state <> 'draft'
     LIMIT 1`;
  if (newerThanPrior) return null;
  let wroteArchive = false;
  if (
    !priorRow.sealed_at
    || String(priorRow.cycle_state || '') !== 'archived'
    || Boolean(priorRow.missing_roadmap)
    || Boolean(priorRow.missing_archive)
  ) {
    const canFreezePrior = isWithinArchiveCaptureWindow(priorKey, nowMs, schedule);
    let priorRoadmapFreezeJson: string | null = null;
    if (canFreezePrior && Boolean(priorRow.missing_roadmap)) {
      if (options.preCaptured?.priorKey === priorKey) {
        priorRoadmapFreezeJson = JSON.stringify(options.preCaptured.settings.roadmap);
      } else {
        const [sRow] = await sql`
          SELECT repository_id, roadmap_json, defaults_json, filter_groups_json, revision, updated_at, updated_by
            FROM public_board_report_settings
           WHERE repository_id=${repositoryId}`;
        priorRoadmapFreezeJson = JSON.stringify(projectSettingsRow(repositoryId, sRow ? (oldRow(sRow) as Row) : undefined).roadmap);
      }
    }
    const priorArchiveFreezeJson = canFreezePrior
      && Boolean(priorRow.missing_archive)
      && options.preCaptured?.priorKey === priorKey
      && options.preCaptured.archive
      ? JSON.stringify(options.preCaptured.archive)
      : null;
    wroteArchive = priorArchiveFreezeJson !== null;
    await sql`
      UPDATE public_board_reports
         SET cycle_state = 'archived',
             sealed_at = COALESCE(sealed_at, ${now}),
             sealed_by = COALESCE(sealed_by, ${options.sealedBy}),
             roadmap_snapshot_json = COALESCE(roadmap_snapshot_json, ${priorRoadmapFreezeJson}),
             archive_snapshot_json = COALESCE(archive_snapshot_json, ${priorArchiveFreezeJson})
       WHERE repository_id=${repositoryId} AND period_key=${priorKey}`;
  }
  return { priorKey, wroteArchive };
}

export async function saveBoardReportPeriod(
  store: Store,
  repositoryId: string,
  rawPeriodKey: string,
  rawInput: unknown,
  actorId: string,
  options: { partial?: boolean; nowMs?: number; activePath?: string | null; boardDirectory?: string } = {},
): Promise<{ report: BoardReportPeriodView; created: boolean }> {
  const periodKey = validatePeriodKey(rawPeriodKey, 'period_key');
  const input = object(rawInput);
  fields(input, [
    'expected_revision',
    'cycle_state',
    'period_label',
    'health_status',
    'executive_summary',
    'highlights',
    'legacy_issues',
    'weekly_plan',
    'next_week_plan',
    'quality_tasks',
    'ecosystem_section',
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
  let requestedCycleState: 'draft' | 'active' | undefined;
  if (input.cycle_state !== undefined) {
    if (input.cycle_state !== 'draft' && input.cycle_state !== 'active') {
      return fail(400, 'invalid_board_report_field', 'cycle_state');
    }
    requestedCycleState = input.cycle_state;
  }

  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const schedule = readBoardReportSchedule(store);

  // If this save creates a brand-new non-draft period that supersedes the current latest prior
  // non-draft period within its capture window, capture the prior period's snapshots outside the tx lock.
  const [preExisting] = await store.pg.sql`
    SELECT 1 AS hit FROM public_board_reports
     WHERE repository_id=${repositoryId} AND period_key=${periodKey}
     LIMIT 1`;
  const preCapturedPrior = !preExisting && requestedCycleState !== 'draft'
    ? await prepareSupersededPeriodSnapshot(store, repositoryId, periodKey, nowMs, schedule, options.activePath, options.boardDirectory)
    : null;

  let saved: { report: BoardReportPeriodView; created: boolean };
  try {
    saved = await store.pg.transaction(async sql => {
    const [repo] = await sql`SELECT id FROM repositories WHERE id=${repositoryId} FOR NO KEY UPDATE`;
    if (!repo) return fail(404, 'repository_not_found');
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'board-reports:' + repositoryId}, 0))`;
    const [existingRow] = oldRows(await sql`
      SELECT * FROM public_board_reports
       WHERE repository_id=${repositoryId} AND period_key=${periodKey}
       FOR UPDATE`) as Row[];
    const [newerRow] = await sql`
      SELECT 1 AS hit FROM public_board_reports
       WHERE repository_id=${repositoryId} AND period_key > ${periodKey} AND cycle_state <> 'draft'
       LIMIT 1`;
    const hasNewerPeriod = Boolean(newerRow);
    const current = existingRow ? projectReportRow(existingRow, { hasNewerPeriod, nowMs, schedule }) : null;

    let effectiveCycleState: 'draft' | 'active';
    if (current) {
      if (current.period_locked) {
        return fail(400, 'board_report_period_locked', 'period_key', {
          reason: current.period_lock_reason,
          sealed_at: current.sealed_at,
          locks_at: current.locks_at,
        });
      }
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        return fail(409, 'board_report_revision_conflict', 'expected_revision', {
          current_revision: current.revision,
        });
      }
      if (current.cycle_state === 'draft' && requestedCycleState === 'active') {
        return fail(400, 'board_report_use_cycle_start', 'cycle_state');
      }
      if (current.cycle_state === 'active' && requestedCycleState === 'draft') {
        return fail(400, 'invalid_board_report_field', 'cycle_state');
      }
      effectiveCycleState = current.cycle_state === 'draft' ? 'draft' : 'active';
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
      effectiveCycleState = requestedCycleState ?? 'active';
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

    // Enforce plan commitment & adjustment audit trail governance (free editing while `draft`).
    assertWeeklyPlanGovernance(current ? current.weekly_plan : null, weekly_plan, effectiveCycleState);

    const next_week_plan = input.next_week_plan !== undefined
      ? parseNextWeekPlanInput(input.next_week_plan, 'next_week_plan')
      : (keepExisting ? current!.next_week_plan : []);

    const quality_tasks = input.quality_tasks !== undefined
      ? parseTaskItemsInput(input.quality_tasks, 'qt', 'quality_tasks', BOARD_REPORT_LIMITS.max_quality_tasks)
      : (keepExisting ? current!.quality_tasks : []);
    const ecosystem_section = input.ecosystem_section !== undefined
      ? parseEcosystemSectionInput(input.ecosystem_section, 'ecosystem_section')
      : (keepExisting ? current!.ecosystem_section : { layout: 'items' as const, badges: [], items: [], markdown: '' });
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
      ecosystem_section,
      custom_sections,
      roadmap_snapshot,
    }, {
      maxBytes: effectiveCycleState === 'draft' ? DRAFT_MAX_PAYLOAD_BYTES : BOARD_REPORT_LIMITS.max_payload_bytes,
    });

    const now = new Date(nowMs);
    let supersededPrior: { priorKey: string; wroteArchive: boolean } | null = null;
    if (!current && effectiveCycleState !== 'draft') {
      supersededPrior = await sealSupersededPriorPeriodTx(sql, repositoryId, periodKey, now, nowMs, schedule, {
        sealedBy: 'system:superseded',
        preCaptured: preCapturedPrior,
      });
    }

    const initialLock = !current
      ? computePeriodLock(periodKey, { hasNewerPeriod, cycleState: effectiveCycleState, nowMs, schedule })
      : null;
    const cycleStateOnInsert: BoardReportCycleState = effectiveCycleState === 'draft'
      ? 'draft'
      : (initialLock?.locked ? 'archived' : 'active');
    const sealedAtOnInsert = initialLock?.locked ? now : null;
    const sealedByOnInsert = initialLock?.locked ? actorId : null;
    const startedAtOnInsert = cycleStateOnInsert === 'active' ? now : null;
    const startedByOnInsert = cycleStateOnInsert === 'active' ? actorId : null;
    const existingDismissed = current && effectiveCycleState === 'draft'
      ? normalizeDismissedLineagesSafe(existingRow?.dismissed_lineages_json)
      : [];
    const nextDismissedLineages = current && effectiveCycleState === 'draft'
      ? computeNextDraftDismissedLineages(existingDismissed, current, {
          legacy_issues,
          weekly_plan,
          quality_tasks,
          ecosystem_section,
          custom_sections,
        })
      : [];
    const nextRevision = current ? current.revision + 1 : 1;
    const snapshotJson = roadmap_snapshot ? JSON.stringify(roadmap_snapshot) : null;
    const [written] = await sql`
      INSERT INTO public_board_reports
        (repository_id, period_key, period_label, health_status, cycle_state, started_at, started_by, executive_summary,
         highlights_json, legacy_issues_json, weekly_plan_json, next_week_plan_json, quality_tasks_json,
         ecosystem_section_json, custom_sections_json, roadmap_snapshot_json, dismissed_lineages_json, sealed_at, sealed_by, revision, created_at, updated_at, updated_by)
      VALUES
        (${repositoryId}, ${periodKey}, ${period_label}, ${health_status}, ${cycleStateOnInsert}, ${startedAtOnInsert}, ${startedByOnInsert}, ${executive_summary},
         ${JSON.stringify(highlights)}, ${JSON.stringify(legacy_issues)}, ${JSON.stringify(weekly_plan)},
         ${JSON.stringify(next_week_plan)}, ${JSON.stringify(quality_tasks)},
         ${JSON.stringify(ecosystem_section)}, ${JSON.stringify(custom_sections)}, ${snapshotJson}, ${JSON.stringify(nextDismissedLineages)}, ${sealedAtOnInsert}, ${sealedByOnInsert}, ${nextRevision}, ${now}, ${now}, ${actorId})
      ON CONFLICT (repository_id, period_key) DO UPDATE SET
        period_label = excluded.period_label,
        health_status = excluded.health_status,
        executive_summary = excluded.executive_summary,
        highlights_json = excluded.highlights_json,
        legacy_issues_json = excluded.legacy_issues_json,
        weekly_plan_json = excluded.weekly_plan_json,
        next_week_plan_json = excluded.next_week_plan_json,
        quality_tasks_json = excluded.quality_tasks_json,
        ecosystem_section_json = excluded.ecosystem_section_json,
        custom_sections_json = excluded.custom_sections_json,
        roadmap_snapshot_json = excluded.roadmap_snapshot_json,
        dismissed_lineages_json = excluded.dismissed_lineages_json,
        revision = excluded.revision,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
      RETURNING *`;
    if (supersededPrior?.wroteArchive && preCapturedPrior?.staged.length) {
      await publishStagedWidgetArchives(preCapturedPrior.staged);
    }
    store.audit(actorId, 'repository.board.report_period_saved', `${repositoryId}/${periodKey}`, repositoryId);
    return { report: projectReportRow(oldRow(written!) as Row, { hasNewerPeriod, nowMs, schedule }), created: !current };
    });
  } finally {
    await cleanupStagedWidgetArchives(preCapturedPrior?.staged);
  }

  invalidateBoardReportCache(store, repositoryId);
  return saved;
}

// ---------------------------------------------------------------- Archive snapshot capture & auto-rollover

const MAX_ARCHIVE_SOURCE_SNAPSHOT_BYTES = 32 * 1024 * 1024;

function slimBoardItems(raw: unknown, maxItems: number): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, maxItems).filter((it): it is Record<string, unknown> => Boolean(it && typeof it === 'object' && !Array.isArray(it))).map(it => ({
    number: it.number,
    title: typeof it.title === 'string' ? it.title.slice(0, 300) : '',
    url: typeof it.url === 'string' ? it.url : undefined,
    author: typeof it.author === 'string' ? it.author : undefined,
    state: typeof it.state === 'string' ? it.state : undefined,
    draft: typeof it.draft === 'boolean' ? it.draft : undefined,
    created_at: typeof it.created_at === 'string' ? it.created_at : undefined,
    updated_at: typeof it.updated_at === 'string' ? it.updated_at : undefined,
    merged_at: typeof it.merged_at === 'string' ? it.merged_at : undefined,
    closed_at: typeof it.closed_at === 'string' ? it.closed_at : undefined,
    age_days: typeof it.age_days === 'number' && Number.isFinite(it.age_days) ? it.age_days : undefined,
    labels: Array.isArray(it.labels) ? it.labels.slice(0, 30) : [],
  }));
}

function slimTrendObject(raw: unknown, maxDays: number): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const t = raw as Record<string, unknown>;
  const open = Array.isArray(t.open) ? t.open : null;
  if (!open || !open.length || typeof t.start !== 'string') return null;
  const total = open.length;
  const keep = Math.min(total, maxDays);
  const drop = total - keep;
  let start = t.start;
  if (drop > 0) {
    const baseMs = Date.parse(`${t.start}T00:00:00Z`);
    if (Number.isFinite(baseMs)) {
      start = new Date(baseMs + drop * 86_400_000).toISOString().slice(0, 10);
    }
  }
  const sliceArr = (v: unknown) => (Array.isArray(v) ? v.slice(drop) : undefined);
  const out: Record<string, unknown> = {
    start,
    end: typeof t.end === 'string' ? t.end : undefined,
    complete: Boolean(t.complete),
    open: sliceArr(t.open),
  };
  for (const key of ['opened', 'closed', 'merged', 'closed_unmerged']) {
    if (Array.isArray(t[key])) out[key] = sliceArr(t[key]);
  }
  return out;
}

function extractArchiveSnapshotSlice(
  rawSnap: unknown,
  opts: { maxItems: number; maxTrendDays: number; includeCalendar: boolean },
): Record<string, unknown> | null {
  if (!rawSnap || typeof rawSnap !== 'object' || Array.isArray(rawSnap)) return null;
  const snap = rawSnap as Record<string, unknown>;
  const sections = (snap.sections && typeof snap.sections === 'object' && !Array.isArray(snap.sections)
    ? snap.sections
    : {}) as Record<string, Record<string, unknown> | undefined>;
  const prsData = sections.prs?.data as Record<string, unknown> | undefined;
  const issData = sections.issues?.data as Record<string, unknown> | undefined;
  const ciData = sections.ci?.data as Record<string, unknown> | undefined;
  const schedData = sections.scheduled?.data as Record<string, unknown> | undefined;
  const opsData = sections.ops?.data as Record<string, unknown> | undefined;

  const releases = Array.isArray(snap.releases) ? snap.releases.slice(0, 5) : [];
  const neededRunIds = new Set<unknown>();
  for (const rel of releases) {
    if (rel && typeof rel === 'object' && Array.isArray((rel as Record<string, unknown>).validation_run_ids)) {
      for (const id of (rel as Record<string, unknown>).validation_run_ids as unknown[]) neededRunIds.add(id);
    }
  }
  const qualityRaw = snap.quality as Record<string, unknown> | undefined;
  const qualityRuns = Array.isArray(qualityRaw?.runs)
    ? (qualityRaw!.runs as Record<string, unknown>[]).filter(r => r && neededRunIds.has(r.id)).slice(0, 10)
    : [];

  const isSchedEvent = (run: unknown) => {
    if (!run || typeof run !== 'object' || Array.isArray(run)) return false;
    const ev = String((run as Record<string, unknown>).event || '').trim().toLowerCase();
    return ev === 'schedule' || ev === 'workflow_dispatch';
  };

  const slimCatalog = Array.isArray(ciData?.catalog)
    ? (ciData!.catalog as Record<string, unknown>[])
        .filter(w => {
          if (!w || typeof w !== 'object' || w.state !== 'active') return false;
          const ss = w.schedule_status as Record<string, unknown> | undefined;
          const tr = Array.isArray(w.triggers) ? (w.triggers as Record<string, unknown>[]) : [];
          return Boolean(ss?.is_scheduled || tr.some(t => t?.event === 'schedule'));
        })
        .slice(0, 64)
        .map(w => ({
          name: w.name,
          filename: w.filename,
          state: w.state,
          triggers: Array.isArray(w.triggers) ? w.triggers.slice(0, 8) : [],
          schedule_status: w.schedule_status ?? null,
          stats_7d: w.stats_7d ?? null,
          stats_30d: w.stats_30d ?? null,
          default_branch_streak: w.default_branch_streak ?? null,
          last_run: isSchedEvent(w.last_run) ? w.last_run : null,
          ...(opts.includeCalendar && Array.isArray(w.calendar_30d)
            ? {
                calendar_30d: [
                  (w.calendar_30d as unknown[]).flat().filter(isSchedEvent).slice(-20),
                ],
              }
            : {}),
        }))
    : undefined;

  const slimWorkflows = Array.isArray(ciData?.workflows)
    ? (ciData!.workflows as Record<string, unknown>[]).slice(0, 64).map(w => ({
        name: w.name,
        all: w.all,
        main: w.main,
      }))
    : undefined;

  const repoMeta = snap.repository && typeof snap.repository === 'object' && !Array.isArray(snap.repository)
    ? snap.repository as Record<string, unknown>
    : null;

  return {
    repo: typeof snap.repo === 'string' ? snap.repo : undefined,
    repo_url: typeof snap.repo_url === 'string' ? snap.repo_url : undefined,
    generated_at: typeof snap.generated_at === 'string' ? snap.generated_at : undefined,
    config: snap.config ?? undefined,
    repository: repoMeta
      ? { default_branch: repoMeta.default_branch, name: repoMeta.name, url: repoMeta.url }
      : undefined,
    releases,
    quality: qualityRuns.length ? { runs: qualityRuns } : undefined,
    sections: {
      ...(prsData
        ? {
            prs: {
              data: {
                open_count: prsData.open_count,
                draft_count: prsData.draft_count,
                merged_30d: prsData.merged_30d,
                closed_unmerged_30d: prsData.closed_unmerged_30d,
                median_time_to_merge_h: prsData.median_time_to_merge_h,
                p90_time_to_merge_h: prsData.p90_time_to_merge_h,
                waiting_review_count: prsData.waiting_review_count,
                review_sla_days: prsData.review_sla_days,
                ci_states: prsData.ci_states,
                recent_merged_total: prsData.recent_merged_total,
                recent_closed_unmerged_total: prsData.recent_closed_unmerged_total,
                trend: slimTrendObject(prsData.trend, opts.maxTrendDays),
                items: slimBoardItems(prsData.items, opts.maxItems),
                recent_merged: slimBoardItems(prsData.recent_merged, Math.min(opts.maxItems, 100)),
                recent_closed_unmerged: slimBoardItems(prsData.recent_closed_unmerged, Math.min(opts.maxItems, 100)),
              },
            },
          }
        : {}),
      ...(issData
        ? {
            issues: {
              data: {
                open_count: issData.open_count,
                unassigned_count: issData.unassigned_count,
                no_response_count: issData.no_response_count,
                stale_count: issData.stale_count,
                stale_days_threshold: issData.stale_days_threshold,
                median_age_days: issData.median_age_days,
                oldest_age_days: issData.oldest_age_days,
                counts: issData.counts,
                aging: issData.aging,
                aging_by_type: issData.aging_by_type && typeof issData.aging_by_type === 'object' ? issData.aging_by_type : undefined,
                labels: Array.isArray(issData.labels) ? issData.labels.slice(0, 20) : [],
                label_catalog: Array.isArray(issData.label_catalog) ? issData.label_catalog.slice(0, 200) : [],
                label_colors: issData.label_colors && typeof issData.label_colors === 'object' ? issData.label_colors : undefined,
                closed_recent_total: issData.closed_recent_total,
                truncated: issData.truncated,
                trend: slimTrendObject(issData.trend, opts.maxTrendDays),
                items: slimBoardItems(issData.items, opts.maxItems),
                closed_recent: slimBoardItems(issData.closed_recent, Math.min(opts.maxItems, 100)),
              },
            },
          }
        : {}),
      ...(ciData
        ? {
            ci: {
              data: {
                main: ciData.main,
                pull_request: ciData.pull_request,
                overall: ciData.overall,
                gate: ciData.gate && typeof ciData.gate === 'object' ? ciData.gate : undefined,
                red_streak_main: ciData.red_streak_main,
                latest_main: ciData.latest_main,
                failures_7d: ciData.failures_7d,
                runs_sampled: ciData.runs_sampled,
                summary: ciData.summary,
                overview: ciData.overview,
                workflows: slimWorkflows,
                problems: Array.isArray(ciData.problems) ? ciData.problems.slice(0, 10) : [],
                catalog: slimCatalog,
              },
            },
          }
        : {}),
      ...(schedData ? { scheduled: { data: { workflows: Array.isArray(schedData.workflows) ? schedData.workflows.slice(0, 64) : [] } } } : {}),
      ...(opsData?.releases ? { ops: { data: { releases: opsData.releases } } } : {}),
    },
  };
}

async function resolveActiveBoardPath(store: Store, repositoryId: string, explicit?: string | null): Promise<string | null> {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const [row] = await store.pg.sql`
    SELECT j.active_path
      FROM public_board_jobs j
      LEFT JOIN repositories r ON r.id = j.repository_id
     WHERE j.repository_id = ${repositoryId} AND j.active_path IS NOT NULL
     ORDER BY CASE WHEN r.account_id = j.account_id THEN 0 ELSE 1 END, j.last_collected_at DESC NULLS LAST
     LIMIT 1`;
  return typeof row?.active_path === 'string' && row.active_path.trim() ? row.active_path.trim() : null;
}

async function readPublishedBoardSnapshotRaw(activePath: string | null): Promise<unknown | null> {
  if (!activePath) return null;
  const snapPath = join(activePath, 'board/data/snapshot.json');
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    fh = await open(snapPath, flags);
    const info = await fh.stat();
    if (!info.isFile() || info.size <= 0 || info.size > MAX_ARCHIVE_SOURCE_SNAPSHOT_BYTES) return null;
    const bytes = await fh.readFile();
    if (bytes.length > MAX_ARCHIVE_SOURCE_SNAPSHOT_BYTES) return null;
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function captureBoardReportArchiveSnapshotWithStage(
  store: Store,
  repositoryId: string,
  options: {
    activePath?: string | null;
    boardDirectory?: string;
    periodKey?: string;
    filterGroups?: BoardReportFilterGroups;
    embeddedWidgets?: BoardReportEmbeddedWidget[];
    existingArchivedWidgets?: BoardArchivedWidgetRecord[];
    nowMs?: number;
    skipDelivery?: boolean;
    skipWidgets?: boolean;
  } = {},
): Promise<{ snapshot: BoardReportArchiveSnapshot | null; staged: StagedWidgetArchive[] }> {
  let stagedToClean: StagedWidgetArchive[] = [];
  try {
    const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
    const [activePath, settings] = await Promise.all([
      resolveActiveBoardPath(store, repositoryId, options.activePath),
      options.filterGroups && options.embeddedWidgets !== undefined
        ? Promise.resolve(null)
        : readBoardReportSettings(store, repositoryId),
    ]);
    const filterGroups = options.filterGroups ?? settings?.filter_groups ?? { prs: [], issues: [] };
    const embeddedWidgets = options.embeddedWidgets ?? settings?.defaults.embedded_widgets ?? [];
    const existingArchivedBySlug = new Map(
      (options.existingArchivedWidgets ?? [])
        .filter(rec => rec && rec.status === 'archived')
        .map(rec => [String(rec.slug || '').trim().toLowerCase(), rec]),
    );
    const redactor = configuredRedactor(store, repositoryId);
    const redactorValues = collectRedactorValues(store, repositoryId);

    const [rawSnap, extensionSummaries, widgetStage, deliveryPair] = await Promise.all([
      readPublishedBoardSnapshotRaw(activePath),
      readPublishedExtensionSummaries(store, repositoryId, activePath),
      (async (): Promise<{ records: BoardArchivedWidgetRecord[]; staged: StagedWidgetArchive[] }> => {
        if (options.skipWidgets || !options.boardDirectory || !options.periodKey || !embeddedWidgets.length) {
          return { records: options.existingArchivedWidgets ? [...options.existingArchivedWidgets] : [], staged: [] };
        }
        try {
          const exts = await listBoardExtensions(store, repositoryId);
          const extBySlug = new Map(exts.filter(e => e.enabled && !RESERVED_SLUGS.has(e.slug)).map(e => [e.slug, e]));
          const preservedOrSkippedByIdx = new Map<number, BoardArchivedWidgetRecord>();
          const reqItems: Array<{ idx: number; item: WidgetArchiveRequestItem }> = [];
          embeddedWidgets.forEach((w, idx) => {
            const cleanSlug = String(w.slug || '').trim().toLowerCase();
            // Never re-archive widgets that were already immutably archived for this sealed period.
            const alreadyArchived = existingArchivedBySlug.get(cleanSlug);
            if (alreadyArchived) {
              preservedOrSkippedByIdx.set(idx, alreadyArchived);
              return;
            }
            const ext = extBySlug.get(cleanSlug);
            if (!ext) {
              preservedOrSkippedByIdx.set(idx, {
                id: w.id,
                slug: cleanSlug,
                tab_title: cleanSlug,
                title: w.title || cleanSlug,
                entry: w.entry || '',
                placement: w.placement,
                ...(w.height !== undefined ? { height: w.height } : {}),
                routing_mode: 'static',
                archive_base_path: null,
                file_count: 0,
                total_bytes: 0,
                status: 'skipped_not_found',
                reason: 'extension_disabled_or_missing',
              });
              return;
            }
            reqItems.push({
              idx,
              item: {
                id: w.id,
                slug: cleanSlug,
                tab_title: ext.title || cleanSlug,
                title: w.title || ext.title || cleanSlug,
                entry: w.entry || '',
                placement: w.placement,
                ...(w.height !== undefined ? { height: w.height } : {}),
                routing_mode: ext.routing_mode === 'spa' ? 'spa' : 'static',
              },
            });
          });
          const stagedRes = reqItems.length
            ? await stageMountedWidgetsForPeriod({
                boardDirectory: options.boardDirectory,
                repositoryId,
                periodKey: options.periodKey,
                activePath,
                widgets: reqItems.map(r => r.item),
                redactorValues,
                existingArchivedRecords: options.existingArchivedWidgets,
              })
            : { records: [], staged: [] };
          const out: BoardArchivedWidgetRecord[] = [];
          let activeCursor = 0;
          for (let idx = 0; idx < embeddedWidgets.length; idx++) {
            const fixed = preservedOrSkippedByIdx.get(idx);
            if (fixed) out.push(fixed);
            else if (stagedRes.records[activeCursor]) out.push(stagedRes.records[activeCursor++]!);
          }
          return { records: out, staged: stagedRes.staged };
        } catch {
          return { records: options.existingArchivedWidgets ? [...options.existingArchivedWidgets] : [], staged: [] };
        }
      })(),
      options.skipDelivery
        ? Promise.resolve({ d7: null, d30: null, sampledAt: null })
        : (async () => {
            try {
              const [snap7d, snap30d, trend] = await Promise.all([
                getRepositoryDeliverySnapshot(store, repositoryId, { window: '7d' }),
                getRepositoryDeliverySnapshot(store, repositoryId, { window: '30d' }),
                getRepositoryDeliveryTimeseries(store, repositoryId, { window: '180d' }),
              ]);
              return {
                d7: sanitizeDeliverySnapshotForPublicBoard(snap7d, trend) as unknown as Record<string, unknown>,
                d30: sanitizeDeliverySnapshotForPublicBoard(snap30d, trend) as unknown as Record<string, unknown>,
                sampledAt: typeof snap7d.sampled_at === 'string' ? snap7d.sampled_at : null,
              };
            } catch {
              return { d7: null, d30: null, sampledAt: null };
            }
          })(),
    ]);

    const archivedWidgets = widgetStage.records;
    stagedToClean = widgetStage.staged;

    if (!rawSnap && !deliveryPair.d7 && !deliveryPair.d30 && !extensionSummaries.length && !archivedWidgets.length) {
      await cleanupStagedWidgetArchives(stagedToClean);
      return { snapshot: null, staged: [] };
    }

    const tiers = [
      { maxItems: 200, maxTrendDays: 365, includeCalendar: true },
      { maxItems: 100, maxTrendDays: 120, includeCalendar: true },
      { maxItems: 50, maxTrendDays: 60, includeCalendar: false },
    ];
    for (const tier of tiers) {
      const snapshotSlice = extractArchiveSnapshotSlice(rawSnap, tier);
      if (!snapshotSlice && !deliveryPair.d7 && !deliveryPair.d30 && !extensionSummaries.length && !archivedWidgets.length) {
        await cleanupStagedWidgetArchives(stagedToClean);
        return { snapshot: null, staged: [] };
      }
      const rawCandidate: BoardReportArchiveSnapshot = {
        captured_at: nowIso,
        snapshot_generated_at: typeof (rawSnap as Record<string, unknown> | null)?.generated_at === 'string'
          ? String((rawSnap as Record<string, unknown>).generated_at)
          : null,
        delivery_sampled_at: deliveryPair.sampledAt,
        filter_groups: filterGroups,
        extension_summaries: extensionSummaries,
        ...(archivedWidgets.length ? { archived_widgets: archivedWidgets } : {}),
        snapshot_slice: snapshotSlice,
        delivery_7d: deliveryPair.d7,
        delivery_30d: deliveryPair.d30,
      };
      const sanitized = publicContent(rawCandidate, redactor) as BoardReportArchiveSnapshot;
      const bytes = Buffer.from(JSON.stringify(sanitized), 'utf8');
      if (bytes.length <= BOARD_REPORT_LIMITS.max_archive_snapshot_bytes) {
        if (!scanPublicBoardBuffer(bytes, 'archive-snapshot.json', redactorValues)) {
          return { snapshot: sanitized, staged: widgetStage.staged };
        }
        // Fail closed on unexpected secret pattern in raw snapshot slice: preserve clean extension summaries only if non-empty.
        if (!extensionSummaries.length && !archivedWidgets.length) {
          await cleanupStagedWidgetArchives(stagedToClean);
          return { snapshot: null, staged: [] };
        }
        const fallbackClean = publicContent({
          captured_at: nowIso,
          snapshot_generated_at: rawCandidate.snapshot_generated_at,
          delivery_sampled_at: rawCandidate.delivery_sampled_at,
          filter_groups: filterGroups,
          extension_summaries: extensionSummaries,
          ...(archivedWidgets.length ? { archived_widgets: archivedWidgets } : {}),
          snapshot_slice: null,
          delivery_7d: null,
          delivery_30d: null,
        }, redactor) as BoardReportArchiveSnapshot;
        const fallbackBytes = Buffer.from(JSON.stringify(fallbackClean), 'utf8');
        if (scanPublicBoardBuffer(fallbackBytes, 'archive-snapshot.json', redactorValues)) {
          await cleanupStagedWidgetArchives(stagedToClean);
          return { snapshot: null, staged: [] };
        }
        return { snapshot: fallbackClean, staged: widgetStage.staged };
      }
    }
    await cleanupStagedWidgetArchives(stagedToClean);
    return { snapshot: null, staged: [] };
  } catch {
    await cleanupStagedWidgetArchives(stagedToClean);
    return { snapshot: null, staged: [] };
  }
}

export async function captureBoardReportArchiveSnapshot(
  store: Store,
  repositoryId: string,
  options: {
    activePath?: string | null;
    boardDirectory?: string;
    periodKey?: string;
    filterGroups?: BoardReportFilterGroups;
    embeddedWidgets?: BoardReportEmbeddedWidget[];
    existingArchivedWidgets?: BoardArchivedWidgetRecord[];
    nowMs?: number;
    skipDelivery?: boolean;
    skipWidgets?: boolean;
  } = {},
): Promise<BoardReportArchiveSnapshot | null> {
  const { snapshot, staged } = await captureBoardReportArchiveSnapshotWithStage(store, repositoryId, options);
  try {
    if (snapshot && staged.length) {
      await publishStagedWidgetArchives(staged);
    }
    return snapshot;
  } finally {
    await cleanupStagedWidgetArchives(staged);
  }
}

function mergeArchivedWidgets(
  existingWidgets: readonly BoardArchivedWidgetRecord[] | undefined,
  freshWidgets: readonly BoardArchivedWidgetRecord[] | undefined,
): { widgets: BoardArchivedWidgetRecord[] | undefined; improved: boolean; newlyArchivedSlugs: Set<string> } {
  const existingList = existingWidgets ?? [];
  const freshList = freshWidgets ?? [];
  if (!freshList.length) {
    return {
      widgets: existingList.length ? [...existingList] : undefined,
      improved: false,
      newlyArchivedSlugs: new Set(),
    };
  }
  if (!existingList.length) {
    const newlyArchivedSlugs = new Set(
      freshList.filter(w => w.status === 'archived').map(w => String(w.slug || '').trim().toLowerCase()),
    );
    return { widgets: [...freshList], improved: true, newlyArchivedSlugs };
  }
  const freshArchivedBySlug = new Map<string, BoardArchivedWidgetRecord>();
  for (const fw of freshList) {
    const slug = String(fw.slug || '').trim().toLowerCase();
    if (fw.status === 'archived' && !freshArchivedBySlug.has(slug)) {
      freshArchivedBySlug.set(slug, fw);
    }
  }
  let improved = false;
  const newlyArchivedSlugs = new Set<string>();
  const merged: BoardArchivedWidgetRecord[] = existingList.map(ew => {
    const slug = String(ew.slug || '').trim().toLowerCase();
    if (ew.status === 'archived') return ew;
    const upgraded = freshArchivedBySlug.get(slug);
    if (upgraded) {
      improved = true;
      newlyArchivedSlugs.add(slug);
      return {
        ...upgraded,
        id: ew.id,
        title: ew.title || upgraded.title,
        entry: ew.entry || upgraded.entry,
        placement: ew.placement,
        ...(ew.height !== undefined ? { height: ew.height } : {}),
      };
    }
    return ew;
  });
  return { widgets: merged.length ? merged : undefined, improved, newlyArchivedSlugs };
}

function mergeArchiveSnapshots(
  store: Store,
  repositoryId: string,
  existing: BoardReportArchiveSnapshot | null,
  fresh: BoardReportArchiveSnapshot | null,
): { merged: BoardReportArchiveSnapshot | null; improved: boolean; newlyArchivedSlugs: Set<string> } {
  if (!fresh) return { merged: existing, improved: false, newlyArchivedSlugs: new Set() };
  if (!existing) {
    const newlyArchivedSlugs = new Set(
      (fresh.archived_widgets ?? [])
        .filter(w => w.status === 'archived')
        .map(w => String(w.slug || '').trim().toLowerCase()),
    );
    return { merged: fresh, improved: true, newlyArchivedSlugs };
  }
  const tookSnap = !existing.snapshot_slice && Boolean(fresh.snapshot_slice);
  const tookD7 = !existing.delivery_7d && Boolean(fresh.delivery_7d);
  const tookD30 = !existing.delivery_30d && Boolean(fresh.delivery_30d);
  const tookExt = !existing.snapshot_slice && !existing.extension_summaries.length && fresh.extension_summaries.length > 0;
  const widgetMerge = mergeArchivedWidgets(existing.archived_widgets, fresh.archived_widgets);
  const tookWidgets = widgetMerge.improved;
  if (!tookSnap && !tookD7 && !tookD30 && !tookExt && !tookWidgets) {
    return { merged: existing, improved: false, newlyArchivedSlugs: new Set() };
  }
  const merged: BoardReportArchiveSnapshot = {
    captured_at: existing.captured_at,
    snapshot_generated_at: existing.snapshot_generated_at ?? fresh.snapshot_generated_at,
    delivery_sampled_at: existing.delivery_sampled_at ?? fresh.delivery_sampled_at,
    filter_groups: existing.filter_groups,
    extension_summaries: existing.extension_summaries.length ? existing.extension_summaries : fresh.extension_summaries,
    ...(widgetMerge.widgets?.length ? { archived_widgets: widgetMerge.widgets } : {}),
    snapshot_slice: existing.snapshot_slice ?? fresh.snapshot_slice,
    delivery_7d: existing.delivery_7d ?? fresh.delivery_7d,
    delivery_30d: existing.delivery_30d ?? fresh.delivery_30d,
  };
  const bytes = Buffer.from(JSON.stringify(merged), 'utf8');
  if (bytes.length > BOARD_REPORT_LIMITS.max_archive_snapshot_bytes) {
    return { merged: existing, improved: false, newlyArchivedSlugs: new Set() };
  }
  if (scanPublicBoardBuffer(bytes, 'archive-snapshot.json', collectRedactorValues(store, repositoryId))) {
    return { merged: existing, improved: false, newlyArchivedSlugs: new Set() };
  }
  return { merged, improved: true, newlyArchivedSlugs: widgetMerge.newlyArchivedSlugs };
}

const MAX_DISMISSED_LINEAGES = 200;

function weeklyOriginDismissKey(originPeriodKey: string, originItemId: string): string {
  return `wp-origin:${originPeriodKey}:${originItemId}`;
}

function normalizeDismissedLineagesSafe(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : safeJsonParse(raw);
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (typeof entry !== 'string') continue;
    const clean = entry.trim();
    if (!clean || clean.length > 120 || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_DISMISSED_LINEAGES) break;
  }
  return out;
}

function collectPresentLineages(content: {
  legacy_issues: BoardReportTaskItem[];
  weekly_plan?: BoardReportWeeklyItem[];
  quality_tasks: BoardReportTaskItem[];
  ecosystem_section: BoardReportEcosystemSection;
  custom_sections: BoardReportCustomSection[];
}): Set<string> {
  const present = new Set<string>();
  for (const it of content.legacy_issues) present.add(it.lineage_id || it.id);
  for (const it of content.weekly_plan ?? []) {
    if (it.origin_period_key && it.origin_item_id) {
      present.add(weeklyOriginDismissKey(it.origin_period_key, it.origin_item_id));
    }
  }
  for (const it of content.quality_tasks) present.add(it.lineage_id || it.id);
  for (const it of content.ecosystem_section.items) present.add(it.lineage_id || it.id);
  for (const sec of content.custom_sections) {
    present.add(sec.lineage_id || sec.id);
    for (const it of sec.items) present.add(it.lineage_id || it.id);
  }
  return present;
}

function computeNextDraftDismissedLineages(
  existingDismissed: readonly string[],
  previousDraft: BoardReportPeriodView,
  nextContent: {
    legacy_issues: BoardReportTaskItem[];
    weekly_plan: BoardReportWeeklyItem[];
    quality_tasks: BoardReportTaskItem[];
    ecosystem_section: BoardReportEcosystemSection;
    custom_sections: BoardReportCustomSection[];
  },
): string[] {
  const nextPresent = collectPresentLineages(nextContent);
  const dismissed = new Set<string>();
  for (const lin of existingDismissed) {
    if (!nextPresent.has(lin)) dismissed.add(lin);
  }
  const checkRemoved = (lin: string, wasInherited: boolean) => {
    if (wasInherited && !nextPresent.has(lin)) dismissed.add(lin);
  };
  for (const it of previousDraft.legacy_issues) checkRemoved(it.lineage_id || it.id, Boolean(it.inherited_from));
  for (const it of previousDraft.weekly_plan) {
    if (it.origin_period_key && it.origin_item_id) {
      checkRemoved(weeklyOriginDismissKey(it.origin_period_key, it.origin_item_id), true);
    }
  }
  for (const it of previousDraft.quality_tasks) checkRemoved(it.lineage_id || it.id, Boolean(it.inherited_from));
  for (const it of previousDraft.ecosystem_section.items) checkRemoved(it.lineage_id || it.id, Boolean(it.inherited_from));
  for (const sec of previousDraft.custom_sections) {
    checkRemoved(sec.lineage_id || sec.id, Boolean(sec.inherited_from || sec.lineage_id));
    for (const it of sec.items) checkRemoved(it.lineage_id || it.id, Boolean(it.inherited_from));
  }
  return Array.from(dismissed).slice(-MAX_DISMISSED_LINEAGES);
}

function measureReportPayloadBytes(payload: {
  period_key: string;
  period_label: string;
  health_status: BoardReportHealthStatus;
  executive_summary: string;
  highlights: BoardReportHighlights;
  legacy_issues: BoardReportTaskItem[];
  weekly_plan: BoardReportWeeklyItem[];
  next_week_plan: BoardReportNextWeekItem[];
  quality_tasks: BoardReportTaskItem[];
  ecosystem_section: BoardReportEcosystemSection;
  custom_sections: BoardReportCustomSection[];
}): number {
  return Buffer.byteLength(JSON.stringify(payload), 'utf8');
}

function mapNextWeekPlanToWeeklyItems(
  source: BoardReportPeriodView,
  options: { locked: boolean },
): BoardReportWeeklyItem[] {
  return source.next_week_plan.map(item => {
    const noteParts: string[] = [];
    if (item.target) noteParts.push(`目标：${item.target}`);
    if (item.owner) noteParts.push(`负责：${item.owner}`);
    return {
      id: `wp_${randomId().slice(0, 12)}`,
      title: item.title,
      status: options.locked ? ('in_progress' as const) : ('not_started' as const),
      progress: 0,
      note: noteParts.join(' · ').slice(0, BOARD_REPORT_LIMITS.max_note_length),
      refs: [],
      ...(options.locked ? { locked_plan: true } : {}),
      origin_period_key: source.period_key,
      origin_item_id: item.id,
      original_title: item.title,
      original_target: item.target,
      original_owner: item.owner,
    };
  });
}

function appendMissingNextWeekPlanItems(
  existingWeekly: BoardReportWeeklyItem[],
  source: BoardReportPeriodView | null,
  options: { locked: boolean; dismissedSet?: ReadonlySet<string> },
): { weekly: BoardReportWeeklyItem[]; added: number } {
  if (!source || !source.next_week_plan.length) {
    return { weekly: existingWeekly, added: 0 };
  }
  const seenOrigin = new Set<string>();
  for (const item of existingWeekly) {
    if (item.origin_period_key && item.origin_item_id) {
      seenOrigin.add(`${item.origin_period_key}\0${item.origin_item_id}`);
    }
  }
  const mapped = mapNextWeekPlanToWeeklyItems(source, options);
  const nextWeekly = [...existingWeekly];
  let added = 0;
  for (const item of mapped) {
    if (nextWeekly.length >= BOARD_REPORT_LIMITS.max_weekly_plan_items) break;
    const key = `${item.origin_period_key}\0${item.origin_item_id}`;
    if (seenOrigin.has(key)) continue;
    if (
      options.dismissedSet
      && item.origin_period_key
      && item.origin_item_id
      && options.dismissedSet.has(weeklyOriginDismissKey(item.origin_period_key, item.origin_item_id))
    ) {
      continue;
    }
    seenOrigin.add(key);
    nextWeekly.push(item);
    added++;
  }
  return { weekly: nextWeekly, added };
}

function fitRolloverPayloadWithinLimit(input: {
  period_key: string;
  period_label: string;
  legacy_issues: BoardReportTaskItem[];
  weekly_plan: BoardReportWeeklyItem[];
  quality_tasks: BoardReportTaskItem[];
  ecosystem_section: BoardReportEcosystemSection;
  custom_sections: BoardReportCustomSection[];
  maxBytes?: number;
}): {
  legacy_issues: BoardReportTaskItem[];
  weekly_plan: BoardReportWeeklyItem[];
  quality_tasks: BoardReportTaskItem[];
  ecosystem_section: BoardReportEcosystemSection;
  custom_sections: BoardReportCustomSection[];
  trimmed_fields: string[];
} {
  let { legacy_issues, weekly_plan, quality_tasks, ecosystem_section, custom_sections } = input;
  const maxBytes = input.maxBytes ?? BOARD_REPORT_LIMITS.max_payload_bytes;
  const trimmed_fields: string[] = [];
  const fits = () => Buffer.byteLength(JSON.stringify({
    period_key: input.period_key,
    period_label: input.period_label,
    health_status: 'on_track',
    executive_summary: '',
    highlights: { prs: [], issues: [] },
    legacy_issues,
    weekly_plan,
    next_week_plan: [],
    quality_tasks,
    ecosystem_section,
    custom_sections,
  }), 'utf8') <= maxBytes;

  if (fits()) return { legacy_issues, weekly_plan, quality_tasks, ecosystem_section, custom_sections, trimmed_fields };

  // Tier 1: drop duplicated note text on rolled-over weekly_plan items (original_target & original_owner remain intact).
  if (weekly_plan.some(item => item.locked_plan && item.note)) {
    weekly_plan = weekly_plan.map(item => (item.locked_plan ? { ...item, note: '' } : item));
    trimmed_fields.push('weekly_plan_notes');
    if (fits()) return { legacy_issues, weekly_plan, quality_tasks, ecosystem_section, custom_sections, trimmed_fields };
  }

  // Tier 2: clear carried custom_sections & ecosystem_section content while retaining section structure.
  if (
    custom_sections.some(sec => sec.badges.length || sec.items.length || sec.markdown)
    || ecosystem_section.badges.length || ecosystem_section.items.length || ecosystem_section.markdown
  ) {
    custom_sections = custom_sections.map(sec => ({ ...sec, badges: [], items: [], markdown: '' }));
    ecosystem_section = { layout: ecosystem_section.layout, badges: [], items: [], markdown: '' };
    trimmed_fields.push('custom_sections_content');
    if (fits()) return { legacy_issues, weekly_plan, quality_tasks, ecosystem_section, custom_sections, trimmed_fields };
  }

  // Tier 3: trim carried legacy_issues / quality_tasks notes, then omit carried tasks (still archived in source).
  if (legacy_issues.some(it => it.note) || quality_tasks.some(it => it.note)) {
    legacy_issues = legacy_issues.map(it => ({ ...it, note: '' }));
    quality_tasks = quality_tasks.map(it => ({ ...it, note: '' }));
    trimmed_fields.push('carried_task_notes');
    if (fits()) return { legacy_issues, weekly_plan, quality_tasks, ecosystem_section, custom_sections, trimmed_fields };
  }
  if (legacy_issues.length || quality_tasks.length) {
    legacy_issues = [];
    quality_tasks = [];
    trimmed_fields.push('carried_tasks');
    if (fits()) return { legacy_issues, weekly_plan, quality_tasks, ecosystem_section, custom_sections, trimmed_fields };
  }

  // Tier 4: omit redundant original_title when identical to title (normalizeWeeklyPlanSafe reconstructs it on read).
  weekly_plan = weekly_plan.map(item => {
    if (!item.locked_plan || item.original_title !== item.title) return item;
    const { original_title: _dup, ...rest } = item;
    return rest;
  });
  return { legacy_issues, weekly_plan, quality_tasks, ecosystem_section, custom_sections, trimmed_fields };
}

const CLOSED_CUSTOM_STATUS_RE = /^(?:已完成|已关闭|已取消|已毕业|已终止|done|closed|completed|cancelled)$/i;

function isClosedCustomItem(item: BoardReportCustomItem): boolean {
  return item.closed === true || CLOSED_CUSTOM_STATUS_RE.test(String(item.status_label || '').trim());
}

function buildInheritedDraftContent(
  source: BoardReportPeriodView,
  options: { clearSectionContent?: boolean; markUntouched?: boolean } = {},
): {
  legacy_issues: BoardReportTaskItem[];
  quality_tasks: BoardReportTaskItem[];
  ecosystem_section: BoardReportEcosystemSection;
  custom_sections: BoardReportCustomSection[];
} {
  const clear = options.clearSectionContent === true;
  const markUntouched = options.markUntouched !== false;
  const srcKey = source.period_key;

  const legacy_issues: BoardReportTaskItem[] = clear
    ? []
    : source.legacy_issues
        .filter(it => it.status !== 'done' && it.status !== 'closed')
        .map(it => ({
          id: it.id,
          title: it.title,
          status: it.status,
          progress: it.progress,
          owner: it.owner,
          note: it.note,
          refs: [...it.refs],
          lineage_id: it.lineage_id || it.id,
          inherited_from: srcKey,
          ...(markUntouched ? { inherited_untouched: true } : {}),
        }));

  const quality_tasks: BoardReportTaskItem[] = clear
    ? []
    : source.quality_tasks
        .filter(it => it.status !== 'done' && it.status !== 'closed')
        .map(it => ({
          id: it.id,
          title: it.title,
          status: it.status,
          progress: it.progress,
          owner: it.owner,
          note: it.note,
          refs: [...it.refs],
          lineage_id: it.lineage_id || it.id,
          inherited_from: srcKey,
          ...(markUntouched ? { inherited_untouched: true } : {}),
        }));

  const ecoItems: BoardReportCustomItem[] = clear
    ? []
    : source.ecosystem_section.items
        .filter(it => !isClosedCustomItem(it))
        .map(it => ({
          id: it.id,
          title: it.title,
          status_label: it.status_label,
          tone: it.tone,
          detail: it.detail,
          owner: it.owner,
          url: it.url,
          lineage_id: it.lineage_id || it.id,
          inherited_from: srcKey,
          ...(markUntouched ? { inherited_untouched: true } : {}),
        }));
  const ecoMarkdown = clear ? '' : source.ecosystem_section.markdown;
  const ecoHasDraft = source.ecosystem_section.layout === 'markdown' ? ecoMarkdown.trim().length > 0 : ecoItems.length > 0;
  const ecosystem_section: BoardReportEcosystemSection = {
    layout: source.ecosystem_section.layout,
    badges: clear ? [] : source.ecosystem_section.badges.map(b => ({ ...b })),
    items: ecoItems,
    markdown: ecoMarkdown,
    ...(ecoHasDraft ? { inherited_from: srcKey, ...(markUntouched ? { inherited_untouched: true } : {}) } : {}),
  };

  const custom_sections: BoardReportCustomSection[] = source.custom_sections.map(sec => {
    const cf = sec.carry_forward !== false;
    const lineage_id = sec.lineage_id || sec.id;
    if (clear || !cf) {
      return {
        id: sec.id,
        title: sec.title,
        subtitle: sec.subtitle,
        enabled: sec.enabled,
        layout: sec.layout,
        carry_forward: cf,
        lineage_id,
        badges: [],
        items: [],
        markdown: '',
      };
    }
    const items: BoardReportCustomItem[] = sec.items
      .filter(it => !isClosedCustomItem(it))
      .map(it => ({
        id: it.id,
        title: it.title,
        status_label: it.status_label,
        tone: it.tone,
        detail: it.detail,
        owner: it.owner,
        url: it.url,
        lineage_id: it.lineage_id || it.id,
        inherited_from: srcKey,
        ...(markUntouched ? { inherited_untouched: true } : {}),
      }));
    const hasDraft = sec.layout === 'markdown' ? sec.markdown.trim().length > 0 : items.length > 0;
    return {
      id: sec.id,
      title: sec.title,
      subtitle: sec.subtitle,
      enabled: sec.enabled,
      layout: sec.layout,
      carry_forward: true,
      lineage_id,
      ...(hasDraft ? { inherited_from: srcKey, ...(markUntouched ? { inherited_untouched: true } : {}) } : {}),
      badges: sec.badges.map(b => ({ ...b })),
      items,
      markdown: sec.markdown,
    };
  });

  return { legacy_issues, quality_tasks, ecosystem_section, custom_sections };
}

function clearUntouchedFlags(content: {
  legacy_issues: BoardReportTaskItem[];
  quality_tasks: BoardReportTaskItem[];
  ecosystem_section: BoardReportEcosystemSection;
  custom_sections: BoardReportCustomSection[];
}): {
  legacy_issues: BoardReportTaskItem[];
  quality_tasks: BoardReportTaskItem[];
  ecosystem_section: BoardReportEcosystemSection;
  custom_sections: BoardReportCustomSection[];
} {
  const cleanTask = (it: BoardReportTaskItem): BoardReportTaskItem => {
    const { inherited_untouched: _u, ...rest } = it;
    return rest;
  };
  const cleanCustomItem = (it: BoardReportCustomItem): BoardReportCustomItem => {
    const { inherited_untouched: _u, ...rest } = it;
    return rest;
  };
  const { inherited_untouched: _eu, ...ecoRest } = content.ecosystem_section;
  return {
    legacy_issues: content.legacy_issues.map(cleanTask),
    quality_tasks: content.quality_tasks.map(cleanTask),
    ecosystem_section: {
      ...ecoRest,
      items: content.ecosystem_section.items.map(cleanCustomItem),
    },
    custom_sections: content.custom_sections.map(sec => {
      const { inherited_untouched: _su, ...secRest } = sec;
      return {
        ...secRest,
        items: sec.items.map(cleanCustomItem),
      };
    }),
  };
}

function stripEditorOnlyFieldsForPublic(report: BoardReportPeriodView): Omit<BoardReportPeriodView, 'repository_id' | 'updated_by' | 'sealed_by' | 'started_by'> {
  const stripTask = (it: BoardReportTaskItem): BoardReportTaskItem => {
    const { lineage_id: _l, inherited_from: _f, inherited_untouched: _u, ...rest } = it;
    return rest;
  };
  const stripCustomItem = (it: BoardReportCustomItem): BoardReportCustomItem => {
    const { lineage_id: _l, inherited_from: _f, inherited_untouched: _u, ...rest } = it;
    return rest;
  };
  const { inherited_from: _ef, inherited_untouched: _eu, ...ecoRest } = report.ecosystem_section;
  return {
    period_key: report.period_key,
    period_label: report.period_label,
    health_status: report.health_status,
    cycle_state: report.cycle_state,
    started_at: report.started_at,
    executive_summary: report.executive_summary,
    highlights: report.highlights,
    legacy_issues: report.legacy_issues.map(stripTask),
    weekly_plan: report.weekly_plan,
    next_week_plan: report.next_week_plan,
    quality_tasks: report.quality_tasks.map(stripTask),
    ecosystem_section: {
      ...ecoRest,
      items: report.ecosystem_section.items.map(stripCustomItem),
    },
    custom_sections: report.custom_sections
      .filter(sec => sec.enabled !== false)
      .map(sec => {
        const { carry_forward: _cf, lineage_id: _l, inherited_from: _f, inherited_untouched: _u, ...secRest } = sec;
        return {
          ...secRest,
          items: sec.items.map(stripCustomItem),
        };
      }),
    roadmap_snapshot: report.roadmap_snapshot,
    archive_snapshot: report.archive_snapshot,
    period_locked: report.period_locked,
    period_lock_reason: report.period_lock_reason,
    locks_at: report.locks_at,
    sealed_at: report.sealed_at,
    next_week_plan_locked: report.next_week_plan_locked,
    next_week_plan_lock_reason: report.next_week_plan_lock_reason,
    revision: report.revision,
    created_at: report.created_at,
    updated_at: report.updated_at,
  };
}

async function provisionNextDraftTx(
  sql: Parameters<Parameters<Store['pg']['transaction']>[0]>[0],
  store: Store,
  repositoryId: string,
  source: BoardReportPeriodView,
  now: Date,
  actorId: string,
): Promise<{ periodKey: string | null; created: boolean }> {
  const nextKey = nextIsoWeekKey(source.period_key);
  if (!nextKey) return { periodKey: null, created: false };
  const [exists] = await sql`
    SELECT 1 AS hit FROM public_board_reports
     WHERE repository_id=${repositoryId} AND period_key=${nextKey}
     LIMIT 1`;
  if (exists) return { periodKey: nextKey, created: false };
  const [counted] = await sql`SELECT count(*)::int AS count FROM public_board_reports WHERE repository_id=${repositoryId}`;
  if (Number(counted?.count ?? 0) >= BOARD_REPORT_LIMITS.max_periods_per_repo) {
    return { periodKey: null, created: false };
  }
  const nextLabel = isoWeekDateSpanLabel(nextKey);
  const inherited = buildInheritedDraftContent(source, { markUntouched: true });
  const initialWeekly = mapNextWeekPlanToWeeklyItems(source, { locked: false });
  const fitted = fitRolloverPayloadWithinLimit({
    period_key: nextKey,
    period_label: nextLabel,
    legacy_issues: inherited.legacy_issues,
    weekly_plan: initialWeekly,
    quality_tasks: inherited.quality_tasks,
    ecosystem_section: inherited.ecosystem_section,
    custom_sections: inherited.custom_sections,
    maxBytes: DRAFT_MAX_PAYLOAD_BYTES,
  });
  try {
    assertCleanPayload(store, repositoryId, {
      period_key: nextKey,
      period_label: nextLabel,
      health_status: 'on_track',
      executive_summary: '',
      highlights: { prs: [], issues: [] },
      legacy_issues: fitted.legacy_issues,
      weekly_plan: fitted.weekly_plan,
      next_week_plan: [],
      quality_tasks: fitted.quality_tasks,
      ecosystem_section: fitted.ecosystem_section,
      custom_sections: fitted.custom_sections,
    }, { maxBytes: DRAFT_MAX_PAYLOAD_BYTES });
  } catch {
    return { periodKey: null, created: false };
  }
  await sql`
    INSERT INTO public_board_reports
      (repository_id, period_key, period_label, health_status, cycle_state, executive_summary,
       highlights_json, legacy_issues_json, weekly_plan_json, next_week_plan_json, quality_tasks_json,
       ecosystem_section_json, custom_sections_json, roadmap_snapshot_json, dismissed_lineages_json, revision, created_at, updated_at, updated_by)
    VALUES
      (${repositoryId}, ${nextKey}, ${nextLabel}, 'on_track', 'draft', '',
       '{"prs":[],"issues":[]}', ${JSON.stringify(fitted.legacy_issues)}, ${JSON.stringify(fitted.weekly_plan)}, '[]',
       ${JSON.stringify(fitted.quality_tasks)}, ${JSON.stringify(fitted.ecosystem_section)},
       ${JSON.stringify(fitted.custom_sections)}, NULL, '[]', 1, ${now}, ${now}, ${actorId})
    ON CONFLICT (repository_id, period_key) DO NOTHING`;
  return { periodKey: nextKey, created: true };
}

export async function rolloverBoardReportPeriod(
  store: Store,
  repositoryId: string,
  rawTargetPeriodKey: string,
  rawInput: unknown,
  actorId: string,
  options: { activePath?: string | null; boardDirectory?: string; nowMs?: number } = {},
): Promise<{
  report: BoardReportPeriodView;
  source_period_key: string | null;
  carried_items: number;
  carried_sections: number;
  trimmed_fields?: string[];
}> {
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

  if (requestedSource && (
    requestedSource === targetPeriodKey
    || (ISO_WEEK_PERIOD_RE.test(requestedSource) && ISO_WEEK_PERIOD_RE.test(targetPeriodKey) && requestedSource > targetPeriodKey)
  )) {
    return fail(400, 'invalid_board_report_rollover_source', 'source_period_key');
  }

  const nowMs = options.nowMs ?? Date.now();
  const schedule = readBoardReportSchedule(store);
  // Always prepare snapshot for the immediately preceding latest non-draft period superseded by targetPeriodKey.
  const preCapturedPrior = await prepareSupersededPeriodSnapshot(
    store,
    repositoryId,
    targetPeriodKey,
    nowMs,
    schedule,
    options.activePath,
    options.boardDirectory,
  );

  let rolled: {
    report: BoardReportPeriodView;
    source_period_key: string | null;
    carried_items: number;
    carried_sections: number;
    trimmed_fields?: string[];
  };
  try {
    rolled = await store.pg.transaction(async sql => {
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
      const [newerThanTarget] = await sql`
        SELECT 1 AS hit FROM public_board_reports
         WHERE repository_id=${repositoryId} AND period_key > ${targetPeriodKey} AND cycle_state <> 'draft'
         LIMIT 1`;
      const existingProjected = projectReportRow(existingTarget, {
        hasNewerPeriod: Boolean(newerThanTarget),
        nowMs,
        schedule,
      });
      if (existingProjected.period_locked) {
        return fail(409, 'board_report_period_locked', 'period_key', {
          reason: existingProjected.period_lock_reason,
          sealed_at: existingProjected.sealed_at,
        });
      }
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
         WHERE repository_id=${repositoryId} AND period_key=${requestedSource}
         FOR UPDATE`) as Row[];
      if (!found) return fail(404, 'board_report_source_not_found', 'source_period_key');
      const foundState = parseStoredCycleState(found.cycle_state, typeof found.sealed_at === 'string' ? found.sealed_at : null);
      if (foundState === 'draft') {
        return fail(400, 'board_report_rollover_draft_forbidden', 'source_period_key');
      }
      sourceRow = found;
    } else {
      // Only pick a non-draft period strictly earlier than targetPeriodKey.
      const [earlier] = oldRows(await sql`
        SELECT * FROM public_board_reports
         WHERE repository_id=${repositoryId} AND period_key < ${targetPeriodKey} AND cycle_state <> 'draft'
         ORDER BY period_key DESC
         LIMIT 1
         FOR UPDATE`) as Row[];
      sourceRow = earlier;
    }

    const source = sourceRow ? projectReportRow(sourceRow, { hasNewerPeriod: true, nowMs, schedule }) : null;
    const now = new Date(nowMs);

    // 1. Always seal & freeze the immediately preceding latest non-draft period superseded by targetPeriodKey
    //    (covers both normal W52->W53 and explicit older-source W51->W53 superseding W52).
    const supersededPrior = await sealSupersededPriorPeriodTx(sql, repositoryId, targetPeriodKey, now, nowMs, schedule, {
      sealedBy: 'system:superseded',
      preCaptured: preCapturedPrior,
    });
    const supersededPriorKey = supersededPrior?.priorKey ?? null;

    // 2. Mark the explicit rollover source as explicitly sealed & archived by actorId.
    if (source && (!source.sealed_at || source.cycle_state !== 'archived' || (source.period_key === supersededPriorKey && (!source.sealed_by || source.sealed_by === 'system:superseded')))) {
      await sql`
        UPDATE public_board_reports
           SET cycle_state = 'archived',
               sealed_at = COALESCE(sealed_at, ${now}),
               sealed_by = CASE
                 WHEN sealed_by IS NULL OR sealed_by = 'system:superseded' THEN ${actorId}
                 ELSE sealed_by
               END
         WHERE repository_id=${repositoryId} AND period_key=${source.period_key}`;
    }

    const rawWeeklyPlan: BoardReportWeeklyItem[] = source
      ? mapNextWeekPlanToWeeklyItems(source, { locked: true })
      : [];

    const inherited = source
      ? buildInheritedDraftContent(source, { clearSectionContent, markUntouched: false })
      : {
          legacy_issues: [],
          quality_tasks: [],
          ecosystem_section: { layout: 'items' as const, badges: [], items: [], markdown: '' },
          custom_sections: [],
        };

    const { legacy_issues, weekly_plan, quality_tasks, ecosystem_section, custom_sections, trimmed_fields } = fitRolloverPayloadWithinLimit({
      period_key: targetPeriodKey,
      period_label: periodLabel,
      legacy_issues: inherited.legacy_issues,
      weekly_plan: rawWeeklyPlan,
      quality_tasks: inherited.quality_tasks,
      ecosystem_section: inherited.ecosystem_section,
      custom_sections: inherited.custom_sections,
    });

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
      ecosystem_section,
      custom_sections,
    });

    const nextRevision = existingTarget ? Number(existingTarget.revision || 1) + 1 : 1;
    const [written] = await sql`
      INSERT INTO public_board_reports
        (repository_id, period_key, period_label, health_status, cycle_state, started_at, started_by, executive_summary,
         highlights_json, legacy_issues_json, weekly_plan_json, next_week_plan_json, quality_tasks_json,
         ecosystem_section_json, custom_sections_json, roadmap_snapshot_json, revision, created_at, updated_at, updated_by)
      VALUES
        (${repositoryId}, ${targetPeriodKey}, ${periodLabel}, 'on_track', 'active', ${now}, ${actorId}, '',
         '{"prs":[],"issues":[]}', ${JSON.stringify(legacy_issues)}, ${JSON.stringify(weekly_plan)}, '[]',
         ${JSON.stringify(quality_tasks)}, ${JSON.stringify(ecosystem_section)}, ${JSON.stringify(custom_sections)}, NULL, ${nextRevision}, ${now}, ${now}, ${actorId})
      ON CONFLICT (repository_id, period_key) DO UPDATE SET
        period_label = excluded.period_label,
        health_status = excluded.health_status,
        cycle_state = 'active',
        started_at = COALESCE(public_board_reports.started_at, excluded.started_at),
        started_by = COALESCE(public_board_reports.started_by, excluded.started_by),
        executive_summary = excluded.executive_summary,
        highlights_json = excluded.highlights_json,
        legacy_issues_json = excluded.legacy_issues_json,
        weekly_plan_json = excluded.weekly_plan_json,
        next_week_plan_json = excluded.next_week_plan_json,
        quality_tasks_json = excluded.quality_tasks_json,
        ecosystem_section_json = excluded.ecosystem_section_json,
        custom_sections_json = excluded.custom_sections_json,
        roadmap_snapshot_json = excluded.roadmap_snapshot_json,
        revision = excluded.revision,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
      RETURNING *`;
    if (supersededPrior?.wroteArchive && preCapturedPrior?.staged.length) {
      await publishStagedWidgetArchives(preCapturedPrior.staged);
    }
    store.audit(actorId, 'repository.board.report_period_rolled_over', `${repositoryId}/${targetPeriodKey}`, repositoryId);
    const [newerRow] = await sql`
      SELECT 1 AS hit FROM public_board_reports
       WHERE repository_id=${repositoryId} AND period_key > ${targetPeriodKey} AND cycle_state <> 'draft'
       LIMIT 1`;
    return {
      report: projectReportRow(oldRow(written!) as Row, { hasNewerPeriod: Boolean(newerRow), nowMs, schedule }),
      source_period_key: source?.period_key ?? null,
      carried_items: weekly_plan.length,
      carried_sections: custom_sections.length,
      ...(trimmed_fields.length ? { trimmed_fields } : {}),
    };
    });
  } finally {
    await cleanupStagedWidgetArchives(preCapturedPrior?.staged);
  }

  invalidateBoardReportCache(store, repositoryId);
  return rolled;
}

/**
 * Atomically starts a weekly Cycle (`draft` -> `active`, or initializes & starts a new active cycle):
 * 1) Seals the immediately preceding active/non-draft cycle to `archived` with frozen Roadmap,
 *    R&D/test metrics, extension summaries and mounted custom widget snapshots;
 * 2) Transitions target `periodKey` to `active`, locking all initial `weekly_plan` items as
 *    committed baseline items (`locked_plan: true`) and clearing editor-only untouched hints;
 * 3) Auto-provisions the following ISO week as a `draft` cycle inheriting unfinished legacy issues,
 *    quality tasks, ecosystem entries, and `carry_forward !== false` custom sections.
 */
export async function startBoardReportCycle(
  store: Store,
  repositoryId: string,
  rawPeriodKey: string,
  rawInput: unknown,
  actorId: string,
  options: { activePath?: string | null; boardDirectory?: string; nowMs?: number } = {},
): Promise<{
  report: BoardReportPeriodView;
  sealed_period_key: string | null;
  next_draft_period_key: string | null;
  next_draft_created: boolean;
  locked_items: number;
  trimmed_fields?: string[];
}> {
  const periodKey = validatePeriodKey(rawPeriodKey, 'period_key');
  const input = object(rawInput ?? {});
  fields(input, ['period_label', 'provision_next_draft']);
  const explicitLabel = input.period_label !== undefined
    ? parseTextField(input.period_label, 'period_label', { maxLength: BOARD_REPORT_LIMITS.max_period_label_length })
    : undefined;
  const provisionNextDraft = input.provision_next_draft !== false;

  const nowMs = options.nowMs ?? Date.now();
  const schedule = readBoardReportSchedule(store);
  const preCapturedPrior = await prepareSupersededPeriodSnapshot(
    store,
    repositoryId,
    periodKey,
    nowMs,
    schedule,
    options.activePath,
    options.boardDirectory,
  );

  let started: {
    report: BoardReportPeriodView;
    sealed_period_key: string | null;
    next_draft_period_key: string | null;
    next_draft_created: boolean;
    locked_items: number;
    trimmed_fields?: string[];
  };
  try {
    started = await store.pg.transaction(async sql => {
    const [repo] = await sql`SELECT id FROM repositories WHERE id=${repositoryId} FOR NO KEY UPDATE`;
    if (!repo) return fail(404, 'repository_not_found');
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'board-reports:' + repositoryId}, 0))`;

    const [existingRow] = oldRows(await sql`
      SELECT * FROM public_board_reports
       WHERE repository_id=${repositoryId} AND period_key=${periodKey}
       FOR UPDATE`) as Row[];
    const [newerRow] = await sql`
      SELECT 1 AS hit FROM public_board_reports
       WHERE repository_id=${repositoryId} AND period_key > ${periodKey} AND cycle_state <> 'draft'
       LIMIT 1`;
    const hasNewerNonDraft = Boolean(newerRow);
    const current = existingRow ? projectReportRow(existingRow, { hasNewerPeriod: hasNewerNonDraft, nowMs, schedule }) : null;

    if (hasNewerNonDraft) {
      return fail(409, 'board_report_period_locked', 'period_key', {
        reason: 'superseded_by_newer_period',
      });
    }

    if (current) {
      if (current.period_locked || current.cycle_state === 'archived') {
        return fail(409, 'board_report_period_locked', 'period_key', {
          reason: current.period_lock_reason,
          sealed_at: current.sealed_at,
        });
      }
      if (current.cycle_state === 'active') {
        return fail(409, 'board_report_cycle_already_active', 'period_key');
      }
    } else {
      const [counted] = await sql`SELECT count(*)::int AS count FROM public_board_reports WHERE repository_id=${repositoryId}`;
      if (Number(counted?.count ?? 0) >= BOARD_REPORT_LIMITS.max_periods_per_repo) {
        return fail(400, 'board_report_period_limit_reached', 'period_key', {
          limit: BOARD_REPORT_LIMITS.max_periods_per_repo,
        });
      }
    }

    const now = new Date(nowMs);
    const [priorRow] = oldRows(await sql`
      SELECT * FROM public_board_reports
       WHERE repository_id=${repositoryId} AND period_key < ${periodKey} AND cycle_state <> 'draft'
       ORDER BY period_key DESC
       LIMIT 1
       FOR UPDATE`) as Row[];
    const prior = priorRow ? projectReportRow(priorRow, { hasNewerPeriod: true, nowMs, schedule }) : null;

    const sealedPrior = await sealSupersededPriorPeriodTx(sql, repositoryId, periodKey, now, nowMs, schedule, {
      sealedBy: actorId,
      preCaptured: preCapturedPrior,
    });
    if (prior && (!prior.sealed_by || prior.sealed_by === 'system:superseded')) {
      await sql`
        UPDATE public_board_reports
           SET cycle_state = 'archived',
               sealed_at = COALESCE(sealed_at, ${now}),
               sealed_by = CASE WHEN sealed_by IS NULL OR sealed_by = 'system:superseded' THEN ${actorId} ELSE sealed_by END
         WHERE repository_id=${repositoryId} AND period_key=${prior.period_key}`;
    }

    let periodLabel: string;
    let healthStatus: BoardReportHealthStatus;
    let executiveSummary: string;
    let highlights: BoardReportHighlights;
    let legacyIssues: BoardReportTaskItem[];
    let weeklyPlan: BoardReportWeeklyItem[];
    let nextWeekPlan: BoardReportNextWeekItem[];
    let qualityTasks: BoardReportTaskItem[];
    let ecosystemSection: BoardReportEcosystemSection;
    let customSections: BoardReportCustomSection[];
    let trimmedFields: string[] = [];

    if (current) {
      periodLabel = explicitLabel !== undefined ? explicitLabel : (current.period_label || isoWeekDateSpanLabel(periodKey));
      healthStatus = current.health_status;
      executiveSummary = current.executive_summary;
      highlights = current.highlights;
      const cleaned = clearUntouchedFlags({
        legacy_issues: current.legacy_issues,
        quality_tasks: current.quality_tasks,
        ecosystem_section: current.ecosystem_section,
        custom_sections: current.custom_sections,
      });
      legacyIssues = cleaned.legacy_issues;
      qualityTasks = cleaned.quality_tasks;
      ecosystemSection = cleaned.ecosystem_section;
      customSections = cleaned.custom_sections;
      nextWeekPlan = current.next_week_plan;
      const draftDismissedSet = new Set(normalizeDismissedLineagesSafe(existingRow?.dismissed_lineages_json));
      // Lock the finalized draft title as `original_title` so editing a carried item's title while in
      // draft never creates a mismatched baseline that blocks subsequent active-period progress saves.
      const lockedDraftWeekly: BoardReportWeeklyItem[] = current.weekly_plan.map(it => ({
        ...it,
        locked_plan: true,
        origin_period_key: it.origin_period_key ?? null,
        origin_item_id: it.origin_item_id ?? null,
        original_title: it.title,
        original_target: it.original_target || '',
        original_owner: it.original_owner || '',
      }));
      // Fallback safeguard: carry any uncarried `prior.next_week_plan` items that were NOT explicitly
      // deleted from the draft (tracked in `dismissed_lineages_json`).
      const withPriorNext = appendMissingNextWeekPlanItems(lockedDraftWeekly, prior, {
        locked: true,
        dismissedSet: draftDismissedSet,
      }).weekly;
      weeklyPlan = withPriorNext;
      // Compact redundant lock metadata if a near-limit draft barely exceeds 256 KiB upon locking
      // (`normalizeWeeklyPlanSafe` reconstructs `original_title = title` automatically on read).
      const startFits = (wp: BoardReportWeeklyItem[]) => measureReportPayloadBytes({
        period_key: periodKey,
        period_label: periodLabel,
        health_status: healthStatus,
        executive_summary: executiveSummary,
        highlights,
        legacy_issues: legacyIssues,
        weekly_plan: wp,
        next_week_plan: nextWeekPlan,
        quality_tasks: qualityTasks,
        ecosystem_section: ecosystemSection,
        custom_sections: customSections,
      }) <= BOARD_REPORT_LIMITS.max_payload_bytes;
      if (!startFits(weeklyPlan)) {
        const compactLocked = (list: BoardReportWeeklyItem[]) => list.map(item => {
          if (!item.locked_plan || item.original_title !== item.title) return item;
          const { original_title: _dup, ...rest } = item;
          return rest;
        });
        weeklyPlan = compactLocked(weeklyPlan);
        if (!startFits(weeklyPlan) && actorId === 'system:auto-rollover') {
          const compactDraftOnly = compactLocked(lockedDraftWeekly);
          if (startFits(compactDraftOnly)) {
            weeklyPlan = compactDraftOnly;
            trimmedFields.push('prior_next_week_plan_skipped');
          }
        }
      }
    } else {
      periodLabel = explicitLabel !== undefined ? explicitLabel : isoWeekDateSpanLabel(periodKey);
      healthStatus = 'on_track';
      executiveSummary = '';
      highlights = { prs: [], issues: [] };
      const inherited = prior
        ? buildInheritedDraftContent(prior, { markUntouched: false })
        : {
            legacy_issues: [],
            quality_tasks: [],
            ecosystem_section: { layout: 'items' as const, badges: [], items: [], markdown: '' },
            custom_sections: [],
          };
      const rawWeekly: BoardReportWeeklyItem[] = prior
        ? mapNextWeekPlanToWeeklyItems(prior, { locked: true })
        : [];
      const fitted = fitRolloverPayloadWithinLimit({
        period_key: periodKey,
        period_label: periodLabel,
        legacy_issues: inherited.legacy_issues,
        weekly_plan: rawWeekly,
        quality_tasks: inherited.quality_tasks,
        ecosystem_section: inherited.ecosystem_section,
        custom_sections: inherited.custom_sections,
      });
      legacyIssues = fitted.legacy_issues;
      weeklyPlan = fitted.weekly_plan;
      qualityTasks = fitted.quality_tasks;
      ecosystemSection = fitted.ecosystem_section;
      customSections = fitted.custom_sections;
      nextWeekPlan = [];
      trimmedFields = fitted.trimmed_fields;
    }

    assertCleanPayload(store, repositoryId, {
      period_key: periodKey,
      period_label: periodLabel,
      health_status: healthStatus,
      executive_summary: executiveSummary,
      highlights,
      legacy_issues: legacyIssues,
      weekly_plan: weeklyPlan,
      next_week_plan: nextWeekPlan,
      quality_tasks: qualityTasks,
      ecosystem_section: ecosystemSection,
      custom_sections: customSections,
    });

    const nextRevision = current ? current.revision + 1 : 1;
    const [written] = await sql`
      INSERT INTO public_board_reports
        (repository_id, period_key, period_label, health_status, cycle_state, started_at, started_by, executive_summary,
         highlights_json, legacy_issues_json, weekly_plan_json, next_week_plan_json, quality_tasks_json,
         ecosystem_section_json, custom_sections_json, roadmap_snapshot_json, dismissed_lineages_json, revision, created_at, updated_at, updated_by)
      VALUES
        (${repositoryId}, ${periodKey}, ${periodLabel}, ${healthStatus}, 'active', ${now}, ${actorId}, ${executiveSummary},
         ${JSON.stringify(highlights)}, ${JSON.stringify(legacyIssues)}, ${JSON.stringify(weeklyPlan)},
         ${JSON.stringify(nextWeekPlan)}, ${JSON.stringify(qualityTasks)}, ${JSON.stringify(ecosystemSection)},
         ${JSON.stringify(customSections)}, NULL, '[]', ${nextRevision}, ${now}, ${now}, ${actorId})
      ON CONFLICT (repository_id, period_key) DO UPDATE SET
        period_label = excluded.period_label,
        health_status = excluded.health_status,
        cycle_state = 'active',
        started_at = excluded.started_at,
        started_by = excluded.started_by,
        executive_summary = excluded.executive_summary,
        highlights_json = excluded.highlights_json,
        legacy_issues_json = excluded.legacy_issues_json,
        weekly_plan_json = excluded.weekly_plan_json,
        next_week_plan_json = excluded.next_week_plan_json,
        quality_tasks_json = excluded.quality_tasks_json,
        ecosystem_section_json = excluded.ecosystem_section_json,
        custom_sections_json = excluded.custom_sections_json,
        dismissed_lineages_json = '[]',
        revision = excluded.revision,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
      RETURNING *`;
    const startedReport = projectReportRow(oldRow(written!) as Row, { hasNewerPeriod: hasNewerNonDraft, nowMs, schedule });

    let nextDraftKey: string | null = null;
    let nextDraftCreated = false;
    if (provisionNextDraft && !startedReport.period_locked) {
      const prov = await provisionNextDraftTx(sql, store, repositoryId, startedReport, now, actorId);
      nextDraftKey = prov.periodKey;
      nextDraftCreated = prov.created;
    }

    if (sealedPrior?.wroteArchive && preCapturedPrior?.staged.length) {
      await publishStagedWidgetArchives(preCapturedPrior.staged);
    }

    store.audit(actorId, 'repository.board.report_cycle_started', `${repositoryId}/${periodKey}`, repositoryId);
    return {
      report: startedReport,
      sealed_period_key: sealedPrior?.priorKey ?? prior?.period_key ?? null,
      next_draft_period_key: nextDraftKey,
      next_draft_created: nextDraftCreated,
      locked_items: weeklyPlan.length,
      ...(trimmedFields.length ? { trimmed_fields: trimmedFields } : {}),
    };
    });
  } finally {
    await cleanupStagedWidgetArchives(preCapturedPrior?.staged);
  }

  invalidateBoardReportCache(store, repositoryId);
  return started;
}

/**
 * Creates (if missing) or incrementally synchronizes a `draft` cycle from the immediately preceding
 * non-draft cycle by `lineage_id` without overwriting hand-edited entries in the draft.
 * Also supports 1-click deferring unfinished `weekly_plan` items into the draft preserving `roadmap_id`.
 */
export async function syncBoardReportDraftInherited(
  store: Store,
  repositoryId: string,
  rawPeriodKey: string,
  rawInput: unknown,
  actorId: string,
  options: { nowMs?: number; preserveExistingOnOverflow?: boolean } = {},
): Promise<{
  report: BoardReportPeriodView;
  created: boolean;
  source_period_key: string | null;
  added_count: number;
  updated_count: number;
  graduated_count: number;
  deferred_count: number;
  trimmed_fields?: string[];
}> {
  const periodKey = validatePeriodKey(rawPeriodKey, 'period_key');
  const input = object(rawInput ?? {});
  fields(input, ['source_period_key', 'period_label', 'include_defer_weekly_ids']);
  const requestedSource = input.source_period_key === undefined || input.source_period_key === null || input.source_period_key === ''
    ? null
    : validatePeriodKey(input.source_period_key, 'source_period_key');
  const explicitLabel = input.period_label !== undefined
    ? parseTextField(input.period_label, 'period_label', { maxLength: BOARD_REPORT_LIMITS.max_period_label_length })
    : undefined;
  let deferIds: string[] = [];
  if (input.include_defer_weekly_ids !== undefined) {
    if (!Array.isArray(input.include_defer_weekly_ids) || input.include_defer_weekly_ids.length > BOARD_REPORT_LIMITS.max_weekly_plan_items) {
      return fail(400, 'invalid_board_report_field', 'include_defer_weekly_ids');
    }
    deferIds = input.include_defer_weekly_ids.map((id, idx) => parseItemId(id, 'wp', `include_defer_weekly_ids[${idx}]`));
  }

  const nowMs = options.nowMs ?? Date.now();
  const schedule = readBoardReportSchedule(store);

  const synced = await store.pg.transaction(async sql => {
    const [repo] = await sql`SELECT id FROM repositories WHERE id=${repositoryId} FOR NO KEY UPDATE`;
    if (!repo) return fail(404, 'repository_not_found');
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'board-reports:' + repositoryId}, 0))`;

    const [existingRow] = oldRows(await sql`
      SELECT * FROM public_board_reports
       WHERE repository_id=${repositoryId} AND period_key=${periodKey}
       FOR UPDATE`) as Row[];
    const current = existingRow ? projectReportRow(existingRow, { hasNewerPeriod: false, nowMs, schedule }) : null;
    if (current && current.cycle_state !== 'draft') {
      return fail(400, 'board_report_sync_draft_only', 'period_key');
    }
    if (!current) {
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
         WHERE repository_id=${repositoryId} AND period_key=${requestedSource} AND cycle_state <> 'draft'
         LIMIT 1`) as Row[];
      if (!found) return fail(404, 'board_report_source_not_found', 'source_period_key');
      sourceRow = found;
    } else {
      const [earlier] = oldRows(await sql`
        SELECT * FROM public_board_reports
         WHERE repository_id=${repositoryId} AND period_key < ${periodKey} AND cycle_state <> 'draft'
         ORDER BY period_key DESC
         LIMIT 1`) as Row[];
      sourceRow = earlier;
    }
    const source = sourceRow ? projectReportRow(sourceRow, { hasNewerPeriod: false, nowMs, schedule }) : null;
    const now = new Date(nowMs);
    const dismissedSet = new Set(
      current ? normalizeDismissedLineagesSafe(existingRow?.dismissed_lineages_json) : [],
    );

    let added_count = 0;
    let updated_count = 0;
    let graduated_count = 0;
    let deferred_count = 0;

    const mergeTaskList = (existingList: BoardReportTaskItem[], srcList: BoardReportTaskItem[], srcKey: string): BoardReportTaskItem[] => {
      const result = existingList.map(it => ({ ...it, refs: [...it.refs] }));
      const srcByLineage = new Map<string, BoardReportTaskItem>();
      for (const s of srcList) srcByLineage.set(s.lineage_id || s.id, s);

      // Refresh untouched copies or graduate newly completed ones
      for (let i = result.length - 1; i >= 0; i--) {
        const cur = result[i]!;
        if (cur.inherited_untouched !== true) continue;
        const lin = cur.lineage_id || cur.id;
        const srcMatch = srcByLineage.get(lin);
        if (!srcMatch || srcMatch.status === 'done' || srcMatch.status === 'closed') {
          result.splice(i, 1);
          graduated_count++;
          continue;
        }
        const changed = cur.title !== srcMatch.title
          || cur.status !== srcMatch.status
          || cur.progress !== srcMatch.progress
          || cur.owner !== srcMatch.owner
          || cur.note !== srcMatch.note
          || JSON.stringify(cur.refs) !== JSON.stringify(srcMatch.refs);
        if (changed) {
          result[i] = {
            ...cur,
            title: srcMatch.title,
            status: srcMatch.status,
            progress: srcMatch.progress,
            owner: srcMatch.owner,
            note: srcMatch.note,
            refs: [...srcMatch.refs],
            inherited_from: srcKey,
            inherited_untouched: true,
          };
          updated_count++;
        }
      }

      // Append new unfinished items from source not yet in draft (skipping lineages explicitly dismissed in this draft)
      const present = new Set(result.map(it => it.lineage_id || it.id));
      for (const s of srcList) {
        if (s.status === 'done' || s.status === 'closed') continue;
        const lin = s.lineage_id || s.id;
        if (present.has(lin) || dismissedSet.has(lin)) continue;
        if (result.length >= BOARD_REPORT_LIMITS.max_legacy_issues) break;
        result.push({
          id: s.id,
          title: s.title,
          status: s.status,
          progress: s.progress,
          owner: s.owner,
          note: s.note,
          refs: [...s.refs],
          lineage_id: lin,
          inherited_from: srcKey,
          inherited_untouched: true,
        });
        present.add(lin);
        added_count++;
      }
      return result;
    };

    const mergeCustomItemList = (existingList: BoardReportCustomItem[], srcList: BoardReportCustomItem[], srcKey: string): BoardReportCustomItem[] => {
      const result = existingList.map(it => ({ ...it }));
      const srcByLineage = new Map<string, BoardReportCustomItem>();
      for (const s of srcList) srcByLineage.set(s.lineage_id || s.id, s);

      for (let i = result.length - 1; i >= 0; i--) {
        const cur = result[i]!;
        if (cur.inherited_untouched !== true) continue;
        const lin = cur.lineage_id || cur.id;
        const srcMatch = srcByLineage.get(lin);
        if (!srcMatch || isClosedCustomItem(srcMatch)) {
          result.splice(i, 1);
          graduated_count++;
          continue;
        }
        const changed = cur.title !== srcMatch.title
          || cur.status_label !== srcMatch.status_label
          || cur.tone !== srcMatch.tone
          || cur.detail !== srcMatch.detail
          || cur.owner !== srcMatch.owner
          || cur.url !== srcMatch.url;
        if (changed) {
          result[i] = {
            ...cur,
            title: srcMatch.title,
            status_label: srcMatch.status_label,
            tone: srcMatch.tone,
            detail: srcMatch.detail,
            owner: srcMatch.owner,
            url: srcMatch.url,
            inherited_from: srcKey,
            inherited_untouched: true,
          };
          updated_count++;
        }
      }

      const present = new Set(result.map(it => it.lineage_id || it.id));
      for (const s of srcList) {
        if (isClosedCustomItem(s)) continue;
        const lin = s.lineage_id || s.id;
        if (present.has(lin) || dismissedSet.has(lin)) continue;
        if (result.length >= BOARD_REPORT_LIMITS.max_custom_section_items) break;
        result.push({
          id: s.id,
          title: s.title,
          status_label: s.status_label,
          tone: s.tone,
          detail: s.detail,
          owner: s.owner,
          url: s.url,
          lineage_id: lin,
          inherited_from: srcKey,
          inherited_untouched: true,
        });
        present.add(lin);
        added_count++;
      }
      return result;
    };

    let periodLabel = explicitLabel !== undefined ? explicitLabel : (current?.period_label || isoWeekDateSpanLabel(periodKey));
    let healthStatus: BoardReportHealthStatus = current?.health_status || 'on_track';
    let executiveSummary = current?.executive_summary || '';
    let highlights: BoardReportHighlights = current?.highlights || { prs: [], issues: [] };
    let weeklyPlan: BoardReportWeeklyItem[] = current ? current.weekly_plan.map(it => ({ ...it, refs: [...it.refs] })) : [];
    let nextWeekPlan: BoardReportNextWeekItem[] = current ? current.next_week_plan.map(it => ({ ...it })) : [];
    let legacyIssues: BoardReportTaskItem[];
    let qualityTasks: BoardReportTaskItem[];
    let ecosystemSection: BoardReportEcosystemSection;
    let customSections: BoardReportCustomSection[];

    if (!current) {
      const inherited = source
        ? buildInheritedDraftContent(source, { markUntouched: true })
        : {
            legacy_issues: [],
            quality_tasks: [],
            ecosystem_section: { layout: 'items' as const, badges: [], items: [], markdown: '' },
            custom_sections: [],
          };
      legacyIssues = inherited.legacy_issues;
      qualityTasks = inherited.quality_tasks;
      ecosystemSection = inherited.ecosystem_section;
      customSections = inherited.custom_sections;
      added_count = legacyIssues.length + qualityTasks.length + ecosystemSection.items.length
        + customSections.reduce((a, s) => a + s.items.length, 0);
    } else if (source) {
      legacyIssues = mergeTaskList(current.legacy_issues, source.legacy_issues, source.period_key);
      qualityTasks = mergeTaskList(current.quality_tasks, source.quality_tasks, source.period_key);
      if (current.ecosystem_section.layout === 'markdown' && source.ecosystem_section.layout === 'markdown') {
        if (current.ecosystem_section.inherited_untouched === true && current.ecosystem_section.markdown !== source.ecosystem_section.markdown) {
          ecosystemSection = {
            ...current.ecosystem_section,
            badges: source.ecosystem_section.badges.map(b => ({ ...b })),
            markdown: source.ecosystem_section.markdown,
            inherited_from: source.period_key,
            inherited_untouched: Boolean(source.ecosystem_section.markdown.trim()),
          };
          updated_count++;
        } else {
          ecosystemSection = current.ecosystem_section;
        }
      } else if (current.ecosystem_section.layout === 'items' && source.ecosystem_section.layout === 'items') {
        const mergedEcoItems = mergeCustomItemList(current.ecosystem_section.items, source.ecosystem_section.items, source.period_key);
        ecosystemSection = {
          ...current.ecosystem_section,
          items: mergedEcoItems,
        };
      } else {
        ecosystemSection = current.ecosystem_section;
      }

      const nextSecs = current.custom_sections.map(sec => ({ ...sec, badges: sec.badges.map(b => ({ ...b })), items: sec.items.map(it => ({ ...it })) }));
      const secByLin = new Map<string, number>();
      nextSecs.forEach((s, idx) => secByLin.set(s.lineage_id || s.id, idx));
      for (const srcSec of source.custom_sections) {
        if (srcSec.carry_forward === false) continue;
        const lin = srcSec.lineage_id || srcSec.id;
        if (dismissedSet.has(lin)) continue;
        const hitIdx = secByLin.get(lin);
        if (hitIdx === undefined) {
          if (nextSecs.length >= BOARD_REPORT_LIMITS.max_custom_sections) continue;
          const built = buildInheritedDraftContent({ ...source, custom_sections: [srcSec] }, { markUntouched: true }).custom_sections[0];
          if (built) {
            nextSecs.push(built);
            secByLin.set(lin, nextSecs.length - 1);
            added_count += Math.max(1, built.items.length);
          }
          continue;
        }
        const curSec = nextSecs[hitIdx]!;
        if (curSec.carry_forward === false) continue;
        if (curSec.layout === 'markdown' && srcSec.layout === 'markdown') {
          if (curSec.inherited_untouched === true && curSec.markdown !== srcSec.markdown) {
            curSec.markdown = srcSec.markdown;
            curSec.badges = srcSec.badges.map(b => ({ ...b }));
            curSec.inherited_from = source.period_key;
            curSec.inherited_untouched = Boolean(srcSec.markdown.trim());
            updated_count++;
          }
        } else if (curSec.layout === 'items' && srcSec.layout === 'items') {
          curSec.items = mergeCustomItemList(curSec.items, srcSec.items, source.period_key);
        }
      }
      customSections = nextSecs;
    } else {
      legacyIssues = current.legacy_issues;
      qualityTasks = current.quality_tasks;
      ecosystemSection = current.ecosystem_section;
      customSections = current.custom_sections;
    }

    // Carry any committed `next_week_plan` items from source into draft (deduped by origin_period_key + origin_item_id,
    // skipping any carried plan explicitly deleted from this draft).
    if (source && source.next_week_plan.length) {
      const carriedNext = appendMissingNextWeekPlanItems(weeklyPlan, source, {
        locked: false,
        dismissedSet,
      });
      weeklyPlan = carriedNext.weekly;
      added_count += carriedNext.added;
    }

    // Optional 1-click deferring of unfinished weekly_plan items from source into draft
    if (source && deferIds.length) {
      const alreadyDeferred = new Set(
        weeklyPlan
          .filter(it => it.origin_period_key === source.period_key && it.origin_item_id)
          .map(it => it.origin_item_id!),
      );
      const srcById = new Map(source.weekly_plan.map(it => [it.id, it]));
      for (const defId of deferIds) {
        if (alreadyDeferred.has(defId) || weeklyPlan.length >= BOARD_REPORT_LIMITS.max_weekly_plan_items) continue;
        const srcIt = srcById.get(defId);
        if (!srcIt || srcIt.status === 'done' || srcIt.status === 'closed') continue;
        dismissedSet.delete(weeklyOriginDismissKey(source.period_key, srcIt.id));
        weeklyPlan.push({
          id: `wp_${randomId().slice(0, 12)}`,
          title: srcIt.title,
          status: 'not_started',
          progress: 0,
          note: srcIt.note || srcIt.original_target || '',
          refs: [...srcIt.refs],
          ...(srcIt.roadmap_id ? { roadmap_id: srcIt.roadmap_id } : {}),
          origin_period_key: source.period_key,
          origin_item_id: srcIt.id,
        });
        alreadyDeferred.add(defId);
        deferred_count++;
      }
    }

    let trimmedFields: string[] = [];
    if (!current) {
      // Brand-new draft: everything is inherited, so tiered rollover trimming within draft headroom is safe.
      const fitted = fitRolloverPayloadWithinLimit({
        period_key: periodKey,
        period_label: periodLabel,
        legacy_issues: legacyIssues,
        weekly_plan: weeklyPlan,
        quality_tasks: qualityTasks,
        ecosystem_section: ecosystemSection,
        custom_sections: customSections,
        maxBytes: DRAFT_MAX_PAYLOAD_BYTES,
      });
      legacyIssues = fitted.legacy_issues;
      weeklyPlan = fitted.weekly_plan;
      qualityTasks = fitted.quality_tasks;
      ecosystemSection = fitted.ecosystem_section;
      customSections = fitted.custom_sections;
      trimmedFields = fitted.trimmed_fields;
    } else {
      // Existing draft: NEVER modify or erase hand-written content. Only revert/skip newly inherited additions
      // or growing untouched updates when the merged payload exceeds the draft payload limit (248 KiB, reserving
      // 8 KiB headroom below the 256 KiB active cap for lock metadata & subsequent progress updates).
      const currentFits = () => measureReportPayloadBytes({
        period_key: periodKey,
        period_label: periodLabel,
        health_status: healthStatus,
        executive_summary: executiveSummary,
        highlights,
        legacy_issues: legacyIssues,
        weekly_plan: weeklyPlan,
        next_week_plan: nextWeekPlan,
        quality_tasks: qualityTasks,
        ecosystem_section: ecosystemSection,
        custom_sections: customSections,
      }) <= DRAFT_MAX_PAYLOAD_BYTES;

      if (!currentFits()) {
        // Step A: skip newly added inherited custom sections & revert growing inherited custom/ecosystem content.
        const baseCustomByLin = new Map(current.custom_sections.map(s => [s.lineage_id || s.id, s]));
        let trimmedCustom = false;
        const revertedCustom: BoardReportCustomSection[] = [];
        for (const sec of customSections) {
          const lin = sec.lineage_id || sec.id;
          const baseSec = baseCustomByLin.get(lin);
          if (!baseSec) {
            trimmedCustom = true;
            added_count = Math.max(0, added_count - Math.max(1, sec.items.length));
            continue;
          }
          if (Buffer.byteLength(JSON.stringify(sec), 'utf8') > Buffer.byteLength(JSON.stringify(baseSec), 'utf8')) {
            trimmedCustom = true;
            revertedCustom.push(baseSec);
          } else {
            revertedCustom.push(sec);
          }
        }
        if (Buffer.byteLength(JSON.stringify(ecosystemSection), 'utf8') > Buffer.byteLength(JSON.stringify(current.ecosystem_section), 'utf8')) {
          ecosystemSection = current.ecosystem_section;
          trimmedCustom = true;
        }
        if (trimmedCustom) {
          customSections = revertedCustom;
          trimmedFields.push('inherited_custom_sections_skipped');
        }
      }

      if (!currentFits()) {
        // Step B: revert growing/newly added inherited legacy_issues & quality_tasks while preserving graduations.
        const revertGrowingTasks = (
          mergedList: BoardReportTaskItem[],
          baseList: BoardReportTaskItem[],
        ): { list: BoardReportTaskItem[]; trimmed: boolean } => {
          const baseByLin = new Map(baseList.map(it => [it.lineage_id || it.id, it]));
          let trimmed = false;
          const out: BoardReportTaskItem[] = [];
          for (const it of mergedList) {
            const lin = it.lineage_id || it.id;
            const baseIt = baseByLin.get(lin);
            if (!baseIt) {
              trimmed = true;
              added_count = Math.max(0, added_count - 1);
              continue;
            }
            if (Buffer.byteLength(JSON.stringify(it), 'utf8') > Buffer.byteLength(JSON.stringify(baseIt), 'utf8')) {
              trimmed = true;
              updated_count = Math.max(0, updated_count - 1);
              out.push(baseIt);
            } else {
              out.push(it);
            }
          }
          return { list: out, trimmed };
        };
        const legRev = revertGrowingTasks(legacyIssues, current.legacy_issues);
        const qtRev = revertGrowingTasks(qualityTasks, current.quality_tasks);
        if (legRev.trimmed || qtRev.trimmed) {
          legacyIssues = legRev.list;
          qualityTasks = qtRev.list;
          trimmedFields.push('inherited_tasks_skipped');
        }
      }

      if (!currentFits()) {
        if (options.preserveExistingOnOverflow) {
          // Background Tuesday fallback: leave the hand-written draft completely intact so promotion succeeds.
          return {
            report: current,
            created: false,
            source_period_key: source?.period_key ?? null,
            added_count: 0,
            updated_count: 0,
            graduated_count: 0,
            deferred_count: 0,
            trimmed_fields: ['sync_skipped_payload_limit'],
          };
        }
        return fail(400, 'board_report_too_large', 'payload', {
          limit_bytes: DRAFT_MAX_PAYLOAD_BYTES,
        });
      }
    }

    assertCleanPayload(store, repositoryId, {
      period_key: periodKey,
      period_label: periodLabel,
      health_status: healthStatus,
      executive_summary: executiveSummary,
      highlights,
      legacy_issues: legacyIssues,
      weekly_plan: weeklyPlan,
      next_week_plan: nextWeekPlan,
      quality_tasks: qualityTasks,
      ecosystem_section: ecosystemSection,
      custom_sections: customSections,
    }, { maxBytes: DRAFT_MAX_PAYLOAD_BYTES });

    const nextRevision = current ? current.revision + 1 : 1;
    const [written] = await sql`
      INSERT INTO public_board_reports
        (repository_id, period_key, period_label, health_status, cycle_state, executive_summary,
         highlights_json, legacy_issues_json, weekly_plan_json, next_week_plan_json, quality_tasks_json,
         ecosystem_section_json, custom_sections_json, roadmap_snapshot_json, dismissed_lineages_json, revision, created_at, updated_at, updated_by)
      VALUES
        (${repositoryId}, ${periodKey}, ${periodLabel}, ${healthStatus}, 'draft', ${executiveSummary},
         ${JSON.stringify(highlights)}, ${JSON.stringify(legacyIssues)}, ${JSON.stringify(weeklyPlan)},
         ${JSON.stringify(nextWeekPlan)}, ${JSON.stringify(qualityTasks)}, ${JSON.stringify(ecosystemSection)},
         ${JSON.stringify(customSections)}, NULL, ${JSON.stringify(Array.from(dismissedSet))}, ${nextRevision}, ${now}, ${now}, ${actorId})
      ON CONFLICT (repository_id, period_key) DO UPDATE SET
        period_label = excluded.period_label,
        legacy_issues_json = excluded.legacy_issues_json,
        weekly_plan_json = excluded.weekly_plan_json,
        quality_tasks_json = excluded.quality_tasks_json,
        ecosystem_section_json = excluded.ecosystem_section_json,
        custom_sections_json = excluded.custom_sections_json,
        dismissed_lineages_json = excluded.dismissed_lineages_json,
        revision = excluded.revision,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
      RETURNING *`;
    store.audit(actorId, 'repository.board.report_draft_synced', `${repositoryId}/${periodKey}`, repositoryId);
    return {
      report: projectReportRow(oldRow(written!) as Row, { hasNewerPeriod: false, nowMs, schedule }),
      created: !current,
      source_period_key: source?.period_key ?? null,
      added_count,
      updated_count,
      graduated_count,
      deferred_count,
      ...(trimmedFields.length ? { trimmed_fields: trimmedFields } : {}),
    };
  });

  invalidateBoardReportCache(store, repositoryId);
  return synced;
}

/**
 * Periodically seals elapsed weekly reports under the global schedule (default: Tuesday 00:00
 * Asia/Shanghai fallback), capturing frozen snapshots within the bounded grace window, and when
 * `auto_rollover` is enabled promotes any pre-prepared `draft` cycle to `active` (or rolls over
 * the immediately preceding ISO week into the new ISO week) and auto-provisions the following draft.
 */
export async function reconcileDueBoardReportPeriods(
  store: Store,
  options: { nowMs?: number; boardDirectory?: string } = {},
): Promise<{ sealed: number; rolled_over: number; retried: number; errors: number }> {
  const nowMs = options.nowMs ?? Date.now();
  const schedule = readBoardReportSchedule(store);
  const currentPeriod = currentIsoWeekPeriod(nowMs, schedule);
  let sealed = 0;
  let rolled_over = 0;
  let retried = 0;
  let errors = 0;

  // 1. Backfill-seal genuinely pre-archival superseded non-draft rows without fabricating live metrics.
  try {
    const supersededSealed = await store.pg.sql`
      UPDATE public_board_reports r
         SET cycle_state = 'archived',
             sealed_at = COALESCE(r.sealed_at, r.updated_at, ${new Date(nowMs)}),
             sealed_by = COALESCE(r.sealed_by, 'system:legacy-seal')
       WHERE r.sealed_at IS NULL
         AND r.cycle_state <> 'draft'
         AND EXISTS (
           SELECT 1 FROM public_board_reports newer
            WHERE newer.repository_id = r.repository_id
              AND newer.period_key > r.period_key
              AND newer.cycle_state <> 'draft'
         )
       RETURNING r.repository_id`;
    if (supersededSealed.length) {
      sealed += supersededSealed.length;
      for (const row of supersededSealed) {
        invalidateBoardReportCache(store, String(row.repository_id));
      }
    }
  } catch (err) {
    errors++;
    console.error('[public-board] legacy superseded backfill failed:', err);
  }

  // 2. Inspect each repository's latest non-draft period (lightweight columns only).
  const attemptedInStep2 = new Set<string>();
  const latestRows = oldRows(await store.pg.sql`
    SELECT DISTINCT ON (repository_id)
           repository_id, period_key, sealed_at, cycle_state
      FROM public_board_reports
     WHERE cycle_state <> 'draft'
     ORDER BY repository_id, period_key DESC`) as Row[];

  for (const row of latestRows) {
    const repoId = String(row.repository_id);
    const periodKey = String(row.period_key);
    try {
      const sealMs = isoWeekEndUtcMs(periodKey, schedule);
      if (sealMs === null || nowMs < sealMs) continue;

      const withinCaptureWindow = isWithinArchiveCaptureWindow(periodKey, nowMs, schedule);

      if (!row.sealed_at || String(row.cycle_state || '') !== 'archived') {
        let roadmapFreezeJson: string | null = null;
        let archiveFreezeJson: string | null = null;
        let stagedWidgets: StagedWidgetArchive[] = [];
        if (withinCaptureWindow) {
          attemptedInStep2.add(`${repoId}\0${periodKey}`);
          const settings = await readBoardReportSettings(store, repoId);
          const captured = await captureBoardReportArchiveSnapshotWithStage(store, repoId, {
            boardDirectory: options.boardDirectory,
            periodKey,
            filterGroups: settings.filter_groups,
            embeddedWidgets: settings.defaults.embedded_widgets,
            nowMs,
          });
          const archiveSnapshot = captured.snapshot;
          stagedWidgets = captured.staged;
          roadmapFreezeJson = JSON.stringify(settings.roadmap);
          archiveFreezeJson = archiveSnapshot ? JSON.stringify(archiveSnapshot) : null;
          const hasSkippedWidgets = (archiveSnapshot?.archived_widgets ?? []).some(w => w.status !== 'archived');
          if (!archiveSnapshot || !archiveSnapshot.snapshot_slice || !archiveSnapshot.delivery_7d || !archiveSnapshot.delivery_30d || hasSkippedWidgets) {
            recordArchiveRetryFailure(store, `${repoId}\0${periodKey}`, nowMs);
          }
        }
        const now = new Date(nowMs);
        let updated = false;
        try {
          updated = await store.pg.transaction(async sql => {
            await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'board-reports:' + repoId}, 0))`;
            const [locked] = await sql`
              SELECT sealed_at, cycle_state,
                     (archive_snapshot_json IS NULL OR archive_snapshot_json = '') AS missing_archive
                FROM public_board_reports
               WHERE repository_id=${repoId} AND period_key=${periodKey}
               FOR UPDATE`;
            if (!locked || (locked.sealed_at && String(locked.cycle_state || '') === 'archived')) return false;
            const willWriteArchive = Boolean(locked.missing_archive) && archiveFreezeJson !== null;
            const [res] = await sql`
              UPDATE public_board_reports
                 SET cycle_state = 'archived',
                     sealed_at = COALESCE(sealed_at, ${now}),
                     sealed_by = COALESCE(sealed_by, 'system:auto-rollover'),
                     roadmap_snapshot_json = COALESCE(roadmap_snapshot_json, ${roadmapFreezeJson}),
                     archive_snapshot_json = COALESCE(archive_snapshot_json, ${archiveFreezeJson})
               WHERE repository_id=${repoId} AND period_key=${periodKey} AND (sealed_at IS NULL OR cycle_state <> 'archived')
               RETURNING period_key`;
            if (res && willWriteArchive && stagedWidgets.length) {
              await publishStagedWidgetArchives(stagedWidgets);
            }
            return Boolean(res);
          });
        } finally {
          await cleanupStagedWidgetArchives(stagedWidgets);
        }
        if (updated) {
          sealed++;
          store.audit('system:auto-rollover', 'repository.board.report_period_sealed', `${repoId}/${periodKey}`, repoId);
          invalidateBoardReportCache(store, repoId);
        }
      }

      // Only auto-start / auto-rollover the immediately preceding ISO week into the current ISO week.
      if (schedule.auto_rollover && nextIsoWeekKey(periodKey) === currentPeriod.period_key) {
        try {
          const [existingNext] = await store.pg.sql`
            SELECT cycle_state FROM public_board_reports
             WHERE repository_id=${repoId} AND period_key=${currentPeriod.period_key}
             LIMIT 1`;
          if (existingNext && String(existingNext.cycle_state || '') === 'draft') {
            await syncBoardReportDraftInherited(
              store,
              repoId,
              currentPeriod.period_key,
              { source_period_key: periodKey },
              'system:auto-rollover',
              { nowMs, preserveExistingOnOverflow: true },
            );
            await startBoardReportCycle(
              store,
              repoId,
              currentPeriod.period_key,
              { provision_next_draft: false },
              'system:auto-rollover',
              { nowMs, boardDirectory: options.boardDirectory },
            );
            rolled_over++;
          } else if (!existingNext) {
            await rolloverBoardReportPeriod(
              store,
              repoId,
              currentPeriod.period_key,
              {
                source_period_key: periodKey,
                period_label: currentPeriod.period_label,
              },
              'system:auto-rollover',
              { nowMs, boardDirectory: options.boardDirectory },
            );
            rolled_over++;
          }
        } catch (err) {
          const code = (err as { code?: string })?.code;
          if (code !== 'board_report_period_exists' && code !== 'board_report_cycle_already_active') throw err;
        }
      }
    } catch (err) {
      errors++;
      console.error(`[public-board] report reconcile failed for repository ${repoId} period ${periodKey}:`, err);
    }
  }

  // 3. Retry failed or partial archive snapshot captures ONLY for rows sealed within the bounded grace window,
  // with per-(repo, period) exponential backoff (5m -> 10m -> 15m) and skipping delivery queries when already captured.
  try {
    const retryMap = getArchiveRetryMap(store);
    const retryCandidates = oldRows(await store.pg.sql`
      SELECT repository_id, period_key,
             (roadmap_snapshot_json IS NULL) AS missing_roadmap,
             archive_snapshot_json
        FROM public_board_reports
       WHERE sealed_at IS NOT NULL
         AND sealed_at >= ${new Date(nowMs - BOARD_REPORT_ARCHIVE_CAPTURE_GRACE_MS)}
         AND (
           roadmap_snapshot_json IS NULL
           OR archive_snapshot_json IS NULL
           OR archive_snapshot_json = ''
           OR archive_snapshot_json LIKE '%"snapshot_slice":null%'
           OR archive_snapshot_json LIKE '%"delivery_7d":null%'
           OR archive_snapshot_json LIKE '%"delivery_30d":null%'
           OR archive_snapshot_json LIKE '%"status":"skipped_%'
         )
       ORDER BY repository_id, period_key DESC`) as Row[];

    for (const row of retryCandidates) {
      const repoId = String(row.repository_id);
      const periodKey = String(row.period_key);
      const backoffKey = `${repoId}\0${periodKey}`;
      try {
        if (attemptedInStep2.has(backoffKey)) continue;
        if (!isWithinArchiveCaptureWindow(periodKey, nowMs, schedule)) {
          retryMap.delete(backoffKey);
          continue;
        }
        const backoff = retryMap.get(backoffKey);
        if (backoff && nowMs < backoff.nextRetryAt) continue;

        const missingRoadmap = Boolean(row.missing_roadmap);
        const existingArchive = normalizeArchiveSnapshotSafe(row.archive_snapshot_json);
        const settings = await readBoardReportSettings(store, repoId);
        const configuredWidgets = settings.defaults.embedded_widgets ?? [];
        const retryWidgets: BoardReportEmbeddedWidget[] = !existingArchive
          ? configuredWidgets
          : (existingArchive.archived_widgets ?? [])
              .filter(rec => rec && rec.status !== 'archived')
              .map(rec => {
                const cleanSlug = String(rec.slug || '').trim().toLowerCase();
                const liveCfg = configuredWidgets.find(w => String(w.slug || '').trim().toLowerCase() === cleanSlug);
                return liveCfg ?? {
                  id: rec.id,
                  slug: cleanSlug,
                  title: rec.title,
                  entry: rec.entry,
                  placement: rec.placement,
                  ...(rec.height !== undefined ? { height: rec.height } : {}),
                };
              });
        const hasPendingWidgets = retryWidgets.length > 0;
        const needsArchive = !existingArchive
          || existingArchive.snapshot_slice === null
          || existingArchive.delivery_7d === null
          || existingArchive.delivery_30d === null
          || hasPendingWidgets;
        if (!missingRoadmap && !needsArchive) {
          retryMap.delete(backoffKey);
          continue;
        }

        const hasDeliveryAlready = Boolean(existingArchive?.delivery_7d && existingArchive?.delivery_30d);
        const freshCapture = needsArchive
          ? await captureBoardReportArchiveSnapshotWithStage(store, repoId, {
              boardDirectory: options.boardDirectory,
              periodKey,
              filterGroups: existingArchive?.filter_groups ?? settings.filter_groups,
              embeddedWidgets: hasPendingWidgets ? retryWidgets : [],
              existingArchivedWidgets: existingArchive?.archived_widgets,
              nowMs,
              skipDelivery: hasDeliveryAlready,
              skipWidgets: !hasPendingWidgets,
            })
          : null;
        try {
          const quickMerge = needsArchive
            ? mergeArchiveSnapshots(store, repoId, existingArchive, freshCapture?.snapshot ?? null)
            : { merged: existingArchive, improved: false, newlyArchivedSlugs: new Set<string>() };
          if (!missingRoadmap && !quickMerge.improved) {
            recordArchiveRetryFailure(store, backoffKey, nowMs);
            continue;
          }

          const txResult = await store.pg.transaction(async sql => {
            await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'board-reports:' + repoId}, 0))`;
            const [lockedRow] = oldRows(await sql`
              SELECT roadmap_snapshot_json, archive_snapshot_json
                FROM public_board_reports
               WHERE repository_id=${repoId} AND period_key=${periodKey} AND sealed_at IS NOT NULL
               FOR UPDATE`) as Row[];
            if (!lockedRow) return { updated: false, merged: existingArchive };

            const lockedMissingRoadmap = lockedRow.roadmap_snapshot_json == null;
            const lockedArchive = normalizeArchiveSnapshotSafe(lockedRow.archive_snapshot_json);
            const lockedMerge = needsArchive
              ? mergeArchiveSnapshots(store, repoId, lockedArchive, freshCapture?.snapshot ?? null)
              : { merged: lockedArchive, improved: false, newlyArchivedSlugs: new Set<string>() };
            if (!lockedMissingRoadmap && !lockedMerge.improved) {
              return { updated: false, merged: lockedArchive };
            }

            const nextRoadmapJson = lockedMissingRoadmap ? JSON.stringify(settings.roadmap) : null;
            const nextArchiveJson = lockedMerge.improved && lockedMerge.merged ? JSON.stringify(lockedMerge.merged) : null;
            const [res] = await sql`
              UPDATE public_board_reports
                 SET roadmap_snapshot_json = COALESCE(roadmap_snapshot_json, ${nextRoadmapJson}),
                     archive_snapshot_json = COALESCE(${nextArchiveJson}, archive_snapshot_json)
               WHERE repository_id=${repoId} AND period_key=${periodKey} AND sealed_at IS NOT NULL
               RETURNING period_key`;
            if (res && lockedMerge.improved && lockedMerge.newlyArchivedSlugs.size > 0 && freshCapture?.staged.length) {
              await publishStagedWidgetArchives(freshCapture.staged, lockedMerge.newlyArchivedSlugs);
            }
            return { updated: Boolean(res), merged: lockedMerge.merged };
          });
          if (txResult.updated) {
            retried++;
            invalidateBoardReportCache(store, repoId);
          }
          const remainingWidgets = !txResult.merged
            ? configuredWidgets.length > 0
            : (txResult.merged.archived_widgets ?? []).some(rec => rec && rec.status !== 'archived');
          const nowComplete = Boolean(
            txResult.merged?.snapshot_slice
            && txResult.merged?.delivery_7d
            && txResult.merged?.delivery_30d
            && !remainingWidgets,
          );
          if (nowComplete) {
            retryMap.delete(backoffKey);
          } else {
            recordArchiveRetryFailure(store, backoffKey, nowMs);
          }
        } finally {
          await cleanupStagedWidgetArchives(freshCapture?.staged);
        }
      } catch (err) {
        errors++;
        recordArchiveRetryFailure(store, backoffKey, nowMs);
        console.error(`[public-board] archive capture retry failed for repository ${repoId} period ${periodKey}:`, err);
      }
    }
  } catch (err) {
    errors++;
    console.error('[public-board] archive capture retry query failed:', err);
  }

  return { sealed, rolled_over, retried, errors };
}

export async function deleteBoardReportPeriod(
  store: Store,
  repositoryId: string,
  rawPeriodKey: string,
  actorId: string,
  options: { nowMs?: number; boardDirectory?: string } = {},
): Promise<{ deleted: true; period_key: string }> {
  const periodKey = validatePeriodKey(rawPeriodKey, 'period_key');
  const nowMs = options.nowMs ?? Date.now();
  const schedule = readBoardReportSchedule(store);
  const deleted = await store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'board-reports:' + repositoryId}, 0))`;
    const [existingRow] = oldRows(await sql`
      SELECT * FROM public_board_reports
       WHERE repository_id=${repositoryId} AND period_key=${periodKey}
       FOR UPDATE`) as Row[];
    if (!existingRow) return fail(404, 'board_report_not_found');
    const [newerRow] = await sql`
      SELECT 1 AS hit FROM public_board_reports
       WHERE repository_id=${repositoryId} AND period_key > ${periodKey} AND cycle_state <> 'draft'
       LIMIT 1`;
    const projected = projectReportRow(existingRow, {
      hasNewerPeriod: Boolean(newerRow),
      nowMs,
      schedule,
    });
    if (projected.cycle_state === 'draft') {
      await sql`
        DELETE FROM public_board_reports
         WHERE repository_id=${repositoryId} AND period_key=${periodKey}`;
      store.audit(actorId, 'repository.board.report_period_deleted', `${repositoryId}/${periodKey}`, repositoryId);
      return { deleted: true as const, period_key: periodKey };
    }
    if (projected.period_locked) {
      return fail(400, 'board_report_period_delete_forbidden', 'period_key', {
        reason: projected.period_lock_reason,
        sealed_at: projected.sealed_at,
      });
    }
    const hasProtectedTrail = projected.weekly_plan.some(
      it => it.locked_plan || (it.progress_updates?.length ?? 0) > 0 || (it.change_log?.length ?? 0) > 0,
    );
    if (hasProtectedTrail) {
      return fail(400, 'board_report_period_delete_forbidden', 'period_key', {
        reason: 'has_recorded_trail',
      });
    }
    await sql`
      DELETE FROM public_board_reports
       WHERE repository_id=${repositoryId} AND period_key=${periodKey}`;

    // If deleting a mistaken unsealed blank newer non-draft exposes the previous week while its own
    // cutoff has not yet elapsed AND it was only auto-sealed by that superseded period, restore it to active.
    const [newLatest] = await sql`
      SELECT period_key, sealed_by FROM public_board_reports
       WHERE repository_id=${repositoryId} AND cycle_state <> 'draft'
       ORDER BY period_key DESC
       LIMIT 1
       FOR UPDATE`;
    if (newLatest && String(newLatest.sealed_by || '') === 'system:superseded') {
      const prevKey = String(newLatest.period_key);
      const prevSealMs = isoWeekEndUtcMs(prevKey, schedule);
      if (prevSealMs === null || nowMs < prevSealMs) {
        await sql`
          UPDATE public_board_reports
             SET cycle_state = 'active',
                 sealed_at = NULL,
                 sealed_by = NULL,
                 roadmap_snapshot_json = NULL,
                 archive_snapshot_json = NULL
           WHERE repository_id=${repositoryId} AND period_key=${prevKey}`;
        if (options.boardDirectory) {
          await removePeriodWidgetArchives(options.boardDirectory, repositoryId, prevKey);
        }
      }
    }

    store.audit(actorId, 'repository.board.report_period_deleted', `${repositoryId}/${periodKey}`, repositoryId);
    return { deleted: true as const, period_key: periodKey };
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
  const metrics: BoardExtensionSummaryMetric[] = Array.isArray(o.metrics)
    ? o.metrics
        .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object' && !Array.isArray(m)))
        .map(m => {
          const label = safeStr(m.label, 48);
          const value = safeStr(m.value, 32);
          const delta = safeStr(m.delta, 24);
          const sub = safeStr(m.sub, 80);
          if (!label || !value) return null;
          return {
            label,
            value,
            ...(delta ? { delta, delta_tone: safeTone(m.delta_tone) } : {}),
            ...(sub ? { sub } : {}),
          } as BoardExtensionSummaryMetric;
        })
        .filter((m): m is BoardExtensionSummaryMetric => m !== null)
        .slice(0, BOARD_REPORT_LIMITS.max_extension_summary_metrics)
    : [];
  const calendar: BoardExtensionSummaryCalendarDay[] = Array.isArray(o.calendar)
    ? o.calendar
        .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object' && !Array.isArray(c)))
        .map(c => {
          const date = safeStr(c.date, 24);
          if (!date) return null;
          const label = safeStr(c.label, 40);
          const detail = safeStr(c.detail, 140);
          return {
            date,
            status: safeTone(c.status),
            ...(label ? { label } : {}),
            ...(detail ? { detail } : {}),
          } as BoardExtensionSummaryCalendarDay;
        })
        .filter((c): c is BoardExtensionSummaryCalendarDay => c !== null)
        .slice(-BOARD_REPORT_LIMITS.max_extension_summary_calendar_days)
    : [];
  let updated_at: string | null = null;
  if (typeof o.updated_at === 'string' && o.updated_at.trim()) {
    const ms = Date.parse(o.updated_at.trim());
    if (Number.isFinite(ms)) updated_at = new Date(ms).toISOString();
  }
  if (!headline && !badges.length && !notes.length && !metrics.length && !calendar.length) return null;
  return {
    slug,
    tab_title: tabTitle || slug,
    title,
    status,
    headline,
    badges,
    notes,
    ...(metrics.length ? { metrics } : {}),
    ...(calendar.length ? { calendar } : {}),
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

/** Lists enabled custom static tabs with their publish status and optional compact `widget.html` detection. */
export async function listAvailableBoardWidgets(
  store: Store,
  repositoryId: string,
  activePath: string | null | undefined,
): Promise<BoardAvailableWidgetItem[]> {
  const extensions = await listBoardExtensions(store, repositoryId);
  const enabled = extensions.filter(ext => ext.enabled && !RESERVED_SLUGS.has(ext.slug));
  if (!enabled.length) return [];
  const checkFile = async (p: string) => {
    const info = await stat(p).catch(() => null);
    return Boolean(info?.isFile());
  };
  return Promise.all(enabled.map(async ext => {
    const appDir = activePath ? join(activePath, 'board/apps', ext.slug) : null;
    const [published, hasWidgetEntry] = appDir
      ? await Promise.all([checkFile(join(appDir, 'index.html')), checkFile(join(appDir, 'widget.html'))])
      : [false, false];
    return {
      slug: ext.slug,
      title: ext.title || ext.slug,
      routing_mode: ext.routing_mode === 'spa' ? 'spa' : 'static',
      published,
      has_widget_entry: hasWidgetEntry,
      revision: ext.revision,
      last_collected_at: ext.last_collected_at,
    };
  }));
}

/** Builds the public `data/report.json` response payload (caller applies live redaction). */
export async function buildPublicBoardReportPayload(
  store: Store,
  repositoryId: string,
  fullName: string,
  activePath: string | null | undefined,
  requestedPeriodKey?: string | null,
): Promise<PublicBoardReportPayload> {
  const [bundle, liveExtensionSummaries, availableWidgets] = await Promise.all([
    readBoardReportBundle(store, repositoryId, requestedPeriodKey, { includeDrafts: false }),
    readPublishedExtensionSummaries(store, repositoryId, activePath),
    listAvailableBoardWidgets(store, repositoryId, activePath),
  ]);
  const archiveSnap = bundle.report?.archive_snapshot ?? null;
  const publicReport = bundle.report ? stripEditorOnlyFieldsForPublic(bundle.report) : null;
  const publicPreviousCycle = bundle.previous_cycle
    ? {
        period_key: bundle.previous_cycle.period_key,
        period_label: bundle.previous_cycle.period_label,
        health_status: bundle.previous_cycle.health_status,
        cycle_state: bundle.previous_cycle.cycle_state,
        sealed_at: bundle.previous_cycle.sealed_at,
        weekly_plan: bundle.previous_cycle.weekly_plan,
      }
    : null;
  const isArchived = Boolean(bundle.report?.period_locked);
  return {
    schema: 'launchpad.board-report/v1',
    repository: fullName,
    generated_at: new Date().toISOString(),
    schedule: bundle.schedule,
    roadmap: bundle.settings.roadmap,
    roadmap_updated_at: bundle.settings.updated_at,
    defaults: bundle.settings.defaults,
    filter_groups: archiveSnap
      ? archiveSnap.filter_groups
      : (isArchived ? { prs: [], issues: [] } : bundle.settings.filter_groups),
    periods: bundle.periods,
    selected_period_key: bundle.selected_period_key,
    ...(bundle.requested_period_missing ? { requested_period_missing: true } : {}),
    report: publicReport,
    previous_cycle: publicPreviousCycle,
    extension_summaries: archiveSnap
      ? archiveSnap.extension_summaries
      : (isArchived ? [] : liveExtensionSummaries),
    available_widgets: availableWidgets,
  };
}

export type BoardReportJson = Json;
