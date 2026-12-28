import { randomBytes } from 'node:crypto';
import { RefreshQueue } from '../db/refresh.js';
import type { Database, TransactionSql } from '../db/database.js';
import type { Notifications } from '../db/notify.js';

// Platform settings, rows of `settings` in PostgreSQL: the values an administrator changes, and the small state the control
// plane records for itself (a job's last result, a counter, the marker of a step done once, per-model or per-project
// values under a prefix). Readers on hot paths (the scheduler reads the task concurrency of every project each round)
// read an in-process snapshot instead of the database. A write notifies `settings` in its own transaction; the writing
// process refreshes its snapshot once the write commits, every other process when the notification arrives, and each
// process again whenever its listening connection is re-established, because notifications sent while it was down are
// lost.
//
// Owners keep the validation and the default of their keys; this module only knows which keys exist.

/** A value as JSON stores it. */
export type SettingValue = string | number | boolean | null | SettingValue[] | { [key: string]: SettingValue };

export const platformSettingKeys = ['tasks.concurrency', 'tasks.platform_concurrency', 'project_tools.quota_gb', 'identity.github_login',
  // The sealed list of login-only OAuth Apps a super administrator registered (src/identity/github-login.ts).
  'identity.github_login_oauth_apps',
  // The platform wizard (src/onboarding/service.ts): the verified public address, the selected App, the default shared
  // model, the sealed tunnel token, the skipped installation step and completion.
  'onboarding.public', 'onboarding.app', 'onboarding.model', 'onboarding.tunnel', 'onboarding.installation_skipped', 'onboarding.complete',
  // The console's other platform settings (moved from the SQLite file, W11a): storage retention, the feedback box, the
  // nightly memory consolidation, the external token audience, the public board's origin, the assistant homes and how
  // many agent tool CLI versions stay installed.
  'storage_retention', 'feedback_box', 'memory_consolidation', 'external_token_audience', 'public_board.origin', 'assistant_computers.homes',
  'agent_tools.retain_count',
  // What the control plane records for itself: the start's database compaction, the last storage reclaim, retention
  // cleanup and workspace sweep (the storage page), the count of refused deliveries pruned, when usage collection began,
  // and the markers of steps done once.
  'compaction', 'manual_reclaim', 'retention_cleanup', 'workspace_cleanup', 'deliveries.rejected_pruned_total', 'task_metrics_v1',
  'workspace_records_recovered', 'rules.bot_imported', 'channel_service_binding_actions_write_migrated', 'channel_service_binding_models_migrated',
  // The daily disk scan's schedule and the footprint the last scan measured, whether the console shows the evaluation
  // task bank, and the audience the board's GitHub Actions OIDC ingest expects.
  'storage_scan_schedule', 'storage_footprint', 'eval.task_bank_ui', 'eval.skill_candidates_ui', 'eval.skill_variants_pairing', 'eval.skill_promotion', 'eval.pr_replay', 'board_ingest_audience',
  // What the one-time import of a SQLite file (src/db/import/) brought: its source, when and how many rows.
  'sqlite_import'] as const;
/**
 * Keys with an id after the prefix: the last probe of each model, the revision of each project's board scripts and board
 * data, and the settings page of each GitHub App account.
 */
export const platformSettingPrefixes = ['model_probe:', 'board_scripts_rev:', 'board_data_rev:', 'github_app.settings:', 'rsi_console.opt_in:'] as const;
export type PlatformSettingKey = typeof platformSettingKeys[number] | `${typeof platformSettingPrefixes[number]}${string}`;
export const isPlatformSettingKey = (key: string): key is PlatformSettingKey =>
  (platformSettingKeys as readonly string[]).includes(key) || platformSettingPrefixes.some(prefix => key.startsWith(prefix) && key.length > prefix.length);
const channel = 'settings';

export class PlatformSettings {
  private values = new Map<string, SettingValue>();
  private loaded = false;
  private readonly origin = randomBytes(6).toString('hex');
  private readonly refreshes = new RefreshQueue('settings', () => this.read());
  private unlisten: (() => Promise<void>) | undefined;

  constructor(private readonly db: Database, private readonly notifications: Notifications) {}

  /** Loads the snapshot and starts following changes; resolves once the snapshot is loaded. */
  async start(): Promise<void> {
    this.refreshes.start();
    // Self-writes refresh in `afterCommit`; ignoring our own notification echo avoids a duplicate SELECT after commit.
    if (!this.unlisten) {
      let initialized = false;
      this.unlisten = await this.notifications.listen(channel, payload => {
        if (payload.startsWith(`${this.origin}:`)) return;
        void this.refresh().catch(logRefreshFailure);
      }, () => {
        if (!initialized) return;
        void this.refresh().catch(logRefreshFailure);
      });
      initialized = true;
    }
    await this.refresh();
  }

