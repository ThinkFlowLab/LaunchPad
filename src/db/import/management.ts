import { restoreSequence } from './engine.js';
import type { DatabaseSync } from 'node:sqlite';
import type { ImportedTable, ImportStep } from './control.js';
import { hasSourceTable, importTime, notTime } from './convert.js';

// Management commands, policies, conversations, messages and events, repository onboarding and the wizard's App manifest
// states (W4c). Times kept as ISO text become timestamptz; JSON documents stay text, as the tables keep them. Messages and
// start requests take their rowid as `seq`, the order SQLite's rowid gave them (the history cursor is that number).
const tables: { table: string; key: string[]; times: string[]; optionalTimes?: string[]; seq?: true }[] = [
  { table: 'management_policies', key: ['tenant_id'], times: [] },
  { table: 'management_commands', key: ['id'], times: ['created_at', 'updated_at'] },
  { table: 'management_conversations', key: ['id'], times: ['created_at'] },
  { table: 'management_messages', key: ['id'], times: ['created_at', 'updated_at'], seq: true },
  { table: 'management_events', key: ['sequence'], times: ['created_at'] },
  { table: 'onboarding_sessions', key: ['id'], times: ['created_at', 'updated_at'], optionalTimes: ['closed_at'] },
  { table: 'onboarding_plans', key: ['id'], times: ['created_at'] },
  { table: 'onboarding_applications', key: ['id'], times: ['confirmed_at'] },
  { table: 'onboarding_receipts', key: ['application_id', 'item'], times: ['updated_at'] },
  { table: 'onboarding_requests', key: ['id'], times: ['requested_at', 'updated_at'], optionalTimes: ['decided_at'], seq: true },
  { table: 'app_manifest_states', key: ['state'], times: [] },
];

function convert(table: string, row: Record<string, unknown>, times: string[], optional: string[]): string | null {
  for (const column of times) {
    const date = importTime(row[column]);
    if (!date) return notTime(column, row[column]);
    row[column] = date;
  }
  for (const column of optional) {
    if (row[column] === null || row[column] === undefined || row[column] === '') { row[column] = null; continue; }
    const date = importTime(row[column]);
    if (!date) return notTime(column, row[column]);
    row[column] = date;
  }
  // The approval flow is retired (#312): a command still waiting for it never runs, as the last SQLite start would have
  // ended it. A turn or an item that was running when SQLite stopped did not finish.
  if (table === 'management_commands' && row.state === 'awaiting_approval') {
    row.state = 'failed';
    row.result = JSON.stringify({ error: 'approval_retired', notice: '审批流程已取消，这条等待审批的命令没有执行；需要时请重新发起。' });
  } else if (table === 'management_messages' && (row.state === 'pending' || row.state === 'running')) row.state = 'interrupted';
  else if (table === 'onboarding_receipts' && row.state === 'running') { row.state = 'failed'; row.error = 'onboarding_item_interrupted'; }
  else if (table === 'app_manifest_states') {
    if (!['pending', 'exchanging', 'completed', 'failed'].includes(String(row.status))) return `status ${JSON.stringify(row.status)} is not a manifest state`;
    // A conversion that was under way when SQLite stopped never completed; GitHub's one-time code is spent or expired.
    if (row.status === 'exchanging') row.status = 'failed';
  }
  return null;
}

