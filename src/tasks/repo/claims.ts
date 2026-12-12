import type { Database } from '../../db/database.js';
import type { Store } from '../../storage/database.js';
import { randomId } from '../../core/security.js';

// Who holds a task's claim (design/postgresql W2 §5.2). Each control plane process is an engine instance with an id;
// it holds a session advisory lock on that id on a connection of its own for as long as it lives, and every claim it
// takes names it as `owner`. A claim whose owner's lock nobody holds belongs to a process that is gone: its task goes
// back to the queue. Claims of an instance that is alive are never touched, so a second process starting up does not
// revoke the work of the first.

const lockKey = (id: string) => 'engine:' + id;

export class EngineInstance {
  readonly id = randomId();
  private session: Awaited<ReturnType<Database['pool']['reserve']>> | undefined;
  private starting: Promise<void> | undefined;

  /** Takes the instance's lock; claims taken before it is held would look orphaned to other instances. */
  start(db: Database): Promise<void> {
    return this.starting ??= (async () => {
      const session = await db.pool.reserve();
      await session`SELECT pg_advisory_lock(hashtextextended(${lockKey(this.id)}, 0))`;
      this.session = session;
    })();
  }

  /** Lets the lock go: what this instance still claims is orphaned from now on. */
  async stop(): Promise<void> {
    await this.starting?.catch(() => {});
    const session = this.session;
    this.session = undefined; this.starting = undefined;
    if (!session) return;
    try { await session`SELECT pg_advisory_unlock_all()`; } catch { /* the connection is gone, and its lock with it */ }
    session.release();
  }
}

const instances = new WeakMap<Store, EngineInstance>();
/** The engine instance of the process that opened `store`. */
export function engineInstance(store: Store): EngineInstance {
  let instance = instances.get(store);
  if (!instance) instances.set(store, instance = new EngineInstance());
  return instance;
}

/**
 * The claim owners among `owners` whose instance is gone: nobody holds their lock. Trying the lock takes it for a moment
 * on a connection of this check's own, which lets it go at once.
 */
export async function orphanedOwners(store: Store, owners: readonly string[]): Promise<string[]> {
  const self = engineInstance(store).id, others = [...new Set(owners)].filter(owner => owner !== self);
  if (!others.length) return [];
  const session = await store.pg.pool.reserve();
  try {
    const orphaned: string[] = [];
    for (const owner of others) {
      const [row] = await session`SELECT pg_try_advisory_lock(hashtextextended(${lockKey(owner)}, 0)) AS free`;
      if (row!.free) { orphaned.push(owner); await session`SELECT pg_advisory_unlock(hashtextextended(${lockKey(owner)}, 0))`; }
    }
    return orphaned;
  } finally { session.release(); }
}
