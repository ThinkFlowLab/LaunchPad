import {
  DISPATCH_DECIDED_RETENTION_DAYS,
  DISPATCH_FAILURES_FALLBACK_DAYS,
  DISPATCH_FILTERED_RETENTION_DAYS,
  DISPATCH_SUBSCRIPTION_CHECK_RETENTION_DAYS,
  DISPATCH_THREADS_FALLBACK_DAYS,
  pruneDecidedDispatchEvents,
  pruneDispatchFailures,
  pruneDispatchThreads,
  pruneFiltered,
  pruneLegacySubscriptionCheckThreads,
} from '../dispatch/retention.js';
import { CONSOLIDATION_RUNS_MIN_RETENTION_DAYS, pruneConsolidationRuns } from '../memory/consolidation-storage.js';
import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import type { Row, Store } from './database.js';
import type { SettingValue } from '../app/platform-settings.js';
import type { Manager } from '../projects/service.js';
import { fail, type Json } from '../core/security.js';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { browserEvidenceRoot } from '../browser/evidence.js';
import { browserEvidenceDir } from '../browser/runtime.js';
import { pruneCommitChecks } from '../tasks/external-links.js';
import { pruneEventSubscriptions } from '../tasks/event-subscriptions.js';
import { sweepOrphanChannelResources } from '../channels/media.js';
import { ChannelInteractiveCards, sweepOrphanChannelCards } from '../channels/cards.js';
import { pruneExpiredFeedback, sweepOrphanFeedbackFiles } from '../feedback/storage.js';
import { pruneCaretakingRuns, sweepOrphanCaretakingFiles } from '../caretaking/storage.js';
import { pruneUnusedSkillSets } from '../roles/skill-store.js';
import { pruneEphemeralServiceHarnessSessions } from '../service-roles/repo.js';
import { pruneSyncData } from '../sync/storage.js';
import { removeDeliveryBody } from './webhook-bodies.js';
import {
  PROCESSED_DELIVERIES_RETENTION_DAYS,
  pruneProcessedDeliveries,
  pruneWebhookInbox,
  WEBHOOK_INBOX_RETENTION_DAYS,
  WEBHOOK_PRUNE_BATCH_SIZE,
} from '../app/webhook-processor.js';
import {
  pruneWebhookRecoveryAttempts,
  WEBHOOK_RECOVERY_ATTEMPTS_RETENTION_DAYS,
} from '../app/webhook-recovery.js';
import { retainDispatchDelivery } from './dispatch-payloads.js';
import { oldRows } from '../tasks/repo/shape.js';
import { expiringFiles, filesToRemove } from './repo/trajectories.js';

// Cleanup by days (#671). One set of settings for what the bot keeps and for how long, saved in settings.storage_retention
// by platform administrators (audited) and applied by a daily background job in bounded batches. A cleanup removes
// payloads and keeps the rows, accounting, audit and hashes; a reference to a removed payload reads as expired.
//
// - trajectory_days: control-plane trajectory files of finished tasks and of Manager dispatches, closed longer ago;
//   a project can override it. Records of one run share one file, so the window is per file, not per record type.
//   Conversation files are not touched (a continued conversation reads its earlier turns).
//   The same window also covers finished tasks' browser-evidence/ directories on the bot-data volume; orphans (no task row) are removed. A missing or unreadable evidence root is counted as a failure and skipped, not treated as empty.
// - manager_payload_days: the manager's copies of runner-call bodies (TrajectoryExpiry, default 2), pushed to the manager.
// - workspace_finished_days / workspace_failed_days: the task workspace rules of #444 (1 and 7 days by default).
// - webhook_payload_days: the bodies of received webhook deliveries; the row, status and headers stay, with the body's
//   sha256. At least 7 days.
// Unset (null) keeps everything, as decided in #436; the manager window and the workspace rules keep their defaults.
export interface RetentionSettings {
  trajectory_days: number | null;
  trajectory_days_by_project: Record<string, number>;
  manager_payload_days: number;
  workspace_finished_days: number;
  workspace_failed_days: number;
  webhook_payload_days: number | null;
  project_notes_keep_versions: number | null;
  project_notes_keep_days: number | null;
  feedback_days: number | null;
}
export const retentionDefaults: RetentionSettings = { trajectory_days: null, trajectory_days_by_project: {}, manager_payload_days: 2, workspace_finished_days: 1,
  workspace_failed_days: 7, webhook_payload_days: null, project_notes_keep_versions: 50, project_notes_keep_days: 30, feedback_days: null };
export const retentionBounds: Record<string, [number, number]> = { trajectory_days: [1, 3650], manager_payload_days: [1, 365], workspace_finished_days: [1, 365],
  workspace_failed_days: [1, 365], webhook_payload_days: [7, 3650], project_notes_keep_versions: [1, 10000], project_notes_keep_days: [1, 3650], feedback_days: [1, 3650] };
const nullable = new Set(['trajectory_days', 'webhook_payload_days', 'project_notes_keep_versions', 'project_notes_keep_days', 'feedback_days']);
const day = 24 * 3600_000;
// Statuses after which a task's files are not read again by its own execution (src/projects/workspace-cleanup.ts).
const ended = ['succeeded', 'pr_opened', 'completed', 'cancelled', 'superseded', 'failed'];

/**
 * High-volume CI telemetry webhook events whose raw payloads and unreferenced metadata rows follow tighter default
 * retention than core business audit events (issues, pull_request, comments, reviews, push, release, installations).
 */
export const CI_DELIVERY_EVENTS = ['check_run', 'workflow_job', 'workflow_run', 'check_suite'] as const;
const CI_DELIVERY_EVENT_SET: ReadonlySet<string> = new Set(CI_DELIVERY_EVENTS);
export const CI_DELIVERY_PAYLOAD_RETENTION_DAYS = 3;
export const CI_DELIVERY_ROW_RETENTION_DAYS = 7;

export interface CiDeliveryRetentionConfig {
  /** Days to retain raw payloads for high-volume CI deliveries; null disables early CI payload stripping. */
  payloadDays: number | null;
  /** Days to retain unreferenced high-volume CI delivery metadata rows; null disables CI row pruning. */
  rowDays: number | null;
}

function parseOptionalRetentionDays(env: NodeJS.ProcessEnv, name: string, fallback: number): number | null {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const trimmed = raw.trim();
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 3650) {
    throw new Error(`${name} must be 0 or an integer between 1 and 3650, got ${JSON.stringify(raw)}`);
  }
  return parsed === 0 ? null : parsed;
}

/**
 * Resolves tiered retention settings for high-volume CI webhook deliveries from environment variables:
 * - `BOT_CI_DELIVERY_PAYLOAD_DAYS` (default 3; 0 disables early CI payload stripping)
 * - `BOT_CI_DELIVERY_RETENTION_DAYS` (default 7; 0 disables CI row-level pruning)
 */
