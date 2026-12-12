import type { DatabaseSync } from 'node:sqlite';
import type { ImportedTable, ImportStep } from './control.js';
import { hasSourceTable } from './convert.js';

// Compute nodes and their sessions, project placement on nodes and the volumes there, assistant placements and their
// turns, project computers and their operations, SSH targets and assistant homes (design/postgresql W9c). The
// PostgreSQL tables keep the SQLite columns and values (times stay as they were, flags 0/1, sealed text unchanged), so
// rows move as they are, in this order: a row whose repository, node, operation, placement or jump host did not come
// over is skipped. A pending operation stays pending: the first reconcile pass sends it again with its id.

type SourceRow = Record<string, unknown>;
type Check = (row: SourceRow) => string | undefined;

/** The PostgreSQL columns (migration 0022); a column an older file lacks takes its default. */
const columns: Record<string, string> = {
  compute_nodes: 'id name kind driver os arch labels status transport direct_url protocol_version agent_version auth_type credential_hash public_key pairing_expires_at paired_at last_heartbeat_at metrics drain_requested_at drain_timeout_ms drained_at revoked_at created_at updated_at',
  compute_node_sessions: 'id node_id token_hash transport expires_at revoked_at created_at last_seen_at',
  repository_node_bindings: 'repository_id node_id target_node_id previous_node_id label_selector state binding_epoch notes_node_id updated_at',
  repository_node_volumes: 'repository_id node_id volume_kind volume_name created_at reclaim_pending updated_at',
  assistant_placements: 'owner node_id epoch generation turn state lease_expires_at affinity_until updated_at',
  assistant_placement_turns: 'owner turn state lease_expires_at updated_at',
  project_environments: 'repository_id generation state desired error started_at revision toolchain_pending',
  environment_operations: 'id repository_id action input state result',
  environment_operation_nodes: 'operation_id node_id binding_epoch',
  ssh_targets: 'id owner_project alias host port username host_key_sha256 auth sealed route jump_id allowed_roles allow_untrusted_pr public_key relay_node jump_host jump_port jump_username jump_host_key_sha256 verified verified_at',
  ssh_target_projects: 'repository_id target_id',
  assistant_homes: 'owner kind subject tenant generation binding_id service_role_id repositories bytes files measured_at over_limit active_at created_at',
  assistant_home_sealed: 'owner generation sealed_at reason bytes',
};

const nulColumn = (row: SourceRow) => Object.keys(row).find(column => typeof row[column] === 'string' && (row[column] as string).includes('\u0000'));

export const clusterEnvironmentsImport: ImportStep = {
  name: 'cluster-environments',
  read(source: DatabaseSync, earlier: ImportedTable[]): ImportedTable[] {
    const repositories = new Set(earlier.find(table => table.table === 'repositories')?.rows.map(row => String(row.id)));
    const written: Record<string, Set<string>> = {};
    const has = (table: string, key: unknown) => written[table]?.has(String(key)) ?? false;
    const repository = (column: string): Check => row => repositories.has(String(row[column])) ? undefined : `repository ${String(row[column])} was not imported`;
    const node = (...names: string[]): Check => row => {
      const missing = names.find(column => row[column] != null && !has('compute_nodes', row[column]));
      return missing ? `node ${String(row[missing])} was not imported` : undefined;
    };
    const all = (...checks: Check[]): Check => row => checks.map(check => check(row)).find(Boolean);

    const tables: [table: string, key: string[], order: string, check: Check][] = [
      ['compute_nodes', ['id'], 'id', () => undefined],
      ['compute_node_sessions', ['id'], 'id', node('node_id')],
      ['repository_node_bindings', ['repository_id'], 'repository_id', all(repository('repository_id'), node('node_id', 'target_node_id', 'previous_node_id'))],
      // Volumes are tracked on their node also after their project went (reclaim): no reference to check.
      ['repository_node_volumes', ['repository_id', 'node_id', 'volume_kind'], 'repository_id, node_id, volume_kind', () => undefined],
      ['assistant_placements', ['owner'], 'owner', node('node_id')],
      ['assistant_placement_turns', ['owner', 'turn'], 'owner, turn',
        row => has('assistant_placements', row.owner) ? undefined : `placement ${String(row.owner)} was not imported`],
      ['project_environments', ['repository_id'], 'repository_id', repository('repository_id')],
      ['environment_operations', ['id'], 'rowid', repository('repository_id')],
      ['environment_operation_nodes', ['operation_id'], 'operation_id',
        row => has('environment_operations', row.operation_id) ? undefined : `operation ${String(row.operation_id)} was not imported`],
      // Jump hosts before the targets that go through them.
      ['ssh_targets', ['id'], 'jump_id IS NOT NULL, id', row => (row.owner_project != null ? repository('owner_project')(row) : undefined)
        ?? (row.jump_id != null && !has('ssh_targets', row.jump_id) ? `jump host ${String(row.jump_id)} was not imported` : undefined)],
      ['ssh_target_projects', ['repository_id', 'target_id'], 'repository_id, target_id', row => repository('repository_id')(row)
        ?? (has('ssh_targets', row.target_id) ? undefined : `SSH target ${String(row.target_id)} was not imported`)],
      ['assistant_homes', ['owner'], 'owner', () => undefined],
      ['assistant_home_sealed', ['owner', 'generation'], 'owner, generation', () => undefined],
    ];

    return tables.flatMap(([table, key, order, check]): ImportedTable[] => {
      if (!hasSourceTable(source, table)) return [];
      const present = new Set((source.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(column => column.name));
      const kept = columns[table]!.split(' ').filter(column => present.has(column));
      const keys = written[table] = new Set<string>(), skipped: ImportedTable['skipped'] = [], rows: SourceRow[] = [];
      const read = source.prepare(`SELECT ${kept.join(',')} FROM ${table} ORDER BY ${order}`).all() as SourceRow[];
      for (const row of read) {
        const id = key.map(column => String(row[column])).join('/'), nul = nulColumn(row);
        const reason = nul ? `${nul} holds a NUL character` : check(row);
        if (reason) { skipped.push({ row: id, reason }); continue; }
        keys.add(id);
        rows.push({ ...row });
      }
      return [{ table, key, sourceRows: read.length, rows, skipped }];
    });
  },
};
