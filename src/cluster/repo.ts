import { normalizeNodeArch, normalizeNodeOs, NODE_AGENT_PROTOCOL_VERSION } from '../../runner/node-protocol.mjs';
import { oldSqlTables } from '../db/old-sql.js';
import type { Store } from '../storage/database.js';
import { clusterView } from './view.js';
import { sshTargetView } from '../projects/ssh-view.js';

// Compute nodes, placements, project computers and their operations, SSH targets and assistant homes live in
// PostgreSQL (design/postgresql W9c). Their statements keep the SQLite dialect (`clusterSql.run/get/all`). The
// synchronous readers (the node hub's connection checks and routing, the SSH grants and the redactor) read in-memory
// views that follow the writes `clusterSql.run` names. A read that decides a write reads PostgreSQL inside the writer's
// transaction.

const sshTargets = { key: ['id'], changed: (store: Store) => sshTargetView(store).changedAll('targets') };
export const clusterSql = oldSqlTables('cluster', ['compute_node_assertions', 'compute_node_sessions', 'repository_node_volumes',
  'assistant_placement_turns', 'environment_operation_nodes', 'assistant_home_sealed', 'assistant_homes', 'assistant_placements',
  'environment_operations', 'project_environments'], {
  compute_nodes: { key: ['id'], changed: (store, keys) => clusterView(store).changed('nodes', keys.map(key => String(key[0]))) },
  repository_node_bindings: { key: ['repository_id'], changed: (store, keys) => clusterView(store).changed('bindings', keys.map(key => String(key[0]))) },
  ssh_targets: sshTargets,
  ssh_target_projects: { ...sshTargets, key: ['repository_id', 'target_id'] },
});

/** Takes a transaction lock on `key` (an assistant owner, a project's SSH targets …) until the transaction ends. */
export async function lockClusterKey(store: Store, key: string): Promise<void> {
  await store.pg.sql`SELECT pg_advisory_xact_lock(hashtextextended(${'cluster:' + key}, 0))`;
}

/** The built-in `local` node exists from the first start on (it used to be inserted with the SQLite schema). */
export async function ensureLocalComputeNode(store: Store): Promise<void> {
  const now = new Date().toISOString(), os = normalizeNodeOs(process.platform), arch = normalizeNodeArch(process.arch);
  await clusterSql.run(store, `INSERT OR IGNORE INTO compute_nodes(
      id,name,kind,driver,os,arch,labels,status,transport,protocol_version,auth_type,paired_at,last_heartbeat_at,metrics,created_at,updated_at
    ) VALUES('local','本机节点 (local)','local','docker',?,?,?,'online','local',?,'local',?,?,'{}',?,?)`,
  os, arch, JSON.stringify({ arch, role: 'local' }), NODE_AGENT_PROTOCOL_VERSION, now, now, now, now);
}