export function resolveCiDeliveryRetentionFromEnv(env: NodeJS.ProcessEnv = process.env): CiDeliveryRetentionConfig {
  return {
    payloadDays: parseOptionalRetentionDays(env, 'BOT_CI_DELIVERY_PAYLOAD_DAYS', CI_DELIVERY_PAYLOAD_RETENTION_DAYS),
    rowDays: parseOptionalRetentionDays(env, 'BOT_CI_DELIVERY_RETENTION_DAYS', CI_DELIVERY_ROW_RETENTION_DAYS),
  };
}

export function retentionSettings(store: Pick<Store, 'settings'>): RetentionSettings {
  const raw = store.settings.get('storage_retention');
  const saved = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Partial<RetentionSettings>;
  return { ...retentionDefaults, ...saved, trajectory_days_by_project: { ...saved.trajectory_days_by_project ?? {} } };
}

const valid = (key: string, value: unknown) => {
  const [min, max] = retentionBounds[key]!;
  return value === null ? nullable.has(key) : Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
};
/**
 * Saves a change: only the given fields, each inside its bounds (null only where it means "keep"). A project override
 * names an existing project; null removes it. Audited as storage.retention.updated.
 */
export async function saveRetention(store: Store, userId: string, input: Json): Promise<RetentionSettings> {
  const keys = Object.keys(retentionDefaults);
  if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.keys(input).length) fail(400, 'storage_retention_invalid');
  for (const key of Object.keys(input)) if (!keys.includes(key)) fail(400, 'storage_retention_invalid', key);
  const next = retentionSettings(store);
  for (const [key, value] of Object.entries(input)) {
    if (key === 'trajectory_days_by_project') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'storage_retention_invalid', key);
      const named = Object.keys(value as Record<string, unknown>);
      const known = new Set(named.length ? (await store.pg.sql`SELECT id FROM repositories WHERE id=ANY(${named})`).map(row => String(row.id)) : []);
      for (const [repo, days] of Object.entries(value as Record<string, unknown>)) {
        if (!known.has(repo)) fail(400, 'storage_retention_invalid', key);
        if (days === null) delete next.trajectory_days_by_project[repo];
        else if (valid('trajectory_days', days) && days !== null) next.trajectory_days_by_project[repo] = days as number;
        else fail(400, 'storage_retention_invalid', key);
      }
    } else if (valid(key, value)) (next as any)[key] = value;
    else fail(400, 'storage_retention_invalid', key);
  }
  await store.pg.transaction(async () => {
    await store.settings.set('storage_retention', { ...next }, userId);
    store.audit(userId, 'storage.retention.updated', 'storage_retention');
  });
  return next;
}

/** The days a project's trajectory files are kept, or null to keep them. */
export function trajectoryDays(settings: RetentionSettings, repositoryId: string): number | null {
  return Object.hasOwn(settings.trajectory_days_by_project, repositoryId) ? settings.trajectory_days_by_project[repositoryId]! : settings.trajectory_days;
}

export interface ProjectDispatchRetentionWindow {
  dispatch_threads_retention_days: number;
  dispatch_threads_pruned_before: string;
  dispatch_events_decided_retention_days: number;
  dispatch_events_decided_pruned_before: string;
  dispatch_events_filtered_retention_days: number;
  dispatch_events_filtered_pruned_before: string;
  consolidation_runs_retention_days: number;
  consolidation_runs_pruned_before: string;
}

export interface ScopeConsolidationRunRetentionWindow {
  retention_days: number;
  pruned_before: string;
}

/** Rolling retention days for `dispatch_threads` of a project (uses `trajectory_days` or 30d fallback). */
export function dispatchThreadsRetentionDays(settings: RetentionSettings, repositoryId: string): number {
  return trajectoryDays(settings, repositoryId) ?? DISPATCH_THREADS_FALLBACK_DAYS;
}

/** Rolling retention days for non-`subscription.check` decided `dispatch_events` (capped at 30d, respects shorter `trajectory_days`). */
export function dispatchEventsDecidedRetentionDays(settings: RetentionSettings, repositoryId: string): number {
  const configured = trajectoryDays(settings, repositoryId);
  return configured !== null ? Math.min(DISPATCH_DECIDED_RETENTION_DAYS, configured) : DISPATCH_DECIDED_RETENTION_DAYS;
}

/** Rolling retention days for `filtered` `dispatch_events` (capped at 7d, respects shorter `trajectory_days`). */
export function dispatchEventsFilteredRetentionDays(settings: RetentionSettings, repositoryId: string): number {
  const configured = trajectoryDays(settings, repositoryId);
  return configured !== null ? Math.min(DISPATCH_FILTERED_RETENTION_DAYS, configured) : DISPATCH_FILTERED_RETENTION_DAYS;
}

/**
 * Rolling retention days for lightweight `memory_consolidation_runs` audit rows: always keeps at least 90 days so
 * tightening bulky `trajectory_days` (e.g. 14d) never truncates consolidation run history, while honoring longer
 * configured windows (> 90d).
 */
export function consolidationRunsRetentionDays(settings: RetentionSettings, repositoryId?: string): number {
  const configured = repositoryId ? trajectoryDays(settings, repositoryId) : settings.trajectory_days;
  return configured !== null
    ? Math.max(CONSOLIDATION_RUNS_MIN_RETENTION_DAYS, configured)
    : CONSOLIDATION_RUNS_MIN_RETENTION_DAYS;
}

/** Computes the exact rolling retention cutoffs applied to a project's dispatch threads/events and consolidation runs. */
export function projectDispatchRetentionWindow(
  settings: RetentionSettings,
  repositoryId: string,
  nowMs = Date.now(),
): ProjectDispatchRetentionWindow {
  const threadsDays = dispatchThreadsRetentionDays(settings, repositoryId);
  const decidedDays = dispatchEventsDecidedRetentionDays(settings, repositoryId);
  const filteredDays = dispatchEventsFilteredRetentionDays(settings, repositoryId);
  const runsDays = consolidationRunsRetentionDays(settings, repositoryId);
  return {
    dispatch_threads_retention_days: threadsDays,
    dispatch_threads_pruned_before: new Date(nowMs - threadsDays * day).toISOString(),
    dispatch_events_decided_retention_days: decidedDays,
    dispatch_events_decided_pruned_before: new Date(nowMs - decidedDays * day).toISOString(),
    dispatch_events_filtered_retention_days: filteredDays,
    dispatch_events_filtered_pruned_before: new Date(nowMs - filteredDays * day).toISOString(),
    consolidation_runs_retention_days: runsDays,
    consolidation_runs_pruned_before: new Date(nowMs - runsDays * day).toISOString(),
  };
}

