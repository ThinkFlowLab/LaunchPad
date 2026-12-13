import type { DatabaseSync } from 'node:sqlite';
import type { ImportedTable, ImportStep } from './control.js';
import { hasSourceTable, importOptionalTime, importTime, notTime } from './convert.js';

// The tables DigMate added on SQLite (design/postgresql W12b, db/migrations/control/0033_automation_eval_tokens.sql): the
// Actions schedule guard and the bot's workflow dispatches, project event triggers with their runs and workflow run
// metadata, evaluation runs, the board's OIDC and task data ingest, personal agent API tokens and the review publish
// pacing. Milliseconds, 0/1 flags and JSON text move unchanged; ISO text times become timestamptz.
//
// A row of a repository, evaluation set or parent row that did not come over is skipped, as its foreign key would refuse
// it; so is a token of a user or principal that did not. A revoked token is skipped: the last SQLite version deleted those
// at every start. An evaluation run the stopped process left running stays running; the start marks it interrupted.

type SourceRow = Record<string, unknown>;
/** Converts the row in place; a reason when it is skipped. */
type Convert = (row: SourceRow) => string | undefined;

const nulColumn = (row: SourceRow) => Object.keys(row).find(column => typeof row[column] === 'string' && (row[column] as string).includes('\u0000'));

