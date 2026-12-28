import { failInterruptedOwnTasks } from '../service-roles/repo.js';
import { syncBuiltinSkills } from '../roles/skill-library.js';
import { configuredRedactor } from '../core/redaction.js';
import { modelCatalog } from '../models/catalog.js';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Trajectories } from './trajectories.js';
import { releaseIdleDrafts } from '../releases/storage.js';
import { engineInstance, orphanedOwners } from '../tasks/repo/claims.js';
import { guardStates } from '../tasks/guard-state.js';
import { DiskGuard } from './disk.js';
import { SecretBox, randomId, fail } from '../core/security.js';
import { retireLegacyTasks } from '../dispatch/migration.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { settleManagementState } from '../management/storage.js';
import { repairLegacySchedules } from '../schedules/storage.js';
import { prepareServiceRoles } from '../service-roles/roles.js';
import { serviceRoleDirectory } from '../service-roles/view.js';
import { clusterView } from '../cluster/view.js';
import { sshTargetView } from '../projects/ssh-view.js';
import { migrateLegacyServiceBindings, migrateModelGrants } from '../channels/service-bindings.js';
import { pinGroupBindingsToPi } from '../roles/native-to-pi.js';
import { skillCandidateEvalsStorage } from '../roles/skill-candidate-evals.js';
import { failInterruptedEvalRuns } from '../eval/run-storage.js';
import { failInterruptedEvalReplayRuns } from '../eval/replay/storage.js';
import { ensureLocalComputeNode } from '../cluster/repo.js';
import type { Database, TransactionSql } from '../db/database.js';
import { Notifications } from '../db/notify.js';
import { PlatformSettings } from '../app/platform-settings.js';
import { TableChanges } from '../db/changes.js';
import { IdentityDirectory } from '../identity/directory.js';
import { credentialTables, credentialView } from '../core/credential-view.js';

/** A row as a query returns it. */
export type Row = Record<string, any>;
interface AuditRow { id: string; user_id: string; repository_id: string | null; action: string; resource_id: string; created_at: Date }
const DEFAULT_MAX_CONCURRENT_AUDIT_WRITES = 4;
const DEFAULT_MAX_PENDING_AUDIT_ROWS = 4096;
const DEFAULT_AUDIT_WRITE_BATCH_SIZE = 100;

