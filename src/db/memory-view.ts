import type { Database, Queryable } from './database.js';
import type { Notifications } from './notify.js';

// An in-memory view of small PostgreSQL tables that synchronous hot paths read (design/postgresql W11e3): the node hub's
// connection checks and routing, the SSH grants' per-request checks, a service role's permissions. It replaces the
// SQLite copy those paths read before, with the same visibility for the writing process and better for the others:
//
// - loaded whole at start (`follow`), and again whenever the listening connection is (re)established;
// - a writer names the rows it wrote (`changed`) and they are read back once its transaction commits, before that
//   transaction resolves, so the process reads its own writes;
// - other processes hear of a write through a notification (a trigger, in the writer's transaction) and read back the
//   rows it names, or the whole view.
//
// One read runs at a time; rows asked for meanwhile are read by the next one, so a read asked for after a commit always
// ends with that commit included, and an older read never overwrites a newer one.

/** The rows of one part to read: some keys, or all of them. */
export type Wanted = Set<string> | 'all';

export abstract class MemoryView<Part extends string> {
  private pending = new Map<Part, Wanted>();
  private running: Promise<void> | undefined;
  private unlisten: (() => Promise<void>) | undefined;
  private loaded = false;
  private stale = false;
  private stopped = false;
  private retry?: NodeJS.Timeout;
  private delay = 100;

  constructor(protected readonly db: Database, private readonly channel: string, private readonly parts: readonly Part[], private readonly name: string) {}

  /** Reads the rows of `wanted` of `part`; returns what puts them into the view (all of a round applies at once). */
  protected abstract read(sql: Queryable, part: Part, wanted: Wanted): Promise<() => void>;
  /** The part and key a notification names, or null for the whole view. */
  protected abstract parse(payload: string): [Part, string] | null;
  /** Called after a reload a notification asked for (another process wrote). */
  protected notified(): void {}

  /** Loads the view and follows the writes of every process; resolves once loaded. */
  async follow(notifications: Notifications): Promise<void> {
    this.stopped = false;
    if (!this.unlisten) {
      let initialized = false;
      this.unlisten = await notifications.listen(this.channel, payload => {
        const named = this.parse(payload);
        void (named ? this.refresh(named[0], [named[1]]) : this.refreshAll()).then(() => this.notified(), this.report);
      }, () => {
        if (!initialized) return;
        void this.refreshAll().then(() => this.notified(), this.report);
      });
      initialized = true;
    }
    try { await this.refreshAll(); }
    catch (error) { await this.stop(); throw error; }
  }
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.retry);
    this.retry = undefined;
    const unlisten = this.unlisten; this.unlisten = undefined;
    await unlisten?.();
  }

  /** Reads back the rows `keys` of `part` once the caller's transaction commits (at once outside one). */
  async changed(part: Part, keys: readonly string[]): Promise<void> {
    if (!keys.length) return;
    await this.db.afterCommitGather(this, () => new Map<Part, Set<string>>(), batch => {
      let set = batch.get(part);
      if (!set) batch.set(part, set = new Set());
      for (const key of keys) set.add(key);
    }, batch => { for (const [entry, set] of batch) this.want(entry, set); return this.drain(); });
  }
  /** Reads back the whole of `part` once the caller's transaction commits (at once outside one). */
  async changedAll(part: Part): Promise<void> {
    await this.db.afterCommit(() => { this.want(part, 'all'); return this.drain(); });
  }
  refresh(part: Part, keys: readonly string[]): Promise<void> { this.want(part, new Set(keys)); return this.drain(); }
  refreshAll(): Promise<void> { for (const part of this.parts) this.want(part, 'all'); return this.drain(); }

  /** Routing and grant decisions require a complete, current view. */
  protected ready(): void {
    if (this.stale) throw new Error(`the ${this.name} view is stale after a failed refresh`);
    if (!this.loaded) throw new Error(`the ${this.name} view was read before it was loaded`);
  }

  private scheduleRetry(): void {
    if (this.retry || this.stopped) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.drain().catch(this.report);
    }, this.delay);
    this.retry.unref();
    this.delay = Math.min(this.delay * 2, 30_000);
  }

  private want(part: Part, wanted: Wanted): void {
    const current = this.pending.get(part);
    if (current === 'all' || wanted === 'all') { this.pending.set(part, 'all'); return; }
    if (!current) { this.pending.set(part, new Set(wanted)); return; }
    for (const key of wanted) current.add(key);
  }
  private drain(): Promise<void> {
    if (this.running) return this.running;
    // Assigned before the loop below first looks at it (it starts after `await null`).
    let run!: Promise<void>;
    run = (async () => {
      // `running` is set before the loop looks at `pending`, and cleared in the same step that finds it empty: a request
      // either joins this loop or starts the next one.
      await null;
      try {
        while (this.pending.size) {
          const round = [...this.pending]; this.pending.clear();
          let applies: (() => void)[];
          try {
            // The parts of one round come from one snapshot, outside any caller's transaction.
            applies = await this.db.outside(() => this.db.transaction(
              sql => Promise.all(round.map(([part, wanted]) => this.read(sql, part, wanted))),
              { isolation: 'repeatable read', readOnly: true },
            ));
          } catch (error) {
            // Lost notifications must not leave permissions or routing stale until the next write.
            this.stale = true;
            this.scheduleRetry();
            for (const [part, wanted] of round) this.want(part, wanted);
            throw error;
          }
          for (const apply of applies) apply();
          const recovered = this.stale;
          this.stale = false;
          clearTimeout(this.retry);
          this.retry = undefined;
          this.delay = 100;
          if (round.length === this.parts.length && round.every(([, wanted]) => wanted === 'all')) this.loaded = true;
          if (recovered && this.loaded && !this.stopped) this.notified();
        }
      } finally { if (this.running === run) this.running = undefined; }
    })();
    this.running = run;
    return run;
  }
  private readonly report = (error: unknown) => console.error(`[${this.name}] view reload failed:`, error instanceof Error ? error.message : error);
}