/** Computes the exact rolling retention cutoff applied to a scope's `memory_consolidation_runs` rows. */
export function consolidationRunRetentionWindow(
  settings: RetentionSettings,
  repositoryId?: string,
  nowMs = Date.now(),
): ScopeConsolidationRunRetentionWindow {
  const days = consolidationRunsRetentionDays(settings, repositoryId);
  return {
    retention_days: days,
    pruned_before: new Date(nowMs - days * day).toISOString(),
  };
}

interface Removed { count: number; bytes: number; failed: number }
// Ids of deliveries whose body was kept because webhook_inbox had not processed them yet; revisited each pass.
const skippedLimit = 10_000;
/**
 * The daily cleanup: shortly after start, then once a day. It pushes the manager window when the manager reports
 * another, expires trajectory files and webhook payloads past their windows, and records what it removed and freed
 * in settings.retention_cleanup. Cleanup yields between transactions so requests and shutdown can proceed.
 * One file or row that cannot be handled is counted with its error
 * and left for a later pass; it never stops the rest. stop() waits for a pass in progress, which ends at its next step.
 * The task workspace rules apply in the hourly workspace sweep.
 */

function directoryBytes(dir: string): number {
  let total = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      try {
        if (entry.isDirectory()) total += directoryBytes(path);
        else total += statSync(path).size;
      } catch { /* unreadable entry */ }
    }
  } catch { return total; }
  return total;
}

export class RetentionCleanup {
  private timer?: ReturnType<typeof setInterval>;
  private first?: ReturnType<typeof setTimeout>;
  private dailyTimer?: ReturnType<typeof setInterval>;
  private firstDaily?: ReturnType<typeof setTimeout>;
  private dailyRunning: Promise<unknown> | null = null;
  private running: Promise<Json> | null = null;
  private stopped = false;
  private lastError: string | null = null;
  /**
   * `daily` is another module's once-a-day task, for example the approval gate's sweep. It runs on its own timer, so
   * neither task waits for the other and an error in one never reaches the other.
   */
  constructor(private readonly store: Store, private readonly manager?: Manager, private readonly options: {
    batch?: number;
    skippedLimit?: number;
    firstDelayMs?: number;
    now?: () => number;
    daily?: () => Promise<unknown>;
    ciDeliveryPayloadDays?: number | null;
    ciDeliveryRowDays?: number | null;
  } = {}) {}
  start(): void {
    this.first = setTimeout(() => void this.run(), this.options.firstDelayMs ?? 10 * 60_000); this.first.unref?.();
    this.timer = setInterval(() => void this.run(), day); this.timer.unref?.();
    if (this.options.daily) this.startDaily();
  }
  /** The daily task runs once at a time; a tick while one runs, or after `stop()`, starts nothing. */
  private startDaily(): void {
    const run = () => {
      if (this.stopped || this.dailyRunning) return;
      this.dailyRunning = this.options.daily!().catch(() => undefined).finally(() => { this.dailyRunning = null; });
    };
    this.firstDaily = setTimeout(run, this.options.firstDelayMs ?? 10 * 60_000); this.firstDaily.unref?.();
    this.dailyTimer = setInterval(run, day); this.dailyTimer.unref?.();
  }
  /** Stops both timers and waits for a cleanup and a daily task that are still running. */
  async stop(): Promise<void> {
    this.stopped = true; clearTimeout(this.first); clearTimeout(this.firstDaily); clearInterval(this.timer); clearInterval(this.dailyTimer);
    await this.running;
    await this.dailyRunning;
  }
  /** One cleanup; one already running is returned instead of starting another. Never rejects. */
  run(): Promise<Json> {
    if (this.stopped) return Promise.resolve({});
    return this.running ??= this.pass().catch(async error => {
      if (this.stopped) return {};
      console.error('[retention] cleanup failed:', error);
      const failure = { last_error: String((error as Error)?.message ?? error).slice(0, 300) };
      await this.record(failure).catch(() => {});
      return failure;
    }).finally(() => { this.running = null; });
  }
  /** What the last cleanup did, for the storage page. */
  state(): Json {
    const saved = this.store.settings.get('retention_cleanup');
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved as Json : {};
  }

  private now() { return this.options.now?.() ?? Date.now(); }
  /** Merges `value` into what the storage page shows of the last cleanup. */
  private async record(value: Record<string, unknown>): Promise<Json> {
    await this.store.settings.merge('retention_cleanup', value as { [key: string]: SettingValue });
    return this.state();
  }
  private failure(what: string, error: unknown) {
    this.lastError = `${what}: ${String((error as Error)?.message ?? error).slice(0, 300)}`;
    console.error('[retention] ' + this.lastError);
  }

  /** The projects, read once by each sweep that walks them. */
  private async repositoryIds(): Promise<string[]> {
    return (await this.store.pg.sql`SELECT id FROM repositories ORDER BY id`).map(row => String(row.id));
  }
  private ciDeliveryConfig(): CiDeliveryRetentionConfig {
    const env = resolveCiDeliveryRetentionFromEnv();
    return {
      payloadDays: this.options.ciDeliveryPayloadDays !== undefined ? this.options.ciDeliveryPayloadDays : env.payloadDays,
      rowDays: this.options.ciDeliveryRowDays !== undefined ? this.options.ciDeliveryRowDays : env.rowDays,
    };
  }

