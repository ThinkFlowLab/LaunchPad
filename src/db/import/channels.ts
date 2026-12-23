import { digest } from '../../core/security.js';
import { oldValue } from '../old-sql.js';
import { restoreSequence } from './engine.js';
import type { DatabaseSync } from 'node:sqlite';
import type { ImportedTable, ImportStep } from './control.js';
import { hasSourceTable } from './convert.js';

// Chat channels (design/postgresql W6): connectors, the inbox and outbox, chats and their message ledger, history sync,
// summaries, resources, cards, group bindings and turns, chat timers and task results. The PostgreSQL tables keep the
// SQLite columns and values (times stay milliseconds, flags 0/1, sealed text unchanged), so rows move as they are. They
// are read lazily, table by table in this order, so a row whose parent was skipped is skipped too. What the stopped
// SQLite process held is released the way its start-up recovery would have: a claimed inbox row fails for inspection,
// a send under way is retried with its part receipts, a sync lease is dropped, a running turn or timer run is interrupted
// and a running task-result callback waits again.

type SourceRow = Record<string, unknown>;
type Convert = (row: SourceRow) => SourceRow | string;

const rowsPerBatch = 500, bytesPerBatch = 16 << 20;

/** The PostgreSQL columns (migration 0018); a column an older file lacks takes its default. */
const columns: Record<string, string> = {
  channel_credentials: 'id sealed',
  channel_connectors: 'id provider app_id installation_tenant bot_open_id application_type transport credential_ref enabled revision last_received_at last_error created_at connection_state app_name tenant_name app_name_source owner_tenant owner_tenants created_by',
  channel_inbox: 'id connector_id event_id dedup_key payload state error conversation_id message_id created_at context_revision chat_ref',
  channel_reactions: 'source_event state reaction_id attempts next_attempt last_error',
  channel_sessions: 'id connector_id installation_tenant actor_tenant actor_id chat_id thread_id project_id principal_id conversation_id last_message_at context_revision connector_revision',
  channel_bind_requests: 'challenge_hash connector_id subject expires_at oauth_state principal_id session_ref binding_ref confirmation_hash consumed_at identity_id superseded_at code_hash',
  channel_oauth_links: 'state_hash challenge_hash',
  channel_outbox: 'id connector_id idempotency_key source_event payload state attempts next_attempt last_error remote_message_id created_at profile_recipient_id profile_deferred_until delivery_class',
  channel_control_operations: 'id project_id receipt',
  channel_chats: 'id provider app_id installation_tenant chat_id chat_type connector_id state revision created_at last_received_at retention_days retained_after context_revision type_verified display_name',
  channel_audiences: 'chat_id revision verified_until checked_at members last_error',
  channel_employee_grants: 'id chat_id project_id principal_id role_id maintainer_id binding_id capabilities enabled revision created_at participation',
  channel_personal_owners: 'chat_id principal_id actor_id actor_tenant',
  channel_personal_tasks: 'task_id chat_id principal_id source_message command_id created_at',
  channel_messages: 'chat_id message_id sender_id sender_tenant sender_type message_type created_at updated_at observed_at source parent_id root_id thread_id deleted sensitive payload',
  channel_source_updates: 'chat_id message_id revision observed_at',
  channel_message_scopes: 'chat_id message_id project_id fence',
  channel_sync_jobs: 'id chat_id container_type container_id state page_token start_time end_time covered_until generation pages messages attempts next_attempt last_error lease_token lease_until updated_at',
  channel_sync_cursors: 'job_id generation token_hash',
  channel_sync_ranges: 'job_id generation start_time end_time',
  channel_chat_summaries: 'chat_id revision authorization_revision through_time through_id sources payload',
  channel_topic_summaries: 'id chat_id window_id authorization_fence topic_date start_time end_time first_message_id last_message_id window_start_time window_end_time window_first_message_id window_last_message_id message_count needs_refresh refresh_reason dirty_at created_at updated_at payload',
  channel_topic_summary_state: 'chat_id authorization_fence covered_time covered_message_id dirty_from dirty_to dirty_revision last_nightly_day last_run_at last_trigger last_status last_error attempts next_attempt updated_at',
  channel_resources: 'id chat_id message_id kind project_id fence payload',
  channel_resource_data: 'resource_id payload',
  channel_outbox_parts: 'outbox_id part payload state first_attempt remote_id',
  channel_user_names: 'connector_id tenant actor_id name refreshed_at',
  channel_chat_rosters: 'chat_id members refreshed_at attempted_at last_error',
  channel_interactive_cards: 'id connector_id chat_id chat_type remote_message_id outbox_id owner_kind owner_id fence spec state revision expires_at created_at updated_at',
  channel_service_bindings: 'id chat_id service_role_id scope principal_id configured_by participation enabled revision migrated_from created_at updated_at owner_id model_id prompt harness skill_bundle_ids skill_ids ssh_enabled ssh_target_ids web_search permissions',
  channel_service_turns: 'id chat_id binding_id binding_revision service_role_id source_message fence state reply error tool_calls created_at updated_at error_detail',
  channel_service_events: 'sequence turn_id type name created_at call_id started_at ended_at',
  channel_service_tasks: 'task_id binding_id chat_id source_message command_id created_at',
  channel_service_turn_messages: 'turn_id sequence payload outbox_id created_at',
  channel_turn_inputs: 'turn_id source_event chat_id needs_reply state created_at injected_at outbox_id',
  channel_schedules: 'id chat_id kind owner_id created_by name prompt timezone cron interval_ms run_at start_at state reason revision conversation_id next_at created_at updated_at',
  channel_schedule_runs: 'id schedule_id logical_key trigger scheduled_at state error schedule_revision message_id turn_id outbox_id started_by created_at updated_at',
  channel_task_results: 'id task_id state attempts next_attempt last_error outbox_id turn_id snapshot_key',
};

