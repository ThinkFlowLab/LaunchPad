import type { Database } from './database.js';

// LISTEN/NOTIFY for background consumers (webhook inbox, schedules, channel outbox): a writer notifies in the same
// transaction that queues the work, PostgreSQL delivers the notification only if that transaction commits, and the
// consumer wakes at once instead of waiting for its next poll. Notifications are lost while the listening connection is
// down, so every consumer still polls at a slow interval and checks again whenever the connection is (re)established.

export type Listener = (payload: string) => void;

export class Notifications {
  private readonly listeners = new Map<string, Set<{ onNotify: Listener; onListen?: () => void }>>();
  private readonly ready = new Map<string, Promise<{ unlisten(): Promise<void> }>>();
  /** Channels whose connection currently listens, i.e. whose onlisten call already went out. */
  private readonly listening = new Set<string>();

  constructor(private readonly db: Database) {}

  private outside<T>(fn: () => T): T {
    return typeof this.db.outside === 'function' ? this.db.outside(fn) : fn();
  }

  /**
   * Calls `onNotify` for each notification on `channel`, and `onListen` each time the listening connection is
   * (re)established, which is when the consumer must look for work it may have missed. Resolves once listening.
   */
  async listen(channel: string, onNotify: Listener, onListen?: () => void): Promise<() => Promise<void>> {
    let entries = this.listeners.get(channel);
    if (!entries) this.listeners.set(channel, entries = new Set());
    const entry = { onNotify, onListen };
    entries.add(entry);
    const group = entries;
    let ready = this.ready.get(channel);
    if (!ready) {
      ready = this.outside(() => Promise.resolve().then(() => this.db.pool.listen(channel,
        payload => {
          if (this.listeners.get(channel) !== group) return;
          this.outside(() => {
            for (const listener of group) safely(() => listener.onNotify(payload));
          });
        },
        () => {
          if (this.listeners.get(channel) !== group) return;
          this.listening.add(channel);
          this.outside(() => {
            for (const listener of this.listeners.get(channel) ?? []) if (listener.onListen) safely(listener.onListen);
          });
        })));
      this.ready.set(channel, ready);
    } else if (onListen && this.listening.has(channel)) {
      // The connection already listens, so this consumer missed the onlisten call: give it its own.
      this.outside(() => safely(onListen));
    }
    try { await ready; }
    catch (error) {
      entries.delete(entry);
      if (this.listeners.get(channel) === entries) {
        this.listeners.delete(channel);
        this.ready.delete(channel);
        this.listening.delete(channel);
      }
      throw error;
    }
    return async () => {
      entries.delete(entry);
      if (entries.size || this.listeners.get(channel) !== entries) return;
      this.listeners.delete(channel);
      this.ready.delete(channel);
      this.listening.delete(channel);
      await (await ready).unlisten();
    };
  }

  /** Release listeners owned by the store, including consumers with the same lifetime as the store. */
  async close(): Promise<void> {
    const subscriptions = [...this.ready.values()];
    this.listeners.clear();
    this.ready.clear();
    this.listening.clear();
    await Promise.all(subscriptions.map(async subscription => {
      try { await (await subscription).unlisten(); }
      catch (error) { console.error('[db] unlisten failed:', error); }
    }));
  }

  /** Sends a notification with the caller's transaction, so it is delivered only if that transaction commits. */
  async notify(channel: string, payload = ''): Promise<void> {
    await this.db.sql`SELECT pg_notify(${channel}, ${payload})`;
  }
}

function safely(fn: () => void): void {
  try { fn(); } catch (error) { console.error('[db] notification listener failed:', error); }
}