  private async pass(): Promise<Json> {
    this.lastError = null;
    const started = new Date(this.now()).toISOString(), settings = retentionSettings(this.store);
    const ciConfig = this.ciDeliveryConfig();
    const manager = await this.syncManager(settings.manager_payload_days);
    const trajectories = await this.trajectories(settings), evidence = await this.browserEvidence(settings);
    const channelResources = await this.channelResources();
    const channelCards = await this.channelCards();
    const feedback = await this.feedback(settings.feedback_days);
    const caretaking = await this.caretaking(settings.trajectory_days);
    const skillStore = await this.skillStore();
    const sync = await this.syncData();
    const dispatchFailures = { count: 0, failed: 0 };
    try {
      for (const id of await this.repositoryIds()) {
        const days = trajectoryDays(settings, id) ?? DISPATCH_FAILURES_FALLBACK_DAYS;
        const before = new Date(this.now() - days * day).toISOString();
        while (!this.stopped) {
          const removed = await pruneDispatchFailures(this.store, id, before);
          dispatchFailures.count += removed;
          if (removed < 500) break;
          await setImmediate();
        }
      }
    } catch (error) { dispatchFailures.failed = 1; this.failure('dispatch_failures', error); }
    const dispatchEvents = { count: 0, failed: 0 };
    try {
      for (const id of await this.repositoryIds()) {
        const configured = trajectoryDays(settings, id);
        const subCheckDays = configured !== null ? Math.min(DISPATCH_SUBSCRIPTION_CHECK_RETENTION_DAYS, configured) : DISPATCH_SUBSCRIPTION_CHECK_RETENTION_DAYS;
        const decidedDays = dispatchEventsDecidedRetentionDays(settings, id);
        const filteredDays = dispatchEventsFilteredRetentionDays(settings, id);
        const subCheckBefore = new Date(this.now() - subCheckDays * day).toISOString();
        const decidedBefore = new Date(this.now() - decidedDays * day).toISOString();
        if (filteredDays < DISPATCH_FILTERED_RETENTION_DAYS) {
          while (!this.stopped) {
            const removed = await pruneFiltered(this.store, this.now(), 500, { repositoryId: id, retentionMs: filteredDays * day });
            dispatchEvents.count += removed;
            if (removed < 500) break;
            await setImmediate();
          }
        }
        while (!this.stopped) {
          const removed = await pruneDecidedDispatchEvents(this.store, id, subCheckBefore, { subscriptionCheck: true, limit: 500 });
          dispatchEvents.count += removed;
          if (removed < 500) break;
          await setImmediate();
        }
        while (!this.stopped) {
          const removed = await pruneDecidedDispatchEvents(this.store, id, decidedBefore, { subscriptionCheck: false, limit: 500 });
          dispatchEvents.count += removed;
          if (removed < 500) break;
          await setImmediate();
        }
      }
      while (!this.stopped) {
        const removed = await pruneFiltered(this.store, this.now(), 500);
        dispatchEvents.count += removed;
        if (removed < 500) break;
        await setImmediate();
      }
    } catch (error) { dispatchEvents.failed = 1; this.failure('dispatch_events', error); }
    const dispatchThreads = { count: 0, failed: 0 };
    try {
      for (const id of await this.repositoryIds()) {
        const days = dispatchThreadsRetentionDays(settings, id);
        const before = new Date(this.now() - days * day).toISOString();
        while (!this.stopped) {
          const removed = await pruneLegacySubscriptionCheckThreads(this.store, id);
          dispatchThreads.count += removed;
          if (removed < 500) break;
          await setImmediate();
        }
        while (!this.stopped) {
          const removed = await pruneDispatchThreads(this.store, id, before);
          dispatchThreads.count += removed;
          if (removed < 500) break;
          await setImmediate();
        }
      }
    } catch (error) { dispatchThreads.failed = 1; this.failure('dispatch_threads', error); }
    const commitChecks = { count: 0, failed: 0 };
    try {
      while (!this.stopped) {
        const removed = await pruneCommitChecks(this.store, 30 * day, this.now());
        commitChecks.count += removed;
        if (removed < 500) break;
        await setImmediate();
      }
    } catch (error) { commitChecks.failed = 1; this.failure('commit_checks', error); }
    const eventSubscriptions = { count: 0, failed: 0 };
    try {
      for (const id of await this.repositoryIds()) {
        const days = trajectoryDays(settings, id) ?? 30;
        const before = new Date(this.now() - days * day).toISOString();
        while (!this.stopped) {
          const removed = await pruneEventSubscriptions(this.store, id, before);
          eventSubscriptions.count += removed;
          if (removed < 500) break;
          await setImmediate();
        }
      }
    } catch (error) { eventSubscriptions.failed = 1; this.failure('event_subscriptions', error); }
    const memoryConsolidationRuns = { count: 0, failed: 0 };
    try {
      for (const id of await this.repositoryIds()) {
        const days = consolidationRunsRetentionDays(settings, id);
        const before = new Date(this.now() - days * day).toISOString();
        while (!this.stopped) {
          const removed = await pruneConsolidationRuns(this.store, before, { scope_kind: 'project', scope_id: id });
          memoryConsolidationRuns.count += removed;
          if (removed < 500) break;
          await setImmediate();
        }
      }
      const assistantDays = consolidationRunsRetentionDays(settings);
      const assistantBefore = new Date(this.now() - assistantDays * day).toISOString();
      for (const kind of ['group_assistant', 'personal_assistant'] as const) {
        while (!this.stopped) {
          const removed = await pruneConsolidationRuns(this.store, assistantBefore, { scope_kind: kind });
          memoryConsolidationRuns.count += removed;
          if (removed < 500) break;
          await setImmediate();
        }
      }
    } catch (error) { memoryConsolidationRuns.failed = 1; this.failure('memory_consolidation_runs', error); }
    const projectNotes = await this.projectNotesHistory(settings);
    const webhookBatch = this.options.batch ?? WEBHOOK_PRUNE_BATCH_SIZE;
    const webhookInbox = { count: 0, failed: 0 };
    try {
      const inboxBefore = this.now() - WEBHOOK_INBOX_RETENTION_DAYS * day;
      while (!this.stopped) {
        const removed = await pruneWebhookInbox(this.store, inboxBefore, webhookBatch);
        webhookInbox.count += removed;
        if (removed < webhookBatch) break;
        await setImmediate();
      }
    } catch (error) { webhookInbox.failed = 1; this.failure('webhook_inbox', error); }
    const processedDeliveries = { count: 0, failed: 0 };
    try {
      const processedBefore = this.now() - PROCESSED_DELIVERIES_RETENTION_DAYS * day;
      while (!this.stopped) {
        const removed = await pruneProcessedDeliveries(this.store, processedBefore, webhookBatch);
        processedDeliveries.count += removed;
        if (removed < webhookBatch) break;
        await setImmediate();
      }
    } catch (error) { processedDeliveries.failed = 1; this.failure('processed_deliveries', error); }
    const webhookRecoveryAttempts = { count: 0, failed: 0 };
    try {
      const recoveryBefore = this.now() - WEBHOOK_RECOVERY_ATTEMPTS_RETENTION_DAYS * day;
      while (!this.stopped) {
        const removed = await pruneWebhookRecoveryAttempts(this.store, recoveryBefore, webhookBatch);
        webhookRecoveryAttempts.count += removed;
        if (removed < webhookBatch) break;
        await setImmediate();
      }
    } catch (error) { webhookRecoveryAttempts.failed = 1; this.failure('webhook_recovery_attempts', error); }
    // Run CI delivery row pruning after dispatch_events and webhook_inbox pruning so newly unreferenced CI rows
    // age out in the same pass without generating an unnecessary UPDATE before DELETE.
    const ciDeliveriesPruned = await this.pruneCiDeliveries(ciConfig.rowDays);
    const deliveries = await this.deliveries(settings.webhook_payload_days, ciConfig.payloadDays);
    const ephemeralServiceSessions = { count: 0, failed: 0 };
    try {
      while (!this.stopped) {
        const removed = await pruneEphemeralServiceHarnessSessions(this.store, { maxAgeMs: 2 * 3600_000, now: this.now(), limit: 500 });
        ephemeralServiceSessions.count += removed;
        if (removed < 500) break;
        await setImmediate();
      }
    } catch (error) { ephemeralServiceSessions.failed = 1; this.failure('ephemeral_service_sessions', error); }
    if (this.stopped) return {};
    return await this.record({ started_at: started, finished_at: new Date(this.now()).toISOString(), trajectories, deliveries, ci_deliveries_pruned: ciDeliveriesPruned, evidence, channel_resources: channelResources, channel_cards: channelCards, feedback, caretaking, skill_store: skillStore, sync, commit_checks: commitChecks, event_subscriptions: eventSubscriptions, dispatch_events: dispatchEvents, dispatch_failures: dispatchFailures, dispatch_threads: dispatchThreads, memory_consolidation_runs: memoryConsolidationRuns, project_notes: projectNotes, webhook_inbox: webhookInbox, processed_deliveries: processedDeliveries, webhook_recovery_attempts: webhookRecoveryAttempts, ephemeral_service_sessions: ephemeralServiceSessions, manager_window: manager, last_error: this.lastError });
  }

