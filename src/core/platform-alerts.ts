import type { Store } from '../storage/database.js';

/** How often an ongoing alert is logged, audited and offered to the notifier again. How often a person hears of it is
 * the notifier's decision (`channels.notifyPlatformAlert`). */
export const DEFAULT_PLATFORM_ALERT_COOLDOWN_MS = 30 * 60_000;
/** The least time between two pushes of the same kind of alert to the same person (#506), unless the deployment sets another. */
export const DEFAULT_PLATFORM_ALERT_PUSH_INTERVAL_MS = 4 * 3_600_000;

export type PlatformAlertKind = 'alert' | 'recovered';
export type PlatformAlertCategory = 'memory' | 'queue' | 'stall' | 'slow_sql';
export type PlatformAlertAction = 'skipped' | 'ok' | 'alerted' | 'suppressed' | 'reminded' | 'recovered';

export interface PlatformAlertNotification {
  alertKey: string;
  incidentId: string;
  kind: PlatformAlertKind;
  sequence?: number;
  /** When the tracker evaluated it; what the time between two pushes is measured with. */
  at: number;
  text: string;
  consolePath?: string;
}

export type PlatformAlertNotifier = (payload: PlatformAlertNotification) => Promise<unknown> | unknown;

export interface PlatformAlertState {
  alerting: boolean;
  reasons: string[];
  incident_id: string | null;
  started_at: string | null;
  last_alert_at: string | null;
  recovered_at: string | null;
  alert_count: number;
  summary: string | null;
}

export interface PlatformAlertEntry extends PlatformAlertState {
  alert_key: string;
  category: PlatformAlertCategory;
  title: string;
}

export interface PlatformAlertTrackerOptions {
  alertKey: string;
  category: PlatformAlertCategory;
  title: string;
  incidentPrefix?: string;
  cooldownMs?: number;
  consolePath?: string;
  store?: Store;
  auditAlertAction?: string;
  auditRecoveredAction?: string;
  log?: (level: 'warn' | 'info', line: string) => void;
  notifier?: PlatformAlertNotifier;
}

export interface PlatformAlertEvaluationInput<R extends string = string> {
  nowMs: number;
  breached: boolean;
  reasons: readonly R[];
  summary?: string | null;
  /** `ongoingMs` is how long the incident has lasted: 0 when it is first raised, more in a reminder. */
  formatAlert: (ongoingMs: number) => string;
  formatRecovered: (durationMs: number, incidentId: string) => string;
  formatAlertLog?: (alertCount: number, incidentId: string) => string;
  formatRecoveredLog?: (durationMs: number, incidentId: string) => string;
  auditAlertTarget?: (alertCount: number, incidentId: string) => string;
  auditRecoveredTarget?: (incidentId: string) => string;
}

/**
 * Shared operational alert state machine backing platform Feishu alerts (`channels.notifyPlatformAlert`).
 *
 * Manages incident lifecycle (`ok` -> `alerted` -> `suppressed` / `reminded` -> `recovered`), cooldown deduplication,
 * strictly increasing reminder sequence numbers (required so channel_outbox idempotency keys deliver reminders),
 * structured audit logging, and a pure in-memory status view for console diagnostics (`GET /api/storage`). Every alert,
 * reminder and recovery goes to the notifier, which decides per person what is pushed (#506).
 */
export class PlatformAlertTracker<R extends string = string> {
  readonly alertKey: string;
  readonly category: PlatformAlertCategory;
  readonly title: string;
  readonly cooldownMs: number;
  private readonly incidentPrefix: string;
  private readonly consolePath: string;
  private readonly store?: Store;
  private readonly auditAlertAction?: string;
  private readonly auditRecoveredAction?: string;
  private readonly log: (level: 'warn' | 'info', line: string) => void;
  private notifier?: PlatformAlertNotifier;

  private active = false;
  private reasons: R[] = [];
  private incidentId: string | null = null;
  private startedAtMs: number | null = null;
  private lastAlertAtMs = 0;
  private recoveredAtMs: number | null = null;
  private alertCount = 0;
  private currentSummary: string | null = null;

  constructor(options: PlatformAlertTrackerOptions) {
    this.alertKey = options.alertKey;
    this.category = options.category;
    this.title = options.title;
    this.incidentPrefix = options.incidentPrefix ?? options.alertKey.replaceAll('_', '-');
    this.cooldownMs = Math.max(1000, Math.floor(options.cooldownMs ?? DEFAULT_PLATFORM_ALERT_COOLDOWN_MS));
    this.consolePath = options.consolePath ?? '/#/settings/storage';
    this.store = options.store;
    this.auditAlertAction = options.auditAlertAction;
    this.auditRecoveredAction = options.auditRecoveredAction;
    this.log = options.log ?? ((level, line) => (level === 'warn' ? console.warn(line) : console.log(line)));
    this.notifier = options.notifier;
  }

  setNotifier(notifier: PlatformAlertNotifier | undefined): void {
    this.notifier = notifier;
  }

