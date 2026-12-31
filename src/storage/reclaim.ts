import type { Store } from './database.js';
import { retentionSettings, type RetentionCleanup } from './retention.js';
import type { Manager } from '../projects/service.js';
import type { Json } from '../core/security.js';

interface Removed { count: number; bytes?: number; failed?: number }
type Result = { status: 'running' | 'completed' | 'partial' | 'failed'; started_at: string; finished_at?: string;
  count: number; file_bytes: number; payload_bytes: number; failed: number };

/** Same shared workers as the timers. The HTTP request only admits the pass; another tab can follow it. */
export class ManualReclaim {
  private active?: Promise<void>;
  private latest?: Result;
  constructor(private store: Store, private retention: RetentionCleanup, private manager: Manager | undefined,
    private workspaces: {run(): Promise<Removed>} | undefined, private refresh: () => Promise<void>) {}

  state(): Json {
    if (this.latest) return this.latest;
    const saved = this.store.settings.get('manual_reclaim');
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return { status: 'idle' };
    const last = saved as unknown as Result;
    return last.status === 'running' ? { ...last, status: 'interrupted' } : last;
  }
  /** Starts a pass; the start is audited and saved in one transaction, whose failure reaches the caller. */
  async start(actor: string): Promise<Json> {
    if (this.active) return this.state();
    const result: Result = { status: 'running', started_at: new Date().toISOString(), count: 0, file_bytes: 0, payload_bytes: 0, failed: 0 };
    const begun = this.store.pg.transaction(async () => { this.store.audit(actor, 'storage.reclaim.started', 'storage'); await this.save(result); });
    const previous = this.latest;
    this.latest = result;
    this.active = begun.then(() => this.pass(result)
      .then(() => result.failed ? 'partial' as const : 'completed' as const, () => { result.failed++; return 'failed' as const; })
      .then(async status => {
        // The outcome shows once it is saved and the pass let go, so whoever reads it can start the next one.
        const done: Result = { ...result, status, finished_at: new Date().toISOString() };
        await this.save(done).catch(() => { done.status = 'failed'; });
        this.latest = done;
      }), () => { this.latest = previous; }).finally(() => { this.active = undefined; });
    await begun;
    return result;
  }
  settle() { return this.active; }
  private async save(result: Result) {
    await this.store.settings.set('manual_reclaim', { ...result });
  }
  private async pass(result: Result) {
    const add = (part: Removed, key: 'file_bytes' | 'payload_bytes' = 'file_bytes') => {
      result.count += part.count; result[key] += part.bytes ?? 0; result.failed += part.failed ?? 0;
    };
    const daily = await this.retention.run();
    if (daily.finished_at) {
      for (const key of ['trajectories', 'evidence', 'channel_resources', 'channel_cards', 'feedback', 'skill_store', 'sync', 'deliveries', 'ci_deliveries_pruned', 'commit_checks', 'event_subscriptions', 'dispatch_events', 'dispatch_failures', 'dispatch_threads', 'webhook_inbox', 'processed_deliveries', 'webhook_recovery_attempts', 'memory_consolidation_runs', 'project_notes']) {
        const part = daily[key] as Removed | undefined;
        if (part) add(part, key === 'deliveries' || key === 'ci_deliveries_pruned' ? 'payload_bytes' : 'file_bytes');
      }
    }
    if (!daily.finished_at || daily.last_error && !result.failed) result.failed++;
    if (this.manager) {
      try {
        this.store.checkAuthorization();
        const expired = await this.manager.call('POST', '/v1/storage/reclaim', { payload_days: retentionSettings(this.store).manager_payload_days }, 0);
        if (!Number.isSafeInteger(expired?.files) || !Number.isSafeInteger(expired?.bytes)) throw new Error('incomplete_manager_result');
        add({ count: expired.files, bytes: expired.bytes });
      } catch { result.failed++; }
    }
    if (this.workspaces) {
      this.store.checkAuthorization();
      add(await this.workspaces.run());
    }
    await this.refresh();
  }
}
