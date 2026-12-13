import type { Row, Store } from '../storage/database.js';
import { oldRow } from './repo/shape.js';

// The guard state of the tasks this process runs (design/postgresql W2 §4.3). A running task checks several times a
// second whether it may go on: its row (status, claim token, reason), its claim, and for each role run its lease and
// capability token. Reading them from PostgreSQL at each check cost about ten statements. Instead the process keeps them
// in memory for the tasks it holds (`hold`, `holdRun`), from one read:
//
// - triggers on tasks, task_claims, role_run_leases and role_run_tokens notify channel `task` with the task id in the
//   transaction that writes them (db/migrations/control/0008), so each process hears of a change once it commits; a
//   notification, or this process's own write (`guardChanged`, after its commit), makes the state stale and the next
//   check reads it again;
// - when the listening connection is (re)established every state is stale, since notifications were lost while it was
//   down; a state older than `maxAgeMs` is read again too, for a connection that is down without anyone knowing yet.
//
// What never changes while a task runs (its origin chain) is kept until the task is no longer held.

const channel = 'task';
const maxAgeMs = 30_000;

interface RunFacts { lease_scope: string | null; lease_epoch: number | null; holder: string | null; epoch: number | null; claim_token: string | null; revoked: boolean; expires_at: number | null }
interface HeldRun { holders: number; tokenId: string | null; facts?: RunFacts }
interface Entry {
  holders: number;
  /** Raised by every invalidation; the state is current while `loaded` equals it. */
  version: number;
  loaded: number;
  loadedAt: number;
  loading?: Promise<void>;
  row?: Row;
  claim: string | null;
  runs: Map<string, HeldRun>;
  chain?: Promise<Row[]>;
  project?: { repositoryId: string; version: number; readAt: number; facts: Promise<ProjectGuard> };
}
/** A task's row in the old shape and the token of its claim, as one read saw them. */
export interface TaskGuard { row: Row | undefined; claim: string | null }
export interface ProjectGuard { policy: Row | undefined; roleConfig: string | undefined }

export class GuardStates {
  private readonly entries = new Map<string, Entry>();
  private listening: Promise<unknown> | undefined;
  /** Whether the listening connection is up; until it is, nothing read is kept. */
  private live = false;
  private projectVersion = 0;

  constructor(private readonly store: Store) {}