  private async projectNotesHistory(settings: RetentionSettings): Promise<Removed & { versions: number }> {
    const removed = { count: 0, versions: 0, bytes: 0, failed: 0 };
    if (!this.manager || (settings.project_notes_keep_versions === null && settings.project_notes_keep_days === null)) return removed;
    for (const repo of await this.repositoryIds()) {
      if (this.stopped) return removed;
      try {
        const res = await this.manager.call('POST', `/v1/projects/${repo}/file-tree/prune`, {
          keep_versions: settings.project_notes_keep_versions,
          keep_days: settings.project_notes_keep_days,
          now: this.now(),
        });
        removed.versions += Number(res?.pruned_versions ?? 0);
        removed.count += Number(res?.removed_blobs ?? 0);
        removed.bytes += Number(res?.freed_bytes ?? 0);
      } catch (error) {
        removed.failed++;
        this.failure(`project_notes ${repo}`, error);
      }
    }
    return removed;
  }

  /** Tells the manager its window when it reports another; null when the manager did not answer. */
  async syncManager(days: number): Promise<number | null> {
    if (!this.manager) return null;
    try {
      const current = await this.manager.call('GET', '/v1/storage');
      if (current?.expiry?.window_days !== days) await this.manager.call('PUT', '/v1/storage/retention', { payload_days: days });
      return days;
    } catch (error) { console.error('[retention] setting the manager window failed:', (error as Error)?.message ?? error); return null; }
  }

  // Closed files of tasks that ended and of dispatches, older than their project's window, oldest first per project; a
  // task still going (a retry, a follow-up) keeps its files. The files are removed off the event loop after the entries
  // are marked; a stopped run's marked files are removed first. A file that cannot be removed stays marked for later.
  // The entries are in PostgreSQL, so the batches run back to back: no other writer waits on them.
  private async trajectories(settings: RetentionSettings): Promise<Removed> {
    const removed: Removed = { count: 0, bytes: 0, failed: 0 }, trajectories = this.store.trajectories, pg = this.store.pg;
    const remove = async (file: { id: string; path: string }) => {
      try { await trajectories.deleted(file); return true; } catch (error) { removed.failed++; this.failure(`trajectory file ${file.id}`, error); return false; }
    };
    for (const file of await filesToRemove(pg, 1000)) {
      if (this.stopped) return removed;
      await remove(file);
    }
    for (const repo of await this.repositoryIds()) {
      const days = trajectoryDays(settings, String(repo));
      if (days === null) continue;
      const before = new Date(this.now() - days * day).toISOString();
      let after: [string, string] | null = null;
      while (!this.stopped) {
        const batch = await expiringFiles(pg, String(repo), before, after, this.options.batch ?? 500);
        if (!batch.length) break;
        after = [batch.at(-1)!.closed_at!, batch.at(-1)!.id];
        const tasks = [...new Set(batch.map(file => file.task_id).filter(Boolean))];
        const finished = new Set((await pg.sql`SELECT id FROM tasks WHERE id=ANY(${tasks}) AND status=ANY(${ended})`).map(row => String(row.id)));
        // Only the entries this pass marked: another process may have expired some meanwhile.
        const paths = new Map(batch.map(file => [file.id, file.path]));
        const expired = await trajectories.expire(batch.filter(file => !file.task_id || finished.has(file.task_id)));
        for (const file of expired) {
          if (this.stopped) return removed;
          if (await remove({ id: file.id, path: paths.get(file.id)! })) { removed.count++; removed.bytes += Number(file.bytes ?? 0); }
        }
      }
    }
    return removed;
  }


  // Finished tasks past the project's trajectory_days window, plus directories with no task row. Unreadable roots are
  // reported and left alone. In-memory stores have no durable evidence root and are skipped.

  private async browserEvidence(settings: RetentionSettings): Promise<Removed> {
    const removed: Removed = { count: 0, bytes: 0, failed: 0 };
    if (this.store.path === ':memory:') return removed;
    const root = browserEvidenceRoot(this.store);
    let names: string[];
    try {
      if (!existsSync(root)) return removed;
      names = readdirSync(root);
    } catch (error) {
      removed.failed++;
      this.failure('browser-evidence root', error);
      return removed;
    }
    let processed = 0;
    const limit = (this.options.batch ?? 50) * 20;
    for (const name of names) {
      if (this.stopped || processed >= limit) return removed;
      const dir = browserEvidenceDir(root, name);
      if (join(root, name) !== dir) continue;
      let st;
      try { st = statSync(dir); } catch (error) { removed.failed++; this.failure(`browser-evidence ${name}`, error); continue; }
      if (!st.isDirectory()) continue;
      processed++;
      // From PostgreSQL rather than the retired SQLite copy, which could miss a task created a moment ago: its directory is no orphan.
      const row = oldRows(await this.store.pg.sql`SELECT id,repository_id,status,updated_at FROM tasks WHERE id=${name}`)[0] as { id: string; repository_id: string; status: string; updated_at: string } | undefined;
      let drop = !row;
      if (row && ended.includes(row.status)) {
        const days = trajectoryDays(settings, String(row.repository_id));
        if (days !== null && new Date(row.updated_at).getTime() <= this.now() - days * day) drop = true;
      }
      if (!drop) continue;
      try {
        const bytes = directoryBytes(dir);
        rmSync(dir, { recursive: true, force: true });
        removed.count++;
        removed.bytes += bytes;
      } catch (error) {
        removed.failed++;
        this.failure(`browser-evidence ${name}`, error);
      }
    }
    return removed;
  }

  private async channelResources(): Promise<Removed> {
    if (this.store.path === ':memory:') return { count: 0, bytes: 0, failed: 0 };
    try {
      const swept = await sweepOrphanChannelResources(this.store, this.now());
      if (swept.failed) this.failure('channel-resources', new Error(`${swept.failed} orphan cleanup failure(s)`));
      return swept;
    } catch (error) {
      this.failure('channel-resources', error);
      return { count: 0, bytes: 0, failed: 1 };
    }
  }

