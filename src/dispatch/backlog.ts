import type { Store } from '../storage/database.js';
import { safeShutdown } from '../maintenance/safe-shutdown.js';

export const DEFAULT_DISPATCH_BACKLOG_PENDING_THRESHOLD = 500;
export const DEFAULT_DISPATCH_BACKLOG_AGE_MS = 10 * 60_000;
export const DEFAULT_DISPATCH_BACKLOG_CHECK_INTERVAL_MS = 60_000;
export const DEFAULT_DISPATCH_BACKLOG_COOLDOWN_MS = 30 * 60_000;

export type DispatchBacklogReason = 'pending_count' | 'oldest_pending_age';

export interface DispatchBacklogRepo {
  repository_id: string;
  repository_name: string;
  pending_count: number;
  oldest_pending_at: string | null;
}

export interface DispatchBacklogSnapshot {
  checked_at: string;
  pending_count: number;
  due_pending_count: number;
  pending_subscription_check: number;
  pending_core: number;
  dispatching_count: number;
  oldest_pending_at: string | null;
  oldest_pending_age_ms: number;
  top_repositories: DispatchBacklogRepo[];
}

export interface DispatchBacklogStatus {
  alerting: boolean;
  reasons: DispatchBacklogReason[];
  thresholds: {
    pending_count: number;
    oldest_pending_age_ms: number;
    cooldown_ms: number;
  };
  incident_id: string | null;
  started_at: string | null;
  last_alert_at: string | null;
  recovered_at: string | null;
  alert_count: number;
  snapshot: DispatchBacklogSnapshot | null;
}

export interface PlatformAlertNotification {
  alertKey: string;
  incidentId: string;
  kind: 'alert' | 'recovered';
  sequence?: number;
  text: string;
  consolePath?: string;
}

export type PlatformAlertNotifier = (payload: PlatformAlertNotification) => Promise<unknown> | unknown;

export interface DispatchBacklogMonitorOptions {
  pendingThreshold?: number;
  ageThresholdMs?: number;
  checkIntervalMs?: number;
  firstDelayMs?: number;
  cooldownMs?: number;
  now?: () => number;
  log?: (level: 'warn' | 'info', line: string) => void;
  notifier?: PlatformAlertNotifier;
  respectSafeShutdown?: boolean;
}

export type DispatchBacklogCheckAction = 'skipped' | 'ok' | 'alerted' | 'suppressed' | 'reminded' | 'recovered';

function formatMinutes(ms: number): string {
  return (Math.max(0, ms) / 60_000).toFixed(1);
}

function describeReasons(reasons: DispatchBacklogReason[], pendingThreshold: number, ageThresholdMs: number): string {
  const parts: string[] = [];
  if (reasons.includes('pending_count')) parts.push(`待处理总数超过 ${pendingThreshold} 条`);
  if (reasons.includes('oldest_pending_age')) parts.push(`最老待处理事件滞留超过 ${Math.round(ageThresholdMs / 60_000)} 分钟`);
  return parts.join('、') || '队列积压';
}

function formatAlertText(
  snapshot: DispatchBacklogSnapshot,
  reasons: DispatchBacklogReason[],
  pendingThreshold: number,
  ageThresholdMs: number,
  alertCount: number,
): string {
  const header = alertCount > 1
    ? `【LaunchPad 告警（持续中 #${alertCount}）】事件分派队列仍存在积压`
    : '【LaunchPad 告警】事件分派队列出现积压';
  const lines = [
    header,
    `触发条件：${describeReasons(reasons, pendingThreshold, ageThresholdMs)}`,
    `当前队列：待处理 ${snapshot.pending_count} 条（已到期 ${snapshot.due_pending_count} 条；常规事件 ${snapshot.pending_core} 条，subscription.check ${snapshot.pending_subscription_check} 条），处理中 ${snapshot.dispatching_count} 条`,
    snapshot.oldest_pending_at
      ? `最老待处理事件滞留：${formatMinutes(snapshot.oldest_pending_age_ms)} 分钟（创建于 ${snapshot.oldest_pending_at}）`
      : '最老待处理事件滞留：0.0 分钟',
  ];
  if (snapshot.top_repositories.length) {
    const repos = snapshot.top_repositories
      .map(repo => `${repo.repository_name}（${repo.pending_count} 条）`)
      .join('、');
    lines.push(`积压最多的仓库：${repos}`);
  }
  lines.push('建议前往「系统设置 → 存储与清理」查看运行阻塞与慢查询，或核查对应仓库的事件分派记录。');
  return lines.join('\n');
}

