import { randomId } from '../core/security.js';
import { TaskError } from '../agent/common.js';
import type { Database, Sql } from '../db/database.js';
import type { Store } from '../storage/database.js';

/**
 * Safe shutdown before a version update (#1463). While a pause is on, nothing new starts (tasks, dispatch decisions and
 * conversation turns stay queued; webhooks and chat events are still stored), and every run that can pause stops at its
 * next model-request boundary: the model gateway holds the request, the agent process is stopped with every tool result
 * already recorded, and the run is saved as paused for maintenance (`maintenance_paused`). The next process continues it
 * in the same workspace and native session. A run still inside a tool call when the limit passes keeps today's
 * interrupted handling.
 *
 * Both rows live in PostgreSQL's `settings` table, beside the platform settings but outside their snapshot. The running
 * control plane is the only writer of the status row (`safe_shutdown`). The deploy's CLI (src/safe-shutdown.ts) runs in
 * another process and writes requests into their own row (`safe_shutdown:request`), which the control plane reads every
 * second, so one process never overwrites what the other wrote. The admin API runs in the control plane itself and
 * starts or lifts the pause directly.
 */
export const maintenancePaused = 'maintenance_paused';
export const statusKey = 'safe_shutdown', requestKey = 'safe_shutdown:request';
/** The default limit: the default foreground command ceiling (10 min, src/agent/command.ts) plus the model request around it. */
export const defaultWaitMs = 15 * 60_000;
/** A process still alive this long after its pause ended (an aborted deploy) lifts the pause itself. */
export const releaseAfterMs = 60 * 60_000;

/** Work that has not paused yet, or that paused: a task, a conversation turn, a dispatch decision. */
export interface WorkItem { kind: string; id: string; label?: string; detail?: string }
export type PauseState = 'pausing' | 'paused' | 'timed_out' | 'cancelled' | 'ended';
export interface PauseStatus {
  id: string; state: PauseState; by: string; requested_at: number; deadline: number; finished_at: number | null;
  paused: WorkItem[]; working: WorkItem[]; pid: number; updated_at: number; reason?: string;
  /** The request that lifted this pause, so the CLI that asked knows it was its own. */
  cancel_request?: string;
}
export interface PauseRequest { id: string; action: 'pause' | 'cancel'; wait_ms?: number; by: string; at: number }

/** What a resumed agent reads instead of its full input; its reopened session holds everything else. */
export const maintenanceResumeMessage = 'The platform was updated while you worked. Your session was saved at a safe point and restored: the conversation and every completed tool result are intact, and calls that were still waiting for the platform have been answered above. Background processes you started were stopped and /tmp was cleared by the restart; start them again if you still need them. Continue from where you stopped and do not repeat completed steps.';
/** The stop of a run that reached its boundary while paused; the engine keeps its phase, workspace and attempt. */
export const pausedError = (detail = 'Paused for maintenance at a safe point; continues after the update.') =>
  new TaskError(maintenancePaused, 'queued', detail);
export const isPaused = (error: unknown) => error instanceof TaskError && error.code === maintenancePaused;

/** A pause row; null when there is none. Always on the pool: a caller's transaction never holds or hides it. */
export async function readPauseRow<T>(sql: Sql, key: typeof statusKey | typeof requestKey): Promise<T | null> {
  const [row] = await sql<{ value: T }[]>`SELECT value FROM settings WHERE key = ${key}`;
  return row?.value ?? null;
}
export async function writePauseRow(sql: Sql, key: typeof statusKey | typeof requestKey, value: PauseStatus | PauseRequest): Promise<void> {
  await sql`INSERT INTO settings (key, value, updated_by) VALUES (${key}, ${sql.json(value as never)}, 'safe-shutdown')
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`;
  if (key === requestKey) {
    await sql`SELECT pg_notify('safe_shutdown', ${value.id})`;
  }
}
export const readPauseStatus = (store: Store) => readPauseRow<PauseStatus>(store.pg.pool, statusKey);
export const readPauseRequest = (store: Store) => readPauseRow<PauseRequest>(store.pg.pool, requestKey);
/** Asks the running control plane to pause (or to lift its pause), as the CLI does. */
export async function requestPause(store: Store, request: Omit<PauseRequest, 'id' | 'at'>): Promise<PauseRequest> {
  const value = { id: randomId(), at: Date.now(), ...request };
  await writePauseRow(store.pg.pool, requestKey, value);
  return value;
}

