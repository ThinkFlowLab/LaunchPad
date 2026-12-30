import { readdir, readFile } from 'node:fs/promises';
import v8 from 'node:v8';
import type { Store } from '../storage/database.js';
import { safeShutdown } from '../maintenance/safe-shutdown.js';
import { hourFloor, type SlowStatementSample, type SlowStatements } from '../storage/sql-telemetry.js';
import type { StallEvent, StallMonitor } from './stalls.js';
import type { DispatchBacklogMonitor, DispatchBacklogStatus } from '../dispatch/backlog.js';
import { inspectDueProgressBacklog, progressSettleMetrics } from '../review/progress.js';
import {
  alertTitle,
  DEFAULT_PLATFORM_ALERT_COOLDOWN_MS,
  DEFAULT_PLATFORM_ALERT_PUSH_INTERVAL_MS,
  formatAlertMinutes,
  PlatformAlertTracker,
  type PlatformAlertAction,
  type PlatformAlertEntry,
  type PlatformAlertNotifier,
  type PlatformAlertState,
} from './platform-alerts.js';
import { SingleFlightRunner } from './single-flight.js';
import { approvalGateQueueStats } from '../approval/gate/trigger.js';
import { getBotWakeQueueMetrics } from '../review/bot-pr-wake.js';
import { getEventFilterSandboxStats } from '../events/sandbox.js';
import { getActionScriptSandboxStats } from '../events/action-script-sandbox.js';
import { getBoardRedactionWorkerPoolStats } from '../public-board/redaction-worker.js';
import { getPublicBoardCacheUsage } from '../public-board/serve.js';
import { getModelGatewayStats } from '../harness/model-gateway.js';
import { getTaskPayloadBodyCacheStats } from '../storage/task-payload-blobs.js';
import { webhookQueueLane, type WebhookQueueLane } from '../app/webhook-processor.js';

const MIB = 1024 * 1024;
const HOUR_MS = 3_600_000;
const CGROUP_UNLIMITED_SENTINEL = 1024 ** 5; // 1 PiB: kernel sentinel for "no cgroup limit" on cgroup v1

export const DEFAULT_RUNTIME_HEALTH_INTERVAL_MS = 60_000;
export const DEFAULT_RUNTIME_HEALTH_WINDOW_HOURS = 24;
export const DEFAULT_RUNTIME_HEALTH_COOLDOWN_MS = DEFAULT_PLATFORM_ALERT_COOLDOWN_MS;
export const DEFAULT_MEMORY_HEAP_RATIO_THRESHOLD = 0.75;
export const DEFAULT_MEMORY_HIGH_WATER_CONSECUTIVE = 3;
export const DEFAULT_MEMORY_RSS_CGROUP_RATIO = 0.75;
export const DEFAULT_MEMORY_RSS_HEAP_LIMIT_MULTIPLIER = 1.25;
export const DEFAULT_MEMORY_LEAK_WINDOW_MS = 60 * 60_000;
export const DEFAULT_MEMORY_LEAK_GROWTH_BYTES = 512 * MIB;
export const DEFAULT_MEMORY_WATCH_HEAP_RATIO = 0.5;
export const DEFAULT_MEMORY_WATCH_RSS_BYTES = 2048 * MIB;
export const DEFAULT_MEMORY_DIAG_LOG_INTERVAL_MS = 15 * 60_000;

export const DEFAULT_WEBHOOK_INBOX_PENDING_THRESHOLD = 500;
export const DEFAULT_WEBHOOK_INBOX_AGE_MS = 5 * 60_000;
export const DEFAULT_WEBHOOK_INBOX_EXPIRED_LEASE_AGE_MS = 60_000;

export const DEFAULT_PROGRESS_STALE_THRESHOLD = 20;
export const DEFAULT_PROGRESS_STALE_DURATION_MS = 10 * 60_000;
export const DEFAULT_PROGRESS_LOOP_ATTEMPTS_PER_MIN = 50;
export const DEFAULT_PROGRESS_LOOP_RECOVER_RATIO = 0.4;
export const DEFAULT_PROGRESS_LOOP_TRIGGER_PROGRESSED_RATIO = 0.05;
export const DEFAULT_PROGRESS_LOOP_RECOVER_PROGRESSED_RATIO = 0.2;

/** Hysteresis recovery threshold for `issue_development_progress` spin-loop alerting (40% of trigger, >= 1). */
export function progressLoopRecoverThreshold(triggerAttemptsPerMin: number): number {
  const trigger = Math.max(1, Math.floor(triggerAttemptsPerMin));
  return Math.min(trigger, Math.max(1, Math.floor(trigger * DEFAULT_PROGRESS_LOOP_RECOVER_RATIO)));
}

export const DEFAULT_STALL_ALERT_SINGLE_MS = 10_000;
export const DEFAULT_STALL_ALERT_WINDOW_MS = 5 * 60_000;
export const DEFAULT_STALL_ALERT_WINDOW_COUNT = 3;

export const DEFAULT_SLOW_SQL_ALERT_SINGLE_MS = 10_000;
export const DEFAULT_SLOW_SQL_ALERT_WINDOW_MS = 5 * 60_000;
export const DEFAULT_SLOW_SQL_ALERT_WINDOW_COUNT = 20;

export interface RuntimeHealthConfig {
  enabled: boolean;
  intervalMs: number;
  windowHours: number;
  /** How often an ongoing alert is logged, audited and offered for a push again. */
  cooldownMs: number;
  /** The least time between two pushes of the same kind of alert to the same person, for every platform alert (#506). */
  pushIntervalMs: number;
  heapRatioThreshold: number;
  heapConsecutiveSamples: number;
  rssAnonThresholdBytes: number | null;
  leakWindowMs: number;
  leakGrowthBytes: number;
  /** Heap ratio (0..1) above which concise V8 heap-space & top-gauge diagnostics are logged periodically. */
  memoryWatchHeapRatio: number;
  /** Absolute RSS / RssAnon byte threshold (0 disables) above which diagnostic snapshots are logged periodically. */
  memoryWatchRssBytes: number;
  /** Minimum interval (ms) between elevated-memory diagnostic snapshot log lines (0 disables watch logs). */
  memoryDiagLogIntervalMs: number;
  webhookInboxPendingThreshold: number;
  webhookInboxAgeMs: number;
  webhookInboxExpiredLeaseAgeMs: number;
  progressStaleThreshold: number;
  progressStaleDurationMs: number;
  progressLoopAttemptsPerMin: number;
  stallSingleMs: number;
  stallWindowMs: number;
  stallWindowCount: number;
  slowSqlSingleMs: number;
  slowSqlWindowMs: number;
  slowSqlWindowCount: number;
}

function envBool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const v = raw.trim().toLowerCase();
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  throw new Error(`${name} must be '1', '0', 'true', or 'false', got ${JSON.stringify(raw)}`);
}

function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const trimmed = raw.trim();
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

/**
 * Parses and validates runtime health observability & alerting settings from environment variables.
 * Unset variables fall back to safe operational defaults; invalid values fail fast on startup.
 */
export function runtimeHealthConfigFromEnv(env: NodeJS.ProcessEnv = process.env): RuntimeHealthConfig {
  const rssAnonMib = envInt(env, 'BOT_RUNTIME_HEALTH_RSS_ANON_MIB', 0, 0);
  const heapRatioPct = envInt(env, 'BOT_RUNTIME_HEALTH_HEAP_RATIO_PCT', Math.round(DEFAULT_MEMORY_HEAP_RATIO_THRESHOLD * 100), 1, 99);
  const leakGrowthMib = envInt(env, 'BOT_RUNTIME_HEALTH_LEAK_GROWTH_MIB', Math.round(DEFAULT_MEMORY_LEAK_GROWTH_BYTES / MIB), 1);
  const memoryWatchHeapPct = envInt(env, 'BOT_RUNTIME_HEALTH_MEMORY_WATCH_HEAP_PCT', Math.round(DEFAULT_MEMORY_WATCH_HEAP_RATIO * 100), 1, 99);
  const memoryWatchRssMib = envInt(env, 'BOT_RUNTIME_HEALTH_MEMORY_WATCH_RSS_MIB', Math.round(DEFAULT_MEMORY_WATCH_RSS_BYTES / MIB), 0);
  const rawDiagInterval = envInt(env, 'BOT_RUNTIME_HEALTH_MEMORY_DIAG_INTERVAL_MS', DEFAULT_MEMORY_DIAG_LOG_INTERVAL_MS, 0);
  if (rawDiagInterval > 0 && rawDiagInterval < 1000) {
    throw new Error(`BOT_RUNTIME_HEALTH_MEMORY_DIAG_INTERVAL_MS must be 0 or >= 1000, got ${JSON.stringify(env.BOT_RUNTIME_HEALTH_MEMORY_DIAG_INTERVAL_MS)}`);
  }
  const pushIntervalMs = envInt(env, 'BOT_RUNTIME_HEALTH_COOLDOWN_MS', DEFAULT_PLATFORM_ALERT_PUSH_INTERVAL_MS, 1000);
  return {
    enabled: envBool(env, 'BOT_RUNTIME_HEALTH_ENABLED', true),
    intervalMs: envInt(env, 'BOT_RUNTIME_HEALTH_INTERVAL_MS', DEFAULT_RUNTIME_HEALTH_INTERVAL_MS, 1000),
    windowHours: DEFAULT_RUNTIME_HEALTH_WINDOW_HOURS,
    // A deployment that asks for pushes more often than the default reminders gets reminders that often too.
    cooldownMs: Math.min(DEFAULT_RUNTIME_HEALTH_COOLDOWN_MS, pushIntervalMs),
    pushIntervalMs,
    heapRatioThreshold: heapRatioPct / 100,
    heapConsecutiveSamples: envInt(env, 'BOT_RUNTIME_HEALTH_HEAP_CONSECUTIVE', DEFAULT_MEMORY_HIGH_WATER_CONSECUTIVE, 1),
    rssAnonThresholdBytes: rssAnonMib > 0 ? rssAnonMib * MIB : null,
    leakWindowMs: envInt(env, 'BOT_RUNTIME_HEALTH_LEAK_WINDOW_MS', DEFAULT_MEMORY_LEAK_WINDOW_MS, 60_000),
    leakGrowthBytes: leakGrowthMib * MIB,
    memoryWatchHeapRatio: memoryWatchHeapPct / 100,
    memoryWatchRssBytes: memoryWatchRssMib * MIB,
    memoryDiagLogIntervalMs: rawDiagInterval,
    webhookInboxPendingThreshold: envInt(env, 'BOT_WEBHOOK_INBOX_PENDING_THRESHOLD', DEFAULT_WEBHOOK_INBOX_PENDING_THRESHOLD, 1),
    webhookInboxAgeMs: envInt(env, 'BOT_WEBHOOK_INBOX_AGE_MS', DEFAULT_WEBHOOK_INBOX_AGE_MS, 1000),
    webhookInboxExpiredLeaseAgeMs: DEFAULT_WEBHOOK_INBOX_EXPIRED_LEASE_AGE_MS,
    progressStaleThreshold: envInt(env, 'BOT_PROGRESS_STALE_THRESHOLD', DEFAULT_PROGRESS_STALE_THRESHOLD, 1),
    progressStaleDurationMs: envInt(env, 'BOT_PROGRESS_STALE_DURATION_MS', DEFAULT_PROGRESS_STALE_DURATION_MS, 1000),
    progressLoopAttemptsPerMin: envInt(env, 'BOT_PROGRESS_LOOP_ATTEMPTS_PER_MIN', DEFAULT_PROGRESS_LOOP_ATTEMPTS_PER_MIN, 1),
    stallSingleMs: envInt(env, 'BOT_STALL_ALERT_SINGLE_MS', DEFAULT_STALL_ALERT_SINGLE_MS, 1000),
    stallWindowMs: envInt(env, 'BOT_STALL_ALERT_WINDOW_MS', DEFAULT_STALL_ALERT_WINDOW_MS, 1000),
    stallWindowCount: envInt(env, 'BOT_STALL_ALERT_WINDOW_COUNT', DEFAULT_STALL_ALERT_WINDOW_COUNT, 1),
    slowSqlSingleMs: envInt(env, 'BOT_SLOW_SQL_ALERT_SINGLE_MS', DEFAULT_SLOW_SQL_ALERT_SINGLE_MS, 1000),
    slowSqlWindowMs: envInt(env, 'BOT_SLOW_SQL_ALERT_WINDOW_MS', DEFAULT_SLOW_SQL_ALERT_WINDOW_MS, 1000),
    slowSqlWindowCount: envInt(env, 'BOT_SLOW_SQL_ALERT_WINDOW_COUNT', DEFAULT_SLOW_SQL_ALERT_WINDOW_COUNT, 1),
  };
}