function formatRecoveredText(snapshot: DispatchBacklogSnapshot, durationMs: number): string {
  const lines = [
    '【LaunchPad 恢复】事件分派队列积压已恢复正常',
    `当前队列：待处理 ${snapshot.pending_count} 条（处理中 ${snapshot.dispatching_count} 条），最老待处理滞留 ${formatMinutes(snapshot.oldest_pending_age_ms)} 分钟`,
    `本次积压持续约 ${formatMinutes(durationMs)} 分钟。`,
  ];
  return lines.join('\n');
}

/**
 * Periodically inspects active `dispatch_events` (`pending` / `dispatching`) via the `dispatch_events_thread_head`
 * partial index, raising deduplicated operational alerts when pending count exceeds `pendingThreshold` (> 500) or the
 * oldest pending event lags beyond `ageThresholdMs` (> 10 minutes), and clearing with a recovery notice once drained.
 */
export class DispatchBacklogMonitor {
  private readonly pendingThreshold: number;
  private readonly ageThresholdMs: number;
  private readonly checkIntervalMs: number;
  private readonly firstDelayMs: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly log: (level: 'warn' | 'info', line: string) => void;
  private readonly respectSafeShutdown: boolean;
  private notifier?: PlatformAlertNotifier;
  private firstTimer?: ReturnType<typeof setTimeout>;
  private timer?: ReturnType<typeof setInterval>;
  private checking: Promise<{ status: DispatchBacklogStatus; action: DispatchBacklogCheckAction }> | null = null;
  private stopped = false;

  private active = false;
  private reasons: DispatchBacklogReason[] = [];
  private incidentId: string | null = null;
  private startedAtMs: number | null = null;
  private lastAlertAtMs = 0;
  private recoveredAtMs: number | null = null;
  private alertCount = 0;
  private latestSnapshot: DispatchBacklogSnapshot | null = null;

  constructor(private readonly store: Store, options: DispatchBacklogMonitorOptions = {}) {
    this.pendingThreshold = Math.max(1, Math.floor(options.pendingThreshold ?? DEFAULT_DISPATCH_BACKLOG_PENDING_THRESHOLD));
    this.ageThresholdMs = Math.max(1000, Math.floor(options.ageThresholdMs ?? DEFAULT_DISPATCH_BACKLOG_AGE_MS));
    this.checkIntervalMs = Math.max(1000, Math.floor(options.checkIntervalMs ?? DEFAULT_DISPATCH_BACKLOG_CHECK_INTERVAL_MS));
    this.firstDelayMs = Math.max(0, Math.floor(options.firstDelayMs ?? this.checkIntervalMs));
    this.cooldownMs = Math.max(1000, Math.floor(options.cooldownMs ?? DEFAULT_DISPATCH_BACKLOG_COOLDOWN_MS));
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? ((level, line) => (level === 'warn' ? console.warn(line) : console.log(line)));
    this.notifier = options.notifier;
    this.respectSafeShutdown = options.respectSafeShutdown ?? true;
  }

  setNotifier(notifier: PlatformAlertNotifier | undefined): void {
    this.notifier = notifier;
  }