export const automationImport: ImportStep = {
  name: 'automation',
  read(source: DatabaseSync, earlier: ImportedTable[]): ImportedTable[] {
    const ids = (table: string, column = 'id') => new Set(earlier.find(entry => entry.table === table)?.rows.map(row => String(row[column])));
    const repositories = ids('repositories'), sets = ids('eval_sets'), users = ids('users'), principals = ids('principals');
    const candidates = earlier.find(entry => entry.table === 'skill_candidates')?.acceptedKeys;
    const written: Record<string, Set<string>> = {};
    const has = (table: string, key: unknown) => written[table]?.has(String(key)) ?? false;
    const repository = (column: string) => (row: SourceRow) => repositories.has(String(row[column])) ? undefined : `repository ${String(row[column])} was not imported`;
    const pick = (row: SourceRow, columns: string) => Object.fromEntries(columns.split(/\s+/).map(column => [column, row[column] ?? null]));
    /** Converts the ISO time columns in place; `optional` ones may be empty. A reason when one is not a time. */
    const times = (row: SourceRow, required: string[], optional: string[] = []) => {
      for (const column of required) {
        const value = importTime(row[column]);
        if (!value) return notTime(column, row[column]);
        row[column] = value;
      }
      for (const column of optional) {
        const value = importOptionalTime(row[column]);
        if (!value) return notTime(column, row[column]);
        row[column] = value.value;
      }
      return undefined;
    };
    const inRepository = repository('repository_id'), inProject = repository('project_id');
    // A file from before event-branch detection lacks the column: its projects scan again at once, as the SQLite upgrade
    // forced, so the next scan fills it in before a workflow on a mismatching branch is dispatched.
    const rescan = hasSourceTable(source, 'actions_schedule_guard_workflows')
      && !source.prepare("SELECT 1 FROM pragma_table_info('actions_schedule_guard_workflows') WHERE name='event_branch_mismatch_jobs_json'").get();

    // [table, key, columns as 0033 names them, conversion, values of columns an older file lacks]; parents before children.
    const tables: [table: string, key: string[], columns: string, convert: Convert, defaults?: SourceRow][] = [
      ['actions_schedule_guard_settings', ['repository_id'], 'repository_id enabled grace_minutes cancel_late_duplicate excluded_workflows revision updated_by updated_at',
        row => inRepository(row) ?? times(row, ['updated_at'])],
      ['actions_schedule_guard_state', ['repository_id'], 'repository_id activated_at_ms default_branch last_scanned_sha last_scanned_at_ms next_scan_at_ms scan_needed '
        + 'account_type actions_permission contents_permission has_workflow_run_webhook has_push_webhook last_error lease lease_until updated_at',
        row => inRepository(row) ?? times(row, ['updated_at']) ?? void (rescan && Object.assign(row, { scan_needed: 1, last_scanned_sha: null, next_scan_at_ms: 0 }))],
      ['actions_schedule_guard_workflows', ['repository_id', 'workflow_path'], 'repository_id workflow_path workflow_basename workflow_name crons_json invalid_crons_json '
        + 'has_workflow_dispatch required_inputs_missing_default_json event_branch_mismatch_jobs_json has_concurrency concurrency_group cancel_in_progress '
        + 'has_schedule_guard parse_error first_seen_at_ms last_seen_sha updated_at',
        row => inRepository(row) ?? times(row, ['updated_at']), { event_branch_mismatch_jobs_json: '[]' }],
      ['actions_schedule_guard_dispatches', ['id'], 'id repository_id workflow_path workflow_basename default_branch cycle_key cycle_at_ms next_cycle_at_ms grace_minutes '
        + 'state reason bot_dispatch_id dispatch_run_id dispatch_html_url observed_run_id dispatched_at_ms dispatched_at last_late_check_at_ms created_at updated_at',
        row => inRepository(row) ?? times(row, ['created_at', 'updated_at'], ['dispatched_at'])],
      ['actions_schedule_guard_cancels', ['id'], 'id repository_id dispatch_id workflow_path cycle_key late_run_id late_run_created_at late_run_html_url dispatch_run_id '
        + 'dispatch_run_status dispatch_run_conclusion decision detail created_at updated_at',
        row => inRepository(row) ?? (has('actions_schedule_guard_dispatches', row.dispatch_id) ? undefined : `dispatch ${String(row.dispatch_id)} was not imported`)
          ?? times(row, ['created_at', 'updated_at'])],
      ['bot_workflow_dispatches', ['id'], 'id repository_id task_id trigger_id source dispatch_key workflow workflow_basename ref inputs_digest state run_id html_url '
        + 'dispatched_at_ms created_at updated_at',
        // The source a file from before the column lacks follows from the key's prefix, as every SQLite start derived it.
        row => inRepository(row) ?? times(row, ['created_at', 'updated_at']) ?? void (row.source === 'task'
          && (row.source = /^(schedule_guard|github_write):/.exec(String(row.dispatch_key))?.[1] ?? 'task')), { source: 'task' }],
      ['project_event_triggers', ['id'], 'id tenant_id project_id name event_type creator_id owner_id maintainer_id actor_id approver_id authorization_revision '
        + 'grant_snapshot spec revision state reason last_triggered_at created_at updated_at', row => inProject(row)],
      ['project_event_trigger_runs', ['id'], 'id trigger_id project_id dedup_key event_type delivery_id task_id status reason facts_json day created_at_ms created_at',
        row => inProject(row) ?? (has('project_event_triggers', row.trigger_id) ? undefined : `trigger ${String(row.trigger_id)} was not imported`)
          ?? times(row, ['created_at'])],
      ['workflow_run_metadata', ['repository_id', 'run_id'], 'repository_id run_id workflow_path workflow_name trigger_event head_branch updated_at_ms', row => inRepository(row)],
      ['eval_runs', ['id'], 'id repository_id set_id model_id model_name split status tasks_total tasks_scored tasks_skipped tasks_failed tasks_passed score_sum '
        + 'coverage complete valid error created_at created_by started_at finished_at',
        row => inRepository(row) ?? (sets.has(String(row.set_id)) ? undefined : `evaluation set ${String(row.set_id)} was not imported`)
          ?? times(row, ['created_at'], ['started_at', 'finished_at'])],
      ['eval_run_results', ['id'], 'id run_id task_id split status passed score layers observed error started_at finished_at',
        row => (has('eval_runs', row.run_id) ? undefined : `run ${String(row.run_id)} was not imported`) ?? times(row, ['started_at'], ['finished_at'])],
      ['eval_run_usage', ['id'], 'id run_id task_id model_id model_name request_id requested_at duration_ms http_status state input_tokens output_tokens '
        + 'cached_input_tokens currency input_per_million output_per_million cache_per_million cost error',
        row => (has('eval_runs', row.run_id) ? undefined : `run ${String(row.run_id)} was not imported`) ?? times(row, ['requested_at'])],
      ['skill_candidate_evals', ['id'], 'id candidate_id repository_id skill_id set_id model_id model_name split status baseline_version '
        + 'tasks_total tasks_skipped baseline_scored baseline_failed baseline_passed baseline_score_sum '
        + 'candidate_scored candidate_failed candidate_passed candidate_score_sum coverage baseline_complete '
        + 'candidate_complete baseline_valid candidate_valid error created_at created_by started_at finished_at',
        row => inRepository(row) ?? (sets.has(String(row.set_id)) ? undefined : 'evaluation set was not imported')
          ?? (candidates?.has(String(row.candidate_id)) ? undefined : 'candidate was not imported')
          ?? times(row, ['created_at'], ['started_at', 'finished_at'])],
      ['skill_candidate_eval_results', ['id'], 'id eval_id task_id split arm status passed score layers observed error started_at finished_at',
        row => (has('skill_candidate_evals', row.eval_id) ? undefined : 'evaluation was not imported') ?? times(row, ['started_at'], ['finished_at'])],
      ['skill_candidate_eval_usage', ['id'], 'id eval_id task_id arm model_id model_name request_id requested_at duration_ms http_status state '
        + 'input_tokens output_tokens cached_input_tokens currency input_per_million output_per_million '
        + 'cache_per_million cost error',
        row => (has('skill_candidate_evals', row.eval_id) ? undefined : 'evaluation was not imported') ?? times(row, ['requested_at'])],
      ['public_board_oidc_rules', ['id'], 'id repository_id name enabled workflow refs_json events_json environment path_prefix allow_overwrite trigger_extensions_json '
        + 'max_file_bytes last_used_at created_by updated_by created_at updated_at', row => inRepository(row) ?? times(row, ['created_at', 'updated_at'])],
      ['public_board_oidc_uploads', ['id'], 'id repository_id rule_id rule_name paths_json file_count total_bytes sha256 workflow_ref git_ref commit_sha event_name '
        + 'run_id run_attempt actor triggered_extensions_json created_at_ms created_at', row => inRepository(row) ?? times(row, ['created_at'])],
      ['public_board_task_data_rules', ['id'], 'id repository_id name enabled path_prefix allow_overwrite allowed_extensions_json max_file_bytes trigger_extensions_json '
        + 'last_used_at created_by updated_by created_at updated_at', row => inRepository(row) ?? times(row, ['created_at', 'updated_at'])],
      ['public_board_task_data_writes', ['id'], 'id repository_id rule_id rule_name task_id path bytes sha256 status error_code triggered_extensions_json created_at_ms '
        + 'created_at', row => inRepository(row) ?? times(row, ['created_at'])],
      ['agent_api_tokens', ['id'], 'id principal_id user_id name token_prefix token_hash token_encrypted scopes project_ids expires_at last_used_at revoked_at created_at',
        row => row.revoked_at != null ? 'revoked'
          : !users.has(String(row.user_id)) ? `user ${String(row.user_id)} was not imported`
            : !principals.has(String(row.principal_id)) ? `principal ${String(row.principal_id)} was not imported` : undefined],
      ['review_publish_state', ['repository_id', 'object_number'], 'repository_id object_number content_sha last_published_at recent_publishes updated_at',
        row => inRepository(row) ?? times(row, ['updated_at'])],
    ];

    return tables.flatMap(([table, key, columns, convert, defaults]): ImportedTable[] => {
      if (!hasSourceTable(source, table)) return [];
      const keys = written[table] = new Set<string>(), skipped: ImportedTable['skipped'] = [], rows: SourceRow[] = [];
      const read = source.prepare(`SELECT * FROM "${table}" ORDER BY ${key.map(column => `"${column}"`).join(',')}`).all() as SourceRow[];
      for (const original of read) {
        const id = key.map(column => String(original[column])).join('/'), nul = nulColumn(original), row = { ...defaults, ...original };
        const reason = nul ? `${nul} holds a NUL character` : convert(row);
        if (typeof reason === 'string') { skipped.push({ row: id, reason }); continue; }
        keys.add(id);
        rows.push(pick(row, columns));
      }
      return [{ table, key, sourceRows: read.length, rows, skipped }];
    });
  },
};
