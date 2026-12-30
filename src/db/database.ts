import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';

// PostgreSQL access for the control plane and the manager. Every query goes through `db.sql`, which is the connection of
// the transaction the caller runs in, or the pool outside one. The transaction travels in an AsyncLocalStorage, so a
// repository function joins its caller's transaction without taking a connection argument.

/** int8 values (counts, byte sizes, identity columns) as numbers; one beyond 2^53 is an error rather than a rounded value. */
function parseInt8(raw: string): number {
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new RangeError(`int8 value ${raw} does not fit a JavaScript number`);
  return value;
}
const types = { int8: { from: [20], parse: parseInt8 } } satisfies Record<string, postgres.PostgresType>;

function createPool(url: string, options: postgres.Options<typeof types>) {
  return postgres(url, { fetch_types: false, ...options, types });
}
export type Sql = ReturnType<typeof createPool>;
type Types = Sql extends postgres.Sql<infer T> ? T : never;
export type TransactionSql = postgres.TransactionSql<Types>;
/** The pool or an open transaction: both run tagged templates, `await sql\`SELECT …\``. */
export type Queryable = Sql | TransactionSql;
export type Isolation = 'read committed' | 'repeatable read' | 'serializable';

/** Default control-plane PostgreSQL pool size when `*_DATABASE_POOL_MAX` is unset. */
export const DEFAULT_DATABASE_POOL_MAX = 32;

/**
 * Default per-connection query pipeline cap for `postgres.js` pools (`max_pipeline`).
 * Keeping this at 1 eliminates head-of-line blocking where a single slow analytical query on one physical
 * connection traps dozens of subsequent lightweight pool queries behind it while other pool connections are free.
 */
export const DEFAULT_DATABASE_MAX_PIPELINE = 1;

export interface DatabaseConfig {
  url: string;
  /** Read on every new connection, so a rotated password file needs no restart. */
  passwordFile?: string;
  applicationName: string;
  /** Pool size. */
  max?: number;
  /** Max queries pipelined per pooled connection; defaults to `DEFAULT_DATABASE_MAX_PIPELINE` (1). */
  maxPipeline?: number;
  /** Server-side limit for one statement; 0 for none. */
  statementTimeoutMs?: number;
  /**
   * The server ends a session whose transaction sits idle this long. A transaction waiting on anything but the database
   * (a GitHub call, a file) holds its row locks the whole time; this turns such a bug into an error instead of a stall.
   */
  idleInTransactionTimeoutMs?: number;
  log?: (line: string) => void;
  /** Sees the text and parameters of every statement sent (tests explain the plans of the statements a function runs). */
  onStatement?: (statement: string, parameters: readonly unknown[]) => void;
}