export interface StoreOptions {
  /** The PostgreSQL database of the control plane; the store does not own the pool and leaves closing it to whoever opened it. */
  database: Database;
  now?: () => number;
  wallClock?: () => number;
  /** Optional bounds for out-of-transaction background audit batching/backpressure (mainly for tests). */
  auditMaxConcurrentWrites?: number;
  auditMaxPendingRows?: number;
  auditWriteBatchSize?: number;
}
export class Store {
  readonly pg: Database;
  readonly notifications: Notifications;
  /** Platform settings from PostgreSQL, readable once `ready()` resolved (see `Store.open`). */
  readonly settings: PlatformSettings;
  /** The tables this process's writers changed, for the in-memory views that follow them (src/db/changes.ts). */
  readonly changes = new TableChanges();
  /** What authorization reads, in memory (src/identity/directory.ts). */
  readonly directory: IdentityDirectory;
  readonly secrets: SecretBox;
  /**
   * Where the control plane keeps its files: the directories below sit beside this path (the SQLite file of the releases
   * before PostgreSQL, which the import reads once), or in a temporary directory for ':memory:'.
   */
  readonly path: string;
  // Bodies of agent work (model requests, tool calls, large logs) in per-run JSONL files beside `path`.
  readonly trajectories: Trajectories;
  // Encrypted Feishu attachment bytes beside `path` (temp dir inside trajectories root for :memory: stores).
  readonly channelResourcesDir: string;
  // Encrypted management-assistant console attachment bytes beside `path`, named by their id alone (#56).
  readonly managementResourcesDir: string;
  // Encrypted Feishu interactive card specs beside `path` (temp dir inside trajectories root for :memory: stores).
  readonly channelCardsDir: string;
  // Plaintext gzipped role feedback payloads beside `path` (temp dir inside trajectories root for :memory: stores).
  readonly feedbackDir: string;
  // Immutable versioned repository overview & caretaking JSON snapshots beside `path`.
  readonly caretakingDir: string;
  // Content-addressed file sync staging & read-through cache beside `path` (separate from trajectory_blobs refcounting).
  readonly syncBlobsDir: string;
  // Bodies of accepted webhook deliveries, one file each beside `path` (#1403; temp dir inside trajectories root for :memory: stores).
  readonly webhookBodiesDir: string;
  // Content-addressed materialized skill sets (/skill-store in Compose, temp dir inside trajectories root for :memory: stores).
  readonly skillStoreDir: string;
  // Free space of the disk the data directory is on (#671); null for an in-memory store.
  readonly disk: DiskGuard | null;
  private readonly authorizationGuard = new AsyncLocalStorage<{ check: () => void; principal?: string; session?: string }>();
  private closed = false;
  private stopConfigurationListener?: () => Promise<void>;
  private drained: Promise<void> | undefined;
  private readonly auditWrites = new Set<Promise<void>>();
  private readonly pendingAuditRows: AuditRow[] = [];
  private readonly auditMaxConcurrentWrites: number;
  private readonly auditMaxPendingRows: number;
  private readonly auditWriteBatchSize: number;
  private droppedAuditRows = 0;
  private lastAuditOverflowLogAt = 0;
  /** Audit rows recorded outside a transaction before `ready` finished; null once it did. */
  private earlyAudit: AuditRow[] | null = [];
  /** Opens the store and waits until what it reads from PostgreSQL is loaded. */
  static async open(path: string, key: Buffer, options: StoreOptions): Promise<Store> {
    const store = new Store(path, key, options);
    try { await store.ready(); }
    catch (error) { await store.closeAsync(); throw error; }
    return store;
  }
  constructor(path: string, key: Buffer, private readonly options: StoreOptions) {
    this.path = path;
    this.pg = options.database;
    this.auditMaxConcurrentWrites = Math.max(1, Math.floor(options.auditMaxConcurrentWrites ?? DEFAULT_MAX_CONCURRENT_AUDIT_WRITES));
    this.auditMaxPendingRows = Math.max(1, Math.floor(options.auditMaxPendingRows ?? DEFAULT_MAX_PENDING_AUDIT_ROWS));
    this.auditWriteBatchSize = Math.max(1, Math.floor(options.auditWriteBatchSize ?? DEFAULT_AUDIT_WRITE_BATCH_SIZE));
    this.notifications = new Notifications(this.pg);
    this.settings = new PlatformSettings(this.pg, this.notifications);
    this.directory = new IdentityDirectory(this.pg, this.notifications);
    this.pg.onBegin(sql => this.fenceAuthorization(sql));
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.secrets = new SecretBox(key);
    // The files a process opens name its engine instance, so another process's sealer leaves them alone while it lives.
    this.trajectories = new Trajectories(this.pg, { id: () => engineInstance(this).id, orphaned: owners => orphanedOwners(this, owners) },
      path === ':memory:' ? null : join(dirname(path), 'trajectories'), undefined, value => configuredRedactor(this).clean(value));
    this.channelResourcesDir = path === ':memory:' ? join(this.trajectories.root, '.channel-resources') : join(dirname(path), 'channel-resources');
    this.managementResourcesDir = path === ':memory:' ? join(this.trajectories.root, '.management-resources') : join(dirname(path), 'management-resources');
    this.channelCardsDir = path === ':memory:' ? join(this.trajectories.root, '.channel-cards') : join(dirname(path), 'channel-cards');
    this.feedbackDir = path === ':memory:' ? join(this.trajectories.root, '.feedback') : join(dirname(path), 'feedback');
    this.caretakingDir = path === ':memory:' ? join(this.trajectories.root, '.caretaking') : join(dirname(path), 'caretaking');
    this.syncBlobsDir = path === ':memory:' ? join(this.trajectories.root, '.sync-blobs') : join(dirname(path), 'sync-blobs');
    this.webhookBodiesDir = path === ':memory:' ? join(this.trajectories.root, '.webhook-bodies') : join(dirname(path), 'webhook-bodies');
    this.skillStoreDir = process.env.BOT_SKILL_STORE_DIR?.trim()
      ? resolve(process.env.BOT_SKILL_STORE_DIR.trim())
      : (path === ':memory:' ? join(this.trajectories.root, '.skill-store') : join(dirname(path), 'skill-store'));
    // One place turns a post-commit cleanup failure into an audit row, whether the files belonged to a project or a
    // conversation, and whether the removal came from a deletion, a retention sweep or a retried reclaim (#771).
    this.trajectories.onCleanupFailure = (where, error) => {
      const repository = where.repository_id ?? null, resource = where.repository_id ?? where.conversation_id ?? '';
      this.audit('system', repository ? 'repository.evidence_removal_failed' : 'channel.history_cleanup_failed', resource, repository);
      console.error('[cleanup] files of ' + resource + ' left behind:', error);
    };
    this.disk = path === ':memory:' ? null : new DiskGuard(dirname(path));
    this.changes.observe(tables => this.directory.changed(tables));
    // The redactor's credentials follow the writes of their tables (src/core/credential-view.ts).
    this.changes.observe(async tables => {
      for (const part of new Set(tables.map(table => credentialTables[table]).filter(part => part !== undefined))) await credentialView(this).changedAll(part);
    });
    this.changes.observe(async tables => {
      if (tables.includes('policies') || tables.includes('role_config_heads'))
        await this.pg.afterCommit(() => guardStates(this).invalidateProjects());
    });
  }
  /** Loads what the store serves from PostgreSQL; `Store.open` calls it. */
  async ready(): Promise<void> {
    await this.settings.start();
    // A SQLite file of the releases before PostgreSQL is read by the import only; a start on top of one that was never
    // imported would fill PostgreSQL and so stop the import (it fills only an empty database) from ever taking it.
    if (this.path !== ':memory:' && existsSync(this.path) && this.settings.get('sqlite_import') === undefined)
      throw new Error(`${this.path} was never imported into PostgreSQL: run node dist/db/import/main.js ${this.path} before starting the control plane`);
    // Phase 1: independent in-memory views, built-in skill catalog sync, and local compute node registration.
    // Built-in skills and modelCatalog load before prepareServiceRoles; compute_nodes is inserted before clusterView listens.
    await Promise.all([
      credentialView(this).follow(this.notifications),
      modelCatalog(this).follow(),
      sshTargetView(this).follow(this.notifications),
      this.directory.start(),
      this.listenForProjectConfiguration(),
      ensureLocalComputeNode(this),
      syncBuiltinSkills(this, { strict: false }),
    ]);
    // Phase 2: steps that read Phase 1 views/catalogs (e.g. prepareServiceRoles -> modelCatalog, clusterView -> compute_nodes)
    // plus independent startup sweeps and upgrades.
    await Promise.all([
      prepareServiceRoles(this),
      pinGroupBindingsToPi(this),
      repairLegacySchedules(this),
      clusterView(this).follow(this.notifications),
      settleManagementState(this),
      failInterruptedEvalRuns(this),
      failInterruptedEvalReplayRuns(this),
      skillCandidateEvalsStorage(this),
      releaseIdleDrafts(this.pg.sql, null, Date.now()),
      retireLegacyTasks(this),
      migrateModelGrants(this),
      // When collecting run time and usage began (the costs page); tasks older than that have runtime_complete false.
      this.settings.setIfAbsent('task_metrics_v1', new Date().toISOString()),
    ]);
    // Phase 3: views and migrations that depend on service_roles written by prepareServiceRoles (and after pinGroupBindingsToPi).
    await Promise.all([
      serviceRoleDirectory(this).follow(this.notifications),
      migrateLegacyServiceBindings(this),
    ]);
    // Phase 4: steps that read serviceRoleDirectory.
    await failInterruptedOwnTasks(this);
    // The start went through: what was audited before it may reach PostgreSQL now.
    const early = this.earlyAudit ?? [];
    this.earlyAudit = null;
    if (early.length) this.auditInBackground(early);
  }
  /** What is kept per project follows another process's change of a project's configuration, or a lost connection. */
  private async listenForProjectConfiguration(): Promise<void> {
    this.stopConfigurationListener = await this.notifications.listen('project_configuration', () => {
      if (!this.closed) guardStates(this).invalidateProjects();
    }, () => guardStates(this).invalidateProjects());
  }
  /** True once `close()` or `closeAsync()` has closed the store. */
  get isClosed(): boolean { return this.closed; }
  /**
   * Runs `fn` with `guard` checked before each PostgreSQL transaction that may write. With `principal`, such a
   * transaction first locks the principal's row FOR SHARE, so a revocation cannot commit between the check and the writes
   * (it waits for them), and reloads the identity directory if the row is newer than the directory (another process
   * revoked, its notification not yet heard).
   */
  withAuthorizationGuard<T>(guard: () => void, fn: () => T, principal?: string, session?: string): T {
    return this.authorizationGuard.run({ check: guard, principal, session }, fn);
  }
  withoutAuthorizationGuard<T>(fn: () => T): T { return this.authorizationGuard.exit(fn); }
  checkAuthorization(): void { this.authorizationGuard.getStore()?.check(); }
  private async fenceAuthorization(sql: TransactionSql): Promise<void> {
    const guard = this.authorizationGuard.getStore();
    if (!guard) return;
    if (guard.principal) {
      // A delegation becomes unusable when its grantor loses authority, even if the recipient did not change.
      const principals = await sql`WITH RECURSIVE authority(id) AS (
        SELECT ${guard.principal}::text UNION
        SELECT g.grantor_id FROM scoped_grants g JOIN authority a ON g.principal_id=a.id
        WHERE g.policy='project_delegation' AND g.revoked_at IS NULL AND g.grantor_id IS NOT NULL
      ) SELECT p.id,p.authorization_revision,p.active,p.user_id FROM principals p JOIN authority a ON p.id=a.id ORDER BY p.id FOR SHARE OF p`;
      const actor = principals.find(row => row.id === guard.principal);
      if (!actor?.active) return fail(401, 'login_required');
      if (guard.session) {
        const [session] = await sql`SELECT tenant_id FROM sessions WHERE token_hash=${guard.session}
          AND user_id=${actor.user_id} AND expires_at>clock_timestamp() FOR SHARE`;
        if (!session || session.tenant_id !== this.directory.session(guard.session)?.tenant_id) return fail(401, 'login_required');
      }
      if (principals.some(row => {
        const known = this.directory.principal(String(row.id));
        return !known || Number(row.authorization_revision) !== known.authorization_revision || row.active !== known.active;
      })) await this.directory.refresh();
    }
    guard.check();
  }
  /**
   * Records who did what (`audit`, PostgreSQL). Inside a transaction that may write, the row is queued and written just
   * before that transaction commits (Database.beforeCommit), so it commits or rolls back with the change it records.
   * Outside one it is written in the background: a failure is logged, and readers in this process wait for the writes
   * still under way (`auditWritten`). Rows recorded outside a transaction before the start finished (`ready`) wait for it,
   * so a start that is refused leaves none of them in PostgreSQL.
   */
  audit(user: string, action: string, resource: string, repo: string | null = null): void {
    const row: AuditRow = { id: randomId(), user_id: user, repository_id: repo, action, resource_id: resource, created_at: new Date() };
    if (this.pg.canQueue && !this.earlyAudit) { this.pg.beforeCommit(this.writeAudit, row); return; }
    const recorded = () => { if (this.earlyAudit) this.earlyAudit.push(row); else this.auditInBackground([row]); };
    if (this.pg.canQueue) void this.pg.afterCommit(recorded).catch(error => console.error('[audit] row not recorded:', row.action, error));
    else recorded();
  }
  /**
   * Audits a change that already committed. Kept apart from `audit` for its callers' intent: the acting request's
   * authorization guard is not asked again, as the change may have ended the actor's own authority (deleting or
   * disabling yourself, revoking your own identity); an audit write never checks the guard.
   */
  auditCommitted(user: string, action: string, resource: string, repo: string | null = null): void {
    this.audit(user, action, resource, repo);
  }
  /** Resolves once the audit rows this process wrote outside a transaction are written (or failed and were logged). */
  async auditWritten(): Promise<void> {
    while (this.pendingAuditRows.length || this.auditWrites.size) {
      this.pumpAuditWrites();
      if (this.auditWrites.size) await Promise.all([...this.auditWrites]);
    }
  }
  /** Diagnostic snapshot of out-of-transaction background audit queue and backpressure counters. */
  getAuditQueueStats(): { activeWrites: number; pendingRows: number; droppedRows: number; maxConcurrentWrites: number; maxPendingRows: number } {
    return {
      activeWrites: this.auditWrites.size,
      pendingRows: this.pendingAuditRows.length,
      droppedRows: this.droppedAuditRows,
      maxConcurrentWrites: this.auditMaxConcurrentWrites,
      maxPendingRows: this.auditMaxPendingRows,
    };
  }
  private readonly writeAudit = async (rows: AuditRow[]): Promise<void> => {
    const sql = this.pg.sql;
    await sql`INSERT INTO audit ${sql(rows)}`;
  };
  private auditInBackground(rows: AuditRow[]): void {
    if (!rows.length) return;
    for (const row of rows) {
      this.pendingAuditRows.push(row);
    }
    const overflow = this.pendingAuditRows.length - this.auditMaxPendingRows;
    if (overflow > 0) {
      this.pendingAuditRows.splice(0, overflow);
      this.droppedAuditRows += overflow;
      const now = Date.now();
      if (now - this.lastAuditOverflowLogAt >= 10_000) {
        this.lastAuditOverflowLogAt = now;
        console.error(`[audit] background audit queue exceeded ${this.auditMaxPendingRows} rows; dropped ${overflow} oldest row(s) (total dropped: ${this.droppedAuditRows})`);
      }
    }
    this.pumpAuditWrites();
  }
  private pumpAuditWrites(): void {
    while (this.auditWrites.size < this.auditMaxConcurrentWrites && this.pendingAuditRows.length > 0) {
      const batch = this.pendingAuditRows.splice(0, this.auditWriteBatchSize);
      const write: Promise<void> = this.pg.outside(() => this.writeAudit(batch))
        .catch(error => console.error('[audit] rows not written:', batch.map(row => `${row.action} ${row.resource_id}`).join(', '), error))
        .finally(() => {
          this.auditWrites.delete(write);
          if (this.pendingAuditRows.length > 0) this.pumpAuditWrites();
        });
      this.auditWrites.add(write);
    }
  }
  close(): void {
    void (this.drained ??= this.shutdown()).catch(error => console.error('[store] shutdown failed:', error));
  }
  closeAsync(): Promise<void> { return this.drained ??= this.shutdown(); }

  private async shutdown(): Promise<void> {
    this.closed = true;
    await this.auditWritten();
    await this.trajectories.drain().catch(error => console.error('[store] trajectory index writes did not finish:', error));
    for (const view of [clusterView(this), sshTargetView(this), serviceRoleDirectory(this), credentialView(this)]) await view.stop().catch(error => console.error('[store] view listener did not stop:', error));
    await this.stopConfigurationListener?.().catch(error => console.error('[store] project configuration listener did not stop:', error));
    await this.settings.stop().catch(error => console.error('[store] settings listener did not stop:', error));
    await modelCatalog(this).stopFollowing().catch(error => console.error('[store] model catalog listener did not stop:', error));
    await this.directory.stop().catch(error => console.error('[store] identity listener did not stop:', error));
    await this.notifications.close();
    await engineInstance(this).stop();
    this.trajectories.dispose();
  }
}