  get isAlerting(): boolean {
    return this.active;
  }

  state(): PlatformAlertState & { reasons: R[] } {
    return {
      alerting: this.active,
      reasons: [...this.reasons],
      incident_id: this.incidentId,
      started_at: this.startedAtMs !== null ? new Date(this.startedAtMs).toISOString() : null,
      last_alert_at: this.lastAlertAtMs > 0 ? new Date(this.lastAlertAtMs).toISOString() : null,
      recovered_at: this.recoveredAtMs !== null ? new Date(this.recoveredAtMs).toISOString() : null,
      alert_count: this.alertCount,
      summary: this.currentSummary,
    };
  }

  entry(): PlatformAlertEntry {
    return {
      alert_key: this.alertKey,
      category: this.category,
      title: this.title,
      ...this.state(),
    };
  }

  async evaluate(input: PlatformAlertEvaluationInput<R>): Promise<PlatformAlertAction> {
    const { nowMs, breached } = input;
    const reasons = [...input.reasons];

    if (breached && !this.active) {
      this.active = true;
      this.reasons = reasons;
      this.incidentId = `${this.incidentPrefix}:${nowMs}`;
      this.startedAtMs = nowMs;
      this.lastAlertAtMs = nowMs;
      this.recoveredAtMs = null;
      this.alertCount = 1;
      this.currentSummary = input.summary ?? null;
      const logLine = input.formatAlertLog?.(this.alertCount, this.incidentId);
      if (logLine) this.log('warn', logLine);
      this.recordAudit(
        this.auditAlertAction,
        input.auditAlertTarget?.(this.alertCount, this.incidentId) ?? `${this.incidentId}:${reasons.join(',')}`,
      );
      await this.emit({
        alertKey: this.alertKey,
        incidentId: this.incidentId,
        kind: 'alert',
        sequence: this.alertCount,
        at: nowMs,
        text: input.formatAlert(0),
        consolePath: this.consolePath,
      });
      return 'alerted';
    }

    if (breached && this.active) {
      this.reasons = reasons;
      if (input.summary !== undefined) this.currentSummary = input.summary;
      if (nowMs - this.lastAlertAtMs >= this.cooldownMs) {
        this.lastAlertAtMs = nowMs;
        this.alertCount += 1;
        const incidentId = this.incidentId!;
        const logLine = input.formatAlertLog?.(this.alertCount, incidentId);
        if (logLine) this.log('warn', logLine);
        this.recordAudit(
          this.auditAlertAction,
          input.auditAlertTarget?.(this.alertCount, incidentId) ?? `${incidentId}:reminder-${this.alertCount}`,
        );
        await this.emit({
          alertKey: this.alertKey,
          incidentId,
          kind: 'alert',
          sequence: this.alertCount,
          at: nowMs,
          text: input.formatAlert(nowMs - (this.startedAtMs ?? nowMs)),
          consolePath: this.consolePath,
        });
        return 'reminded';
      }
      return 'suppressed';
    }

    if (!breached && this.active) {
      const incidentId = this.incidentId!;
      const durationMs = Math.max(0, nowMs - (this.startedAtMs ?? nowMs));
      const finalSeq = this.alertCount;
      this.active = false;
      this.reasons = [];
      this.recoveredAtMs = nowMs;
      this.lastAlertAtMs = 0;
      this.currentSummary = null;
      const logLine = input.formatRecoveredLog?.(durationMs, incidentId);
      if (logLine) this.log('info', logLine);
      this.recordAudit(
        this.auditRecoveredAction,
        input.auditRecoveredTarget?.(incidentId) ?? incidentId,
      );
      await this.emit({
        alertKey: this.alertKey,
        incidentId,
        kind: 'recovered',
        sequence: finalSeq,
        at: nowMs,
        text: input.formatRecovered(durationMs, incidentId),
        consolePath: this.consolePath,
      });
      return 'recovered';
    }

    return 'ok';
  }

  private recordAudit(action: string | undefined, target: string): void {
    if (!action || !this.store || this.store.isClosed) return;
    try {
      this.store.audit('system', action, target);
    } catch {}
  }

  private async emit(payload: PlatformAlertNotification): Promise<void> {
    if (!this.notifier) return;
    try {
      await this.notifier(payload);
    } catch (error) {
      console.error(`[${this.incidentPrefix}] notification failed:`, error instanceof Error ? error.message : String(error));
    }
  }
}

export function formatAlertMinutes(ms: number): string {
  return (Math.max(0, ms) / 60_000).toFixed(1);
}

/** The title of an alert text. A reminder says how long the incident has lasted: pushes are limited per person, so a
 * running number would read as messages the person missed. */
export function alertTitle(ongoingMs: number, raised: string, ongoing: string): string {
  return ongoingMs > 0 ? `【LaunchPad 告警（已持续约 ${formatAlertMinutes(ongoingMs)} 分钟）】${ongoing}` : `【LaunchPad 告警】${raised}`;
}
