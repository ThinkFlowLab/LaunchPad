import type { DatabaseSync } from 'node:sqlite';
import type { ImportedTable, ImportStep } from './control.js';
import { hasSourceTable, importBool, importOptionalTime, importTime, notTime } from './convert.js';

// Models, metering and the public board (design/postgresql W8): models with their prices, project grants and catalog
// choices, the models.dev catalog snapshot, the request ledger, the retired Kanban's saved fields, and the public board's
// settings, consents, jobs, extensions and their runs. Rows are converted in parent order, so a row whose parent did not
// come over (a model of a repository that was not imported, a run of a skipped extension) is skipped too. The ledger is
// streamed through COPY. A build the stopped process was running stays `running`: the board service fails it as
// interrupted when it starts, as it did after a restart.

type SourceRow = Record<string, unknown>;
type Convert = (row: SourceRow) => SourceRow | string;

const rowsPerBatch = 1000;
const nulColumn = (row: SourceRow) => Object.keys(row).find(column => typeof row[column] === 'string' && (row[column] as string).includes('\u0000'));

// The catalog snapshot is the row the migration created; the import fills it once the tables are written (`finish`).
let catalogSnapshot: SourceRow | undefined;
// Adoptions of the wizard's default model an older release recorded before applying them (`service_model_adoptions`):
// applied in `finish`, as its start would have, once the service roles, settings and models are written.
let pendingAdoptions: SourceRow[] = [];

const requestColumns = ['id', 'task_id', 'repository_id', 'service_role_id', 'request_id', 'model_id', 'model_name', 'requested_at', 'finished_at',
  'http_status', 'state', 'input_tokens', 'output_tokens', 'cached_input_tokens', 'currency', 'input_per_million', 'output_per_million',
  'cache_per_million', 'cost', 'run_id', 'request_snapshot', 'response_snapshot', 'request_ref', 'response_ref', 'conversation_id', 'role_id',
  'source_message', 'external_key', 'accounting_source'];

