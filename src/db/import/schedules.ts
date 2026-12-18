import { restoreSequence } from './engine.js';
import type { DatabaseSync } from 'node:sqlite';
import type { ImportedTable, ImportStep } from './control.js';
import { hasSourceTable } from './convert.js';

// Schedules and notifications (design/postgresql W7): plans, their occurrences and business runs, event subscriptions
// with the project event feed, the notification outbox and its attempts, command receipts, the audit trail, budgets and
// usage, and the report of the daily report plans moved to chat timers. Times stay milliseconds and specs JSON text, as
// SQLite kept them, so rows move unchanged. A row of a repository that did not come over is skipped, and so is a row
// whose occurrence or notification was. Nothing is claimed again: a lease the stopped process held runs out and is taken
// over (an occurrence) or reported unknown (a notification), as after a restart. A scheduled check's dispatch handoff
// (`schedule_dispatch_handoffs`) has no table any more; one the stopped process left undelivered is not carried over.
//
// Keep imported event ids in sync with the subscription cursors.

type SourceRow = Record<string, unknown>;

const nulColumn = (row: SourceRow) => Object.keys(row).find(column => typeof row[column] === 'string' && (row[column] as string).includes('\u0000'));

/** Each table with its key, its columns as 0021 names them, and the parent a row needs: [table, column] it names. */
const tables: [table: string, key: string[], columns: string, parent?: [table: string, column: string]][] = [
  ['schedules', ['id'], 'id tenant_id project_id creator_id owner_id maintainer_id actor_id kind approver_id authorization_revision grant_snapshot spec revision state reason next_at last_success created_at updated_at'],
  ['schedule_occurrences', ['id'], 'id schedule_id tenant_id project_id revision logical_key logical_at scheduled_at source snapshot authorization run_id state reason result lease lease_until attempts next_attempt started_at finished_at'],
  ['schedule_business_runs', ['id'], 'id occurrence_id workflow category state result created_at', ['schedule_occurrences', 'occurrence_id']],
  ['notification_subscriptions', ['id'], 'id tenant_id project_id principal_id spec revision state reason event_cursor created_at updated_at'],
  ['schedule_events', ['sequence'], 'sequence event_key project_id type incident payload created_at'],
  ['notification_outbox', ['id'], 'id tenant_id project_id destination_id schedule_id occurrence_id subscription_id subscription_revision actor_id authorization logical_key incident parent_id payload state attempts manual_retries next_attempt lease lease_until last_error remote_message_id created_at sent_at profile_recipient_id profile_deferred_until policy_deferred_until delivery_class'],
  ['notification_attempts', ['id'], 'id outbox_id attempt worker state error started_at finished_at authorization', ['notification_outbox', 'outbox_id']],
  ['schedule_operations', ['effect_key'], 'effect_key project_id result'],
  ['schedule_audit', ['id'], 'id project_id resource_id initiator actor_id authorization_revision revision source action detail created_at'],
  ['schedule_budgets', ['scope', 'scope_id', 'category'], 'scope scope_id category limits'],
  ['schedule_usage', ['scope', 'scope_id', 'category', 'day'], 'scope scope_id category day runs model_calls cost_micros notifications'],
  ['schedule_notification_slots', ['scope', 'scope_id', 'minute'], 'scope scope_id minute used'],
  ['notification_channel_limits', ['connector_id'], 'connector_id next_at'],
  ['schedule_migrations', ['schedule_id'], 'schedule_id project_id plan_name plan_state destination_id chat_id chat_type channel_schedule_id outcome reason detail created_at'],
];

export const schedulesImport: ImportStep = {
  name: 'schedules',
  read(source: DatabaseSync, earlier: ImportedTable[]): ImportedTable[] {
    const repositories = new Set(earlier.find(table => table.table === 'repositories')?.rows.map(row => String(row.id)));
    const written: Record<string, Set<string>> = {};
    return tables.flatMap(([table, key, list, parent]): ImportedTable[] => {
      if (!hasSourceTable(source, table)) return [];
      const columns = list.split(' '), keys = written[table] = new Set<string>(), skipped: ImportedTable['skipped'] = [], rows: SourceRow[] = [];
      const read = source.prepare(`SELECT * FROM "${table}" ORDER BY ${key.map(column => `"${column}"`).join(',')}`).all() as SourceRow[];
      for (const row of read) {
        const id = key.map(column => String(row[column])).join('/'), nul = nulColumn(row);
        const reason = nul ? `${nul} holds a NUL character`
          : columns.includes('project_id') && !repositories.has(String(row.project_id)) ? `repository ${String(row.project_id)} was not imported`
            : parent && !written[parent[0]]?.has(String(row[parent[1]])) ? `${parent[1]} ${String(row[parent[1]])} was not imported` : undefined;
        if (reason) { skipped.push({ row: id, reason }); continue; }
        keys.add(id);
        const defaults: Record<string, unknown> = table === 'notification_attempts' ? { authorization: '{}' }
          : table === 'notification_outbox' ? { profile_recipient_id: null, profile_deferred_until: 0, policy_deferred_until: 0, delivery_class: 'legacy_unknown' } : {};
        rows.push(Object.fromEntries(columns.map(column => [column, row[column] ?? (column in defaults ? defaults[column] : null)])));
      }
      return [{ table, key, sourceRows: read.length, rows, skipped }];
    });
  },
  async finish(sql, source) {
    for (const [table, column] of [['schedule_events', 'sequence'], ['notification_attempts', 'id'], ['schedule_audit', 'id']] as const) {
      await restoreSequence(sql, source, table, column);
    }
  },
};