// --- Linux /proc & cgroup readers ------------------------------------------------------------------------------------

export interface ProcSelfStatusMetrics {
  rss_anon_bytes: number | null;
  vm_hwm_bytes: number | null;
  threads: number | null;
}

export interface LinuxProcMetrics extends ProcSelfStatusMetrics {
  available: boolean;
  open_fds: number | null;
  cgroup_memory_limit_bytes: number | null;
}

/** Parses `RssAnon`, `VmHWM` (in kB), and `Threads` from Linux `/proc/self/status`. */
export function parseProcSelfStatus(text: string): ProcSelfStatusMetrics {
  const kib = (field: string): number | null => {
    const match = new RegExp(`^${field}:\\s*(\\d+)\\s*kB\\b`, 'm').exec(text);
    if (!match) return null;
    const value = Number(match[1]);
    return Number.isFinite(value) && value >= 0 ? value * 1024 : null;
  };
  const intField = (field: string): number | null => {
    const match = new RegExp(`^${field}:\\s*(\\d+)\\b`, 'm').exec(text);
    if (!match) return null;
    const value = Number(match[1]);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  };
  return {
    rss_anon_bytes: kib('RssAnon'),
    vm_hwm_bytes: kib('VmHWM'),
    threads: intField('Threads'),
  };
}

/** Parses cgroup v2 `memory.max` or cgroup v1 `memory.limit_in_bytes`; returns null when unlimited or invalid. */
export function parseCgroupMemoryLimit(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed === 'max') return null;
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value <= 0 || value >= CGROUP_UNLIMITED_SENTINEL) return null;
  return value;
}

export interface LinuxProcReader {
  readFile: (path: string) => Promise<string>;
  readdir: (path: string) => Promise<string[]>;
}

const defaultLinuxReader: LinuxProcReader = {
  readFile: path => readFile(path, 'utf8'),
  readdir: path => readdir(path),
};

export async function readLinuxProcMetrics(
  platform: string = process.platform,
  reader: LinuxProcReader = defaultLinuxReader,
): Promise<LinuxProcMetrics> {
  if (platform !== 'linux') {
    return {
      available: false,
      rss_anon_bytes: null,
      vm_hwm_bytes: null,
      threads: null,
      open_fds: null,
      cgroup_memory_limit_bytes: null,
    };
  }
  const [statusResult, fdResult, cgroupV2Result, cgroupV1Result] = await Promise.all([
    reader.readFile('/proc/self/status').catch(() => null),
    reader.readdir('/proc/self/fd').catch(() => null),
    reader.readFile('/sys/fs/cgroup/memory.max').catch(() => null),
    reader.readFile('/sys/fs/cgroup/memory/memory.limit_in_bytes').catch(() => null),
  ]);
  const parsed = statusResult !== null ? parseProcSelfStatus(statusResult) : { rss_anon_bytes: null, vm_hwm_bytes: null, threads: null };
  const cgroupLimit = (cgroupV2Result !== null ? parseCgroupMemoryLimit(cgroupV2Result) : null)
    ?? (cgroupV1Result !== null ? parseCgroupMemoryLimit(cgroupV1Result) : null);
  return {
    available: statusResult !== null || fdResult !== null,
    rss_anon_bytes: parsed.rss_anon_bytes,
    vm_hwm_bytes: parsed.vm_hwm_bytes,
    threads: parsed.threads,
    open_fds: fdResult !== null ? fdResult.length : null,
    cgroup_memory_limit_bytes: cgroupLimit,
  };
}

// --- Memory & V8 snapshot types --------------------------------------------------------------------------------------

export interface HeapSpaceMetric {
  name: string;
  size_bytes: number;
  used_bytes: number;
  available_bytes: number;
  physical_bytes: number;
}

export interface NodeV8MemoryRaw {
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
  arrayBuffers: number;
  heapSizeLimit: number;
  usedHeapSize: number;
  totalHeapSize: number;
  mallocedMemory: number;
  peakMallocedMemory: number;
  heapSpaces: HeapSpaceMetric[];
}

export function readNodeV8Memory(): NodeV8MemoryRaw {
  const mem = process.memoryUsage();
  const heap = v8.getHeapStatistics();
  const spaces = v8.getHeapSpaceStatistics().map(s => ({
    name: s.space_name,
    size_bytes: s.space_size,
    used_bytes: s.space_used_size,
    available_bytes: s.space_available_size,
    physical_bytes: s.physical_space_size,
  }));
  spaces.sort((a, b) => b.used_bytes - a.used_bytes || a.name.localeCompare(b.name));
  return {
    rss: mem.rss,
    heapUsed: mem.heapUsed,
    heapTotal: mem.heapTotal,
    external: mem.external,
    arrayBuffers: mem.arrayBuffers,
    heapSizeLimit: heap.heap_size_limit,
    usedHeapSize: heap.used_heap_size,
    totalHeapSize: heap.total_heap_size,
    mallocedMemory: heap.malloced_memory,
    peakMallocedMemory: heap.peak_malloced_memory,
    heapSpaces: spaces,
  };
}

export type RssAnonThresholdSource = 'env' | 'cgroup' | 'heap_limit_ratio' | 'none';

export interface MemorySnapshot {
  sampled_at: string;
  rss_bytes: number;
  heap_used_bytes: number;
  heap_total_bytes: number;
  external_bytes: number;
  array_buffers_bytes: number;
  heap_size_limit_bytes: number;
  used_heap_size_bytes: number;
  total_heap_size_bytes: number;
  malloced_memory_bytes: number;
  peak_malloced_memory_bytes: number;
  heap_used_ratio: number;
  rss_anon_bytes: number | null;
  rss_anon_ratio: number | null;
  rss_anon_threshold_bytes: number | null;
  rss_anon_threshold_source: RssAnonThresholdSource;
  vm_hwm_bytes: number | null;
  threads: number | null;
  open_fds: number | null;
  cgroup_memory_limit_bytes: number | null;
  heap_spaces: HeapSpaceMetric[];
}

export interface MemoryHourSummary {
  hour: string;
  samples: number;
  rss_peak_bytes: number;
  rss_avg_bytes: number;
  rss_latest_bytes: number;
  heap_used_peak_bytes: number;
  heap_used_avg_bytes: number;
  heap_used_latest_bytes: number;
  heap_used_ratio_peak: number;
  rss_anon_peak_bytes: number | null;
  open_fds_peak: number | null;
}

interface MemoryHourBucket {
  hourMs: number;
  samples: number;
  rssSum: number;
  rssPeak: number;
  rssLatest: number;
  heapUsedSum: number;
  heapUsedPeak: number;
  heapUsedLatest: number;
  heapRatioPeak: number;
  rssAnonPeak: number | null;
  openFdsPeak: number | null;
}

export type MemoryHighWaterReason = 'heap_ratio' | 'rss_anon';
export type MemoryLeakReason = 'monotonic_heap_growth';

// --- Gauge registry types --------------------------------------------------------------------------------------------

export interface RuntimeGaugeEntry {
  key: string;
  label: string;
  value: number;
  unit: 'count' | 'bytes';
  bytes?: number | null;
  limit?: number | null;
  detail?: string;
}

export type RuntimeGaugeProvider = () => RuntimeGaugeEntry | null;

// --- Queue health types ----------------------------------------------------------------------------------------------

export type WebhookInboxReason = 'pending_count' | 'oldest_ready_age' | 'expired_lease';

export interface WebhookInboxRepoCount {
  repository_id: string | null;
  repository_name: string;
  pending_count: number;
}

export interface WebhookInboxEventCount {
  event: string;
  action: string;
  pending_count: number;
}

export interface WebhookInboxSnapshot {
  checked_at: string;
  pending_count: number;
  due_pending_count: number;
  backoff_pending_count: number;
  processing_count: number;
  expired_lease_count: number;
  ready_head_count: number;
  backoff_head_count: number;
  ready_heads_by_lane: Record<WebhookQueueLane, number>;
  oldest_pending_at: string | null;
  oldest_pending_age_ms: number;
  oldest_ready_head_at: string | null;
  oldest_ready_head_age_ms: number;
  oldest_expired_lease_at: string | null;
  oldest_expired_lease_age_ms: number;
  top_repositories: WebhookInboxRepoCount[];
  top_events: WebhookInboxEventCount[];
}

export interface WebhookInboxStatus extends PlatformAlertState {
  reasons: WebhookInboxReason[];
  thresholds: {
    pending_count: number;
    oldest_ready_age_ms: number;
    expired_lease_age_ms: number;
    cooldown_ms: number;
  };
  snapshot: WebhookInboxSnapshot | null;
}

export type IssueProgressReason = 'stale_due_rows' | 'spin_loop';

export interface IssueProgressSnapshot {
  checked_at: string;
  due_count: number;
  pending_due_count: number;
  unsettled_due_count: number;
  multi_round_due_count: number;
  stale_since: string | null;
  stale_duration_ms: number;
  oldest_due_updated_at: string | null;
  attempts_last_minute: number;
  no_progress_attempts_last_minute: number;
  progressed_last_minute: number;
  top_repositories: { repository_id: string; repository_name: string; due_count: number }[];
}

export interface IssueProgressStatus extends PlatformAlertState {
  reasons: IssueProgressReason[];
  thresholds: {
    stale_due_count: number;
    stale_duration_ms: number;
    loop_attempts_per_min: number;
    loop_recover_attempts_per_min: number;
    cooldown_ms: number;
  };
  snapshot: IssueProgressSnapshot | null;
}

export type StallAlertReason = 'single_stall' | 'stall_storm';
export type SlowSqlAlertReason = 'single_slow_sql' | 'slow_sql_storm';

export interface RuntimeHealthStatus {
  memory: {
    enabled: boolean;
    interval_ms: number;
    window_hours: number;
    thresholds: {
      heap_ratio: number;
      heap_consecutive_samples: number;
      rss_anon_bytes: number | null;
      leak_window_ms: number;
      leak_growth_bytes: number;
      cooldown_ms: number;
    };
    current: MemorySnapshot | null;
    diagnostics: {
      heap_spaces_summary: string;
      top_gauges_summary: string;
      watch_heap_ratio: number;
      watch_rss_bytes: number;
      diag_log_interval_ms: number;
    };
    hours: MemoryHourSummary[];
    alerts: {
      high_water: PlatformAlertState & { reasons: MemoryHighWaterReason[] };
      leak_trend: PlatformAlertState & { reasons: MemoryLeakReason[] };
    };
  };
  queues: {
    dispatch_events: DispatchBacklogStatus | null;
    webhook_inbox: WebhookInboxStatus;
    issue_development_progress: IssueProgressStatus;
  };
  gauges: {
    sampled_at: string;
    items: RuntimeGaugeEntry[];
  };
  alerts: {
    active_count: number;
    active: PlatformAlertEntry[];
    recent_recovered_at: string | null;
    items: PlatformAlertEntry[];
  };
}

export interface RuntimeHealthMonitorOptions {
  store?: Store;
  stalls?: StallMonitor;
  slowStatements?: SlowStatements;
  dispatchBacklog?: DispatchBacklogMonitor;
  config?: Partial<RuntimeHealthConfig>;
  firstDelayMs?: number;
  now?: () => number;
  log?: (level: 'warn' | 'info', line: string) => void;
  notifier?: PlatformAlertNotifier;
  respectSafeShutdown?: boolean;
  readMemory?: () => NodeV8MemoryRaw;
  readProc?: () => Promise<LinuxProcMetrics>;
}

// --- Formatting helpers ----------------------------------------------------------------------------------------------