  private async channelCards(): Promise<Removed> {
    if (this.store.path === ':memory:') return { count: 0, bytes: 0, failed: 0 };
    try {
      const pruned = await new ChannelInteractiveCards(this.store).prune(this.now());
      const swept = await sweepOrphanChannelCards(this.store, this.now());
      const failed = pruned.failed + swept.failed;
      if (failed) this.failure('channel-cards', new Error(`${failed} cleanup failure(s)`));
      return { count: pruned.files + swept.count, bytes: pruned.bytes + swept.bytes, failed };
    } catch (error) {
      this.failure('channel-cards', error);
      return { count: 0, bytes: 0, failed: 1 };
    }
  }

  private async feedback(days: number | null): Promise<Removed> {
    const total: Removed = { count: 0, bytes: 0, failed: 0 };
    try {
      if (days !== null) {
        const before = new Date(this.now() - days * day).toISOString();
        const batchSize = this.options.batch ?? 200;
        while (!this.stopped) {
          const pruned = await pruneExpiredFeedback(this.store, before, batchSize);
          total.count += pruned.count;
          total.bytes += pruned.bytes;
          total.failed += pruned.failed;
          if (pruned.count < batchSize || pruned.failed > 0) break;
          await setImmediate();
        }
      }
      const swept = await sweepOrphanFeedbackFiles(this.store, this.now(), 3600_000);
      total.count += swept.count;
      total.bytes += swept.bytes;
      total.failed += swept.failed;
      if (total.failed) this.failure('feedback', new Error(`${total.failed} cleanup failure(s)`));
      return total;
    } catch (error) {
      this.failure('feedback', error);
      return { ...total, failed: total.failed + 1 };
    }
  }

  private async caretaking(days: number | null): Promise<Removed> {
    const total: Removed = { count: 0, bytes: 0, failed: 0 };
    try {
      const before = days !== null ? new Date(this.now() - days * day).toISOString() : null;
      const batchSize = this.options.batch ?? 200;
      while (!this.stopped) {
        const pruned = await pruneCaretakingRuns(this.store, { keepLatest: 60, beforeIso: before, batchSize });
        total.count += pruned.count;
        total.bytes += pruned.bytes;
        total.failed += pruned.failed;
        if (pruned.count < batchSize || pruned.failed > 0) break;
        await setImmediate();
      }
      const swept = await sweepOrphanCaretakingFiles(this.store, this.now(), 3600_000);
      total.count += swept.count;
      total.bytes += swept.bytes;
      total.failed += swept.failed;
      if (total.failed) this.failure('caretaking', new Error(`${total.failed} cleanup failure(s)`));
      return total;
    } catch (error) {
      this.failure('caretaking', error);
      return { ...total, failed: total.failed + 1 };
    }
  }

  private async skillStore(): Promise<Removed> {
    if (this.store.path === ':memory:' && !process.env.BOT_SKILL_STORE_DIR?.trim()) return { count: 0, bytes: 0, failed: 0 };
    try {
      const pruned = await pruneUnusedSkillSets(this.store, { now: this.now() });
      if (pruned.failed) this.failure('skill-store', new Error(`${pruned.failed} skill-store cleanup failure(s)`));
      return pruned;
    } catch (error) {
      this.failure('skill-store', error);
      return { count: 0, bytes: 0, failed: 1 };
    }
  }

  private async syncData(): Promise<Removed> {
    try {
      const pruned = await pruneSyncData(this.store, { now: this.now() });
      if (pruned.failed) this.failure('sync', new Error(`${pruned.failed} sync cleanup failure(s)`));
      return { count: pruned.count, bytes: pruned.bytes, failed: pruned.failed };
    } catch (error) {
      this.failure('sync', error);
      return { count: 0, bytes: 0, failed: 1 };
    }
  }