export class SafeShutdown {
  private db: Database | null = null;
  private status: PauseStatus | null = null;
  private handled: string | null = null;
  private startedAt = Date.now();
  private timer: ReturnType<typeof setInterval> | undefined;
  private activeTimer: ReturnType<typeof setInterval> | undefined;
  private unlisten: (() => Promise<void>) | undefined;
  private written = '';
  // Status writes run one after the other, in the order the state changed; `ready` is the start-up's reads.
  private writes: Promise<void> = Promise.resolve();
  private ready: Promise<void> = Promise.resolve();
  private polling = false;
  private readFailing = false;
  private readonly providers = new Map<string, () => WorkItem[]>();
  private readonly cuts = new Set<() => void>();
  private readonly pauseListeners = new Set<() => void>();
  private readonly listeners = new Set<() => void>();
  private readonly waiters = new Set<(state: PauseState) => void>();
  private cutAt = 0;
  constructor(private readonly options: { releaseAfterMs?: number; graceMs?: number; log?: (line: string) => void } = {}) {}

  /** Admission is closed and runs pause at their next boundary; true from the request until the pause is lifted. */
  get pausing() { return !!this.status && ['pausing', 'paused', 'timed_out'].includes(this.status.state); }
  get current(): PauseStatus | null { return this.status ? { ...this.status } : null; }