function formatMiB(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '未知';
  return `${(bytes / MIB).toFixed(1)} MiB`;
}

function formatPct(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '未知';
  return `${(ratio * 100).toFixed(1)}%`;
}

function formatSec(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

function formatMiBAscii(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return 'n/a';
  return `${(bytes / MIB).toFixed(1)}MiB`;
}

/** Concise top V8 heap-space usage summary (`name=used/sizeMiB`) for non-intrusive memory diagnostics. */
export function formatHeapSpacesSummary(spaces: readonly HeapSpaceMetric[], limit = 4): string {
  if (!spaces.length) return 'none';
  const sorted = [...spaces]
    .sort((a, b) => b.used_bytes - a.used_bytes || b.size_bytes - a.size_bytes || a.name.localeCompare(b.name));
  const nonZero = sorted.filter(s => s.used_bytes > 0 || s.size_bytes > 0);
  const picked = (nonZero.length ? nonZero : sorted).slice(0, Math.max(1, limit));
  return picked.map(s => `${s.name}=${(s.used_bytes / MIB).toFixed(1)}/${(s.size_bytes / MIB).toFixed(1)}MiB`).join(', ');
}

/** Concise top active internal runtime gauges summary (`key=value(bytesMiB)`) for non-intrusive memory diagnostics. */
export function formatTopGaugesSummary(gauges: readonly RuntimeGaugeEntry[], limit = 5): string {
  const active = gauges
    .filter(g => g.value > 0 || (g.bytes ?? 0) > 0)
    .sort((a, b) => ((b.bytes ?? 0) - (a.bytes ?? 0)) || (b.value - a.value) || a.key.localeCompare(b.key))
    .slice(0, Math.max(1, limit));
  if (!active.length) return 'none';
  return active
    .map(g => g.bytes != null && g.bytes > 0 ? `${g.key}=${g.value}(${(g.bytes / MIB).toFixed(1)}MiB)` : `${g.key}=${g.value}`)
    .join(', ');
}

/** Single-line secret-free memory diagnostic snapshot with V8 heap spaces and top internal gauges. */
export function formatMemoryDiagnosticLine(
  snapshot: MemorySnapshot,
  gauges: readonly RuntimeGaugeEntry[],
  reason: string,
): string {
  const heapSpaces = formatHeapSpacesSummary(snapshot.heap_spaces);
  const topGauges = formatTopGaugesSummary(gauges);
  return `[runtime-health] memory snapshot (${reason}): rss=${formatMiBAscii(snapshot.rss_bytes)} rss_anon=${formatMiBAscii(snapshot.rss_anon_bytes)} heap=${formatMiBAscii(snapshot.heap_used_bytes)}/${formatMiBAscii(snapshot.heap_size_limit_bytes)} (${formatPct(snapshot.heap_used_ratio)}) external=${formatMiBAscii(snapshot.external_bytes)} array_buffers=${formatMiBAscii(snapshot.array_buffers_bytes)} malloced=${formatMiBAscii(snapshot.malloced_memory_bytes)} fds=${snapshot.open_fds ?? 'n/a'} heap_spaces=[${heapSpaces}] top_gauges=[${topGauges}]`;
}

interface LeakSample {
  at: number;
  heapUsed: number;
  gauges: Record<string, number>;
}

interface LeakEvaluation {
  breached: boolean;
  growthBytes: number;
  quartileMins: [number, number, number, number] | null;
  topGrowingGauges: { key: string; label: string; delta: number; current: number }[];
}

/**
 * Unified control-plane runtime health monitor covering:
 * 1. Process / V8 memory, Linux `/proc/self/status` + `/proc/self/fd`, 24h hourly buckets, high-water & leak trend alerts.
 * 2. Multi-queue backlog & spin-loop inspection for `webhook_inbox` and `issue_development_progress` (plus `dispatch_events` integration).
 * 3. Event-loop stall storm (`StallMonitor`) and slow PostgreSQL query storm (`SlowStatements`) active alerting.
 * 4. O(1) internal queue/cache gauge registry and unified active alert registry for `GET /api/storage`.
 */
export class RuntimeHealthMonitor {
  readonly config: RuntimeHealthConfig;
  private readonly store?: Store;
  private readonly stalls?: StallMonitor;
  private readonly slowSql?: SlowStatements;
  private readonly dispatchBacklog?: DispatchBacklogMonitor;
  private readonly firstDelayMs: number;
  private readonly now: () => number;
  private readonly logFn: (level: 'warn' | 'info', line: string) => void;
  private readonly respectSafeShutdown: boolean;
  private readonly readMemoryFn: () => NodeV8MemoryRaw;
  private readonly readProcFn: () => Promise<LinuxProcMetrics>;

  private readonly gauges = new Map<string, RuntimeGaugeProvider>();
  private readonly memoryBuckets = new Map<number, MemoryHourBucket>();
  private readonly leakSamples: LeakSample[] = [];
  private readonly recentStalls: StallEvent[] = [];
  private readonly recentSlowSql: SlowStatementSample[] = [];

  private readonly memoryHighWaterTracker: PlatformAlertTracker<MemoryHighWaterReason>;
  private readonly memoryLeakTracker: PlatformAlertTracker<MemoryLeakReason>;
  private readonly webhookInboxTracker: PlatformAlertTracker<WebhookInboxReason>;
  private readonly issueProgressTracker: PlatformAlertTracker<IssueProgressReason>;
  private readonly stallTracker: PlatformAlertTracker<StallAlertReason>;
  private readonly slowSqlTracker: PlatformAlertTracker<SlowSqlAlertReason>;

  private latestMemory: MemorySnapshot | null = null;
  private lastMemoryDiagLogAt: number | null = null;
  private consecutiveHeapBreaches = 0;
  private consecutiveRssBreaches = 0;

  private latestWebhookSnapshot: WebhookInboxSnapshot | null = null;
  private latestProgressSnapshot: IssueProgressSnapshot | null = null;
  private progressStaleSinceMs: number | null = null;

  private unsubStall?: () => void;
  private unsubSlowSql?: () => void;
  private firstTimer?: ReturnType<typeof setTimeout>;
  private timer?: ReturnType<typeof setInterval>;
  private checking: Promise<void> | null = null;
  private pendingStallAt: number | undefined;
  private pendingSlowSqlAt: number | undefined;
  private readonly stallEventRunner: SingleFlightRunner;
  private readonly slowSqlEventRunner: SingleFlightRunner;
  private stopped = false;

  constructor(options: RuntimeHealthMonitorOptions = {}) {
    const baseConfig = runtimeHealthConfigFromEnv({});
    this.config = { ...baseConfig, ...(options.config ?? {}) };
    this.store = options.store;
    this.stalls = options.stalls;
    this.slowSql = options.slowStatements;
    this.dispatchBacklog = options.dispatchBacklog;
    this.firstDelayMs = Math.max(0, Math.floor(options.firstDelayMs ?? this.config.intervalMs));
    this.now = options.now ?? (() => Date.now());
    this.logFn = options.log ?? ((level, line) => {
      if (level === 'warn') console.warn(line);
      else console.log(line);
    });
    this.respectSafeShutdown = options.respectSafeShutdown ?? true;
    this.readMemoryFn = options.readMemory ?? readNodeV8Memory;
    this.readProcFn = options.readProc ?? (() => readLinuxProcMetrics());

    const shared = {
      cooldownMs: this.config.cooldownMs,
      consolePath: '/#/settings/storage',
      store: this.store,
      log: options.log,
      notifier: options.notifier,
    };

    this.memoryHighWaterTracker = new PlatformAlertTracker<MemoryHighWaterReason>({
      ...shared,
      alertKey: 'runtime_memory_high_water',
      category: 'memory',
      title: '进程内存高水位告警',
      incidentPrefix: 'memory-high-water',
      auditAlertAction: 'runtime.memory.high_water.alert',
      auditRecoveredAction: 'runtime.memory.high_water.recovered',
    });

    this.memoryLeakTracker = new PlatformAlertTracker<MemoryLeakReason>({
      ...shared,
      alertKey: 'runtime_memory_leak_trend',
      category: 'memory',
      title: '进程内存持续爬升预警',
      incidentPrefix: 'memory-leak-trend',
      auditAlertAction: 'runtime.memory.leak.alert',
      auditRecoveredAction: 'runtime.memory.leak.recovered',
    });

    this.webhookInboxTracker = new PlatformAlertTracker<WebhookInboxReason>({
      ...shared,
      alertKey: 'webhook_inbox_backlog',
      category: 'queue',
      title: 'Webhook 收件队列积压告警',
      incidentPrefix: 'webhook-inbox',
      auditAlertAction: 'runtime.webhook_inbox.alert',
      auditRecoveredAction: 'runtime.webhook_inbox.recovered',
    });

    this.issueProgressTracker = new PlatformAlertTracker<IssueProgressReason>({
      ...shared,
      alertKey: 'issue_progress_backlog',
      category: 'queue',
      title: 'Issue 进度结算滞留/空转告警',
      incidentPrefix: 'issue-progress',
      auditAlertAction: 'runtime.issue_progress.alert',
      auditRecoveredAction: 'runtime.issue_progress.recovered',
    });

    this.stallTracker = new PlatformAlertTracker<StallAlertReason>({
      ...shared,
      alertKey: 'event_loop_stall',
      category: 'stall',
      title: '事件循环卡顿风暴告警',
      incidentPrefix: 'event-loop-stall',
      auditAlertAction: 'runtime.stall.alert',
      auditRecoveredAction: 'runtime.stall.recovered',
    });

    this.slowSqlTracker = new PlatformAlertTracker<SlowSqlAlertReason>({
      ...shared,
      alertKey: 'slow_sql_storm',
      category: 'slow_sql',
      title: 'PostgreSQL 慢查询风暴告警',
      incidentPrefix: 'slow-sql-storm',
      auditAlertAction: 'runtime.slow_sql.alert',
      auditRecoveredAction: 'runtime.slow_sql.recovered',
    });

    const logEventError = (error: unknown) => {
      console.error('[runtime-health] alert evaluation failed:', error instanceof Error ? error.message : String(error));
    };
    this.stallEventRunner = new SingleFlightRunner(async () => {
      await Promise.resolve();
      if (this.stopped || !this.config.enabled) return;
      const at = this.pendingStallAt;
      this.pendingStallAt = undefined;
      if (at === undefined) return;
      await this.evaluateStallAlerts(at);
    }, { isStopped: () => this.stopped || !this.config.enabled, onError: logEventError });

    this.slowSqlEventRunner = new SingleFlightRunner(async () => {
      await Promise.resolve();
      if (this.stopped || !this.config.enabled) return;
      const at = this.pendingSlowSqlAt;
      this.pendingSlowSqlAt = undefined;
      if (at === undefined) return;
      await this.evaluateSlowSqlAlerts(at);
    }, { isStopped: () => this.stopped || !this.config.enabled, onError: logEventError });
  }

  setNotifier(notifier: PlatformAlertNotifier | undefined): void {
    this.memoryHighWaterTracker.setNotifier(notifier);
    this.memoryLeakTracker.setNotifier(notifier);
    this.webhookInboxTracker.setNotifier(notifier);
    this.issueProgressTracker.setNotifier(notifier);
    this.stallTracker.setNotifier(notifier);
    this.slowSqlTracker.setNotifier(notifier);
  }

  hasGauge(key: string): boolean {
    return this.gauges.has(key);
  }

  registerGauge(key: string, provider: RuntimeGaugeProvider): () => void {
    this.gauges.set(key, provider);
    return () => {
      if (this.gauges.get(key) === provider) this.gauges.delete(key);
    };
  }

  collectGauges(): RuntimeGaugeEntry[] {
    const entries: RuntimeGaugeEntry[] = [];
    for (const provider of this.gauges.values()) {
      try {
        const entry = provider();
        if (entry) entries.push(entry);
      } catch {}
    }
    return entries;
  }

  /** Attaches event listeners to `StallMonitor` and `SlowStatements` without starting periodic timers. */
  attachEventListeners(): void {
    if (this.stopped || !this.config.enabled) return;
    if (this.stalls && !this.unsubStall) {
      this.unsubStall = this.stalls.subscribeStall(event => {
        this.enqueueStallEvaluation(event);
      });
    }
    if (this.slowSql && !this.unsubSlowSql) {
      this.unsubSlowSql = this.slowSql.subscribeSlow(sample => {
        this.enqueueSlowSqlEvaluation(sample);
      });
    }
  }

  detachEventListeners(): void {
    this.unsubStall?.();
    this.unsubStall = undefined;
    this.unsubSlowSql?.();
    this.unsubSlowSql = undefined;
  }

  start(): void {
    if (this.stopped || !this.config.enabled || this.timer || this.firstTimer) return;
    this.attachEventListeners();
    // Take an immediate memory-only sample so cold-start diagnostics have real process/Linux metrics right away.
    void this.sampleMemory().catch(error => console.error('[runtime-health] initial memory sample failed:', error));
    this.firstTimer = setTimeout(() => {
      this.firstTimer = undefined;
      void this.check().catch(error => console.error('[runtime-health] check failed:', error));
      if (!this.stopped && !this.timer) {
        this.timer = setInterval(() => {
          void this.check().catch(error => console.error('[runtime-health] check failed:', error));
        }, this.config.intervalMs);
        this.timer.unref?.();
      }
    }, this.firstDelayMs);
    this.firstTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.pendingStallAt = undefined;
    this.pendingSlowSqlAt = undefined;
    this.stallEventRunner.stop();
    this.slowSqlEventRunner.stop();
    this.detachEventListeners();
    if (this.firstTimer) { clearTimeout(this.firstTimer); this.firstTimer = undefined; }
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    await this.checking?.catch(() => undefined);
    await Promise.all([this.stallEventRunner.drain(), this.slowSqlEventRunner.drain()]);
  }

  /** Waits for any queued stall/slow-SQL alert evaluations to finish (primarily for deterministic tests). */
  async flushEvents(): Promise<void> {
    await Promise.all([this.stallEventRunner.drain(), this.slowSqlEventRunner.drain()]);
  }

  /** Runs a full periodic pass: memory sampling, queue inspections, and storm recovery evaluation. */
  check(nowOverride?: number): Promise<void> {
    if (this.stopped || !this.config.enabled) return Promise.resolve();
    if (this.checking) return this.checking;
    this.checking = this.runFullCheck(nowOverride).finally(() => { this.checking = null; });
    return this.checking;
  }

  private async runFullCheck(nowOverride?: number): Promise<void> {
    const nowMs = nowOverride ?? this.now();
    await this.sampleMemory(nowMs);
    await this.checkWebhookInbox(nowMs);
    await this.checkIssueProgress(nowMs);
    await this.evaluateStallAlerts(nowMs);
    await this.evaluateSlowSqlAlerts(nowMs);
  }

  private enqueueStallEvaluation(event: StallEvent): void {
    if (this.stopped || !this.config.enabled) return;
    this.recordStallEvent(event);
    const hadPending = this.pendingStallAt !== undefined;
    this.pendingStallAt = hadPending ? Math.max(this.pendingStallAt!, event.at) : event.at;
    if (!hadPending) void this.stallEventRunner.run();
  }

  private enqueueSlowSqlEvaluation(sample: SlowStatementSample): void {
    if (this.stopped || !this.config.enabled) return;
    this.recordSlowSqlSample(sample);
    const hadPending = this.pendingSlowSqlAt !== undefined;
    this.pendingSlowSqlAt = hadPending ? Math.max(this.pendingSlowSqlAt!, sample.at) : sample.at;
    if (!hadPending) void this.slowSqlEventRunner.run();
  }

  // --- Memory sampling & alerting ------------------------------------------------------------------------------------

  private resolveRssThreshold(heapSizeLimit: number, cgroupLimit: number | null): { bytes: number | null; source: RssAnonThresholdSource } {
    if (this.config.rssAnonThresholdBytes !== null && this.config.rssAnonThresholdBytes > 0) {
      return { bytes: this.config.rssAnonThresholdBytes, source: 'env' };
    }
    if (cgroupLimit !== null && cgroupLimit > 0) {
      return { bytes: Math.round(cgroupLimit * DEFAULT_MEMORY_RSS_CGROUP_RATIO), source: 'cgroup' };
    }
    if (heapSizeLimit > 0) {
      return { bytes: Math.round(heapSizeLimit * DEFAULT_MEMORY_RSS_HEAP_LIMIT_MULTIPLIER), source: 'heap_limit_ratio' };
    }
    return { bytes: null, source: 'none' };
  }

  private buildMemorySnapshot(nowMs: number, raw: NodeV8MemoryRaw, proc: LinuxProcMetrics): MemorySnapshot {
    const heapRatio = raw.heapSizeLimit > 0 ? raw.heapUsed / raw.heapSizeLimit : 0;
    const rssThreshold = this.resolveRssThreshold(raw.heapSizeLimit, proc.cgroup_memory_limit_bytes);
    const rssAnonRatio = proc.rss_anon_bytes !== null && rssThreshold.bytes && rssThreshold.bytes > 0
      ? proc.rss_anon_bytes / rssThreshold.bytes
      : null;
    return {
      sampled_at: new Date(nowMs).toISOString(),
      rss_bytes: raw.rss,
      heap_used_bytes: raw.heapUsed,
      heap_total_bytes: raw.heapTotal,
      external_bytes: raw.external,
      array_buffers_bytes: raw.arrayBuffers,
      heap_size_limit_bytes: raw.heapSizeLimit,
      used_heap_size_bytes: raw.usedHeapSize,
      total_heap_size_bytes: raw.totalHeapSize,
      malloced_memory_bytes: raw.mallocedMemory,
      peak_malloced_memory_bytes: raw.peakMallocedMemory,
      heap_used_ratio: Number(heapRatio.toFixed(4)),
      rss_anon_bytes: proc.rss_anon_bytes,
      rss_anon_ratio: rssAnonRatio !== null ? Number(rssAnonRatio.toFixed(4)) : null,
      rss_anon_threshold_bytes: rssThreshold.bytes,
      rss_anon_threshold_source: rssThreshold.source,
      vm_hwm_bytes: proc.vm_hwm_bytes,
      threads: proc.threads,
      open_fds: proc.open_fds,
      cgroup_memory_limit_bytes: proc.cgroup_memory_limit_bytes,
      heap_spaces: raw.heapSpaces.map(s => ({ ...s })),
    };
  }

  private recordMemoryBucket(nowMs: number, snapshot: MemorySnapshot): void {
    const h = hourFloor(nowMs);
    let bucket = this.memoryBuckets.get(h);
    if (!bucket) {
      bucket = {
        hourMs: h,
        samples: 0,
        rssSum: 0,
        rssPeak: 0,
        rssLatest: 0,
        heapUsedSum: 0,
        heapUsedPeak: 0,
        heapUsedLatest: 0,
        heapRatioPeak: 0,
        rssAnonPeak: null,
        openFdsPeak: null,
      };
      this.memoryBuckets.set(h, bucket);
      this.pruneMemoryBuckets(nowMs);
    }
    bucket.samples += 1;
    bucket.rssSum += snapshot.rss_bytes;
    if (snapshot.rss_bytes > bucket.rssPeak) bucket.rssPeak = snapshot.rss_bytes;
    bucket.rssLatest = snapshot.rss_bytes;
    bucket.heapUsedSum += snapshot.heap_used_bytes;
    if (snapshot.heap_used_bytes > bucket.heapUsedPeak) bucket.heapUsedPeak = snapshot.heap_used_bytes;
    bucket.heapUsedLatest = snapshot.heap_used_bytes;
    if (snapshot.heap_used_ratio > bucket.heapRatioPeak) bucket.heapRatioPeak = snapshot.heap_used_ratio;
    if (snapshot.rss_anon_bytes !== null && (bucket.rssAnonPeak === null || snapshot.rss_anon_bytes > bucket.rssAnonPeak)) {
      bucket.rssAnonPeak = snapshot.rss_anon_bytes;
    }
    if (snapshot.open_fds !== null && (bucket.openFdsPeak === null || snapshot.open_fds > bucket.openFdsPeak)) {
      bucket.openFdsPeak = snapshot.open_fds;
    }
  }

  private pruneMemoryBuckets(nowMs: number): void {
    const cutoff = hourFloor(nowMs) - (this.config.windowHours - 1) * HOUR_MS;
    for (const h of this.memoryBuckets.keys()) {
      if (h < cutoff) this.memoryBuckets.delete(h);
    }
  }

  private evaluateLeakTrend(nowMs: number, currentHeapUsed: number, gauges: RuntimeGaugeEntry[]): LeakEvaluation {
    const gaugeMap: Record<string, number> = {};
    const labelMap = new Map<string, string>();
    for (const g of gauges) {
      gaugeMap[g.key] = g.bytes ?? g.value;
      labelMap.set(g.key, g.label);
    }
    this.leakSamples.push({ at: nowMs, heapUsed: currentHeapUsed, gauges: gaugeMap });
    const cutoff = nowMs - this.config.leakWindowMs - this.config.intervalMs;
    while (this.leakSamples.length > 0 && (this.leakSamples.length > 512 || this.leakSamples[0]!.at < cutoff)) {
      this.leakSamples.shift();
    }

    const windowStart = nowMs - this.config.leakWindowMs;
    const inWindow = this.leakSamples.filter(s => s.at >= windowStart);
    if (inWindow.length < 4) {
      return { breached: false, growthBytes: 0, quartileMins: null, topGrowingGauges: [] };
    }
    const span = inWindow[inWindow.length - 1]!.at - inWindow[0]!.at;
    if (span < this.config.leakWindowMs * 0.75) {
      return { breached: false, growthBytes: 0, quartileMins: null, topGrowingGauges: [] };
    }

    // Divide the observed rolling span into 4 consecutive quartiles and compare quartile minimums (floor)
    // so GC sawtooth peaks never trigger false positives.
    const baseAt = inWindow[0]!.at;
    const step = span / 4;
    const mins: number[] = [Infinity, Infinity, Infinity, Infinity];
    for (const sample of inWindow) {
      const idx = Math.min(3, Math.max(0, Math.floor((sample.at - baseAt) / step)));
      if (sample.heapUsed < mins[idx]!) mins[idx] = sample.heapUsed;
    }
    if (mins.some(v => !Number.isFinite(v))) {
      return { breached: false, growthBytes: 0, quartileMins: null, topGrowingGauges: [] };
    }
    const q = mins as [number, number, number, number];
    const netGrowth = q[3] - q[0];
    const strictlyRising = q[0] < q[1] && q[1] < q[2] && q[2] < q[3];
    const notDropped = currentHeapUsed >= q[3];

    let breached = false;
    if (!this.memoryLeakTracker.isAlerting) {
      breached = strictlyRising && netGrowth >= this.config.leakGrowthBytes && notDropped;
    } else {
      breached = netGrowth >= this.config.leakGrowthBytes * 0.5
        && currentHeapUsed >= q[0] + this.config.leakGrowthBytes * 0.5
        && q[3] > q[0];
    }

    const earliest = inWindow[0]!;
    const topGrowingGauges: { key: string; label: string; delta: number; current: number }[] = [];
    for (const [key, currentVal] of Object.entries(gaugeMap)) {
      const startVal = earliest.gauges[key] ?? 0;
      const delta = currentVal - startVal;
      if (delta > 0) {
        topGrowingGauges.push({ key, label: labelMap.get(key) ?? key, delta, current: currentVal });
      }
    }
    topGrowingGauges.sort((a, b) => b.delta - a.delta || a.key.localeCompare(b.key));
    return {
      breached,
      growthBytes: Math.max(0, netGrowth),
      quartileMins: q,
      topGrowingGauges: topGrowingGauges.slice(0, 3),
    };
  }

  /** Samples Node/V8 + Linux /proc memory and evaluates high-water & leak-trend alerts. */
  async sampleMemory(nowOverride?: number): Promise<{
    snapshot: MemorySnapshot;
    highWaterAction: PlatformAlertAction;
    leakAction: PlatformAlertAction;
  }> {
    const nowMs = nowOverride ?? this.now();
    const raw = this.readMemoryFn();
    const proc = await this.readProcFn();
    const snapshot = this.buildMemorySnapshot(nowMs, raw, proc);
    this.latestMemory = snapshot;
    this.recordMemoryBucket(nowMs, snapshot);

    const gauges = this.collectGauges();

    const heapBreached = snapshot.heap_size_limit_bytes > 0 && snapshot.heap_used_ratio >= this.config.heapRatioThreshold;
    const rssBreached = snapshot.rss_anon_bytes !== null
      && snapshot.rss_anon_threshold_bytes !== null
      && snapshot.rss_anon_threshold_bytes > 0
      && snapshot.rss_anon_bytes >= snapshot.rss_anon_threshold_bytes;

    this.consecutiveHeapBreaches = heapBreached ? this.consecutiveHeapBreaches + 1 : 0;
    this.consecutiveRssBreaches = rssBreached ? this.consecutiveRssBreaches + 1 : 0;

    const hwReasons: MemoryHighWaterReason[] = [];
    if (this.consecutiveHeapBreaches >= this.config.heapConsecutiveSamples) hwReasons.push('heap_ratio');
    if (this.consecutiveRssBreaches >= this.config.heapConsecutiveSamples) hwReasons.push('rss_anon');
    const hwBreached = hwReasons.length > 0;

    const topSpacesText = snapshot.heap_spaces
      .slice(0, 3)
      .map(s => `${s.name} ${formatMiB(s.used_bytes)}`)
      .join('、');
    const activeGaugesText = gauges
      .filter(g => g.value > 0 || (g.bytes ?? 0) > 0)
      .sort((a, b) => (b.bytes ?? b.value) - (a.bytes ?? a.value))
      .slice(0, 4)
      .map(g => `${g.label} ${g.bytes != null ? `${g.value}（${formatMiB(g.bytes)}）` : g.value}`)
      .join('、');
    const heapSpacesLog = formatHeapSpacesSummary(snapshot.heap_spaces);
    const topGaugesLog = formatTopGaugesSummary(gauges);

    const hwSummary = hwBreached
      ? `V8 堆 ${formatMiB(snapshot.heap_used_bytes)} / ${formatMiB(snapshot.heap_size_limit_bytes)}（${formatPct(snapshot.heap_used_ratio)}）`
        + (snapshot.rss_anon_bytes !== null ? `，RssAnon ${formatMiB(snapshot.rss_anon_bytes)}` : '')
      : null;

    const highWaterAction = await this.memoryHighWaterTracker.evaluate({
      nowMs,
      breached: hwBreached,
      reasons: hwReasons,
      summary: hwSummary,
      formatAlert: ongoingMs => {
        const header = alertTitle(ongoingMs, '控制面进程内存达到高水位', '控制面进程内存持续处于高水位');
        const triggers: string[] = [];
        if (hwReasons.includes('heap_ratio')) {
          triggers.push(`V8 堆占比连续 ${this.consecutiveHeapBreaches} 次 >= ${formatPct(this.config.heapRatioThreshold)}`);
        }
        if (hwReasons.includes('rss_anon')) {
          triggers.push(`进程匿名 RSS 连续 ${this.consecutiveRssBreaches} 次 >= ${formatMiB(snapshot.rss_anon_threshold_bytes)}`);
        }
        const lines = [
          header,
          `触发条件：${triggers.join('、')}`,
          `内存细分：RSS ${formatMiB(snapshot.rss_bytes)}，V8 堆 ${formatMiB(snapshot.heap_used_bytes)} / ${formatMiB(snapshot.heap_size_limit_bytes)}（${formatPct(snapshot.heap_used_ratio)}），External ${formatMiB(snapshot.external_bytes)}，ArrayBuffers ${formatMiB(snapshot.array_buffers_bytes)}`,
        ];
        if (snapshot.rss_anon_bytes !== null || snapshot.open_fds !== null) {
          lines.push(`Linux 进程：RssAnon ${formatMiB(snapshot.rss_anon_bytes)}，VmHWM ${formatMiB(snapshot.vm_hwm_bytes)}，线程 ${snapshot.threads ?? '未知'}，打开句柄 ${snapshot.open_fds ?? '未知'}`);
        }
        if (topSpacesText) lines.push(`Top 堆空间：${topSpacesText}`);
        if (activeGaugesText) lines.push(`内部队列与缓存水位：${activeGaugesText}`);
        lines.push('建议前往「系统设置 → 监控与存储」查看进程内存趋势与内部队列水位。');
        return lines.join('\n');
      },
      formatRecovered: durationMs => [
        '【LaunchPad 恢复】控制面进程内存水位已恢复正常',
        `当前内存：RSS ${formatMiB(snapshot.rss_bytes)}，V8 堆 ${formatMiB(snapshot.heap_used_bytes)} / ${formatMiB(snapshot.heap_size_limit_bytes)}（${formatPct(snapshot.heap_used_ratio)}）`
          + (snapshot.rss_anon_bytes !== null ? `，RssAnon ${formatMiB(snapshot.rss_anon_bytes)}` : ''),
        `本次高水位持续约 ${formatAlertMinutes(durationMs)} 分钟。`,
      ].join('\n'),
      formatAlertLog: (alertCount, incidentId) =>
        `[runtime-health] memory high-water ${alertCount > 1 ? `reminder #${alertCount}` : 'alert'} (${incidentId}): reasons=${hwReasons.join(',')} heap=${formatMiB(snapshot.heap_used_bytes)}/${formatMiB(snapshot.heap_size_limit_bytes)} (${formatPct(snapshot.heap_used_ratio)}) rss_anon=${formatMiB(snapshot.rss_anon_bytes)} heap_spaces=[${heapSpacesLog}] top_gauges=[${topGaugesLog}]`,
      formatRecoveredLog: (durationMs, incidentId) =>
        `[runtime-health] memory high-water recovered (${incidentId}): heap=${formatMiB(snapshot.heap_used_bytes)} (${formatPct(snapshot.heap_used_ratio)}) duration_min=${formatAlertMinutes(durationMs)}`,
    });

    const leakEval = this.evaluateLeakTrend(nowMs, snapshot.heap_used_bytes, gauges);
    const leakReasons: MemoryLeakReason[] = leakEval.breached ? ['monotonic_heap_growth'] : [];
    const leakWindowMin = Math.round(this.config.leakWindowMs / 60_000);
    const leakGaugeHint = leakEval.topGrowingGauges.length
      ? leakEval.topGrowingGauges.map(g => `${g.label}（+${g.delta}，当前 ${g.current}）`).join('、')
      : '暂无显著增长的已登记内部队列/缓存';
    const leakSummary = leakEval.breached
      ? `近 ${leakWindowMin} 分钟堆基线持续净增长 +${formatMiB(leakEval.growthBytes)}（当前 ${formatMiB(snapshot.heap_used_bytes)}）`
      : null;

    const leakAction = await this.memoryLeakTracker.evaluate({
      nowMs,
      breached: leakEval.breached,
      reasons: leakReasons,
      summary: leakSummary,
      formatAlert: ongoingMs => {
        const header = alertTitle(ongoingMs, '控制面检测到堆内存持续爬升（潜在泄漏风险）', '控制面堆内存持续单调爬升');
        return [
          header,
          `触发条件：最近 ${leakWindowMin} 分钟内堆内存基线单调上升且净增长 ${formatMiB(leakEval.growthBytes)}（阈值 >= ${formatMiB(this.config.leakGrowthBytes)}）`,
          `当前内存：V8 堆 ${formatMiB(snapshot.heap_used_bytes)} / ${formatMiB(snapshot.heap_size_limit_bytes)}（${formatPct(snapshot.heap_used_ratio)}），RSS ${formatMiB(snapshot.rss_bytes)}`,
          ...(topSpacesText ? [`Top 堆空间：${topSpacesText}`] : []),
          `窗口内增长最快的内部指标：${leakGaugeHint}`,
          '建议前往「系统设置 → 监控与存储」核对 24h 内存趋势与内部缓存/队列水位。',
        ].join('\n');
      },
      formatRecovered: durationMs => [
        '【LaunchPad 恢复】控制面堆内存持续爬升趋势已缓解',
        `当前 V8 堆 ${formatMiB(snapshot.heap_used_bytes)} / ${formatMiB(snapshot.heap_size_limit_bytes)}（${formatPct(snapshot.heap_used_ratio)}），RSS ${formatMiB(snapshot.rss_bytes)}`,
        `本次持续爬升预警持续约 ${formatAlertMinutes(durationMs)} 分钟。`,
      ].join('\n'),
      formatAlertLog: (alertCount, incidentId) =>
        `[runtime-health] memory leak-trend ${alertCount > 1 ? `reminder #${alertCount}` : 'alert'} (${incidentId}): growth=${formatMiB(leakEval.growthBytes)} heap=${formatMiB(snapshot.heap_used_bytes)} heap_spaces=[${heapSpacesLog}] top_gauges=[${topGaugesLog}]`,
      formatRecoveredLog: (durationMs, incidentId) =>
        `[runtime-health] memory leak-trend recovered (${incidentId}): heap=${formatMiB(snapshot.heap_used_bytes)} duration_min=${formatAlertMinutes(durationMs)}`,
    });

    const watchReasons: string[] = [];
    if (snapshot.heap_size_limit_bytes > 0 && snapshot.heap_used_ratio >= this.config.memoryWatchHeapRatio) {
      watchReasons.push('heap_watch');
    }
    if (this.config.memoryWatchRssBytes > 0 && Math.max(snapshot.rss_bytes, snapshot.rss_anon_bytes ?? 0) >= this.config.memoryWatchRssBytes) {
      watchReasons.push('rss_watch');
    }
    if (hwBreached) watchReasons.push('high_water');
    if (leakEval.breached) watchReasons.push('leak_trend');

    if (watchReasons.length > 0) {
      if (
        this.config.memoryDiagLogIntervalMs > 0
        && (this.lastMemoryDiagLogAt === null || nowMs - this.lastMemoryDiagLogAt >= this.config.memoryDiagLogIntervalMs)
      ) {
        this.lastMemoryDiagLogAt = nowMs;
        this.logFn('info', formatMemoryDiagnosticLine(snapshot, gauges, watchReasons.join(',')));
      }
    }

    return { snapshot, highWaterAction, leakAction };
  }

  // --- webhook_inbox queue inspection --------------------------------------------------------------------------------

  async checkWebhookInbox(nowOverride?: number): Promise<{ status: WebhookInboxStatus; action: PlatformAlertAction }> {
    if (this.stopped || !this.store || this.store.isClosed || (this.respectSafeShutdown && safeShutdown.pausing)) {
      return { status: this.webhookInboxStatus(), action: 'skipped' };
    }
    const nowMs = nowOverride ?? this.now();
    const nowIso = new Date(nowMs).toISOString();
    const sql = this.store.pg.sql;

    const [summary] = await sql<{
      pending_count: number;
      due_pending_count: number;
      backoff_pending_count: number;
      processing_count: number;
      expired_lease_count: number;
      oldest_pending_at: string | number | null;
      oldest_expired_lease_at: string | number | null;
    }[]>`SELECT
        count(*) FILTER (WHERE state = 'pending')::int AS pending_count,
        count(*) FILTER (WHERE state = 'pending' AND next_attempt_at <= ${nowMs})::int AS due_pending_count,
        count(*) FILTER (WHERE state = 'pending' AND next_attempt_at > ${nowMs})::int AS backoff_pending_count,
        count(*) FILTER (WHERE state = 'processing')::int AS processing_count,
        count(*) FILTER (WHERE state = 'processing' AND lease_until > 0 AND lease_until <= ${nowMs})::int AS expired_lease_count,
        min(created_at) FILTER (WHERE state = 'pending') AS oldest_pending_at,
        min(lease_until) FILTER (WHERE state = 'processing' AND lease_until > 0 AND lease_until <= ${nowMs}) AS oldest_expired_lease_at
      FROM webhook_inbox
      WHERE state IN ('pending', 'processing')`;

    const pendingCount = Number(summary?.pending_count ?? 0);
    const duePendingCount = Number(summary?.due_pending_count ?? 0);
    const backoffPendingCount = Number(summary?.backoff_pending_count ?? 0);
    const processingCount = Number(summary?.processing_count ?? 0);
    const expiredLeaseCount = Number(summary?.expired_lease_count ?? 0);

    const oldestPendingMs = summary?.oldest_pending_at != null ? Number(summary.oldest_pending_at) : NaN;
    const oldestPendingAt = Number.isFinite(oldestPendingMs) ? new Date(oldestPendingMs).toISOString() : null;
    const oldestPendingAgeMs = Number.isFinite(oldestPendingMs) ? Math.max(0, nowMs - oldestPendingMs) : 0;

    const oldestExpiredMs = summary?.oldest_expired_lease_at != null ? Number(summary.oldest_expired_lease_at) : NaN;
    const oldestExpiredAt = Number.isFinite(oldestExpiredMs) ? new Date(oldestExpiredMs).toISOString() : null;
    const oldestExpiredAgeMs = Number.isFinite(oldestExpiredMs) ? Math.max(0, nowMs - oldestExpiredMs) : 0;

    // Inspect FIFO queue heads via loose index scan on webhook_inbox_queue_open(queue_key, seq)
    // so queues legitimately waiting on exponential / Retry-After backoff at their head do not false-alarm.
    let readyHeadCount = 0;
    let backoffHeadCount = 0;
    const readyHeadsByLane: Record<WebhookQueueLane, number> = {
      interactive: 0,
      default: 0,
      ci: 0,
      legacy: 0,
    };
    let oldestReadyHeadMs: number | null = null;
    if (pendingCount > 0 || processingCount > 0) {
      const heads = await sql<{
        queue_key: string;
        state: string;
        next_attempt_at: string | number;
        created_at: string | number;
      }[]>`WITH RECURSIVE heads AS (
          (SELECT queue_key, seq, state, next_attempt_at, created_at
           FROM webhook_inbox
           WHERE state IN ('pending', 'processing')
           ORDER BY queue_key, seq LIMIT 1)
          UNION ALL
          SELECT next_head.*
          FROM heads h
          CROSS JOIN LATERAL (
            SELECT w.queue_key, w.seq, w.state, w.next_attempt_at, w.created_at
            FROM webhook_inbox w
            WHERE w.state IN ('pending', 'processing') AND w.queue_key > h.queue_key
            ORDER BY w.queue_key, w.seq LIMIT 1
          ) next_head
        )
        SELECT queue_key, state, next_attempt_at, created_at FROM heads`;
      for (const head of heads) {
        if (head.state !== 'pending') continue;
        const nextAttempt = Number(head.next_attempt_at ?? 0);
        const createdAt = Number(head.created_at ?? 0);
        if (nextAttempt > nowMs) {
          backoffHeadCount++;
        } else {
          readyHeadCount++;
          readyHeadsByLane[webhookQueueLane(String(head.queue_key))]++;
          const readySince = Math.max(createdAt, nextAttempt);
          if (Number.isFinite(readySince) && (oldestReadyHeadMs === null || readySince < oldestReadyHeadMs)) {
            oldestReadyHeadMs = readySince;
          }
        }
      }
    }

    const oldestReadyHeadAt = oldestReadyHeadMs !== null ? new Date(oldestReadyHeadMs).toISOString() : null;
    const oldestReadyHeadAgeMs = oldestReadyHeadMs !== null ? Math.max(0, nowMs - oldestReadyHeadMs) : 0;

    const reasons: WebhookInboxReason[] = [];
    if (pendingCount > this.config.webhookInboxPendingThreshold) reasons.push('pending_count');
    if (oldestReadyHeadMs !== null && oldestReadyHeadAgeMs > this.config.webhookInboxAgeMs) reasons.push('oldest_ready_age');
    if (expiredLeaseCount > 0 && oldestExpiredAgeMs >= this.config.webhookInboxExpiredLeaseAgeMs) reasons.push('expired_lease');
    const breached = reasons.length > 0;

    let topRepositories: WebhookInboxRepoCount[] = [];
    let topEvents: WebhookInboxEventCount[] = [];
    if (pendingCount > 0) {
      const [repoRows, eventRows] = await Promise.all([
        sql<{ repository_id: string | null; pending_count: number }[]>`SELECT
            repository_id, count(*)::int AS pending_count
          FROM webhook_inbox
          WHERE state = 'pending'
          GROUP BY repository_id
          ORDER BY pending_count DESC, repository_id ASC NULLS LAST
          LIMIT 3`,
        sql<{ event: string; action: string; pending_count: number }[]>`SELECT
            event, action, count(*)::int AS pending_count
          FROM webhook_inbox
          WHERE state = 'pending'
          GROUP BY event, action
          ORDER BY pending_count DESC, event ASC, action ASC
          LIMIT 5`,
      ]);
      topRepositories = repoRows.map(row => {
        const repoId = row.repository_id == null ? null : String(row.repository_id);
        return {
          repository_id: repoId,
          repository_name: repoId ? (this.store!.directory.project(repoId)?.full_name ?? repoId) : '未登记仓库',
          pending_count: Number(row.pending_count ?? 0),
        };
      });
      topEvents = eventRows.map(row => ({
        event: String(row.event),
        action: String(row.action ?? ''),
        pending_count: Number(row.pending_count ?? 0),
      }));
    }

    const snapshot: WebhookInboxSnapshot = {
      checked_at: nowIso,
      pending_count: pendingCount,
      due_pending_count: duePendingCount,
      backoff_pending_count: backoffPendingCount,
      processing_count: processingCount,
      expired_lease_count: expiredLeaseCount,
      ready_head_count: readyHeadCount,
      backoff_head_count: backoffHeadCount,
      ready_heads_by_lane: readyHeadsByLane,
      oldest_pending_at: oldestPendingAt,
      oldest_pending_age_ms: oldestPendingAgeMs,
      oldest_ready_head_at: oldestReadyHeadAt,
      oldest_ready_head_age_ms: oldestReadyHeadAgeMs,
      oldest_expired_lease_at: oldestExpiredAt,
      oldest_expired_lease_age_ms: oldestExpiredAgeMs,
      top_repositories: topRepositories,
      top_events: topEvents,
    };
    this.latestWebhookSnapshot = snapshot;

    const repoSummary = topRepositories.length
      ? topRepositories.map(r => `${r.repository_name}（${r.pending_count} 条）`).join('、')
      : '';
    const eventSummary = topEvents.length
      ? topEvents.map(e => `${e.event}${e.action ? `.${e.action}` : ''}（${e.pending_count} 条）`).join('、')
      : '';
    const reasonText = () => {
      const parts: string[] = [];
      if (reasons.includes('pending_count')) parts.push(`待处理总数超过 ${this.config.webhookInboxPendingThreshold} 条`);
      if (reasons.includes('oldest_ready_age')) parts.push(`就绪队头滞留超过 ${Math.round(this.config.webhookInboxAgeMs / 60_000)} 分钟`);
      if (reasons.includes('expired_lease')) parts.push(`存在 ${expiredLeaseCount} 条处理中租约已过期`);
      return parts.join('、') || '队列异常';
    };

    const summaryText = breached
      ? `待处理 ${pendingCount} 条（就绪队头最老滞留 ${formatAlertMinutes(oldestReadyHeadAgeMs)} 分钟，退避队头 ${backoffHeadCount} 条，过期租约 ${expiredLeaseCount} 条）`
        + (eventSummary ? `；事件分布：${eventSummary}` : '')
      : null;

    const action = await this.webhookInboxTracker.evaluate({
      nowMs,
      breached,
      reasons,
      summary: summaryText,
      formatAlert: ongoingMs => {
        const header = alertTitle(ongoingMs, 'Webhook 收件队列（webhook_inbox）出现积压或阻塞', 'Webhook 收件队列仍存在积压或阻塞');
        const lines = [
          header,
          `触发条件：${reasonText()}`,
          `当前队列：待处理 ${pendingCount} 条（已到期 ${duePendingCount} 条，退避中 ${backoffPendingCount} 条），处理中 ${processingCount} 条（租约过期 ${expiredLeaseCount} 条）`,
          `就绪队头：${readyHeadCount} 个车道就绪（最老滞留 ${formatAlertMinutes(oldestReadyHeadAgeMs)} 分钟），${backoffHeadCount} 个车道退避等待`,
        ];
        if (repoSummary) lines.push(`积压 Top 仓库：${repoSummary}`);
        if (eventSummary) lines.push(`事件类型分布：${eventSummary}`);
        lines.push('建议前往「系统设置 → 监控与存储」核查是否为 CI 洪峰或消费者卡死。');
        return lines.join('\n');
      },
      formatRecovered: durationMs => [
        '【LaunchPad 恢复】Webhook 收件队列（webhook_inbox）已恢复正常',
        `当前队列：待处理 ${pendingCount} 条，处理中 ${processingCount} 条（租约过期 ${expiredLeaseCount} 条），就绪队头最老滞留 ${formatAlertMinutes(oldestReadyHeadAgeMs)} 分钟`,
        `本次异常持续约 ${formatAlertMinutes(durationMs)} 分钟。`,
      ].join('\n'),
      formatAlertLog: (alertCount, incidentId) =>
        `[runtime-health] webhook_inbox ${alertCount > 1 ? `reminder #${alertCount}` : 'alert'} (${incidentId}): reasons=${reasons.join(',')} pending=${pendingCount} ready_age_min=${formatAlertMinutes(oldestReadyHeadAgeMs)} expired_leases=${expiredLeaseCount}`,
      formatRecoveredLog: (durationMs, incidentId) =>
        `[runtime-health] webhook_inbox recovered (${incidentId}): pending=${pendingCount} duration_min=${formatAlertMinutes(durationMs)}`,
    });

    return { status: this.webhookInboxStatus(), action };
  }

  // --- issue_development_progress queue & spin-loop inspection -------------------------------------------------------

  async checkIssueProgress(nowOverride?: number): Promise<{ status: IssueProgressStatus; action: PlatformAlertAction }> {
    if (this.stopped || !this.store || this.store.isClosed || (this.respectSafeShutdown && safeShutdown.pausing)) {
      return { status: this.issueProgressStatus(), action: 'skipped' };
    }
    const nowMs = nowOverride ?? this.now();
    const nowIso = new Date(nowMs).toISOString();
    const backlog = await inspectDueProgressBacklog(this.store, nowMs);
    const settleStats = progressSettleMetrics(this.store, nowMs, 60_000);

    if (backlog.due_count > this.config.progressStaleThreshold) {
      this.progressStaleSinceMs ??= nowMs;
    } else {
      this.progressStaleSinceMs = null;
    }
    const staleDurationMs = this.progressStaleSinceMs !== null ? Math.max(0, nowMs - this.progressStaleSinceMs) : 0;

    const reasons: IssueProgressReason[] = [];
    if (backlog.due_count > this.config.progressStaleThreshold && staleDurationMs >= this.config.progressStaleDurationMs) {
      reasons.push('stale_due_rows');
    }
    const progressedRatio = settleStats.attempts > 0 ? settleStats.progressed / settleStats.attempts : 1;
    const recoverThreshold = progressLoopRecoverThreshold(this.config.progressLoopAttemptsPerMin);
    const spinLoopActive = this.issueProgressTracker.isAlerting && this.issueProgressTracker.state().reasons.includes('spin_loop');
    const spinLoopBreached = spinLoopActive
      ? (settleStats.no_progress_attempts >= recoverThreshold && progressedRatio < DEFAULT_PROGRESS_LOOP_RECOVER_PROGRESSED_RATIO)
      : (settleStats.no_progress_attempts >= this.config.progressLoopAttemptsPerMin && progressedRatio < DEFAULT_PROGRESS_LOOP_TRIGGER_PROGRESSED_RATIO);
    if (spinLoopBreached) {
      reasons.push('spin_loop');
    }
    const breached = reasons.length > 0;

    const snapshot: IssueProgressSnapshot = {
      checked_at: nowIso,
      due_count: backlog.due_count,
      pending_due_count: backlog.pending_due_count,
      unsettled_due_count: backlog.unsettled_due_count,
      multi_round_due_count: backlog.multi_round_due_count,
      stale_since: this.progressStaleSinceMs !== null ? new Date(this.progressStaleSinceMs).toISOString() : null,
      stale_duration_ms: staleDurationMs,
      oldest_due_updated_at: backlog.oldest_due_updated_at,
      attempts_last_minute: settleStats.attempts,
      no_progress_attempts_last_minute: settleStats.no_progress_attempts,
      progressed_last_minute: settleStats.progressed,
      top_repositories: backlog.top_repositories,
    };
    this.latestProgressSnapshot = snapshot;

    const repoSummary = backlog.top_repositories.length
      ? backlog.top_repositories.map(r => `${r.repository_name}（${r.due_count} 条）`).join('、')
      : '';
    const reasonText = () => {
      const parts: string[] = [];
      if (reasons.includes('stale_due_rows')) {
        parts.push(`到期未结算行超过 ${this.config.progressStaleThreshold} 条且已持续 ${formatAlertMinutes(staleDurationMs)} 分钟`);
      }
      if (reasons.includes('spin_loop')) {
        parts.push(`近 1 分钟结算空转 ${settleStats.no_progress_attempts} 次（无进展，触发 >= ${this.config.progressLoopAttemptsPerMin} 次/分，恢复 < ${recoverThreshold} 次/分）`);
      }
      return parts.join('、') || '进度结算异常';
    };

    const summaryText = breached
      ? `到期未结算 ${backlog.due_count} 条（多轮 ${backlog.multi_round_due_count} 条），近 1 分钟尝试 ${settleStats.attempts} 次（空转 ${settleStats.no_progress_attempts} 次）`
      : null;

    const action = await this.issueProgressTracker.evaluate({
      nowMs,
      breached,
      reasons,
      summary: summaryText,
      formatAlert: ongoingMs => {
        const header = alertTitle(ongoingMs, 'Issue 开发进度表（issue_development_progress）异常滞留或空转', 'Issue 开发进度结算仍存在滞留或空转');
        const lines = [
          header,
          `触发条件：${reasonText()}`,
          `当前到期行：共 ${backlog.due_count} 条（pending=${backlog.pending_due_count}，状态滞后=${backlog.unsettled_due_count}，多轮 round>1=${backlog.multi_round_due_count}）`,
          `近 1 分钟结算：尝试 ${settleStats.attempts} 次，推进 ${settleStats.progressed} 次，无进展 ${settleStats.no_progress_attempts} 次`,
        ];
        if (repoSummary) lines.push(`涉及 Top 仓库：${repoSummary}`);
        lines.push('建议排查多轮开发（round > 1）进度行状态或 GitHub 评论/标签写入限流，前往「系统设置 → 监控与存储」查看详情。');
        return lines.join('\n');
      },
      formatRecovered: durationMs => [
        '【LaunchPad 恢复】Issue 开发进度结算已恢复正常',
        `当前到期未结算 ${backlog.due_count} 条，近 1 分钟无进展尝试 ${settleStats.no_progress_attempts} 次`,
        `本次异常持续约 ${formatAlertMinutes(durationMs)} 分钟。`,
      ].join('\n'),
      formatAlertLog: (alertCount, incidentId) =>
        `[runtime-health] issue_development_progress ${alertCount > 1 ? `reminder #${alertCount}` : 'alert'} (${incidentId}): reasons=${reasons.join(',')} due=${backlog.due_count} multi_round=${backlog.multi_round_due_count} no_progress_1m=${settleStats.no_progress_attempts}`,
      formatRecoveredLog: (durationMs, incidentId) =>
        `[runtime-health] issue_development_progress recovered (${incidentId}): due=${backlog.due_count} duration_min=${formatAlertMinutes(durationMs)}`,
    });

    return { status: this.issueProgressStatus(), action };
  }

  // --- Event-loop stall storm alerting -------------------------------------------------------------------------------

  private recordStallEvent(event: StallEvent): void {
    this.recentStalls.push(event);
    if (this.recentStalls.length > 512) this.recentStalls.shift();
  }

  async handleStallEvent(event: StallEvent): Promise<PlatformAlertAction> {
    this.recordStallEvent(event);
    return this.evaluateStallAlerts(event.at);
  }

  async evaluateStallAlerts(nowOverride?: number): Promise<PlatformAlertAction> {
    const nowMs = nowOverride ?? this.now();
    const cutoff = nowMs - this.config.stallWindowMs;
    while (this.recentStalls.length > 0 && this.recentStalls[0]!.at < cutoff) {
      this.recentStalls.shift();
    }
    const count = this.recentStalls.length;
    let maxLateMs = 0;
    let totalLateMs = 0;
    for (const ev of this.recentStalls) {
      if (ev.lateMs > maxLateMs) maxLateMs = ev.lateMs;
      totalLateMs += ev.lateMs;
    }
    const latest = this.recentStalls[count - 1];
    const reasons: StallAlertReason[] = [];
    if (maxLateMs >= this.config.stallSingleMs) reasons.push('single_stall');
    if (count >= this.config.stallWindowCount) reasons.push('stall_storm');
    const breached = reasons.length > 0;
    const windowMin = Math.round(this.config.stallWindowMs / 60_000);

    const summaryText = breached
      ? `近 ${windowMin} 分钟阻塞 ${count} 次，最大单次 ${formatSec(maxLateMs)}（累计 ${formatSec(totalLateMs)}）`
      : null;

    return this.stallTracker.evaluate({
      nowMs,
      breached,
      reasons,
      summary: summaryText,
      formatAlert: ongoingMs => {
        const header = alertTitle(ongoingMs, '控制面事件循环出现严重阻塞或卡顿风暴', '控制面事件循环持续出现严重卡顿');
        const triggers: string[] = [];
        if (reasons.includes('single_stall')) triggers.push(`单次主线程阻塞 >= ${formatSec(this.config.stallSingleMs)}`);
        if (reasons.includes('stall_storm')) triggers.push(`${windowMin} 分钟内阻塞次数 >= ${this.config.stallWindowCount} 次`);
        const lines = [
          header,
          `触发条件：${triggers.join('、')}`,
          `窗口统计（近 ${windowMin} 分钟）：阻塞 ${count} 次，最大单次 ${formatSec(maxLateMs)}，累计阻塞 ${formatSec(totalLateMs)}`,
        ];
        if (latest) {
          lines.push(`最近一次阻塞：~${formatSec(latest.lateMs)}；阻塞期间完成请求：${latest.during}；在途请求：${latest.inFlight}`);
        }
        lines.push('建议前往「系统设置 → 监控与存储」查看 24h 事件循环阻塞明细与慢查询。');
        return lines.join('\n');
      },
      formatRecovered: durationMs => [
        '【LaunchPad 恢复】控制面事件循环卡顿已恢复正常',
        `近 ${windowMin} 分钟内阻塞次数已降至 ${count} 次（最大单次 ${formatSec(maxLateMs)}）`,
        `本次卡顿告警持续约 ${formatAlertMinutes(durationMs)} 分钟。`,
      ].join('\n'),
      formatAlertLog: (alertCount, incidentId) =>
        `[runtime-health] stall ${alertCount > 1 ? `reminder #${alertCount}` : 'alert'} (${incidentId}): reasons=${reasons.join(',')} count=${count} max_ms=${Math.round(maxLateMs)}`,
      formatRecoveredLog: (durationMs, incidentId) =>
        `[runtime-health] stall recovered (${incidentId}): duration_min=${formatAlertMinutes(durationMs)}`,
    });
  }

  // --- Slow SQL storm alerting ---------------------------------------------------------------------------------------

  private recordSlowSqlSample(sample: SlowStatementSample): void {
    this.recentSlowSql.push(sample);
    if (this.recentSlowSql.length > 2048) this.recentSlowSql.shift();
  }

  async handleSlowSqlEvent(sample: SlowStatementSample): Promise<PlatformAlertAction> {
    this.recordSlowSqlSample(sample);
    return this.evaluateSlowSqlAlerts(sample.at);
  }

  async evaluateSlowSqlAlerts(nowOverride?: number): Promise<PlatformAlertAction> {
    const nowMs = nowOverride ?? this.now();
    const cutoff = nowMs - this.config.slowSqlWindowMs;
    while (this.recentSlowSql.length > 0 && this.recentSlowSql[0]!.at < cutoff) {
      this.recentSlowSql.shift();
    }
    const count = this.recentSlowSql.length;
    let maxMs = 0;
    let totalMs = 0;
    const byFingerprint = new Map<string, { command: string; fingerprint: string; count: number; totalMs: number; maxMs: number }>();
    for (const s of this.recentSlowSql) {
      if (s.ms > maxMs) maxMs = s.ms;
      totalMs += s.ms;
      const key = `${s.command}:${s.fingerprint}`;
      let acc = byFingerprint.get(key);
      if (!acc) {
        acc = { command: s.command, fingerprint: s.fingerprint, count: 0, totalMs: 0, maxMs: 0 };
        byFingerprint.set(key, acc);
      }
      acc.count += 1;
      acc.totalMs += s.ms;
      if (s.ms > acc.maxMs) acc.maxMs = s.ms;
    }
    const topSql = [...byFingerprint.values()]
      .sort((a, b) => b.maxMs - a.maxMs || b.totalMs - a.totalMs || b.count - a.count)
      .slice(0, 3);

    const reasons: SlowSqlAlertReason[] = [];
    if (maxMs >= this.config.slowSqlSingleMs) reasons.push('single_slow_sql');
    if (count >= this.config.slowSqlWindowCount) reasons.push('slow_sql_storm');
    const breached = reasons.length > 0;
    const windowMin = Math.round(this.config.slowSqlWindowMs / 60_000);

    const summaryText = breached
      ? `近 ${windowMin} 分钟慢 SQL ${count} 条，最大单条 ${formatSec(maxMs)}（累计 ${formatSec(totalMs)}）`
      : null;

    return this.slowSqlTracker.evaluate({
      nowMs,
      breached,
      reasons,
      summary: summaryText,
      formatAlert: ongoingMs => {
        const header = alertTitle(ongoingMs, 'PostgreSQL 出现严重慢查询或慢查风暴', 'PostgreSQL 慢查询风暴仍在持续');
        const triggers: string[] = [];
        if (reasons.includes('single_slow_sql')) triggers.push(`单条 SQL >= ${formatSec(this.config.slowSqlSingleMs)}`);
        if (reasons.includes('slow_sql_storm')) triggers.push(`${windowMin} 分钟内慢 SQL >= ${this.config.slowSqlWindowCount} 条`);
        const lines = [
          header,
          `触发条件：${triggers.join('、')}`,
          `窗口统计（近 ${windowMin} 分钟）：慢 SQL ${count} 条，最大单条 ${formatSec(maxMs)}，累计耗时 ${formatSec(totalMs)}`,
        ];
        if (topSql.length) {
          lines.push('Top 脱敏 SQL 指纹：');
          for (const item of topSql) {
            lines.push(`- [${item.command}] ${item.count} 次，最大 ${formatSec(item.maxMs)}，累计 ${formatSec(item.totalMs)}：${item.fingerprint}`);
          }
        }
        lines.push('建议前往「系统设置 → 监控与存储」查看 24h 慢 SQL Top 10 与数据库连接状态。');
        return lines.join('\n');
      },
      formatRecovered: durationMs => [
        '【LaunchPad 恢复】PostgreSQL 慢查询已恢复正常',
        `近 ${windowMin} 分钟慢 SQL 已降至 ${count} 条（最大单条 ${formatSec(maxMs)}）`,
        `本次慢查询告警持续约 ${formatAlertMinutes(durationMs)} 分钟。`,
      ].join('\n'),
      formatAlertLog: (alertCount, incidentId) =>
        `[runtime-health] slow-sql ${alertCount > 1 ? `reminder #${alertCount}` : 'alert'} (${incidentId}): reasons=${reasons.join(',')} count=${count} max_ms=${Math.round(maxMs)}`,
      formatRecoveredLog: (durationMs, incidentId) =>
        `[runtime-health] slow-sql recovered (${incidentId}): duration_min=${formatAlertMinutes(durationMs)}`,
    });
  }

  // --- Pure in-memory status views -----------------------------------------------------------------------------------

  webhookInboxStatus(): WebhookInboxStatus {
    const state = this.webhookInboxTracker.state();
    return {
      ...state,
      thresholds: {
        pending_count: this.config.webhookInboxPendingThreshold,
        oldest_ready_age_ms: this.config.webhookInboxAgeMs,
        expired_lease_age_ms: this.config.webhookInboxExpiredLeaseAgeMs,
        cooldown_ms: this.config.cooldownMs,
      },
      snapshot: this.latestWebhookSnapshot ? {
        ...this.latestWebhookSnapshot,
        ready_heads_by_lane: { ...this.latestWebhookSnapshot.ready_heads_by_lane },
        top_repositories: this.latestWebhookSnapshot.top_repositories.map(r => ({ ...r })),
        top_events: this.latestWebhookSnapshot.top_events.map(e => ({ ...e })),
      } : null,
    };
  }

  issueProgressStatus(): IssueProgressStatus {
    const state = this.issueProgressTracker.state();
    return {
      ...state,
      thresholds: {
        stale_due_count: this.config.progressStaleThreshold,
        stale_duration_ms: this.config.progressStaleDurationMs,
        loop_attempts_per_min: this.config.progressLoopAttemptsPerMin,
        loop_recover_attempts_per_min: progressLoopRecoverThreshold(this.config.progressLoopAttemptsPerMin),
        cooldown_ms: this.config.cooldownMs,
      },
      snapshot: this.latestProgressSnapshot ? {
        ...this.latestProgressSnapshot,
        top_repositories: this.latestProgressSnapshot.top_repositories.map(r => ({ ...r })),
      } : null,
    };
  }

  memoryHours(nowMs = this.now()): MemoryHourSummary[] {
    this.pruneMemoryBuckets(nowMs);
    return [...this.memoryBuckets.values()]
      .sort((a, b) => b.hourMs - a.hourMs)
      .map(bucket => ({
        hour: new Date(bucket.hourMs).toISOString(),
        samples: bucket.samples,
        rss_peak_bytes: bucket.rssPeak,
        rss_avg_bytes: Math.round(bucket.rssSum / Math.max(1, bucket.samples)),
        rss_latest_bytes: bucket.rssLatest,
        heap_used_peak_bytes: bucket.heapUsedPeak,
        heap_used_avg_bytes: Math.round(bucket.heapUsedSum / Math.max(1, bucket.samples)),
        heap_used_latest_bytes: bucket.heapUsedLatest,
        heap_used_ratio_peak: Number(bucket.heapRatioPeak.toFixed(4)),
        rss_anon_peak_bytes: bucket.rssAnonPeak,
        open_fds_peak: bucket.openFdsPeak,
      }));
  }

  /**
   * Pure in-memory runtime health snapshot for `GET /api/storage` (zero PostgreSQL queries and zero disk I/O).
   * Falls back to a synchronous V8/process memory reading when no background sample has completed yet.
   */
  status(nowOverride?: number): RuntimeHealthStatus {
    const nowMs = nowOverride ?? this.now();
    const currentMemory = this.latestMemory
      ? { ...this.latestMemory, heap_spaces: this.latestMemory.heap_spaces.map(s => ({ ...s })) }
      : this.config.enabled
        ? this.buildMemorySnapshot(nowMs, this.readMemoryFn(), {
          available: false,
          rss_anon_bytes: null,
          vm_hwm_bytes: null,
          threads: null,
          open_fds: null,
          cgroup_memory_limit_bytes: null,
        })
        : null;

    const alertItems: PlatformAlertEntry[] = [
      this.memoryHighWaterTracker.entry(),
      this.memoryLeakTracker.entry(),
      ...(this.dispatchBacklog ? [this.dispatchBacklog.alertEntry()] : []),
      this.webhookInboxTracker.entry(),
      this.issueProgressTracker.entry(),
      this.stallTracker.entry(),
      this.slowSqlTracker.entry(),
    ];
    const activeAlerts = alertItems.filter(item => item.alerting);
    const recentRecoveredAt = alertItems
      .map(item => item.recovered_at)
      .filter((ts): ts is string => typeof ts === 'string' && ts.length > 0)
      .sort()
      .at(-1) ?? null;

    const gaugeItems = this.collectGauges();
    return {
      memory: {
        enabled: this.config.enabled,
        interval_ms: this.config.intervalMs,
        window_hours: this.config.windowHours,
        thresholds: {
          heap_ratio: this.config.heapRatioThreshold,
          heap_consecutive_samples: this.config.heapConsecutiveSamples,
          rss_anon_bytes: currentMemory?.rss_anon_threshold_bytes ?? this.config.rssAnonThresholdBytes,
          leak_window_ms: this.config.leakWindowMs,
          leak_growth_bytes: this.config.leakGrowthBytes,
          cooldown_ms: this.config.cooldownMs,
        },
        current: currentMemory,
        diagnostics: {
          heap_spaces_summary: currentMemory ? formatHeapSpacesSummary(currentMemory.heap_spaces) : '',
          top_gauges_summary: formatTopGaugesSummary(gaugeItems),
          watch_heap_ratio: this.config.memoryWatchHeapRatio,
          watch_rss_bytes: this.config.memoryWatchRssBytes,
          diag_log_interval_ms: this.config.memoryDiagLogIntervalMs,
        },
        hours: this.memoryHours(nowMs),
        alerts: {
          high_water: this.memoryHighWaterTracker.state(),
          leak_trend: this.memoryLeakTracker.state(),
        },
      },
      queues: {
        dispatch_events: this.dispatchBacklog?.status() ?? null,
        webhook_inbox: this.webhookInboxStatus(),
        issue_development_progress: this.issueProgressStatus(),
      },
      gauges: {
        sampled_at: new Date(nowMs).toISOString(),
        items: gaugeItems,
      },
      alerts: {
        active_count: activeAlerts.length,
        active: activeAlerts,
        recent_recovered_at: recentRecoveredAt,
        items: alertItems,
      },
    };
  }
}

export interface DefaultRuntimeGaugeDeps {
  store?: Store;
  activeTasks?: () => number;
  webhookProcessor?: () => { activeItems: number; activeQueues: number; concurrency: number };
}

/** Registers the built-in O(1) process queue, worker pool, and cache gauges on a `RuntimeHealthMonitor`. */
export function registerDefaultRuntimeGauges(monitor: RuntimeHealthMonitor, deps: DefaultRuntimeGaugeDeps = {}): void {
  const register = (key: string, provider: RuntimeGaugeProvider) => {
    if (!monitor.hasGauge(key)) monitor.registerGauge(key, provider);
  };
  register('pending_suite_flushes', () => {
    const s = getBotWakeQueueMetrics();
    return {
      key: 'pending_suite_flushes',
      label: '待刷新检查套件',
      value: s.pendingSuiteFlushes,
      unit: 'count',
      limit: s.maxPendingSuiteFlushes,
      detail: `复检排队 ${s.queuedRecheckWaiters} / 进行中 ${s.activeRecheckSlots}（上限 ${s.maxConcurrentRechecks}）`,
    };
  });

  register('approval_gate_inflight', () => {
    const s = approvalGateQueueStats();
    return {
      key: 'approval_gate_inflight',
      label: '审批门禁在途/排队',
      value: s.running + s.queued,
      unit: 'count',
      limit: s.maxConcurrency + s.maxQueue,
      detail: `运行 ${s.running}/${s.maxConcurrency}，排队 ${s.queued}/${s.maxQueue}` + (s.dropped > 0 ? `，溢出丢弃 ${s.dropped}` : ''),
    };
  });

  register('event_filter_sandbox_queue', () => {
    const s = getEventFilterSandboxStats();
    return {
      key: 'event_filter_sandbox_queue',
      label: '事件过滤沙箱队列',
      value: s.queued + s.busy,
      unit: 'count',
      limit: s.maxQueueSize,
      detail: `Worker ${s.busy}/${s.workers}（上限 ${s.maxWorkers}），排队 ${s.queued}/${s.maxQueueSize}` + (s.rejectedOverflow > 0 ? `，溢拒 ${s.rejectedOverflow}` : ''),
    };
  });

  register('action_script_sandbox_queue', () => {
    const s = getActionScriptSandboxStats();
    return {
      key: 'action_script_sandbox_queue',
      label: '自动化脚本沙箱队列',
      value: s.queued + s.busy,
      unit: 'count',
      limit: s.maxQueueSize,
      detail: `Worker ${s.busy}/${s.workers}（上限 ${s.maxWorkers}），排队 ${s.queued}/${s.maxQueueSize}` + (s.rejectedOverflow > 0 ? `，溢拒 ${s.rejectedOverflow}` : ''),
    };
  });

  register('board_redaction_worker_queue', () => {
    const s = getBoardRedactionWorkerPoolStats();
    return {
      key: 'board_redaction_worker_queue',
      label: '公开看板脱敏 Worker',
      value: s.queued + s.busy,
      unit: 'count',
      limit: s.maxQueueSize,
      detail: `Worker ${s.busy}/${s.workers}（上限 ${s.maxWorkers}），排队 ${s.queued}/${s.maxQueueSize}` + (s.rejectedOverflow > 0 ? `，溢拒 ${s.rejectedOverflow}` : ''),
    };
  });

  register('public_board_caches', () => {
    const s = getPublicBoardCacheUsage(deps.store);
    return {
      key: 'public_board_caches',
      label: '公开看板内存缓存',
      value: s.totalEntries,
      unit: 'count',
      bytes: s.totalBytes,
      limit: s.maxBytes,
      detail: `资源元信息 ${s.metaEntries}，交付健康 ${s.deliveryEntries}，报表 ${s.reportEntries}`,
    };
  });

  register('active_tasks', () => {
    const count = deps.activeTasks ? deps.activeTasks() : 0;
    return {
      key: 'active_tasks',
      label: '进行中任务',
      value: count,
      unit: 'count',
      detail: '控制面当前活跃任务句柄',
    };
  });

  register('model_gateway_sessions', () => {
    const s = getModelGatewayStats();
    return {
      key: 'model_gateway_sessions',
      label: '模型网关会话',
      value: s.sessions,
      unit: 'count',
      detail: `活跃转发请求 ${s.activeRequests}`,
    };
  });

  register('open_trajectories', () => {
    const s = deps.store?.trajectories?.stats();
    return {
      key: 'open_trajectories',
      label: '打开的轨迹文件',
      value: s?.openFiles ?? 0,
      unit: 'count',
      detail: s ? `跟踪句柄 ${s.trackedHandles}，待提交索引 ${s.pendingWrites}` : '未挂载轨迹存储',
    };
  });

  register('webhook_processor_active', () => {
    const s = deps.webhookProcessor ? deps.webhookProcessor() : { activeItems: 0, activeQueues: 0, concurrency: 0 };
    return {
      key: 'webhook_processor_active',
      label: 'Webhook 在途投递',
      value: s.activeItems,
      unit: 'count',
      limit: s.concurrency || null,
      detail: `活跃车道 ${s.activeQueues}` + (s.concurrency ? `，并发上限 ${s.concurrency}` : ''),
    };
  });

  register('task_payload_body_cache', () => {
    const s = getTaskPayloadBodyCacheStats(deps.store);
    return {
      key: 'task_payload_body_cache',
      label: '任务载荷正文缓存',
      value: s.entries,
      unit: 'count',
      bytes: s.bytes,
      limit: s.maxBytes,
      detail: `LRU 缓存 ${s.entries} 条（${formatMiB(s.bytes)} / ${formatMiB(s.maxBytes)}）`,
    };
  });

  register('store_audit_queue', () => {
    const s = deps.store?.getAuditQueueStats?.();
    return {
      key: 'store_audit_queue',
      label: '后台审计写队列',
      value: s ? s.pendingRows + s.activeWrites : 0,
      unit: 'count',
      limit: s?.maxPendingRows ?? null,
      detail: s
        ? `待写 ${s.pendingRows}/${s.maxPendingRows}，在途批次 ${s.activeWrites}/${s.maxConcurrentWrites}` + (s.droppedRows > 0 ? `，溢出丢弃 ${s.droppedRows}` : '')
        : '未挂载存储',
    };
  });
}
