import type { DatabaseSync } from 'node:sqlite';
import type { ImportedTable, ImportStep } from './control.js';
import { hasSourceTable, importOptionalTime, importTime, notTime } from './convert.js';

// Event intake (design/postgresql W5): received deliveries, their receipts, the inbox, the tasks' event subscriptions and
// the external executors' tables. The rows are read lazily, table by table in this order, so a row whose parent was
// skipped (a delivery of a repository that did not come over, a subscription of a task that did not) is skipped too.
// A claim held by the stopped SQLite process is released: its inbox row waits again, its forward is retried.

type SourceRow = Record<string, unknown>;
type Convert = (row: SourceRow) => SourceRow | string;

const rowsPerBatch = 500, bytesPerBatch = 16 << 20;

/** The first text column holding a NUL character, which PostgreSQL text refuses. */
const nulColumn = (row: SourceRow) => Object.keys(row).find(column => typeof row[column] === 'string' && (row[column] as string).includes('\u0000'));

export const eventIntakeImport: ImportStep = {
  name: 'event-intake',
  read(source: DatabaseSync, earlier: ImportedTable[]): ImportedTable[] {
    const repositories = new Set(earlier.find(table => table.table === 'repositories')?.rows.map(row => String(row.id)));
    const skippedTasks = new Set(earlier.find(table => table.table === 'tasks')?.skipped.map(row => row.row));
    const taskExists = hasSourceTable(source, 'tasks') ? source.prepare('SELECT 1 FROM tasks WHERE id=?') : undefined;
    // Ids of rows read but not written, per table, filled as the tables before are written.
    const dropped: Record<string, Set<string>> = {};
    const exists = (table: string, column: string) => hasSourceTable(source, table) ? source.prepare(`SELECT 1 FROM ${table} WHERE ${column}=?`) : undefined;
    const deliveryExists = exists('deliveries', 'id'), clientExists = exists('external_clients', 'id'), subscriptionExists = exists('external_subscriptions', 'id');
    const imported = (table: string, lookup: ReturnType<typeof exists>, id: unknown) => !dropped[table]?.has(String(id)) && Boolean(lookup?.get(String(id)));
    const repository = (id: unknown) => repositories.has(String(id)) ? undefined : `repository ${String(id)} was not imported`;
    const time = (row: SourceRow, column: string) => importTime(row[column]) ?? notTime(column, row[column]);
    /** Converts the named time columns in place; returns the first failure. */
    const times = (row: SourceRow, columns: string[], optional: string[] = []) => {
      for (const column of columns) { const value = time(row, column); if (typeof value === 'string') return value; row[column] = value; }
      for (const column of optional) { const value = importOptionalTime(row[column]); if (!value) return notTime(column, row[column]); row[column] = value.value; }
      return undefined;
    };

    const tables: [table: string, key: string[], select: string, convert: Convert, copy: boolean][] = [
      ['deliveries', ['id'], 'SELECT *, rowid AS seq FROM deliveries ORDER BY rowid', row => {
        if (row.repository_id != null && repository(row.repository_id)) return repository(row.repository_id)!;
        row.payload = Buffer.from((row.payload ?? new Uint8Array()) as Uint8Array);
        return times(row, ['received_at'], ['payload_removed_at']) ?? row;
      }, false],
      ['processed_deliveries', ['account_id', 'endpoint_id', 'delivery_id'], 'SELECT * FROM processed_deliveries ORDER BY rowid', row => row, true],
      ['webhook_inbox', ['seq'], 'SELECT * FROM webhook_inbox ORDER BY seq', row => {
        if (!imported('deliveries', deliveryExists, row.delivery_record_id)) return `delivery ${String(row.delivery_record_id)} was not imported`;
        // Nobody processes it any longer: it waits at its queue's head again, as the old start-up recovery did.
        if (row.state === 'processing') row.state = 'pending';
        return { ...row, lease: null, lease_until: 0 };
      }, true],
      ['event_subscriptions', ['id'], 'SELECT *, rowid AS seq FROM event_subscriptions ORDER BY rowid', row => {
        if (skippedTasks.has(String(row.task_id)) || !taskExists?.get(String(row.task_id))) return `task ${String(row.task_id)} was not imported`;
        return repository(row.repository_id) ?? times(row, ['created_at', 'updated_at'], ['resolved_at']) ?? row;
      }, false],
      ['external_clients', ['id'], 'SELECT * FROM external_clients ORDER BY id', row => repository(row.repository_id) ?? times(row, ['created_at']) ?? row, false],
      ['external_grants', ['id'], 'SELECT * FROM external_grants ORDER BY id', row => {
        if (!imported('external_clients', clientExists, row.client_id)) return `client ${String(row.client_id)} was not imported`;
        // created_at stays the milliseconds the quota counts in.
        return times(row, [], ['expires_at']) ?? row;
      }, false],
      ['external_subscriptions', ['id'], 'SELECT * FROM external_subscriptions ORDER BY id', row => {
        if (!imported('external_clients', clientExists, row.client_id)) return `client ${String(row.client_id)} was not imported`;
        return repository(row.repository_id) ?? times(row, ['created_at']) ?? row;
      }, false],
      ['external_deliveries', ['id'], 'SELECT * FROM external_deliveries ORDER BY rowid', row => {
        if (!imported('external_subscriptions', subscriptionExists, row.subscription_id)) return `subscription ${String(row.subscription_id)} was not imported`;
        if (!imported('deliveries', deliveryExists, row.source_id)) return `delivery ${String(row.source_id)} was not imported`;
        // A send the stopped process had started is tried again; the receiver deduplicates by delivery id.
        if (row.state === 'sending') row.state = 'retry';
        return repository(row.repository_id) ?? times(row, ['created_at']) ?? row;
      }, false],
      ['external_event_cursors', ['client_id'], 'SELECT * FROM external_event_cursors ORDER BY client_id', row =>
        imported('external_clients', clientExists, row.client_id) ? row : `client ${String(row.client_id)} was not imported`, true],
      ['external_events', ['sequence'], 'SELECT * FROM external_events ORDER BY sequence', row => {
        if (!imported('deliveries', deliveryExists, row.source_id)) return `delivery ${String(row.source_id)} was not imported`;
        return repository(row.repository_id) ?? times(row, ['received_at']) ?? row;
      }, false],
    ];

    return tables.flatMap(([table, key, select, convert, copy]): ImportedTable[] => {
      if (!hasSourceTable(source, table)) return [];
      const sourceRows = Number(source.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n), skipped: ImportedTable['skipped'] = [];
      const skip = dropped[table] = new Set<string>();
      function* batches(): Iterable<SourceRow[]> {
        let batch: SourceRow[] = [], bytes = 0;
        for (const read of source.prepare(select).iterate()) {
          const id = key.map(column => String(read[column])).join('/'), nul = nulColumn(read);
          const row = nul ? `${nul} holds a NUL character` : convert({ ...read });
          if (typeof row === 'string') { skip.add(id); skipped.push({ row: id, reason: row }); continue; }
          batch.push(row);
          bytes += Buffer.isBuffer(row.payload) ? row.payload.length : 0;
          // Bodies still kept in their rows make a delivery batch heavy; it is cut by bytes as well as rows.
          if (batch.length === rowsPerBatch || bytes >= bytesPerBatch) { yield batch; batch = []; bytes = 0; }
        }
        if (batch.length) yield batch;
      }
      return [{ table, key, sourceRows, rows: [], batches, skipped, copy }];
    });
  },
  async finish(sql) {
    for (const [table, column] of [['deliveries', 'seq'], ['webhook_inbox', 'seq'], ['event_subscriptions', 'seq'], ['external_events', 'sequence']] as const) {
      await sql`SELECT setval(pg_get_serial_sequence(${table},${column}),
        greatest(coalesce(max(${sql(column)}),0),1),count(*)>0) FROM ${sql(table)}`;
    }
  },
};