  // Safe row-level retention for high-volume CI telemetry deliveries (`check_run`, `workflow_job`, `workflow_run`,
  // `check_suite`) past their metadata window. Walks `delivery_time (received_at, id)` via a persisted microsecond
  // cursor (`ci_deliveries_prune_after`) so historical core business rows are never re-scanned; skips any CI row still
  // referenced by `webhook_inbox` (pending/processing), `dispatch_events`, or `tasks.source_delivery_id`, and unlinks
  // any remaining external body file only after the DELETE transaction commits.
  private async pruneCiDeliveries(days: number | null): Promise<Removed> {
    const removed: Removed = { count: 0, bytes: 0, failed: 0 };
    if (days === null) return removed;
    const sql = this.store.pg.sql;
    const rowBefore = new Date(this.now() - days * day);
    const batchSize = this.options.batch ?? WEBHOOK_PRUNE_BATCH_SIZE;
    const maxSkipped = Math.max(1, this.options.skippedLimit ?? skippedLimit);
    const ciEvents = [...CI_DELIVERY_EVENTS];
    const files: string[] = [];
    const unlink = () => {
      for (const ref of files.splice(0)) {
        try { removeDeliveryBody(this.store, ref); }
        catch (error) { removed.failed++; this.failure(`ci delivery body ${ref}`, error); }
      }
    };
    // Tracks retryable (non-task-bound) kept IDs in `skipped` without ever exceeding `maxSkipped` or dropping tracked
    // entries behind the persisted cursor. When `allowOverflow` is true (forward scan), any retryable row that cannot
    // fit into `skipped` is returned in `untracked` so the caller freezes `persistedAfter` strictly ahead of it.
    const deleteEligible = async (ids: string[], skipped: Set<string>, allowOverflow: boolean): Promise<Set<string>> => {
      const untracked = new Set<string>();
      if (!ids.length) return untracked;
      const trackKept = (id: string) => {
        if (skipped.has(id)) return;
        if (skipped.size < maxSkipped) skipped.add(id);
        else if (allowOverflow) untracked.add(id);
        else skipped.add(id);
      };
      try {
        const committed = await this.store.pg.transaction(async tx => {
          const deleted = await tx<{ id: string; payload_ref: string | null; payload_bytes: string | number | null; inline_bytes: string | number | null }[]>`
            DELETE FROM deliveries d
            WHERE d.id = ANY(${ids}::text[])
              AND d.event = ANY(${ciEvents}::text[])
              AND d.status = 'accepted'
              AND d.received_at < ${rowBefore}
              AND NOT EXISTS (
                SELECT 1 FROM webhook_inbox w
                WHERE w.delivery_record_id = d.id
                  AND w.state IN ('pending', 'processing')
              )
              AND NOT EXISTS (
                SELECT 1 FROM dispatch_events e
                WHERE e.delivery_id = d.id
              )
              AND NOT EXISTS (
                SELECT 1 FROM tasks t
                WHERE t.source_delivery_id = d.id
              )
            RETURNING d.id, d.payload_ref, d.payload_bytes, octet_length(d.payload) AS inline_bytes`;
          const deletedIds = new Set<string>();
          const committedFiles: string[] = [];
          let bytes = 0;
          for (const row of deleted) {
            deletedIds.add(String(row.id));
            if (row.payload_ref) {
              committedFiles.push(String(row.payload_ref));
              bytes += Number(row.payload_bytes ?? 0);
            } else {
              bytes += Number(row.inline_bytes ?? 0);
            }
          }
          const remaining = ids.filter(id => !deletedIds.has(id));
          const taskBound = remaining.length
            ? new Set((await tx`SELECT DISTINCT source_delivery_id AS id FROM tasks WHERE source_delivery_id = ANY(${remaining}::text[])`).map(r => String(r.id)))
            : new Set<string>();
          return { deletedIds, remaining, taskBound, committedFiles, bytes };
        });
        for (const id of committed.deletedIds) skipped.delete(id);
        for (const id of committed.remaining) {
          if (committed.taskBound.has(id)) skipped.delete(id);
          else trackKept(id);
        }
        files.push(...committed.committedFiles);
        removed.count += committed.deletedIds.size;
        removed.bytes += committed.bytes;
      } catch (error) {
        files.length = 0;
        for (const id of ids) trackKept(id);
        removed.failed++;
        this.failure('ci_deliveries_pruned', error);
      }
      return untracked;
    };

    const saved = this.state();
    const skipped = new Set<string>((saved.ci_deliveries_prune_skipped as string[] | undefined) ?? []);
    if (skipped.size) {
      const existing = await sql<{ id: string }[]>`SELECT id FROM deliveries
        WHERE id = ANY(${[...skipped]}::text[])
          AND event = ANY(${ciEvents}::text[])
          AND status = 'accepted'
          AND received_at < ${rowBefore}`;
      const present = new Set(existing.map(row => String(row.id)));
      for (const id of [...skipped]) if (!present.has(id)) skipped.delete(id);
      const retryIds = [...present];
      for (let offset = 0; offset < retryIds.length && !this.stopped; offset += batchSize) {
        await deleteEligible(retryIds.slice(offset, offset + batchSize), skipped, false);
        unlink();
        if (offset + batchSize < retryIds.length) await setImmediate();
      }
      await this.record({ ci_deliveries_prune_skipped: [...skipped] });
    }

    // `scanAfter` always walks forward to `rowBefore` within this pass so unreferenced CI rows sitting behind a
    // backlog of temporarily referenced rows are still reclaimed right away. `persistedAfter` freezes immediately
    // before the first retryable skipped row that cannot fit into `skipped` (`maxSkipped`), preserving the invariant
    // that every kept retryable CI row is either in `skipped` or strictly after `persistedAfter` (zero permanent leak).
    let persistedAfter = (saved.ci_deliveries_prune_after as [string, string] | undefined) ?? ['', ''];
    let scanAfter: [string, string] = [persistedAfter[0], persistedAfter[1]];
    let cursorFrozen = false;
    while (!this.stopped) {
      const hasCursor = Boolean(scanAfter[0]) && !Number.isNaN(Date.parse(scanAfter[0]));
      const rows = await sql<{ id: string; event: string; status: string; received_at_iso: string }[]>`
        SELECT id, event, status,
          to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS received_at_iso
        FROM deliveries
        WHERE received_at < ${rowBefore}
          ${hasCursor ? sql`AND (received_at, id) > (${scanAfter[0]}::timestamptz, ${scanAfter[1]})` : sql``}
        ORDER BY received_at, id
        LIMIT ${batchSize}`;
      if (!rows.length) break;
      const last = rows.at(-1)!;
      scanAfter = [String(last.received_at_iso), String(last.id)];
      const ciIds = rows
        .filter(row => row.status === 'accepted' && CI_DELIVERY_EVENT_SET.has(String(row.event)))
        .map(row => String(row.id));
      const untracked = await deleteEligible(ciIds, skipped, true);
      if (!cursorFrozen) {
        for (const row of rows) {
          if (untracked.has(String(row.id))) {
            cursorFrozen = true;
            break;
          }
          persistedAfter = [String(row.received_at_iso), String(row.id)];
        }
      }
      await this.record({
        ci_deliveries_prune_after: persistedAfter,
        ci_deliveries_prune_skipped: [...skipped],
      });
      unlink();
      await setImmediate();
    }
    return removed;
  }