  /**
   * Watches the request row of this database. A new process never starts paused: a status left by the previous process
   * is closed and logged (before any status of this process is written), and a request written before this process
   * started is ignored. Resolves once those reads are done; it never rejects.
   */
  attach(store: Store, intervalMs = 5000): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.activeTimer) clearInterval(this.activeTimer);
    void this.unlisten?.().catch(() => {});
    this.unlisten = undefined;
    const db = this.db = store.pg;
    this.startedAt = Date.now();
    this.ready = this.writes = (async () => {
      const previous = await readPauseRow<PauseStatus>(db.pool, statusKey);
      if (previous && previous.state !== 'ended') {
        this.log(`previous pause ${previous.id} (${previous.state}, by ${previous.by}) ended by start-up: ${previous.paused?.length ?? 0} paused, ${previous.working?.length ?? 0} not paused`);
        await writePauseRow(db.pool, statusKey, { ...previous, state: 'ended', reason: 'process_restarted', updated_at: Date.now() });
      }
      const request = await readPauseRow<PauseRequest>(db.pool, requestKey);
      if (this.db === db) this.handled ??= request?.id ?? null;
    })().catch(error => this.log(`reading the previous pause failed: ${(error as Error)?.message}`));
    // CLI writes notify `safe_shutdown` for immediate pickup; periodic poll is a 5 s safety net.
    void store.notifications.listen('safe_shutdown', () => { if (this.db === db) void this.poll(); }, () => { if (this.db === db) void this.poll(); })
      .then(unlisten => {
        if (this.db !== db) void unlisten().catch(() => {});
        else this.unlisten = unlisten;
      })
      .catch(() => {});
    this.timer = setInterval(() => void this.poll(), intervalMs); this.timer.unref?.();
    return this.ready;
  }
  /** Stops watching; resolves when the status writes already asked for are done. */
  close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.activeTimer) clearInterval(this.activeTimer);
    this.activeTimer = undefined;
    const unlisten = this.unlisten;
    this.unlisten = undefined;
    if (unlisten) void unlisten().catch(() => {});
    return this.writes;
  }
  /** Resolves when the status writes asked for so far are done (they never reject). */
  saved(): Promise<void> { return this.writes; }

  /** Sources of active work; a pause ends when every source is empty. Returns the unregistration. */
  provide(name: string, work: () => WorkItem[]) { this.providers.set(name, work); return () => { if (this.providers.get(name) === work) this.providers.delete(name); }; }
  /**
   * At the limit a run that only waits for a model response may still pause: the request has no side effects. `cut` stops
   * that response from reaching the agent and pauses the run, or does nothing when the run is inside a tool call.
   */
  onLimit(cut: () => void) { this.cuts.add(cut); if (this.cutAt) queueMicrotask(cut); return () => { this.cuts.delete(cut); }; }
  /** Called as soon as a safe-shutdown pause begins, so long-lived real-time streams can close gracefully. */
  onPause(listener: () => void) { this.pauseListeners.add(listener); if (this.pausing) queueMicrotask(listener); return () => { this.pauseListeners.delete(listener); }; }
  /** Called when admission opens again (a lifted pause), so the engine and the channels pick queued work up at once. */
  onResume(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  /** A run that paused at its boundary, for the report. */
  noted(item: WorkItem) {
    if (!this.status || !this.pausing) return;
    if (!this.status.paused.some(p => p.kind === item.kind && p.id === item.id)) this.status.paused.push(item);
    this.save();
  }

  /** Starts a pause in this process (the request row, the admin API, SIGTERM). A pause already on keeps its own limit. */
  begin(input: { waitMs?: number; by: string; id?: string }) {
    if (this.pausing) return this.current!;
    const now = Date.now(), waitMs = Math.max(1000, Math.min(input.waitMs ?? defaultWaitMs, 6 * 60 * 60_000));
    this.cutAt = 0;
    this.status = { id: input.id ?? randomId(), state: 'pausing', by: input.by, requested_at: now, deadline: now + waitMs, finished_at: null, paused: [], working: [], pid: process.pid, updated_at: now };
    this.log(`pausing for maintenance (by ${input.by}, limit ${Math.round(waitMs / 1000)} s)`);
    for (const listener of this.pauseListeners) try { listener(); } catch {}
    if (!this.activeTimer) {
      this.activeTimer = setInterval(() => {
        if (!this.pausing) { clearInterval(this.activeTimer); this.activeTimer = undefined; return; }
        this.tick();
      }, 1000);
      this.activeTimer.unref?.();
    }
    this.tick();
    return this.current!;
  }
  /** Lifts the pause in this process: queued and paused work is claimed again and continues. */
  cancel(by: string, reason = 'cancelled', request?: string) {
    if (!this.status || !this.pausing) return this.current;
    this.status = { ...this.status, state: 'cancelled', reason: `${reason} by ${by}`, finished_at: this.status.finished_at ?? Date.now(), ...(request ? { cancel_request: request } : {}) };
    this.cutAt = 0;
    if (this.activeTimer) { clearInterval(this.activeTimer); this.activeTimer = undefined; }
    this.log(`pause ${this.status.id} lifted (${reason} by ${by})`);
    this.save(true); this.settle('cancelled');
    for (const listener of this.listeners) try { listener(); } catch {}
    return this.current;
  }
  /** Resolves when the current pause has paused everything, passed its limit or was lifted. */
  settled(): Promise<PauseState> {
    const state = this.status?.state;
    if (!state || state !== 'pausing') return Promise.resolve(state ?? 'ended');
    return new Promise(resolve => this.waiters.add(resolve));
  }

  /** One timer round: read a new request, then tick. Rounds never overlap; a failed read is logged once until one works. */
  async poll(now?: number): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await this.ready;
      await this.intake();
      if (this.readFailing) { this.readFailing = false; this.log('reading pause requests works again'); }
    } catch (error) {
      if (!this.readFailing) this.log(`reading pause requests failed: ${(error as Error)?.message}`);
      this.readFailing = true;
    } finally { this.polling = false; }
    this.tick(now);
  }

  /** Checks the work left, the limit and the release of a forgotten pause; the status is written in the background. */
  tick(now = Date.now()) {
    const status = this.status;
    if (!status || !this.pausing) return;
    // A source that cannot say what it runs counts as still working: a broken report never reads as "everything paused".
    const working = [...this.providers.entries()].flatMap(([name, work]) => {
      try { return work(); }
      catch (error) { this.log(`work source ${name} failed: ${(error as Error)?.message}`); return [{ kind: 'source_error', id: name, detail: String((error as Error)?.message ?? error).slice(0, 200) }]; }
    });
    status.working = working;
    if (status.state === 'pausing') {
      if (!working.length) {
        status.state = 'paused'; status.finished_at = now;
        this.log(`paused: ${status.paused.length} run(s) saved, nothing left running`);
        this.save(true); this.settle('paused'); return;
      }
      if (now >= status.deadline && !this.cutAt) {
        this.cutAt = now;
        for (const cut of this.cuts) try { cut(); } catch {}
      }
      // The runs the cut reached need a moment to stop their processes; what is still working then did not pause.
      if (this.cutAt && now - this.cutAt >= (this.options.graceMs ?? 10_000)) {
        status.state = 'timed_out'; status.finished_at = now;
        this.log(`limit passed: ${status.paused.length} paused, ${working.length} not paused: ${working.map(w => `${w.kind} ${w.id}${w.detail ? ' (' + w.detail + ')' : ''}`).join('; ')}`);
        this.save(true); this.settle('timed_out'); return;
      }
    } else if (status.finished_at && now - status.finished_at >= (this.options.releaseAfterMs ?? releaseAfterMs)) {
      // The deploy that asked for this pause never replaced the process: work continues here instead of waiting forever.
      this.cancel('safe-shutdown', 'not_replaced');
      return;
    }
    this.save();
  }

  private async intake() {
    const db = this.db;
    if (!db) return;
    const request = await readPauseRow<PauseRequest>(db.pool, requestKey);
    // A reset while reading (tests) leaves the request to the next attach.
    if (db !== this.db || !request || request.id === this.handled) return;
    this.handled = request.id;
    if (request.at < this.startedAt) return;
    if (request.action === 'cancel') this.cancel(request.by, 'cancelled', request.id);
    else this.begin({ waitMs: request.wait_ms, by: request.by, id: request.id });
  }
  private settle(state: PauseState) { for (const waiter of this.waiters) waiter(state); this.waiters.clear(); }
  private save(force = false) {
    const db = this.db;
    if (!db || !this.status) return;
    const value = JSON.stringify({ ...this.status, updated_at: 0 });
    // Progress is written when it changes, and at least every few seconds so a reader sees the process is alive.
    if (!force && value === this.written && Date.now() - this.status.updated_at < 5000) return;
    this.written = value; this.status.updated_at = Date.now();
    const row = structuredClone(this.status);
    this.writes = this.writes.then(() => writePauseRow(db.pool, statusKey, row))
      .catch(error => this.log(`status write failed: ${(error as Error)?.message}`));
  }
  private log(line: string) { (this.options.log ?? (text => console.log('[safe-shutdown] ' + text)))(line); }
  /** Tests start from a clean state; production has one process-wide instance. */
  reset() { void this.close(); this.db = null; this.status = null; this.handled = null; this.written = ''; this.cutAt = 0; this.readFailing = false; this.providers.clear(); this.cuts.clear(); this.pauseListeners.clear(); this.listeners.clear(); this.settle('ended'); }
}

/** The control plane's one safe shutdown: the engine, the gateway hold and the channels read the same pause. */
export const safeShutdown = new SafeShutdown();