export const boardModelsImport: ImportStep = {
  name: 'board-models',
  read(source: DatabaseSync, earlier: ImportedTable[]): ImportedTable[] {
    const repositories = new Set(earlier.find(table => table.table === 'repositories')?.rows.map(row => String(row.id)));
    const accounts = new Set(earlier.find(table => table.table === 'accounts')?.rows.map(row => String(row.id)));
    const skippedTasks = new Set(earlier.find(table => table.table === 'tasks')?.skipped.map(row => row.row));
    const taskExists = hasSourceTable(source, 'tasks') ? source.prepare('SELECT 1 FROM tasks WHERE id=?') : undefined;
    // Keys written per table, filled as the tables before are converted.
    const written: Record<string, Set<string>> = {};
    const has = (table: string, id: unknown) => written[table]?.has(String(id)) ?? false;
    const repository = (id: unknown) => repositories.has(String(id)) ? undefined : `repository ${String(id)} was not imported`;
    const time = (row: SourceRow, column: string) => {
      const value = importTime(row[column]) ?? notTime(column, row[column]);
      if (typeof value !== 'string') row[column] = value;
      return typeof value === 'string' ? value : undefined;
    };
    const optionalTime = (row: SourceRow, column: string) => {
      const value = importOptionalTime(row[column]);
      if (!value) return notTime(column, row[column]);
      row[column] = value.value;
      return undefined;
    };
    const pick = (row: SourceRow, columns: string[]) => Object.fromEntries(columns.map(column => [column, row[column] ?? null]));

    const tables: [table: string, key: string[], select: string, convert: Convert][] = [
      ['models', ['id'], 'SELECT * FROM models ORDER BY id', row => {
        if (row.repository_id != null && repository(row.repository_id)) return repository(row.repository_id)!;
        return time(row, 'updated_at') ?? { ...pick(row, ['id', 'repository_id', 'provider_name', 'api_url', 'model_name', 'api_key', 'version', 'updated_at']),
          restricted: importBool(row.restricted) };
      }],
      ['model_projects', ['model_id', 'repository_id'], 'SELECT * FROM model_projects ORDER BY model_id, repository_id', row =>
        !has('models', row.model_id) ? `model ${String(row.model_id)} was not imported` : repository(row.repository_id) ?? pick(row, ['model_id', 'repository_id'])],
      ['model_pricing', ['model_id'], 'SELECT * FROM model_pricing ORDER BY model_id', row => has('models', row.model_id)
        ? pick(row, ['model_id', 'currency', 'input_per_million', 'output_per_million', 'cache_per_million']) : `model ${String(row.model_id)} was not imported`],
      ['model_catalog_overrides', ['model_id'], 'SELECT * FROM model_catalog_overrides ORDER BY model_id', row => has('models', row.model_id)
        ? pick(row, ['model_id', 'mode', 'catalog_ref', 'capabilities', 'pricing', 'interface_type', 'auth_header']) : `model ${String(row.model_id)} was not imported`],
      ['board_fields', ['id'], 'SELECT * FROM board_fields ORDER BY id', row => pick(row, ['id', 'user_id', 'name'])],
      ['board_options', ['id'], 'SELECT * FROM board_options ORDER BY id', row => has('board_fields', row.field_id)
        ? pick(row, ['id', 'field_id', 'name', 'position']) : `field ${String(row.field_id)} was not imported`],
      ['board_values', ['user_id', 'repository_id', 'object_type', 'object_number', 'field_id'], 'SELECT * FROM board_values ORDER BY rowid', row => has('board_options', row.option_id)
        ? pick(row, ['user_id', 'repository_id', 'object_type', 'object_number', 'field_id', 'option_id']) : `option ${String(row.option_id)} was not imported`],
      ['board_views', ['id'], 'SELECT * FROM board_views ORDER BY id', row => pick(row, ['id', 'user_id', 'name', 'group_by', 'filters', 'hidden_columns'])],
      ['public_board_consents', ['account_id', 'repository_id'], 'SELECT * FROM public_board_consents ORDER BY account_id, repository_id', row =>
        accounts.has(String(row.account_id)) ? pick(row, ['account_id', 'repository_id']) : `account ${String(row.account_id)} was not imported`],
      ['public_board_jobs', ['account_id', 'repository_id'], 'SELECT * FROM public_board_jobs ORDER BY account_id, repository_id', row =>
        accounts.has(String(row.account_id)) ? pick(row, ['account_id', 'repository_id', 'generation', 'collected_generation', 'active_path', 'attempts',
          'next_attempt', 'last_error', 'last_collected_at', 'dirty_scopes', 'redaction_fingerprint']) : `account ${String(row.account_id)} was not imported`],
      ['public_board_settings', ['repository_id'], 'SELECT * FROM public_board_settings ORDER BY repository_id', row =>
        optionalTime(row, 'updated_at') ?? pick(row, ['repository_id', 'enabled', 'enabled_explicit', 'config_json', 'revision', 'updated_at', 'updated_by'])],
      ['public_board_extensions', ['id'], 'SELECT * FROM public_board_extensions ORDER BY id', row => time(row, 'created_at') ?? time(row, 'updated_at')
        ?? pick(row, ['id', 'repository_id', 'slug', 'title', 'sort_order', 'enabled', 'command', 'output_dir', 'routing_mode', 'revision', 'triggers_json',
          'runtime_json', 'next_scheduled_at', 'pending_trigger_json', 'pending_trigger_at', 'last_collected_at', 'last_status', 'last_error',
          'created_by', 'updated_by', 'created_at', 'updated_at'])],
      ['public_board_extension_runs', ['id'], 'SELECT * FROM public_board_extension_runs ORDER BY id', row => !has('public_board_extensions', row.extension_id)
        ? `extension ${String(row.extension_id)} was not imported`
        : time(row, 'created_at') ?? pick(row, ['id', 'extension_id', 'repository_id', 'mode', 'trigger_kind', 'trigger_ref', 'status', 'started_at',
          'finished_at', 'duration_ms', 'output_bytes', 'output_files', 'log_excerpt', 'preview_json', 'error_code', 'error_message', 'created_at'])],
    ];

    const converted = tables.flatMap(([table, key, select, convert]): ImportedTable[] => {
      if (!hasSourceTable(source, table)) return [];
      const keys = written[table] = new Set<string>(), skipped: ImportedTable['skipped'] = [], rows: SourceRow[] = [];
      const read = source.prepare(select).all() as SourceRow[];
      for (const row of read) {
        const id = key.map(column => String(row[column])).join('/'), nul = nulColumn(row);
        const result = nul ? `${nul} holds a NUL character` : convert({ ...row });
        if (typeof result === 'string') { skipped.push({ row: id, reason: result }); continue; }
        keys.add(key.length === 1 ? String(row[key[0]!]) : id);
        rows.push(result);
      }
      return [{ table, key, sourceRows: read.length, rows, skipped }];
    });

    pendingAdoptions = hasSourceTable(source, 'service_model_adoptions')
      ? source.prepare('SELECT model_id FROM service_model_adoptions ORDER BY rowid').all() as SourceRow[] : [];
    catalogSnapshot = hasSourceTable(source, 'model_catalog_snapshot')
      ? source.prepare('SELECT * FROM model_catalog_snapshot WHERE id=1').get() as SourceRow | undefined : undefined;

    // The ledger is the one large table: read in batches and copied. A request of a task that did not come over keeps its
    // cost without the task, as SQLite's ON DELETE SET NULL left it; one of a repository that did not is skipped.
    if (hasSourceTable(source, 'model_requests')) {
      const sourceRows = Number(source.prepare('SELECT count(*) AS n FROM model_requests').get()!.n), skipped: ImportedTable['skipped'] = [];
      function* batches(): Iterable<SourceRow[]> {
        let batch: SourceRow[] = [];
        for (const read of source.prepare('SELECT * FROM model_requests ORDER BY rowid').iterate() as Iterable<SourceRow>) {
          const id = String(read.id), nul = nulColumn(read), row = pick(read, requestColumns);
          const reason = nul ? `${nul} holds a NUL character` : row.repository_id != null ? repository(row.repository_id) : undefined;
          if (reason) { skipped.push({ row: id, reason }); continue; }
          if (row.task_id != null && (skippedTasks.has(String(row.task_id)) || !taskExists?.get(String(row.task_id)))) row.task_id = null;
          // COPY takes text: the times go as ISO text, which the sample comparison reads back the same way.
          const requested = importTime(row.requested_at), finished = importOptionalTime(row.finished_at);
          if (!requested) { skipped.push({ row: id, reason: notTime('requested_at', row.requested_at) }); continue; }
          if (!finished) { skipped.push({ row: id, reason: notTime('finished_at', row.finished_at) }); continue; }
          row.requested_at = requested.toISOString();
          row.finished_at = finished.value?.toISOString() ?? null;
          row.accounting_source ??= 'native';
          batch.push(row);
          if (batch.length === rowsPerBatch) { yield batch; batch = []; }
        }
        if (batch.length) yield batch;
      }
      converted.push({ table: 'model_requests', key: ['id'], sourceRows, rows: [], batches, skipped, copy: true });
    }
    return converted;
  },
  async finish(sql) {
    const adoptions = pendingAdoptions, row = catalogSnapshot;
    pendingAdoptions = []; catalogSnapshot = undefined;
    // The management assistant takes the default shared model it was to adopt, if it still has none and the model is
    // still the wizard's default.
    for (const { model_id: model } of adoptions) await sql`UPDATE service_roles SET model_id=${String(model)}, revision=revision+1, updated_at=now()
      WHERE id='management-assistant' AND model_id IS NULL AND EXISTS (SELECT 1 FROM models WHERE id=${String(model)} AND repository_id IS NULL)
        AND EXISTS (SELECT 1 FROM settings WHERE key='onboarding.model' AND value=to_jsonb(${String(model)}::text))`;
    if (!row) return;
    const fetched = importOptionalTime(row.fetched_at), attempted = importOptionalTime(row.last_attempt_at);
    await sql`UPDATE model_catalog_snapshot SET revision=${Number(row.revision ?? 0)}, fetched_at=${fetched?.value ?? null},
      last_attempt_at=${attempted?.value ?? null}, last_error=${(row.last_error as string | null) ?? null}, rejected=${Number(row.rejected ?? 0)},
      skipped=${Number(row.skipped ?? 0)}, data=${(row.data as string | null) ?? null} WHERE id=1`;
  },
};
