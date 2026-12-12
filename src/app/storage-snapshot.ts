import type { Json } from '../core/security.js';
import type { Database } from '../db/database.js';
import type { Row, Store } from '../storage/database.js';
import { unfinishedTaskWorkspaces, workspaceClasses } from '../projects/workspace-cleanup.js';

export interface StorageComputerClassifyInput {
  repository_id: string;
  tasks: { name: string; bytes: number }[];
}

export interface StorageUnfinishedInput {
  repository_id: string;
  tasks?: { name: string; bytes: number }[];
}

export interface StorageDbSnapshotInput {
  /** Computers whose volume scan changed since the last refresh and need workspace classification. */
  classify: StorageComputerClassifyInput[];
  /** Repositories whose unfinished-workspace cache expired or whose scan changed (empty array when all cached). */
  unfinished_all?: boolean;
  /** Optional scan tasks per repository for sizing unfinished workspaces. */
  scanned_tasks: Record<string, { name: string; bytes: number }[]>;
  /** Repository IDs that can skip unfinished recomputation because their cache is still fresh. */
  cached_unfinished_repos: string[];
  /** Measured on-disk project-tools footprint per project from storageFootprint. */
  tools_footprint: Record<string, number>;
  /** The project tools quota (a platform setting). */
  tools_quota_bytes: number;
  /** Each project's tool state and usage (`projectToolUsage`). */
  tools_usage: Row[];
}

export interface StorageDbSnapshotResult {
  repository_ids: string[];
  project_tools: Record<string, Json>;
}

const count = (value: unknown) => value === null || value === undefined ? null : Number(value);
const iso = (value: unknown) => value instanceof Date ? value.toISOString() : null;

/**
 * The control plane's PostgreSQL database as its own role sees it: its size (`pg_database_size`, without the server's WAL
 * and other databases, which this role cannot read), the server's connections, the database's counters since they were
 * last reset, and its largest tables with their TOAST and index parts, plus the tables with the most dead rows waiting for
 * autovacuum. Catalog and statistics views only: no table is scanned.
 */
export async function databaseStats(db: Database): Promise<Json> {
  const sql = db.pool;
  const [[database], tables] = await Promise.all([
    sql`SELECT current_database() AS name, current_setting('server_version') AS server_version, pg_database_size(current_database()) AS bytes,
        current_setting('max_connections')::int AS max_connections,
        (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend')::int AS connections,
        d.numbackends AS database_connections, d.blks_hit, d.blks_read, d.temp_files, d.temp_bytes, d.deadlocks, d.xact_commit, d.xact_rollback, d.stats_reset
      FROM pg_stat_database d WHERE d.datname = current_database()`,
    sql`SELECT relname AS name, total, toast, indexes, n_live_tup AS live_rows, n_dead_tup AS dead_rows, last_vacuum, last_autovacuum, last_autoanalyze,
        table_count, all_live, all_dead
      FROM (SELECT s.relname, s.n_live_tup, s.n_dead_tup, s.last_vacuum, s.last_autovacuum, s.last_autoanalyze,
          pg_total_relation_size(s.relid) AS total, pg_indexes_size(s.relid) AS indexes,
          CASE WHEN c.reltoastrelid <> 0 THEN pg_total_relation_size(c.reltoastrelid) ELSE 0 END AS toast,
          count(*) OVER () AS table_count, sum(s.n_live_tup) OVER () AS all_live, sum(s.n_dead_tup) OVER () AS all_dead,
          row_number() OVER (ORDER BY pg_total_relation_size(s.relid) DESC, s.relname) AS by_size,
          row_number() OVER (ORDER BY s.n_dead_tup DESC, s.relname) AS by_dead
        FROM pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid) t
      WHERE by_size <= 10 OR by_dead <= 5 AND n_dead_tup > 0
      ORDER BY total DESC, relname`,
  ]);
  const hit = Number(database?.blks_hit ?? 0), read = Number(database?.blks_read ?? 0), first = tables[0];
  return {
    name: database?.name ?? null, server_version: database?.server_version ?? null, bytes: count(database?.bytes),
    connections: { server: count(database?.connections), database: count(database?.database_connections), max: count(database?.max_connections) },
    cache_hit_ratio: hit + read ? hit / (hit + read) : null,
    temp_files: count(database?.temp_files), temp_bytes: count(database?.temp_bytes), deadlocks: count(database?.deadlocks),
    commits: count(database?.xact_commit), rollbacks: count(database?.xact_rollback), stats_reset: iso(database?.stats_reset),
    table_count: count(first?.table_count) ?? 0, live_rows: count(first?.all_live) ?? 0, dead_rows: count(first?.all_dead) ?? 0,
    tables: tables.map(row => ({
      name: row.name, total_bytes: Number(row.total), table_bytes: Number(row.total) - Number(row.indexes) - Number(row.toast),
      toast_bytes: Number(row.toast), index_bytes: Number(row.indexes), live_rows: Number(row.live_rows), dead_rows: Number(row.dead_rows),
      last_vacuum: iso(row.last_vacuum), last_autovacuum: iso(row.last_autovacuum), last_autoanalyze: iso(row.last_autoanalyze),
    })),
  };
}