  // Bodies of webhook deliveries received before the window, in received_at order from where the last cleanup stopped
  // (settings.retention_cleanup.deliveries_after; rows behind it are never read again, a body sits before every column
  // after it): the body becomes empty, its sha256 and size are kept with the time it was removed. A body kept in its own
  // file (#1403) loses the file once the row no longer points to it, after the transaction committed. A delivery the
  // inbox has not processed yet keeps its body until then: its id is
  // kept (deliveries_skipped) and looked at again at the start of each pass. High-volume CI deliveries also run an
  // independent shorter-window body sweep (ci_deliveries_after / ci_deliveries_skipped) reusing the same pipeline.
  private async deliveries(days: number | null, ciPayloadDays: number | null): Promise<Removed> {
    const removed: Removed = { count: 0, bytes: 0, failed: 0 };
    const effectiveCiDays = ciPayloadDays !== null
      ? (days !== null ? Math.min(days, ciPayloadDays) : ciPayloadDays)
      : null;
    const runCiTier = effectiveCiDays !== null && (days === null || effectiveCiDays < days);
    if (days === null && !runCiTier) return removed;
    const sql = this.store.pg.sql;
    const columns = sql`id, repository_id, received_at, payload, payload_ref, payload_sha256, payload_bytes`;
    const pending = async (ids: string[], query = sql) => new Set((await query`SELECT delivery_record_id AS id
      FROM webhook_inbox WHERE delivery_record_id = ANY(${ids}::text[]) AND state IN ('pending', 'processing')`)
      .map(row => String(row.id)));
    const files: string[] = [];
    const archive = async (rows: Row[], skipped: Set<string>) => {
      const waiting = await pending(rows.map(row => String(row.id))), refs = new Map<string, string | null>();
      for (const row of rows) {
        const id = String(row.id);
        if (waiting.has(id)) continue;
        try { refs.set(id, await retainDispatchDelivery(this.store, row)); }
        catch (error) { skipped.add(id); removed.failed++; this.failure(`delivery ${id}`, error); }
      }
      return refs;
    };
    const clear = async (rows: Row[], refs: Map<string, string | null>, skipped: Set<string>) => {
      // A retry must discard the rolled-back attempt's file removals, cursor decisions and counters.
      const committed = await this.store.pg.transaction(async tx => {
        const changes = { files: [] as string[], kept: new Set(skipped), count: 0, bytes: 0 };
        const waiting = await pending(rows.map(row => String(row.id)), tx);
        const now = new Date(this.now());
        for (const row of rows) {
          const id = String(row.id);
          if (waiting.has(id) || !refs.has(id)) { changes.kept.add(id); continue; }
          const body = row.payload_ref ? null : Buffer.from(row.payload as Uint8Array), bytes = body ? body.length : Number(row.payload_bytes ?? 0);
          const changed = (await tx`UPDATE deliveries SET payload=${Buffer.alloc(0)}, payload_ref=NULL,
              payload_sha256=${body ? createHash('sha256').update(body).digest('hex') : row.payload_sha256}, payload_bytes=${bytes}, payload_removed_at=${now},
              dispatch_payload_sha256=${refs.get(id) ?? null}
            WHERE id=${id} AND payload_removed_at IS NULL AND payload_ref IS NOT DISTINCT FROM ${row.payload_ref ?? null}`).count;
          if (!changed) { changes.kept.add(id); continue; }
          changes.kept.delete(id);
          if (row.payload_ref) changes.files.push(String(row.payload_ref));
          changes.count++; changes.bytes += bytes;
        }
        return changes;
      });
      files.push(...committed.files);
      skipped.clear();
      for (const id of committed.kept) skipped.add(id);
      removed.count += committed.count;
      removed.bytes += committed.bytes;
    };
    // Files of bodies whose rows committed without them; one that cannot be removed is recorded and stays behind.
    const unlink = () => {
      for (const ref of files.splice(0)) try { removeDeliveryBody(this.store, ref); } catch (error) { removed.failed++; this.failure(`delivery body ${ref}`, error); }
    };
    // A batch whose transaction failed is counted once and left for the next pass.
    const batch = async (rows: Row[], skipped: Set<string>) => {
      if (!rows.length) return;
      const refs = await archive(rows, skipped);
      try { await clear(rows, refs, skipped); }
      catch (error) { files.length = 0; for (const row of rows) skipped.add(String(row.id)); removed.failed++; this.failure('deliveries', error); }
    };

    if (days !== null) {
      const before = new Date(this.now() - days * day);
      const saved = this.state(), skipped = new Set<string>((saved.deliveries_skipped as string[] | undefined) ?? []);
      if (skipped.size) {
        const rows = oldRows(await sql`SELECT ${columns} FROM deliveries WHERE id = ANY(${[...skipped]}::text[]) AND payload_removed_at IS NULL`) as Row[];
        const present = new Set(rows.map(row => String(row.id)));
        for (const id of [...skipped]) if (!present.has(id)) skipped.delete(id);
        await batch(rows, skipped);
        await this.record({ deliveries_skipped: [...skipped] });
        unlink();
      }
      let after = (saved.deliveries_after as [string, string] | undefined) ?? ['', ''];
      while (!this.stopped) {
        const hasCursor = Boolean(after[0]) && !Number.isNaN(Date.parse(after[0]));
        const rows = oldRows(await sql`SELECT ${columns},
            to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS received_at_iso
          FROM deliveries WHERE payload_removed_at IS NULL AND received_at < ${before}
          ${hasCursor ? sql`AND (received_at, id) > (${after[0]}::timestamptz, ${after[1]})` : sql``}
          ORDER BY received_at, id LIMIT ${this.options.batch ?? 200}`) as Row[];
        if (!rows.length) break;
        after = [String(rows.at(-1)!.received_at_iso), String(rows.at(-1)!.id)];
        await batch(rows, skipped);
        // Past the limit the oldest kept bodies are no longer tracked; they stay, as with no window.
        await this.record({ deliveries_after: after, deliveries_skipped: [...skipped].slice(-skippedLimit) });
        unlink();
        await setImmediate();
      }
    }

    if (runCiTier && !this.stopped) {
      const ciBefore = new Date(this.now() - effectiveCiDays! * day);
      const maxSkipped = Math.max(1, this.options.skippedLimit ?? skippedLimit);
      const ciEvents = [...CI_DELIVERY_EVENTS];
      const saved = this.state(), ciSkipped = new Set<string>((saved.ci_deliveries_skipped as string[] | undefined) ?? []);
      if (ciSkipped.size) {
        const rows = oldRows(await sql`SELECT ${columns} FROM deliveries
          WHERE id = ANY(${[...ciSkipped]}::text[]) AND event = ANY(${ciEvents}::text[]) AND payload_removed_at IS NULL`) as Row[];
        const present = new Set(rows.map(row => String(row.id)));
        for (const id of [...ciSkipped]) if (!present.has(id)) ciSkipped.delete(id);
        await batch(rows, ciSkipped);
        await this.record({ ci_deliveries_skipped: [...ciSkipped] });
        unlink();
      }
      let ciPersistedAfter = (saved.ci_deliveries_after as [string, string] | undefined) ?? ['', ''];
      let ciScanAfter: [string, string] = [ciPersistedAfter[0], ciPersistedAfter[1]];
      let ciCursorFrozen = false;
      while (!this.stopped) {
        const hasCursor = Boolean(ciScanAfter[0]) && !Number.isNaN(Date.parse(ciScanAfter[0]));
        const scanRows = await sql<{ id: string; event: string; received_at_iso: string }[]>`
          SELECT id, event,
            to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS received_at_iso
          FROM deliveries
          WHERE payload_removed_at IS NULL AND received_at < ${ciBefore}
            ${hasCursor ? sql`AND (received_at, id) > (${ciScanAfter[0]}::timestamptz, ${ciScanAfter[1]})` : sql``}
          ORDER BY received_at, id
          LIMIT ${this.options.batch ?? 200}`;
        if (!scanRows.length) break;
        const last = scanRows.at(-1)!;
        ciScanAfter = [String(last.received_at_iso), String(last.id)];
        const ciIds = scanRows.filter(row => CI_DELIVERY_EVENT_SET.has(String(row.event))).map(row => String(row.id));
        const ciUntracked = new Set<string>();
        if (ciIds.length) {
          const rows = oldRows(await sql`SELECT ${columns} FROM deliveries WHERE id = ANY(${ciIds}::text[]) AND payload_removed_at IS NULL`) as Row[];
          const batchSkipped = new Set<string>();
          await batch(rows, batchSkipped);
          for (const row of rows) {
            const id = String(row.id);
            if (!batchSkipped.has(id)) {
              ciSkipped.delete(id);
            } else if (!ciSkipped.has(id)) {
              if (ciSkipped.size < maxSkipped) ciSkipped.add(id);
              else ciUntracked.add(id);
            }
          }
        }
        if (!ciCursorFrozen) {
          for (const row of scanRows) {
            if (ciUntracked.has(String(row.id))) {
              ciCursorFrozen = true;
              break;
            }
            ciPersistedAfter = [String(row.received_at_iso), String(row.id)];
          }
        }
        await this.record({ ci_deliveries_after: ciPersistedAfter, ci_deliveries_skipped: [...ciSkipped] });
        unlink();
        await setImmediate();
      }
    }

    return removed;
  }
}