  start(): void {
    if (this.stopped || this.timer || this.firstTimer) return;
    this.firstTimer = setTimeout(() => {
      this.firstTimer = undefined;
      void this.check().catch(error => console.error('[dispatch-backlog] check failed:', error));
      if (!this.stopped && !this.timer) {
        this.timer = setInterval(() => {
          void this.check().catch(error => console.error('[dispatch-backlog] check failed:', error));
        }, this.checkIntervalMs);
        this.timer.unref?.();
      }
    }, this.firstDelayMs);
    this.firstTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.firstTimer) { clearTimeout(this.firstTimer); this.firstTimer = undefined; }
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    await this.checking?.catch(() => undefined);
  }

  /** Pure in-memory view of the latest backlog check for console diagnostics (`GET /api/storage`). */
  status(): DispatchBacklogStatus {
    return {
      alerting: this.active,
      reasons: [...this.reasons],
      thresholds: {
        pending_count: this.pendingThreshold,
        oldest_pending_age_ms: this.ageThresholdMs,
        cooldown_ms: this.cooldownMs,
      },
      incident_id: this.incidentId,
      started_at: this.startedAtMs !== null ? new Date(this.startedAtMs).toISOString() : null,
      last_alert_at: this.lastAlertAtMs > 0 ? new Date(this.lastAlertAtMs).toISOString() : null,
      recovered_at: this.recoveredAtMs !== null ? new Date(this.recoveredAtMs).toISOString() : null,
      alert_count: this.alertCount,
      snapshot: this.latestSnapshot ? {
        ...this.latestSnapshot,
        top_repositories: this.latestSnapshot.top_repositories.map(repo => ({ ...repo })),
      } : null,
    };
  }

  /** Runs a single backlog inspection against PostgreSQL and updates/emits alert state. */
  check(nowOverride?: number): Promise<{ status: DispatchBacklogStatus; action: DispatchBacklogCheckAction }> {
    if (this.stopped || this.store.isClosed) {
      return Promise.resolve({ status: this.status(), action: 'skipped' });
    }
    if (this.checking) return this.checking;
    this.checking = this.runCheck(nowOverride).finally(() => { this.checking = null; });
    return this.checking;
  }

  private async runCheck(nowOverride?: number): Promise<{ status: DispatchBacklogStatus; action: DispatchBacklogCheckAction }> {
    if (this.stopped || this.store.isClosed || (this.respectSafeShutdown && safeShutdown.pausing)) {
      return { status: this.status(), action: 'skipped' };
    }
    const nowMs = nowOverride ?? this.now();
    const nowIso = new Date(nowMs).toISOString();
    const [summary] = await this.store.pg.sql<{
      pending_count: number;
      due_pending_count: number;
      pending_subscription_check: number;
      dispatching_count: number;
      oldest_pending_at: string | null;
    }[]>`SELECT
        count(*) FILTER (WHERE state = 'pending')::int AS pending_count,
        count(*) FILTER (WHERE state = 'pending' AND next_run_at <= ${nowMs})::int AS due_pending_count,
        count(*) FILTER (WHERE state = 'pending' AND type = 'subscription.check')::int AS pending_subscription_check,
        count(*) FILTER (WHERE state = 'dispatching')::int AS dispatching_count,
        min(created_at) FILTER (WHERE state = 'pending') AS oldest_pending_at
      FROM dispatch_events
      WHERE state IN ('pending', 'dispatching')`;
    const pendingCount = Number(summary?.pending_count ?? 0);
    const duePendingCount = Number(summary?.due_pending_count ?? 0);
    const pendingSubCheck = Number(summary?.pending_subscription_check ?? 0);
    const dispatchingCount = Number(summary?.dispatching_count ?? 0);
    const oldestPendingAt = summary?.oldest_pending_at ? String(summary.oldest_pending_at) : null;
    const oldestPendingMs = oldestPendingAt ? Date.parse(oldestPendingAt) : NaN;
    const oldestPendingAgeMs = Number.isFinite(oldestPendingMs) ? Math.max(0, nowMs - oldestPendingMs) : 0;

    const reasons: DispatchBacklogReason[] = [];
    if (pendingCount > this.pendingThreshold) reasons.push('pending_count');
    if (oldestPendingAt !== null && oldestPendingAgeMs > this.ageThresholdMs) reasons.push('oldest_pending_age');
    const breached = reasons.length > 0;

    let topRepositories: DispatchBacklogRepo[] = [];
    if (breached && pendingCount > 0) {
      const rows = await this.store.pg.sql<{
        repository_id: string;
        pending_count: number;
        oldest_pending_at: string | null;
      }[]>`SELECT repository_id, count(*)::int AS pending_count, min(created_at) AS oldest_pending_at
        FROM dispatch_events
        WHERE state = 'pending'
        GROUP BY repository_id
        ORDER BY pending_count DESC, oldest_pending_at ASC, repository_id ASC
        LIMIT 3`;
      topRepositories = rows.map(row => {
        const repoId = String(row.repository_id);
        return {
          repository_id: repoId,
          repository_name: this.store.directory.project(repoId)?.full_name ?? repoId,
          pending_count: Number(row.pending_count ?? 0),
          oldest_pending_at: row.oldest_pending_at ? String(row.oldest_pending_at) : null,
        };
      });
    }

    const snapshot: DispatchBacklogSnapshot = {
      checked_at: nowIso,
      pending_count: pendingCount,
      due_pending_count: duePendingCount,
      pending_subscription_check: pendingSubCheck,
      pending_core: Math.max(0, pendingCount - pendingSubCheck),
      dispatching_count: dispatchingCount,
      oldest_pending_at: oldestPendingAt,
      oldest_pending_age_ms: oldestPendingAgeMs,
      top_repositories: topRepositories,
    };
    this.latestSnapshot = snapshot;

    if (breached && !this.active) {
      this.active = true;
      this.reasons = reasons;
      this.incidentId = `dispatch-backlog:${nowMs}`;
      this.startedAtMs = nowMs;
      this.lastAlertAtMs = nowMs;
      this.recoveredAtMs = null;
      this.alertCount = 1;
      this.log(
        'warn',
        `[dispatch-backlog] alert (${this.incidentId}): reasons=${reasons.join(',')} pending=${pendingCount} (due=${duePendingCount}, core=${snapshot.pending_core}, sub_check=${pendingSubCheck}) dispatching=${dispatchingCount} oldest_age_min=${formatMinutes(oldestPendingAgeMs)}`,
      );
      try { this.store.audit('system', 'dispatch.backlog.alert', `${this.incidentId}:${reasons.join(',')}`); } catch {}
      await this.emit({
        alertKey: 'dispatch_backlog',
        incidentId: this.incidentId,
        kind: 'alert',
        sequence: this.alertCount,
        text: formatAlertText(snapshot, reasons, this.pendingThreshold, this.ageThresholdMs, this.alertCount),
        consolePath: '/#/settings/storage',
      });
      return { status: this.status(), action: 'alerted' };
    }

    if (breached && this.active) {
      this.reasons = reasons;
      if (nowMs - this.lastAlertAtMs >= this.cooldownMs) {
        this.lastAlertAtMs = nowMs;
        this.alertCount += 1;
        this.log(
          'warn',
          `[dispatch-backlog] reminder #${this.alertCount} (${this.incidentId}): reasons=${reasons.join(',')} pending=${pendingCount} (due=${duePendingCount}, core=${snapshot.pending_core}, sub_check=${pendingSubCheck}) dispatching=${dispatchingCount} oldest_age_min=${formatMinutes(oldestPendingAgeMs)}`,
        );
        try { this.store.audit('system', 'dispatch.backlog.alert', `${this.incidentId}:reminder-${this.alertCount}`); } catch {}
        await this.emit({
          alertKey: 'dispatch_backlog',
          incidentId: this.incidentId!,
          kind: 'alert',
          sequence: this.alertCount,
          text: formatAlertText(snapshot, reasons, this.pendingThreshold, this.ageThresholdMs, this.alertCount),
          consolePath: '/#/settings/storage',
        });
        return { status: this.status(), action: 'reminded' };
      }
      return { status: this.status(), action: 'suppressed' };
    }

    if (!breached && this.active) {
      const incidentId = this.incidentId!;
      const durationMs = Math.max(0, nowMs - (this.startedAtMs ?? nowMs));
      this.active = false;
      this.reasons = [];
      this.recoveredAtMs = nowMs;
      this.lastAlertAtMs = 0;
      this.log(
        'info',
        `[dispatch-backlog] recovered (${incidentId}): pending=${pendingCount} dispatching=${dispatchingCount} oldest_age_min=${formatMinutes(oldestPendingAgeMs)} duration_min=${formatMinutes(durationMs)}`,
      );
      try { this.store.audit('system', 'dispatch.backlog.recovered', incidentId); } catch {}
      await this.emit({
        alertKey: 'dispatch_backlog',
        incidentId,
        kind: 'recovered',
        sequence: this.alertCount,
        text: formatRecoveredText(snapshot, durationMs),
        consolePath: '/#/settings/storage',
      });
      return { status: this.status(), action: 'recovered' };
    }

    return { status: this.status(), action: 'ok' };
  }

  private async emit(payload: PlatformAlertNotification): Promise<void> {
    if (!this.notifier) return;
    try {
      await this.notifier(payload);
    } catch (error) {
      console.error('[dispatch-backlog] notification failed:', error instanceof Error ? error.message : String(error));
    }
  }
}