/** The first text column holding a NUL character, which PostgreSQL text refuses, or a binary value it would not take. */
const unfit = (row: SourceRow) => {
  const column = Object.keys(row).find(c => typeof row[c] === 'string' && (row[c] as string).includes('\u0000') || row[c] instanceof Uint8Array);
  return column ? `${column} holds ${row[column] instanceof Uint8Array ? 'binary data' : 'a NUL character'}` : undefined;
};

export const channelsImport: ImportStep = {
  name: 'channels',
  read(source: DatabaseSync, earlier: ImportedTable[]): ImportedTable[] {
    const skippedTasks = new Set(earlier.find(table => table.table === 'tasks')?.skipped.map(row => row.row));
    const taskExists = hasSourceTable(source, 'tasks') ? source.prepare('SELECT 1 FROM tasks WHERE id=?') : undefined;
    // Keys of rows read but not written, per table, filled as the tables before are written.
    const dropped: Record<string, Set<string>> = {};
    const lookups = new Map<string, ReturnType<DatabaseSync['prepare']> | undefined>();
    /** Whether the parent row (by its key values) came over. */
    const imported = (table: string, keyColumns: string[], values: unknown[]) => {
      const name = table + ':' + keyColumns.join(',');
      if (!lookups.has(name)) lookups.set(name, hasSourceTable(source, table) ? source.prepare(`SELECT 1 FROM ${table} WHERE ${keyColumns.map(c => c + '=?').join(' AND ')}`) : undefined);
      return !dropped[table]?.has(values.map(String).join('/')) && Boolean(lookups.get(name)?.get(...values as never[]));
    };
    const parent = (table: string, keyColumns: string[], values: unknown[]) =>
      imported(table, keyColumns, values) ? undefined : `${table} ${values.map(String).join('/')} was not imported`;
    const chat = (row: SourceRow) => parent('channel_chats', ['id'], [row.chat_id]);
    const task = (row: SourceRow) => skippedTasks.has(String(row.task_id)) || !taskExists?.get(String(row.task_id)) ? `task ${String(row.task_id)} was not imported` : undefined;
    const message = (row: SourceRow) => parent('channel_messages', ['chat_id', 'message_id'], [row.chat_id, row.message_id]);
    // A task-result callback the stopped process was running: a turn that already completed (or paused) is replayed or
    // resumed without spending an attempt; otherwise the interrupted attempt counts, as the start-up recovery decides.
    const turnState = hasSourceTable(source, 'channel_service_turns') ? source.prepare(`SELECT state FROM channel_service_turns
      WHERE id=? OR source_message=? OR source_message LIKE ? ORDER BY id=? DESC,created_at DESC,rowid DESC LIMIT 1`) : undefined;

    const tables: [table: string, key: string[], convert: Convert, copy?: boolean][] = [
      ['channel_credentials', ['id'], row => row],
      ['channel_connectors', ['id'], row => {
        if (row.owner_tenants === undefined) {
          const owner = typeof row.owner_tenant === 'string' ? row.owner_tenant.trim() : '';
          row.owner_tenants = owner ? JSON.stringify([owner]) : '[]';
        }
        return row;
      }],
      ['channel_inbox', ['id'], row => {
        // An event whose check the stopped process was running is inspected in the console, never submitted again.
        if (row.state === 'running') { row.state = 'failed'; row.error = 'interrupted_check_operation'; }
        return row;
      }],
      ['channel_reactions', ['source_event'], row => parent('channel_inbox', ['id'], [row.source_event]) ?? row],
      ['channel_sessions', ['id'], row => row],
      ['channel_bind_requests', ['challenge_hash'], row => row],
      ['channel_oauth_links', ['state_hash'], row => row],
      ['channel_outbox', ['id'], row => {
        if (row.state === 'sending') { row.state = 'retry'; row.last_error = 'delivery_interrupted'; }
        // Pre-profile rows stay explicitly unclassified; classifications are derived from trusted producer metadata later.
        return { ...row, delivery_class: row.delivery_class ?? 'legacy_unknown', profile_deferred_until: row.profile_deferred_until ?? 0, profile_recipient_id: row.profile_recipient_id ?? null };
      }],
      ['channel_control_operations', ['id'], row => row],
      ['channel_chats', ['id'], row => row],
      ['channel_audiences', ['chat_id'], row => chat(row) ?? row],
      ['channel_employee_grants', ['id'], row => chat(row) ?? row],
      ['channel_personal_owners', ['chat_id'], row => chat(row) ?? row],
      ['channel_personal_tasks', ['task_id'], row => task(row) ?? row],
      ['channel_messages', ['chat_id', 'message_id'], row => chat(row) ?? row, true],
      ['channel_source_updates', ['chat_id', 'message_id'], row => message(row) ?? row],
      ['channel_message_scopes', ['chat_id', 'message_id'], row => message(row) ?? row],
      ['channel_sync_jobs', ['id'], row => chat(row) ?? { ...row, lease_token: null, lease_until: 0 }],
      ['channel_sync_cursors', ['job_id', 'generation', 'token_hash'], row => parent('channel_sync_jobs', ['id'], [row.job_id]) ?? row],
      ['channel_sync_ranges', ['job_id', 'generation'], row => parent('channel_sync_jobs', ['id'], [row.job_id]) ?? row],
      ['channel_chat_summaries', ['chat_id'], row => chat(row) ?? row],
      ['channel_topic_summaries', ['id'], row => chat(row) ?? row],
      ['channel_topic_summary_state', ['chat_id'], row => chat(row) ?? row],
      ['channel_resources', ['id'], row => message(row) ?? row],
      ['channel_resource_data', ['resource_id'], row => parent('channel_resources', ['id'], [row.resource_id]) ?? row],
      ['channel_outbox_parts', ['outbox_id', 'part'], row => parent('channel_outbox', ['id'], [row.outbox_id]) ?? row],
      ['channel_user_names', ['connector_id', 'tenant', 'actor_id'], row => row],
      ['channel_chat_rosters', ['chat_id'], row => row],
      ['channel_interactive_cards', ['id'], row => chat(row) ?? row],
      ['channel_service_bindings', ['id'], row => chat(row) ?? row],
      ['channel_service_turns', ['id'], row => {
        if (row.state === 'running') { row.state = 'interrupted'; row.error = 'conversation_interrupted'; }
        return row;
      }],
      ['channel_service_events', ['sequence'], row => parent('channel_service_turns', ['id'], [row.turn_id]) ?? row],
      ['channel_service_tasks', ['task_id'], row => task(row) ?? row],
      ['channel_service_turn_messages', ['turn_id', 'sequence'], row => row],
      ['channel_turn_inputs', ['turn_id', 'source_event'], row => row],
      ['channel_schedules', ['id'], row => chat(row) ?? row],
      ['channel_schedule_runs', ['id'], row => {
        const missing = parent('channel_schedules', ['id'], [row.schedule_id]);
        if (missing) return missing;
        if (row.state === 'running') { row.state = 'failed'; row.error = 'channel_schedule_interrupted'; }
        return row;
      }],
      ['channel_task_results', ['id'], row => {
        const missing = task(row);
        if (missing) return missing;
        if (row.state === 'running') {
          const base = 'task_result:' + String(row.id), turn = turnState?.get(String(row.turn_id ?? ''), base, base + ':r%', String(row.turn_id ?? ''));
          const replay = turn && ['completed', 'paused'].includes(String(turn.state));
          Object.assign(row, { state: 'pending', next_attempt: 0 }, replay ? {} : { attempts: Number(row.attempts) + 1, last_error: 'task_result_interrupted' });
        }
        return row;
      }],
    ];

    return tables.flatMap(([table, key, convert, copy]): ImportedTable[] => {
      if (!hasSourceTable(source, table)) return [];
      const present = new Set((source.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(column => column.name));
      const kept = columns[table]!.split(' ').filter(column => present.has(column));
      const sourceRows = Number(source.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n), skipped: ImportedTable['skipped'] = [];
      const skip = dropped[table] = new Set<string>();
      function* batches(): Iterable<SourceRow[]> {
        let batch: SourceRow[] = [], bytes = 0;
        for (const read of source.prepare(`SELECT ${kept.join(',')} FROM ${table} ORDER BY rowid`).iterate()) {
          const id = key.map(column => String(read[column])).join('/'), bad = unfit(read);
          const row = bad ?? convert({ ...read });
          if (typeof row === 'string') { skip.add(id); skipped.push({ row: id, reason: row }); continue; }
          batch.push(row);
          bytes += typeof row.payload === 'string' ? row.payload.length : 0;
          if (batch.length === rowsPerBatch || bytes >= bytesPerBatch) { yield batch; batch = []; bytes = 0; }
        }
        if (batch.length) yield batch;
      }
      return [{ table, key, sourceRows, rows: [], batches, skipped, copy: copy ?? false }];
    });
  },
  async finish(sql, source) {
    // jsonb can reorder the keys in a result. Reuse an outbox entry or a sibling callback only when
    // its old digest proves it represents the exact task snapshot pending at cutover.
    if (hasSourceTable(source, 'channel_task_results') && hasSourceTable(source, 'tasks')) {
      const original = source.prepare('SELECT result FROM tasks WHERE id=?');
      let after = '';
      for (;;) {
        const pending = await sql`SELECT t.id, t.status, t.result, t.error_code, r.revision
          FROM (SELECT DISTINCT task_id FROM channel_task_results WHERE state='pending' AND task_id>${after}
            ORDER BY task_id LIMIT 100) e JOIN tasks t ON t.id=e.task_id
          LEFT JOIN task_records r ON r.task_id=t.id ORDER BY t.id`;
        if (!pending.length) break;
        for (const row of pending) {
          after = String(row.id);
          const before = original.get(after)?.result, current = oldValue(row.result);
          if (before === current || before === undefined) continue;
          const hash = (result: unknown) => digest(JSON.stringify([row.status, result, row.error_code, row.revision]));
          const oldHash = hash(before), newHash = hash(current);
          for (const prefix of ['task-result:', 'personal-task-result:', 'service-task-result:']) {
            const base = prefix + after + ':';
            await sql`UPDATE channel_outbox SET idempotency_key=${base + newHash} WHERE idempotency_key=${base + oldHash}`;
            if (prefix === 'service-task-result:')
              await sql`UPDATE channel_task_results SET snapshot_key=${base + newHash}
                WHERE task_id=${after} AND snapshot_key=${base + oldHash}`;
          }
        }
      }
    }
    const resultCursor = hasSourceTable(source, 'channel_result_cursor')
      ? Number(source.prepare('SELECT sequence FROM channel_result_cursor WHERE id=1').get()?.sequence ?? 0) : 0;
    await sql`UPDATE channel_result_cursor SET sequence=${resultCursor} WHERE id=1`;
    for (const [table, column] of [['channel_service_events', 'sequence'], ['channel_task_results', 'id']] as const) {
      await restoreSequence(sql, source, table, column);
    }
  },
};