  async stop(): Promise<void> {
    this.refreshes.stop();
    const unlisten = this.unlisten; this.unlisten = undefined;
    await unlisten?.();
  }

  /** The saved value, or undefined when the key was never set. */
  get(key: PlatformSettingKey): SettingValue | undefined {
    this.refreshes.check();
    if (!this.loaded) throw new Error(`platform setting ${key} read before the settings were loaded`);
    return this.values.get(key);
  }

  /** Saves a value the owner already validated; the caller's transaction, if any, carries it. */
  async set(key: PlatformSettingKey, value: SettingValue, actor: string | null = null): Promise<void> {
    await this.write(key, async sql => { await sql`INSERT INTO settings (key, value, updated_by) VALUES (${key}, ${sql.json(value)}, ${actor})
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`; });
  }

  /** Saves a value only if the key has none (a marker, a start time); says whether it saved it. */
  async setIfAbsent(key: PlatformSettingKey, value: SettingValue): Promise<boolean> {
    if (!isPlatformSettingKey(key)) throw new Error(`unknown platform setting ${key}`);
    return this.db.transaction(async sql => {
      const inserted = (await sql`INSERT INTO settings (key, value) VALUES (${key}, ${sql.json(value)}) ON CONFLICT (key) DO NOTHING`).count > 0;
      if (!inserted) return false;
      await this.notifications.notify(channel, `${this.origin}:${key}`);
      await this.db.afterCommit(() => this.refresh());
      return true;
    });
  }

  /** Adds `delta` to a number (0 when unset) in one statement, so writers in several processes never lose a count; returns the sum. */
  async add(key: PlatformSettingKey, delta: number): Promise<number> {
    return this.write(key, async sql => {
      const [row] = await sql<{ value: number }[]>`INSERT INTO settings (key, value) VALUES (${key}, ${sql.json(delta)})
        ON CONFLICT (key) DO UPDATE SET value = to_jsonb(CASE WHEN jsonb_typeof(settings.value) = 'number' THEN settings.value::numeric ELSE 0 END + ${delta}), updated_at = now()
        RETURNING value`;
      return Number(row!.value);
    });
  }

  /** Sets the members of `value` in an object (an empty one when unset), leaving its other members as another writer left them. */
  async merge(key: PlatformSettingKey, value: { [key: string]: SettingValue }): Promise<void> {
    await this.write(key, async sql => { await sql`INSERT INTO settings (key, value) VALUES (${key}, ${sql.json(value)})
      ON CONFLICT (key) DO UPDATE SET value = CASE WHEN jsonb_typeof(settings.value) = 'object' THEN settings.value ELSE '{}' END || excluded.value, updated_at = now()`; });
  }

  private async write<T>(key: string, change: (sql: TransactionSql) => Promise<T>): Promise<T> {
    if (!isPlatformSettingKey(key)) throw new Error(`unknown platform setting ${key}`);
    return this.db.transaction(async sql => {
      const result = await change(sql);
      await this.notifications.notify(channel, `${this.origin}:${key}`);
      await this.db.afterCommit(() => this.refresh());
      return result;
    });
  }

  /** Removes every key under `prefix` whose rest is one of `ids` (a deleted project's or model's values). */
  async removeIds(prefix: typeof platformSettingPrefixes[number], ids: string[]): Promise<void> {
    if (!ids.length) return;
    await this.write(prefix + ids[0], async sql => { await sql`DELETE FROM settings WHERE key = ANY(${ids.map(id => prefix + id)}::text[])`; });
  }

  /** Removes a saved value, only one `matches` accepts when given; says whether it removed one. */
  async remove(key: PlatformSettingKey, matches?: (value: SettingValue) => boolean): Promise<boolean> {
    if (!isPlatformSettingKey(key)) throw new Error(`unknown platform setting ${key}`);
    return this.db.transaction(async sql => {
      const [row] = await sql<{ value: SettingValue }[]>`SELECT value FROM settings WHERE key = ${key} FOR UPDATE`;
      if (!row || (matches && !matches(row.value))) return false;
      await sql`DELETE FROM settings WHERE key = ${key}`;
      await this.notifications.notify(channel, `${this.origin}:${key}`);
      await this.db.afterCommit(() => this.refresh());
      return true;
    });
  }

  /**
   * Reads every row again. Refreshes run one at a time, and one asked for while another runs starts after it, so a
   * refresh asked for after a commit always ends with a snapshot that includes that commit.
   */
  refresh(): Promise<void> {
    return this.refreshes.refresh();
  }

  private async read(): Promise<void> {
    const rows = await this.db.independentSql<{ key: string; value: SettingValue }[]>`SELECT key, value FROM settings`;
    this.values = new Map(rows.map(row => [row.key, row.value]));
    this.loaded = true;
  }
}

function logRefreshFailure(error: unknown): void {
  console.error('[settings] refresh failed:', error instanceof Error ? error.message : error);
}