/** The project tools part of `StorageReport.refresh()`: the projects come from the identity directory. */
export function computeStorageDbSnapshot(store: Store, input: StorageDbSnapshotInput): StorageDbSnapshotResult {
  {
    const repository_ids = store.directory.projects().map(row => row.id);

    const project_tools: Record<string, Json> = {};
    const toolsQuotaBytes = input.tools_quota_bytes;
    for (const row of input.tools_usage) {
      const rid = String(row.repository_id);
      project_tools[rid] = {
        active_revision: Number.isSafeInteger(row.active_revision) ? Number(row.active_revision) : null,
        revisions_count: Number(row.revisions_count) || 0,
        logical_bytes: Number(row.logical_bytes) || 0,
        disk_bytes: typeof input.tools_footprint[rid] === 'number' ? input.tools_footprint[rid]! : null,
        quota_bytes: toolsQuotaBytes,
      };
    }
    for (const [rid, diskBytes] of Object.entries(input.tools_footprint)) {
      if (!Object.hasOwn(project_tools, rid) && typeof diskBytes === 'number') {
        project_tools[rid] = { active_revision: null, revisions_count: 0, logical_bytes: 0, disk_bytes: diskBytes, quota_bytes: toolsQuotaBytes };
      }
    }

    return { repository_ids, project_tools };
  }
}

/**
 * The task side of `StorageReport.refresh()`: which task each scanned workspace belongs to, and the unfinished tasks'
 * workspaces, from task_workspaces and the tasks' state.
 */
export async function computeTaskWorkspaces(store: Store, input: StorageDbSnapshotInput, repositoryIds: string[]): Promise<{
  classified: Record<string, Json | null>; unfinished: Record<string, Json | null>;
}> {
  const classified: Record<string, Json | null> = {};
  for (const item of input.classify) {
    try {
      classified[item.repository_id] = await workspaceClasses(store, item.repository_id, item.tasks) as unknown as Json;
    } catch (error) {
      console.error(`[storage] classifying project ${item.repository_id} workspaces failed:`, error);
      classified[item.repository_id] = null;
    }
  }
  const skipUnfinished = new Set(input.cached_unfinished_repos);
  const unfinished: Record<string, Json | null> = {};
  for (const repoId of repositoryIds) {
    if (skipUnfinished.has(repoId)) continue;
    const held = await unfinishedTaskWorkspaces(store, repoId, input.scanned_tasks[repoId]);
    unfinished[repoId] = held.length ? (held as unknown as Json) : null;
  }
  return { classified, unfinished };
}
