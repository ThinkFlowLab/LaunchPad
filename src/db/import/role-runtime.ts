import { cleanStoredRoleSession } from '../../roles/session-messages.js';
import type { ImportedTable, ImportStep } from './control.js';
import { hasSourceTable, importTime, notTime } from './convert.js';

const tables = [
  ['role_instances', ['id'], true],
  ['role_assignments', ['id'], true],
  ['long_execution_reports', ['run_id', 'threshold_ms'], false],
  ['role_conversations', ['id'], false],
  ['role_conversation_turns', ['id'], true],
  ['role_conversation_events', ['id'], true],
  ['role_conversation_operations', ['id'], true],
  ['service_roles', ['id'], false],
  ['service_role_own_tasks', ['id'], true],
  ['service_harness_sessions', ['id'], false],
  ['service_harness_events', ['id'], true],
  ['service_role_operations', ['id'], true],
] as const;

export const roleRuntimeImport: ImportStep = {
  name: 'role-runtime',
  // The last SQLite version moves assistants and retired harnesses to Pi in these rows at start; rows from before it
  // would come over unmoved.
  requires: ['migration:1337:assistants-on-pi', 'migration:1338:retire-process', 'migration:1339:retire-container-acp'],
  read(source) {
    return tables.flatMap(([table, key, copy]): ImportedTable[] => {
      if (!hasSourceTable(source, table)) return [];
      const orderedByRowid = table === 'role_assignments' || table === 'service_role_own_tasks';
      const projection = orderedByRowid ? '*, rowid AS seq' : '*';
      const order = orderedByRowid ? 'rowid' : key.join(',');
      const sourceRows = Number(source.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n);
      function* batches(): Iterable<Record<string, unknown>[]> {
        let batch: Record<string, unknown>[] = [];
        for (const row of source.prepare(`SELECT ${projection} FROM ${table} ORDER BY ${order}`).iterate()) {
          if (table === 'role_instances' || table === 'service_roles') {
            for (const column of table === 'role_instances' ? ['updated_at'] : ['created_at', 'updated_at']) {
              const date = importTime(row[column]);
              if (!date) throw new Error(`${table}: ${notTime(column, row[column])}`);
              row[column] = date.toISOString();
            }
          }
          if (table === 'role_instances' && typeof row.session === 'string') {
            row.session = cleanStoredRoleSession(row.session);
          }
          // A stopped SQLite process retains its replies and history. Its in-process holders no longer own these turns.
          if (table === 'role_conversations') {
            row.lease = null;
            row.lease_until = 0;
          } else if (table === 'role_conversation_turns' && row.state === 'running') {
            row.state = 'interrupted';
            row.error = 'engine_restart';
          } else if (table === 'service_role_own_tasks' && row.state === 'running') {
            row.state = 'failed';
            row.error = 'own_task_interrupted';
          } else if (table === 'long_execution_reports' && row.state === 'running') {
            row.state = 'pending';
          }
          batch.push(row);
          if (batch.length === 500) { yield batch; batch = []; }
        }
        if (batch.length) yield batch;
      }
      return [{ table, key: [...key], sourceRows, rows: [], batches, skipped: [], copy }];
    });
  },
  async finish(sql) {
    for (const [table, column] of [['role_assignments', 'seq'], ['role_conversation_events', 'id'],
      ['service_role_own_tasks', 'seq'], ['service_harness_events', 'id']] as const) {
      await sql`SELECT setval(pg_get_serial_sequence(${table},${column}),
        greatest(coalesce(max(${sql(column)}),0),1),count(*)>0) FROM ${sql(table)}`;
    }
  },
};