/** The columns PostgreSQL has, besides `seq`; a column an older file lacks imports as NULL (or its default). */
const columns: Record<string, string[]> = {
  management_policies: ['tenant_id', 'revision', 'approval_operations', 'role_fields'],
  management_commands: ['id', 'principal_id', 'tenant_id', 'project_id', 'channel', 'operation', 'target', 'arguments', 'expected_revision', 'idempotency_key',
    'parameter_hash', 'authorization_revision', 'execution_fence', 'source_conversation', 'source_message', 'state', 'result', 'before_revision', 'after_revision', 'created_at', 'updated_at'],
  management_conversations: ['id', 'principal_id', 'tenant_id', 'scope', 'created_at', 'title', 'title_revision', 'topic_key'],
  management_messages: ['id', 'conversation_id', 'source_message', 'input', 'state', 'authorization_revision', 'created_at', 'updated_at', 'input_hash', 'origin_kind'],
  management_events: ['sequence', 'message_id', 'type', 'data', 'created_at'],
  onboarding_sessions: ['id', 'repository_id', 'conversation_id', 'state', 'questions', 'created_by', 'created_at', 'updated_at', 'closed_by', 'closed_at'],
  onboarding_plans: ['id', 'session_id', 'repository_id', 'version', 'plan', 'message_id', 'created_by', 'created_at'],
  onboarding_applications: ['id', 'plan_id', 'repository_id', 'version', 'confirmed_by', 'confirmed_at', 'changes', 'options'],
  onboarding_receipts: ['application_id', 'item', 'position', 'state', 'error', 'detail', 'executed_by', 'attempts', 'updated_at'],
  onboarding_requests: ['id', 'repository_id', 'application_id', 'requested_by', 'requested_at', 'state', 'decided_by', 'decided_at', 'reason', 'decision', 'summary', 'updated_at'],
  app_manifest_states: ['state', 'user_id', 'account_id', 'endpoint_id', 'expires_at', 'status', 'scope_owner_id', 'mode', 'return_path'],
};
/** Columns a file may lack (added by later SQLite versions); they import as NULL. */
const later: Record<string, string[]> = {
  management_messages: ['input_hash', 'origin_kind'], management_conversations: ['title', 'title_revision', 'topic_key'], onboarding_requests: ['summary'],
  app_manifest_states: ['scope_owner_id', 'return_path'],
};

function read(source: DatabaseSync, entry: typeof tables[number]): ImportedTable | null {
  if (!hasSourceTable(source, entry.table)) return null;
  const order = entry.seq ? 'rowid' : entry.key.join(',');
  const found = source.prepare(`SELECT *${entry.seq ? ', rowid AS seq' : ''} FROM ${entry.table} ORDER BY ${order}`).all() as Record<string, unknown>[];
  const rows: Record<string, unknown>[] = [], skipped: ImportedTable['skipped'] = [];
  for (const raw of found) {
    const row: Record<string, unknown> = Object.fromEntries([...columns[entry.table]!, ...(entry.seq ? ['seq'] : [])].map(column => [column, raw[column]]));
    for (const column of later[entry.table] ?? []) row[column] ??= null;
    if (entry.table === 'management_messages') row.origin_kind ??= 'legacy_unknown';
    if (entry.table === 'app_manifest_states') row.mode ??= 'onboarding';
    const reason = convert(entry.table, row, entry.times, entry.optionalTimes ?? []);
    if (reason) skipped.push({ row: entry.key.map(column => String(row[column])).join(':'), reason });
    else rows.push(row);
  }
  return { table: entry.table, key: entry.key, sourceRows: found.length, rows, skipped };
}

export const managementImport: ImportStep = {
  name: 'management',
  read(source) {
    const read_ = tables.map(entry => read(source, entry)).filter((table): table is ImportedTable => !!table);
    // A message, event, plan or receipt whose parent was skipped would break its foreign key: it is skipped with it.
    const kept = (table: string, column: string) => new Set(read_.find(entry => entry.table === table)?.rows.map(row => String(row[column])) ?? []);
    const drop = (table: string, column: string, parent: string, parentColumn = 'id') => {
      const entry = read_.find(item => item.table === table), parents = kept(parent, parentColumn);
      if (!entry) return;
      entry.rows = entry.rows.filter(row => {
        if (row[column] === null || parents.has(String(row[column]))) return true;
        entry.skipped.push({ row: entry.key.map(key => String(row[key])).join(':'), reason: `${column} ${String(row[column])} is not imported` });
        return false;
      });
    };
    drop('management_messages', 'conversation_id', 'management_conversations');
    drop('management_events', 'message_id', 'management_messages');
    drop('onboarding_plans', 'session_id', 'onboarding_sessions');
    drop('onboarding_applications', 'plan_id', 'onboarding_plans');
    drop('onboarding_receipts', 'application_id', 'onboarding_applications');
    drop('onboarding_requests', 'application_id', 'onboarding_applications');
    return read_;
  },
  async finish(sql, source) {
    for (const [table, column] of [['management_messages', 'seq'], ['management_events', 'sequence'], ['onboarding_requests', 'seq']] as const) {
      await restoreSequence(sql, source, table, column);
    }
  },
};