  /** Keeps `taskId`'s guard state in memory until the returned function is called (once per call of `hold`). */
  hold(taskId: string): () => void {
    let entry = this.entries.get(taskId);
    if (!entry) this.entries.set(taskId, entry = { holders: 0, version: 0, loaded: -1, loadedAt: 0, claim: null, runs: new Map() });
    entry.holders++;
    this.listen();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--entry.holders === 0 && this.entries.get(taskId) === entry) this.entries.delete(taskId);
    };
  }

  /** Also keeps the lease and the token `tokenId` of `runId`, a role run of `taskId`. */
  holdRun(taskId: string, runId: string, tokenId: string | null): () => void {
    const release = this.hold(taskId), entry = this.entries.get(taskId)!;
    let run = entry.runs.get(runId);
    if (!run) entry.runs.set(runId, run = { holders: 0, tokenId });
    run.holders++; run.tokenId = tokenId;
    // The run's facts are read with the task's next read.
    this.invalidate([taskId]);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--run.holders === 0 && entry.runs.get(runId) === run) entry.runs.delete(runId);
      release();
    };
  }

  /** The task's row and claim: from memory while it is held and current, else read now. */
  async task(taskId: string): Promise<TaskGuard> {
    const entry = await this.current(taskId);
    if (entry) return { row: entry.row, claim: entry.claim };
    const [row] = await this.store.pg.sql`SELECT t.*, (SELECT token FROM task_claims c WHERE c.task_id = t.id) AS guard_claim FROM tasks t WHERE t.id = ${taskId}`;
    return taskGuard(row);
  }

  /**
   * Whether `runId` holds its lease under `epoch` (as `leaseCurrent` reads it) and its token stands, or undefined when the
   * run is not held here.
   */
  async run(taskId: string, runId: string, epoch: number, at = Date.now()): Promise<{ lease: boolean; token: boolean } | undefined> {
    const entry = await this.current(taskId), facts = entry?.runs.get(runId)?.facts;
    if (!entry || !facts) return undefined;
    const lease = facts.lease_epoch === epoch && !!facts.lease_scope && facts.holder === runId && facts.epoch === epoch
      && (facts.claim_token === null || entry.row?.claim_token === facts.claim_token);
    return { lease, token: !facts.revoked && facts.expires_at !== null && facts.expires_at > at };
  }

  /** The task's origin chain, read once while the task is held (task origins never change). */
  chain(taskId: string, read: () => Promise<Row[]>): Promise<Row[]> {
    const entry = this.entries.get(taskId);
    if (!entry || !this.live || this.store.pg.inTransaction) return read();
    // A failed read is not kept.
    return entry.chain ??= read().catch(error => { entry.chain = undefined; throw error; });
  }

  /** Idle guards reuse committed project facts. Transactional authorization reads its own snapshot. */
  async project(taskId: string, repositoryId: string): Promise<ProjectGuard> {
    const entry = this.entries.get(taskId);
    if (!entry || this.store.pg.inTransaction) return this.loadProject(repositoryId);
    for (;;) {
      const version = this.projectVersion, now = Date.now();
      let current = entry.project;
      if (!current || current.repositoryId !== repositoryId || current.version !== version || now - current.readAt > maxAgeMs) {
        const facts = this.loadProject(repositoryId).catch(error => {
          if (entry.project?.facts === facts) entry.project = undefined;
          throw error;
        });
        entry.project = current = { repositoryId, version, readAt: now, facts };
      }
      const facts = await current.facts;
      if (version === this.projectVersion) return facts;
    }
  }

  invalidateProjects(): void { this.projectVersion++; }
  /** Raised whenever a project's policy or role configuration may have changed (invalidateProjects). */
  get projectsVersion(): number { return this.projectVersion; }

  private async loadProject(repositoryId: string): Promise<ProjectGuard> {
    const [row] = await this.store.pg.sql`SELECT to_jsonb(p) AS policy,
      (SELECT config FROM role_config_heads WHERE repository_id=${repositoryId}) AS role_config
      FROM (VALUES (${repositoryId}::text)) AS r(id) LEFT JOIN policies p ON p.repository_id=r.id`;
    return { policy: row?.policy ? oldRow(row.policy as Record<string, unknown>) : undefined, roleConfig: row?.role_config ?? undefined };
  }

  /** Makes the state of `taskIds` stale: the next check reads it again. */
  invalidate(taskIds: Iterable<string>): void {
    for (const id of taskIds) { const entry = this.entries.get(id); if (entry) entry.version++; }
  }

  private invalidateAll(): void {
    for (const entry of this.entries.values()) entry.version++;
  }

  private listen(): void {
    this.listening ??= this.store.notifications.listen(channel, id => this.invalidate([id]), () => { this.invalidateAll(); this.live = true; })
      .catch(error => { this.listening = undefined; console.error('[tasks] guard state notifications unavailable:', error); });
  }

  /** The held entry of `taskId`, current; undefined when it is not held or nothing can be kept yet. */
  private async current(taskId: string): Promise<Entry | undefined> {
    if (this.store.pg.inTransaction) return undefined;
    const entry = this.entries.get(taskId);
    if (!entry) return undefined;
    await this.listening;
    if (!this.live) return undefined;
    while (entry.loaded !== entry.version || Date.now() - entry.loadedAt > maxAgeMs) {
      await (entry.loading ??= this.load(taskId, entry).finally(() => { entry.loading = undefined; }));
    }
    return entry;
  }

  private async load(taskId: string, entry: Entry): Promise<void> {
    const version = entry.version, started = Date.now(), runs = [...entry.runs.keys()], tokens = [...entry.runs.values()].map(run => run.tokenId).filter(id => id !== null);
    const sql = this.store.pg.sql;
    const [row] = await sql`SELECT t.*, (SELECT token FROM task_claims c WHERE c.task_id = t.id) AS guard_claim,
        (SELECT coalesce(json_agg(json_build_object('id', r.id, 'lease_scope', r.lease_scope, 'lease_epoch', r.lease_epoch, 'holder', l.run_id, 'epoch', l.epoch,
            'claim_token', l.claim_token, 'revoked', k.revoked_at IS NOT NULL, 'expires_at', k.expires_at)), '[]')
          FROM task_runs r LEFT JOIN role_run_leases l ON l.scope = r.lease_scope LEFT JOIN role_run_tokens k ON k.run_id = r.id AND k.id = ANY(${tokens})
          WHERE r.id = ANY(${runs})) AS guard_runs
      FROM tasks t WHERE t.id = ${taskId}`;
    const { row: task, claim } = taskGuard(row);
    entry.row = task; entry.claim = claim;
    const facts = new Map<string, RunFacts>((row?.guard_runs ?? []).map((run: any) => [String(run.id), {
      lease_scope: run.lease_scope ?? null, lease_epoch: run.lease_epoch ?? null, holder: run.holder ?? null, epoch: run.epoch ?? null,
      claim_token: run.claim_token ?? null, revoked: !!run.revoked, expires_at: run.expires_at ? Date.parse(run.expires_at) : null }]));
    for (const [id, run] of entry.runs) run.facts = facts.get(id) ?? { lease_scope: null, lease_epoch: null, holder: null, epoch: null, claim_token: null, revoked: true, expires_at: null };
    entry.loaded = version; entry.loadedAt = started;
  }
}

function taskGuard(row: Record<string, unknown> | undefined): TaskGuard {
  if (!row) return { row: undefined, claim: null };
  const { guard_claim, guard_runs: _runs, ...task } = row;
  return { row: oldRow(task), claim: (guard_claim as string | null) ?? null };
}

const states = new WeakMap<Store, GuardStates>();
/** The guard states of the process that opened `store`. */
export function guardStates(store: Store): GuardStates {
  let found = states.get(store);
  if (!found) states.set(store, found = new GuardStates(store));
  return found;
}

/**
 * Called by a writer of tasks, task_claims, role_run_leases or role_run_tokens in this process: the guard state of
 * `taskIds` is stale once the caller's transaction commits (or now, outside one). Other processes follow the
 * notification the triggers send.
 */
export async function guardChanged(store: Store, taskIds: readonly string[]): Promise<void> {
  if (!taskIds.length) return;
  const states = guardStates(store);
  await store.pg.afterCommit(() => states.invalidate(taskIds));
}