/** Reads the connection settings of the control plane (`BOT_DATABASE_*`) or of the manager (`MANAGER_DATABASE_*`). */
export function databaseConfigFromEnv(prefix: 'BOT' | 'MANAGER', env: NodeJS.ProcessEnv = process.env, applicationName = prefix === 'BOT' ? 'bot-control' : 'bot-manager'): DatabaseConfig {
  const value = (name: string) => env[`${prefix}_DATABASE_${name}`]?.trim() || undefined;
  const url = value('URL');
  if (!url) throw new Error(`${prefix}_DATABASE_URL is not set`);
  const number = (name: string) => {
    const raw = value(name);
    if (raw === undefined) return undefined;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${prefix}_DATABASE_${name} must be a non-negative integer`);
    if (name === 'POOL_MAX' && parsed < 2) throw new Error(`${prefix}_DATABASE_POOL_MAX must be at least 2`);
    if (name === 'MAX_PIPELINE' && parsed < 1) throw new Error(`${prefix}_DATABASE_MAX_PIPELINE must be at least 1`);
    return parsed;
  };
  const maxPipeline = number('MAX_PIPELINE');
  return {
    url,
    passwordFile: value('PASSWORD_FILE'),
    applicationName,
    max: number('POOL_MAX'),
    ...(maxPipeline !== undefined ? { maxPipeline } : {}),
    statementTimeoutMs: number('STATEMENT_TIMEOUT_MS'),
    idleInTransactionTimeoutMs: number('IDLE_IN_TRANSACTION_TIMEOUT_MS'),
  };
}

export interface TransactionOptions {
  isolation?: Isolation;
  readOnly?: boolean;
  /**
   * Extra attempts after a serialization failure (40001) or a deadlock (40P01). The callback runs again from the start,
   * so it may only change the database; anything else belongs in `afterCommit`. Defaults to 5 for serializable
   * transactions and 2 otherwise.
   */
  retries?: number;
}

/** An afterCommit hook; a gathering one (`afterCommitGather`) carries the batch later calls add to. */
type Hook = (() => unknown) & { gather?: { key: object; batch: unknown } };
/** An item `beforeCommit` queued for `write`, which receives every item queued with it at once. */
interface Pending { write: (items: unknown[]) => Promise<unknown>; item: unknown }
interface TransactionState {
  isolation: Isolation;
  saving?: boolean;
  sql: TransactionSql;
  /** Hooks of the transaction and of each open savepoint, innermost last. */
  hooks: Hook[][];
  /** Items `beforeCommit` queued, by the same levels as `hooks`. */
  pending: Pending[][];
  readOnly: boolean;
}

/** SQLSTATEs after which rerunning the whole transaction is the documented remedy. */
const retryableCodes = new Set(['40001', '40P01']);
export function isRetryable(error: unknown): boolean {
  return error instanceof postgres.PostgresError && retryableCodes.has(error.code);
}

export class Database {
  readonly pool: Sql;
  /** A dedicated non-recycling connection. Losing the backend also loses any session locks. */
  readonly ownerSession: (lost: () => void) => Sql;
  /** Autocommit writes a transaction may wait for, such as indexing a file before saving its ref. */
  readonly independentSql: Sql;
  private readonly context = new AsyncLocalStorage<TransactionState>();
  private readonly log: (line: string) => void;
  private readonly beginHooks: ((sql: TransactionSql) => Promise<void>)[] = [];
  private closed = false;

  constructor(config: DatabaseConfig) {
    this.log = config.log ?? (line => console.error(line));
    const { passwordFile } = config;
    const maxPipeline = config.maxPipeline ?? DEFAULT_DATABASE_MAX_PIPELINE;
    if (!Number.isInteger(maxPipeline) || maxPipeline < 1) {
      throw new Error(`database maxPipeline must be a positive integer, got ${maxPipeline}`);
    }
    const options = {
      idle_timeout: 60,
      connect_timeout: 15,
      max_pipeline: maxPipeline,
      ...(passwordFile ? { password: () => readFileSync(passwordFile, 'utf8').trim() } : {}),
      onnotice: (notice: postgres.Notice) => this.log(`[db] ${notice.severity}: ${notice.message}`),
      ...(config.onStatement ? { debug: (_connection: number, statement: string, parameters: unknown[]) => config.onStatement!(statement, parameters) } : {}),
      connection: {
        application_name: config.applicationName,
        statement_timeout: config.statementTimeoutMs ?? 120_000,
        idle_in_transaction_session_timeout: config.idleInTransactionTimeoutMs ?? 60_000,
        TimeZone: 'UTC',
      },
    } satisfies postgres.Options<typeof types>;
    this.ownerSession = lost => createPool(config.url, {
      ...options, max: 1, max_lifetime: false, idle_timeout: 0, onclose: lost,
    });
    this.pool = createPool(config.url, { ...options, max: config.max ?? DEFAULT_DATABASE_POOL_MAX });
    // These writes must finish even when all the main pool's connections are waiting in transactions.
    this.independentSql = createPool(config.url, { ...options, max: 1 });
  }

  /** The connection of the caller's transaction, or the pool. */
  get sql(): Queryable {
    const state = this.context.getStore();
    if (state?.saving) throw new Error('await the nested transaction before using its parent connection');
    return state?.sql ?? this.pool;
  }
  get inTransaction(): boolean { return this.context.getStore() !== undefined; }

  /**
   * Runs `fn` in a transaction. Called inside another one it becomes a savepoint of that transaction, so a function
   * that needs atomicity can always ask for it, whether or not its caller already has a transaction. Options only
   * apply to the outermost transaction.
   */
  async transaction<T>(fn: (sql: TransactionSql) => Promise<T>, options: TransactionOptions = {}): Promise<T> {
    const outer = this.context.getStore();
    if (outer) {
      if (options.isolation === 'serializable' && outer.isolation !== 'serializable')
        throw new Error('serializable transaction requires a serializable outer transaction');
      return this.savepoint(outer, fn);
    }
    const isolation = options.isolation ?? 'read committed';
    const retries = options.retries ?? (isolation === 'serializable' ? 5 : 2);
    const mode = `isolation level ${isolation}${options.readOnly ? ' read only' : ''}`;
    for (let attempt = 0; ; attempt++) {
      let hooks: Hook[] = [];
      try {
        const result = await this.pool.begin(mode, tx => {
          const state: TransactionState = { sql: tx, isolation, hooks: [[]], pending: [[]], readOnly: !!options.readOnly };
          return this.context.run(state, async () => {
            if (!options.readOnly) for (const hook of this.beginHooks) await hook(tx);
            const value = await fn(tx);
            await this.writePending(state);
            hooks = state.hooks[0]!;
            return value;
          });
        });
        await this.runHooks(hooks);
        return result as T;
      } catch (error) {
        if (!isRetryable(error) || attempt >= retries) throw error;
        // Jittered backoff so that the transactions that collided do not collide again in step.
        await new Promise(resolve => setTimeout(resolve, Math.random() * 20 * 2 ** attempt));
      }
    }
  }

  /**
   * Runs `hook` first in every outermost transaction that may write (each attempt of it), e.g. a check that must hold
   * for the transaction's writes and locks what it read. An error it throws rolls the transaction back.
   */
  onBegin(hook: (sql: TransactionSql) => Promise<void>): void { this.beginHooks.push(hook); }

  /** A serializable transaction for invariants that span several rows; conflicts are retried. */
  serializable<T>(fn: (sql: TransactionSql) => Promise<T>, retries?: number): Promise<T> {
    return this.transaction(fn, { isolation: 'serializable', retries });
  }

  /** Inside a transaction that may write: what `beforeCommit` queues commits or rolls back with it. */
  get canQueue(): boolean { const state = this.context.getStore(); return !!state && !state.readOnly; }

  /**
   * Queues `item` for `write`, which the outermost transaction calls once its callback returned and before it commits,
   * with every item queued for the same `write` in the order they were queued: a record of the transaction's changes
   * (the audit) commits or rolls back with them, in one statement. A savepoint that rolls back drops what it queued.
   * Only inside a transaction that may write (`canQueue`).
   */
  beforeCommit<I>(write: (items: I[]) => Promise<unknown>, item: I): void {
    const state = this.context.getStore();
    if (!state || state.readOnly) throw new Error('beforeCommit outside a transaction that may write');
    state.pending.at(-1)!.push({ write: write as Pending['write'], item });
  }

  /** Runs `fn` on the pool even inside a transaction, e.g. for a record that must survive the transaction's rollback. */
  outside<T>(fn: () => T): T { return this.context.exit(fn); }

  /**
   * Runs a side effect (removing files, waking a worker) once the outermost transaction commits, or now outside one.
   * A hook that fails is logged and does not undo the commit.
   */
  async afterCommit(fn: () => unknown): Promise<void> {
    const state = this.context.getStore();
    if (state) { state.hooks.at(-1)!.push(fn); return; }
    await this.runHooks([fn]);
  }

  /**
   * `afterCommit` for work gathered over a transaction, such as refreshing the in-memory views of every row it wrote: the first call
   * registers one hook, and later calls with the same `key` add to its batch while that hook is still due, so the whole
   * commit's work runs at once, in the first call's place. A savepoint that rolls back drops a hook it registered; what
   * it added to an outer hook's batch stays, so the work must be harmless for rows that did not change after all.
   * Outside a transaction the batch runs at once, and its failure is the caller's.
   */
  async afterCommitGather<B>(key: object, create: () => B, add: (batch: B) => void, run: (batch: B) => unknown): Promise<void> {
    const state = this.context.getStore();
    const due = state?.hooks.flat().find(hook => hook.gather?.key === key);
    if (due) { add(due.gather!.batch as B); return; }
    const batch = create(); add(batch);
    if (!state) { await run(batch); return; }
    const hook: Hook = () => run(batch);
    hook.gather = { key, batch };
    state.hooks.at(-1)!.push(hook);
  }

  async close(timeoutSeconds = 10): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.all([this.pool.end({ timeout: timeoutSeconds }), this.independentSql.end({ timeout: timeoutSeconds })]);
  }

  private async savepoint<T>(outer: TransactionState, fn: (sql: TransactionSql) => Promise<T>): Promise<T> {
    // PostgreSQL rolls back all younger savepoints too. Reject a sibling before it can promise a false success.
    if (outer.saving) throw new Error('overlapping sibling savepoints: await the previous nested transaction first');
    outer.saving = true;
    const hooks: Hook[] = [], pending: Pending[] = [];
    try {
      // An asynchronous sibling using the parent context must not put its hooks in this savepoint.
      const result = await outer.sql.savepoint(sp => this.context.run({
        ...outer, sql: sp, saving: false, hooks: [...outer.hooks, hooks], pending: [...outer.pending, pending],
      }, () => fn(sp)));
      outer.hooks.at(-1)!.push(...hooks);
      outer.pending.at(-1)!.push(...pending);
      return result as T;
    } finally { outer.saving = false; }
  }

  /** Writes what `beforeCommit` queued, one call per `write`; a write that queues more is followed by another round. */
  private async writePending(state: TransactionState): Promise<void> {
    while (state.pending[0]!.length) {
      const queued = state.pending[0]!;
      state.pending[0] = [];
      const batches = new Map<Pending['write'], unknown[]>();
      for (const { write, item } of queued) {
        let items = batches.get(write);
        if (!items) batches.set(write, items = []);
        items.push(item);
      }
      for (const [write, items] of batches) await write(items);
    }
  }

  private async runHooks(hooks: (() => unknown)[]): Promise<void> {
    for (const hook of hooks) {
      try { await hook(); }
      catch (error) { this.log(`[db] afterCommit hook failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`); }
    }
  }
}
