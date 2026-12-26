import {findOwnTask,pageOwnTasks} from '../service-roles/own-tasks.js';
import type { Row, Store } from '../storage/database.js';
import type { Manager } from '../projects/service.js';
import type { ManagementService } from '../management/service.js';
import type { ChannelService } from '../channels/service.js';
import type { ActorContext } from '../identity/authorization.js';
import { configuredRedactor } from '../core/redaction.js';
import { fail, fields, HttpError, text, type Json } from '../core/security.js';
import { TaskError } from '../agent/common.js';
import { readToolResult } from '../agent/tool-results.js';
import { logContent, readDevelopmentCandidate, taskInput } from '../storage/payloads.js';
import { dispatchUpdateDataPg, resolvedWakeEvents } from '../storage/dispatch-payloads.js';
import { historyBodyCharactersSql, historyBodyNeedsSourceSql } from '../storage/history-bodies.js';
import { traceClean, traceSource } from '../tasks/trace.js';
import { oldRow, oldRows } from '../tasks/repo/shape.js';
import { oldSql } from '../db/old-sql.js';
import { readDispatchThread, type DispatchThread } from '../dispatch/threads.js';
import {
  consolidationRunRetentionWindow,
  projectDispatchRetentionWindow,
  retentionSettings,
} from '../storage/retention.js';
import {
  readProjectNote,
  searchProjectNotes,
} from './project.js';
import { memoryAuthorize } from './access.js';
import { migrateLegacyProjectMemories } from './migration.js';
import { bindingScope } from '../channels/service-bindings.js';
import { queryTopicSummaries } from '../channels/topic-summaries.js';
import { managementAssistant } from '../service-roles/roles.js';
import { permitsTool, type RolePermissions } from '../roles/permissions.js';
import {
  listConsolidationRuns,
  type ConsolidationFileChange,
} from './consolidation-storage.js';
import {
  AssistantMemoryStaging,
  ProjectNotesStaging,
  type AssistantHomeAccessor,
  type ConsolidationMutationTracker,
} from './consolidation-staging.js';
import { channelAll, channelGet } from '../channels/repo.js';
import { applicationAllowsTenant } from '../channels/applications.js';

export type { AssistantHomeAccessor, ConsolidationMutationTracker };

const fn = (name: string, description: string, properties: Json, required: string[] = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
});

const DEFAULT_RECORD_CHARS = 16_000;
const MAX_RECORD_CHARS = 64_000;

export const finishConsolidationTool = fn(
  'finish_consolidation',
  'Atomically commit all staged memory changes and finish this memory consolidation pass with a concise factual summary of what you reviewed, verified, changed, merged, or deleted. Staged edits, moves, and deletions are NOT persisted until finish_consolidation succeeds; if this run fails, is cancelled, or ends without calling finish_consolidation, all staged changes are discarded.',
  {
    summary: { type: 'string', maxLength: 4000, description: 'Concise factual summary of consolidation findings, historical verifications, and actions taken.' },
    changed_files: { type: 'array', items: { type: 'string', maxLength: 500 }, maxItems: 500, description: 'Optional list of memory file paths created, updated, or moved.' },
    deleted_files: { type: 'array', items: { type: 'string', maxLength: 500 }, maxItems: 500, description: 'Optional list of memory file paths deleted.' },
    notes: { type: 'string', maxLength: 2000, description: 'Optional open caveats, unverified points, or observations for future passes.' },
  },
  ['summary'],
);

const listConsolidationRunsTool = fn(
  'list_consolidation_runs',
  'List prior memory consolidation runs for this scope (newest first) with status, timestamps, changed/deleted files, summaries, pagination metadata (total, has_more, next_offset), and rolling retention metadata (retention_days, pruned_before).',
  {
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  },
);

export const projectConsolidationTools = [
  readToolResult,
  fn('list_project_notes', 'List files and directories in shared project notes (../notes/). Defaults to listing the full recursive tree.', {
    directory: { type: 'string', description: 'Optional relative directory inside ../notes/ (empty string for root).' },
    include_deleted: { type: 'boolean', description: 'Include soft-deleted notes still present in .write-history (default false).' },
    recursive: { type: 'boolean', description: 'List all subdirectories recursively (default true).' },
  }),
  fn('search_project_memory', 'Search shared project notes in ../notes/ by filename, path, or UTF-8 text content with excerpt previews.', {
    query: { type: 'string', maxLength: 200 },
    path: { type: 'string', description: 'Optional relative path prefix inside ../notes/.' },
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  }),
  fn('read_project_memory', 'Read one project note file revision from ../notes/ by file id or relative path, with character pagination.', {
    id: { type: 'string', description: 'File id (e.g. f:...) or relative path inside ../notes/.' },
    revision: { type: 'integer', minimum: 1 },
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: MAX_RECORD_CHARS },
  }, ['id']),
  fn('read_project_note_versions', 'List revision history of one project note file by id or relative path.', {
    id: { type: 'string' },
  }, ['id']),
  fn('save_project_note', 'Stage creating or updating a durable UTF-8 project note file in ../notes/ (committed atomically only when finish_consolidation succeeds; automatically redacts credentials and rejects ephemeral process artifacts such as pr-*-body.md, issue-*-pr-body*.md, comment-patch.json, raw logs, scripts, or images). Pass expected_revision when updating an existing note. HARD RULE: Before writing any normative claim about human reviewer/maintainer acceptance, rejection, preferences, or rule exemptions/downgrades, you MUST verify the actual human review text via historical tasks or dispatch threads and include the YYYY-MM-DD date, PR/Issue number, and record reference—never infer review outcomes from leftover drafts or task self-reports; mark uncertain claims as unverified instead of guessing.', {
    path: { type: 'string', description: 'Relative path inside ../notes/ (e.g. INDEX.md or guides/testing.md).' },
    id: { type: 'string', description: 'Optional stable file id when updating an existing note.' },
    content: { type: 'string', description: 'Complete UTF-8 content to write (at most 256 KiB).' },
    expected_revision: { type: 'integer', minimum: 0, description: 'Optimistic concurrency revision (0 for new file, current revision for updates).' },
  }, ['content']),
  fn('move_project_note', 'Stage moving or renaming an existing project note file in ../notes/ (committed atomically only when finish_consolidation succeeds; rejects ephemeral process artifact destinations).', {
    id: { type: 'string', description: 'File id or current relative path.' },
    path: { type: 'string', description: 'New relative path inside ../notes/.' },
    expected_revision: { type: 'integer', minimum: 1 },
  }, ['id', 'path', 'expected_revision']),
  fn('delete_project_note', 'Stage soft-deleting an obsolete, redundant, or unverified one-off draft/scratchpad/script file in ../notes/ (committed atomically only when finish_consolidation succeeds; revision history remains recoverable in .write-history). Always delete unverified leftover drafts/temp scripts directly instead of promoting them into long-term guidelines.', {
    id: { type: 'string', description: 'File id or relative path inside ../notes/.' },
    path: { type: 'string', description: 'Relative path inside ../notes/ (alternative to id).' },
    expected_revision: { type: 'integer', minimum: 1, description: 'Optional optimistic concurrency revision.' },
  }),
  fn('list_project_tasks', 'List all historical tasks of this project with optional status, kind, date range, and keyword filters (paginated, newest first).', {
    status: { type: 'string', maxLength: 64 },
    kind: { type: 'string', maxLength: 64 },
    since: { type: 'string', maxLength: 64, description: 'ISO timestamp lower bound on updated_at.' },
    until: { type: 'string', maxLength: 64, description: 'ISO timestamp upper bound on updated_at.' },
    query: { type: 'string', maxLength: 200, description: 'Substring filter against task id, object number, summary, or error_code.' },
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  }),
  fn('read_project_task', 'Read full details of one task in this project: detail (default), contract, result, runs, or logs (reconstructed from trajectory files).', {
    task_id: { type: 'string' },
    section: { type: 'string', enum: ['detail', 'contract', 'result', 'runs', 'logs'] },
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 100 },
  }, ['task_id']),
  fn('list_task_records', 'List task history for one project task with optional run/type filters and ID pagination. For an event marked body_omitted, use its ref with read_task_record.', {
    task_id: { type: 'string' },
    run_id: { type: 'string' },
    types: { type: 'array', items: { type: 'string', maxLength: 64 }, maxItems: 32 },
    after: { type: 'integer', minimum: 0, description: 'Return records with id > after (ascending).' },
    before: { type: 'integer', minimum: 1, description: 'Return records with id < before (descending).' },
    limit: { type: 'integer', minimum: 1, maximum: 100 },
  }, ['task_id']),
  fn('read_task_record', 'Read full reconstructed content of any task trace reference (task:<id>, contract:revision:<n>, task_history:<id>, task_runs:<id>:context|config, task_tools:<id>, task_logs:<id>, github_effects:<id>, model_requests:<id>:request|response, role_snapshots:<sha>) with character pagination.', {
    task_id: { type: 'string' },
    ref: { type: 'string', maxLength: 200 },
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: MAX_RECORD_CHARS },
  }, ['task_id', 'ref']),
  fn('list_dispatch_threads', 'List Object Manager dispatch threads of this project (Issue/PR/release/actions/schedule), including both stored thread headers and event-backed threads reconstructed from retained dispatch_events (such as read-only filtered events), ordered by latest effective activity with pagination and rolling retention cutoffs.', {
    object_type: { type: 'string', maxLength: 64 },
    object_number: { type: 'integer', minimum: 1, description: 'Optional Issue/PR number filter.' },
    updated_after: { type: 'string', maxLength: 64, description: 'ISO timestamp lower bound on effective last_activity_at (max of thread updated_at and latest retained event created_at).' },
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  }),
  fn('read_dispatch_thread', 'Read one Object Manager dispatch thread (rolling summary, decision turns) and its paginated dispatch_events. Also resolves unprefixed shorthand keys within this project (e.g. "issue:91") and returns retained dispatch_events directly even when the stored thread header is absent (pruned or filtered-only), along with rolling retention cutoffs.', {
    thread_key: { type: 'string', maxLength: 240 },
    include_events: { type: 'boolean', description: 'Include dispatch_events for this thread (default true).' },
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  }, ['thread_key']),
  listConsolidationRunsTool,
  finishConsolidationTool,
];

const assistantMemoryFileTools = [
  fn('list_files', 'List files and subdirectories in ~/memory/ (or another read-only subdirectory under ~). Does not follow symlinks.', {
    path: { type: 'string', description: 'Directory path under ~ (default "~/memory").' },
    recursive: { type: 'boolean', description: 'List files recursively (default true).' },
  }),
  fn('read_file', 'Read a UTF-8 file under ~/memory/ (or non-sensitive files under ~) with optional character pagination.', {
    path: { type: 'string', description: 'Path under ~/memory/ (e.g. "~/memory/INDEX.md").' },
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: MAX_RECORD_CHARS },
  }, ['path']),
  fn('write_file', 'Stage creating or replacing a UTF-8 Markdown memory file strictly inside ~/memory/ (committed atomically only when finish_consolidation succeeds; writes outside ~/memory/ are refused; automatically redacts credentials). HARD RULE: Before writing any normative claim about human decisions, reviewer/maintainer preferences, or rule exemptions/downgrades, verify the actual human statement in historical messages/conversations/tasks and include the YYYY-MM-DD date and source reference—never infer external outcomes from leftover drafts or self-reports; mark uncertain points as unverified.', {
    path: { type: 'string', description: 'Path strictly inside ~/memory/ (e.g. "~/memory/INDEX.md" or "~/memory/preferences.md").' },
    content: { type: 'string', description: 'Complete UTF-8 text content to save (at most 256 KiB).' },
  }, ['path', 'content']),
  fn('delete_file', 'Stage deleting a redundant, obsolete, or unverified one-off draft file or subdirectory strictly inside ~/memory/ (committed atomically only when finish_consolidation succeeds; deleting ~/memory itself or anything outside ~/memory/ is refused).', {
    path: { type: 'string', description: 'Path strictly inside ~/memory/ to delete.' },
  }, ['path']),
];

const ledgerHistoryTools = [
  fn('search_conversation_history', 'Search or paginate the full local Feishu conversation message ledger (excludes recalled and sensitive messages, strictly within current retention and fence).', {
    chat_id: { type: 'string', description: 'Optional chat id (required for personal assistant only when multiple bound private chats exist).' },
    message_id: { type: 'string' },
    sender_id: { type: 'string' },
    reply_to: { type: 'string' },
    thread_id: { type: 'string' },
    from: { type: 'integer', minimum: 0, description: 'Epoch ms lower bound on created_at.' },
    to: { type: 'integer', minimum: 0, description: 'Epoch ms upper bound on created_at.' },
    keyword: { type: 'string', maxLength: 200 },
    cursor: { type: 'string' },
    direction: { type: 'string', enum: ['older'] },
    limit: { type: 'integer', minimum: 1, maximum: 100 },
  }),
  fn('read_conversation_message', 'Read the full text of one local Feishu message (non-recalled, non-sensitive) with character pagination.', {
    chat_id: { type: 'string', description: 'Optional chat id (for personal assistant with multiple bound private chats).' },
    message_id: { type: 'string' },
    part: { type: 'string', enum: ['content', 'resources'] },
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: MAX_RECORD_CHARS },
  }, ['message_id']),
  fn('read_conversation_summary', 'Query local structured topic summaries of the Feishu chat by optional time range, participant, or keyword (newest first, cursor-paginated). Summaries are derived navigation aids; verify facts against original messages.', {
    chat_id: { type: 'string', description: 'Optional chat id (for personal assistant with multiple bound private chats).' },
    from: { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'string', maxLength: 64 }], description: 'Optional lower time bound: epoch ms, local date YYYY-MM-DD, or ISO-8601 timestamp.' },
    to: { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'string', maxLength: 64 }], description: 'Optional upper time bound: epoch ms, local date YYYY-MM-DD, or ISO-8601 timestamp.' },
    participant: { type: 'string', maxLength: 200, description: 'Optional participant open_id or display name substring.' },
    keyword: { type: 'string', maxLength: 200, description: 'Optional case-insensitive keyword matching topic summary fields.' },
    cursor: { type: 'string', maxLength: 512, description: 'Pagination cursor returned by a previous call.' },
    limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum topics to return (default 15, max 50).' },
  }),
];

const ownTaskReadTools = [
  fn('list_own_tasks', 'List all historical independent own tasks visible under the current fence (newest first, paginated).', {
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  }),
  fn('read_own_task', 'Read full instructions and conclusions of one visible independent own task.', {
    task_id: { type: 'string' },
  }, ['task_id']),
];

const scopedProjectReadTools = [
  fn('list_projects', 'List projects currently accessible in this assistant scope (read-only).', {}),
  fn('list_project_tasks', 'List historical tasks of one accessible project (read-only).', {
    repository: { type: 'string', description: 'Repository full name (owner/name) or project id.' },
    status: { type: 'string', maxLength: 64 },
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  }, ['repository']),
  fn('read_project_task', 'Read one task of an accessible project (read-only).', {
    repository: { type: 'string' },
    task_id: { type: 'string' },
    section: { type: 'string', enum: ['detail', 'contract', 'result', 'runs', 'logs'] },
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  }, ['repository', 'task_id']),
  fn('search_project_memory', 'Search shared project notes (../notes/) of one accessible project (read-only).', {
    repository: { type: 'string' },
    query: { type: 'string', maxLength: 200 },
    path: { type: 'string' },
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  }, ['repository']),
  fn('read_project_memory', 'Read one shared project note of an accessible project (read-only).', {
    repository: { type: 'string' },
    id: { type: 'string' },
    revision: { type: 'integer', minimum: 1 },
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: MAX_RECORD_CHARS },
  }, ['repository', 'id']),
];

export function groupConsolidationTools(permissions: RolePermissions) {
  const canReadTasks = permitsTool(permissions, 'list_project_tasks');
  const canReadMemory = permissions.project_memory !== 'none';
  return [
    readToolResult,
    ...assistantMemoryFileTools,
    ...ledgerHistoryTools,
    fn('list_chat_members', 'List cached members of this Feishu group (open_id and display name when cached).', {
      query: { type: 'string', maxLength: 100 },
      offset: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
    }),
    ...ownTaskReadTools,
    scopedProjectReadTools[0]!,
    ...(canReadTasks ? [scopedProjectReadTools[1]!, scopedProjectReadTools[2]!] : []),
    ...(canReadMemory ? [scopedProjectReadTools[3]!, scopedProjectReadTools[4]!] : []),
    listConsolidationRunsTool,
    finishConsolidationTool,
  ];
}

export const personalConsolidationTools = [
  readToolResult,
  ...assistantMemoryFileTools,
  fn('list_management_conversations', 'List all your Web console and Feishu management conversations accessible under your current scope and authorization revision (newest first).', {
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  }),
  fn('read_management_conversation', 'Read messages and optional step events of one management conversation under your current authorization revision (paginated).', {
    conversation_id: { type: 'string' },
    include_events: { type: 'boolean', description: 'Include management_events for returned messages (default true).' },
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  }, ['conversation_id']),
  fn('list_feishu_private_chats', 'List your currently active bound Feishu private chats accessible in this scope.', {}),
  ...ledgerHistoryTools,
  ...ownTaskReadTools,
  ...scopedProjectReadTools,
  listConsolidationRunsTool,
  finishConsolidationTool,
];

export function createMutationTracker(): ConsolidationMutationTracker {
  const changedMap = new Map<string, ConsolidationFileChange>();
  const deletedMap = new Map<string, ConsolidationFileChange>();
  return {
    recordChanged(entry) {
      deletedMap.delete(entry.path);
      changedMap.set(entry.path, entry);
    },
    recordDeleted(entry) {
      changedMap.delete(entry.path);
      deletedMap.set(entry.path, entry);
    },
    changed: () => [...changedMap.values()].sort((a, b) => a.path.localeCompare(b.path)),
    deleted: () => [...deletedMap.values()].sort((a, b) => a.path.localeCompare(b.path)),
  };
}

function parseJsonSafe(raw: unknown, fallback: any = null): any {
  if (typeof raw !== 'string' || !raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

async function readPagedTasks(
  store: Store,
  repositoryId: string,
  input: Json,
): Promise<Json> {
  fields(input, ['repository', 'status', 'kind', 'since', 'until', 'query', 'offset', 'limit']);
  const offset = input.offset === undefined ? 0 : Number(input.offset);
  const limit = input.limit === undefined ? 20 : Number(input.limit);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    fail(400, 'invalid_pagination');
  }
  // The bounds are timestamps; an unreadable one is the caller's error, not a database one.
  const bound = (value: unknown, name: string): string | null => {
    if (typeof value !== 'string' || !value.trim()) return null;
    const time = Date.parse(value.trim());
    return Number.isNaN(time) ? fail(400, 'invalid_arguments', name) : new Date(time).toISOString();
  };
  const since = bound(input.since, 'since'), until = bound(input.until, 'until');
  const where = ['repository_id=?'];
  const args: (string | number | null)[] = [repositoryId];
  if (typeof input.status === 'string' && input.status.trim()) { where.push('status=?'); args.push(input.status.trim()); }
  if (typeof input.kind === 'string' && input.kind.trim()) { where.push('kind=?'); args.push(input.kind.trim()); }
  if (since) { where.push('updated_at>=?::timestamptz'); args.push(since); }
  if (until) { where.push('updated_at<=?::timestamptz'); args.push(until); }
  if (typeof input.query === 'string' && input.query.trim()) {
    const q = `%${input.query.trim().toLowerCase()}%`;
    where.push("(lower(summary) LIKE ? OR lower(id) LIKE ? OR coalesce(object_number::text,'') LIKE ? OR lower(coalesce(error_code,'')) LIKE ?)");
    args.push(q, q, q, q);
  }
  const clause = where.join(' AND ');
  // The page and its total in one statement; tasks_repo_created serves the order.
  const rows = await oldSql(store.pg).all(
    `SELECT id,kind,status,phase,object_number,attempt,priority,summary,error_code,source_task_id,created_at,updated_at,
       count(*) OVER () AS total
     FROM tasks WHERE ${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    ...args, limit, offset,
  );
  const total = rows.length ? Number(rows[0]!.total) : offset ? Number((await oldSql(store.pg).get(`SELECT count(*)::int AS n FROM tasks WHERE ${clause}`, ...args))?.n ?? 0) : 0;
  const redactor = configuredRedactor(store);
  return {
    tasks: rows.map(r => redactor.clean(traceClean({
      task_id: r.id,
      kind: r.kind,
      status: r.status,
      phase: r.phase,
      object_number: r.object_number ?? null,
      attempt: r.attempt,
      priority: r.priority ?? null,
      summary: r.summary ?? null,
      error_code: r.error_code ?? null,
      source_task_id: r.source_task_id ?? null,
      created_at: r.created_at,
      updated_at: r.updated_at,
    }))),
    total,
    next_offset: offset + rows.length < total ? offset + rows.length : null,
  };
}

async function readOneTask(
  store: Store,
  repositoryId: string,
  input: Json,
): Promise<Json> {
  fields(input, ['repository', 'task_id', 'section', 'offset', 'limit']);
  const taskId = text(input.task_id, 128);
  const sql = store.pg.sql;
  const [found] = await sql`SELECT * FROM tasks WHERE id=${taskId} AND repository_id=${repositoryId}`;
  if (!found) return { error: 'task_not_found' };
  const task: Row = oldRow(found);
  const section = typeof input.section === 'string' ? input.section : 'detail';
  const offset = input.offset === undefined ? 0 : Number(input.offset);
  const limit = input.limit === undefined ? 30 : Number(input.limit);
  if (!['detail', 'contract', 'result', 'runs', 'logs'].includes(section)) fail(400, 'invalid_arguments');
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail(400, 'invalid_pagination');

  const redactor = configuredRedactor(store);
  const clean = (value: unknown) => redactor.clean(traceClean(value));
  const [record] = oldRows(await sql`SELECT * FROM task_records WHERE task_id=${taskId}`) as Row[];

  if (section === 'contract') {
    const candidate = await readDevelopmentCandidate(store, taskId);
    const inputValue = parseJsonSafe(task.input);
    return clean({
      task_id: taskId,
      revision: record?.revision ?? null,
      contract: parseJsonSafe(record?.contract),
      candidate,
      input: inputValue === null ? null : await resolvedWakeEvents(store, taskInput(store, inputValue)),
    });
  }
  if (section === 'result') {
    // A write's time is that of its first timeline row; github_effects keeps none of its own.
    const effects = oldRows(await sql`SELECT e.id,e.kind,e.state,e.request,e.response,
        (SELECT min(h.created_at) FROM task_history h WHERE h.task_id=e.task_id AND h.type='publication' AND h.source_ref='github_effects:' || e.id) AS created_at
      FROM github_effects e WHERE e.task_id=${taskId} ORDER BY created_at DESC NULLS LAST, e.id DESC LIMIT 20`)
      .map(e => ({ id: e.id, ref: 'github_effects:' + e.id, kind: e.kind, state: e.state, request: parseJsonSafe(e.request, e.request), response: parseJsonSafe(e.response, e.response), created_at: e.created_at }));
    return clean({
      task_id: taskId,
      status: task.status,
      phase: task.phase,
      error_code: task.error_code ?? null,
      error_detail: task.error_detail ?? null,
      result: parseJsonSafe(task.result, task.result),
      acceptance: parseJsonSafe(record?.acceptance),
      github_effects: effects,
    });
  }
  if (section === 'runs') {
    const total = Number((await sql`SELECT count(*)::int AS n FROM task_runs WHERE task_id=${taskId}`)[0]?.n ?? 0);
    const rows = oldRows(await sql`SELECT id,kind,attempt,revision,candidate_id,parent_run_id,previous_run_id,role,harness,status,stop_reason,started_at,ended_at
      FROM task_runs WHERE task_id=${taskId} ORDER BY seq ASC LIMIT ${limit} OFFSET ${offset}`);
    return clean({
      task_id: taskId,
      runs: rows.map(r => ({
        ...r,
        context_ref: `task_runs:${r.id}:context`,
        config_ref: `task_runs:${r.id}:config`,
      })),
      total,
      next_offset: offset + rows.length < total ? offset + rows.length : null,
    });
  }
  if (section === 'logs') {
    const total = Number((await sql`SELECT count(*)::int AS n FROM task_logs WHERE task_id=${taskId}`)[0]?.n ?? 0);
    const rows: Row[] = oldRows(await sql`SELECT id,content,content_ref,run_id,role,created_at FROM task_logs WHERE task_id=${taskId}
      ORDER BY seq ASC LIMIT ${limit} OFFSET ${offset}`);
    return clean({
      task_id: taskId,
      logs: await Promise.all(rows.map(async r => {
        let body: string;
        try { body = await logContent(store, r); } catch { body = String(r.content ?? ''); }
        return { id: r.id, ref: `task_logs:${r.id}`, run_id: r.run_id ?? null, role: r.role ?? null, created_at: r.created_at, content: body.slice(0, 4000), truncated: body.length > 4000 };
      })),
      total,
      next_offset: offset + rows.length < total ? offset + rows.length : null,
    });
  }

  const updates = await Promise.all((await sql`SELECT id::int AS id,event_key,data FROM review_updates WHERE task_id=${taskId} ORDER BY id ASC LIMIT 30`)
    .map(async u => ({ id: u.id, event_key: u.event_key, data: await dispatchUpdateDataPg(store, u.data, (raw: string) => raw) })));
  const [counts] = await sql`SELECT (SELECT count(*)::int FROM task_runs WHERE task_id=${taskId}) AS runs,
    (SELECT count(*)::int FROM task_history WHERE task_id=${taskId}) AS history, (SELECT count(*)::int FROM task_logs WHERE task_id=${taskId}) AS logs`;
  const runsCount = Number(counts?.runs ?? 0), historyCount = Number(counts?.history ?? 0), logsCount = Number(counts?.logs ?? 0);
  return clean({
    task: {
      id: task.id,
      repository_id: task.repository_id,
      kind: task.kind,
      status: task.status,
      phase: task.phase,
      object_number: task.object_number ?? null,
      attempt: task.attempt,
      head_sha: task.head_sha ?? null,
      summary: task.summary ?? null,
      error_code: task.error_code ?? null,
      error_detail: task.error_detail ?? null,
      source_task_id: task.source_task_id ?? null,
      created_at: task.created_at,
      updated_at: task.updated_at,
    },
    revision: record?.revision ?? null,
    contract: parseJsonSafe(record?.contract),
    result: parseJsonSafe(task.result, task.result),
    acceptance: parseJsonSafe(record?.acceptance),
    review_updates: updates,
    counts: { runs: runsCount, history: historyCount, logs: logsCount },
  });
}

async function queryCleanLedger(
  store: Store,
  channels: ChannelService,
  chatId: string,
  input: Json,
  projects?: string[],
  fence?: string,
): Promise<Json> {
  const chat = await channelGet(store, 'SELECT id,retained_after FROM channel_chats WHERE id=?', chatId);
  if (!chat) return { error: 'channel_chat_not_found' };
  const retainedAfter = Number(chat.retained_after ?? 0);
  const queryInput: Record<string, any> = {};
  for (const key of ['message_id', 'sender_id', 'reply_to', 'thread_id', 'from', 'to', 'keyword', 'cursor', 'limit', 'direction']) {
    if (input[key] !== undefined) queryInput[key] = input[key];
  }
  if (retainedAfter > 0) {
    queryInput.from = Math.max(retainedAfter, Number(queryInput.from ?? 0));
  }
  const result = await channels.ledger.query(chatId, queryInput, projects, fence);
  const redactor = configuredRedactor(store);
  const rawMessages = Array.isArray(result.messages) ? (result.messages as Json[]) : [];
  const filtered = rawMessages
    .filter(m => !m.deleted && !m.sensitive && Number(m.created_at ?? 0) >= retainedAfter)
    .map(m => {
      const { resources, ...rest } = m;
      const content = redactor.text(String(m.content ?? ''));
      return {
        ...rest,
        content: content.slice(0, 2000),
        truncated: content.length > 2000,
        resource_references_available: !!resources,
      };
    });
  return { ...result, messages: filtered };
}

async function readCleanLedgerMessage(
  store: Store,
  channels: ChannelService,
  chatId: string,
  input: Json,
  projects?: string[],
  fence?: string,
): Promise<Json> {
  const chat = await channelGet(store, 'SELECT id,retained_after FROM channel_chats WHERE id=?', chatId);
  if (!chat) return { error: 'channel_chat_not_found' };
  const part = text(input.part ?? 'content');
  const offset = input.offset === undefined ? 0 : Number(input.offset);
  const limit = input.limit === undefined ? DEFAULT_RECORD_CHARS : Number(input.limit);
  if (!['content', 'resources'].includes(part) || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RECORD_CHARS) {
    return { error: 'invalid_message_chunk' };
  }
  const found = ((await channels.ledger.query(chatId, { message_id: text(input.message_id, 200), limit: 1 }, projects, fence)).messages as Json[])[0];
  if (!found || found.deleted || found.sensitive || Number(found.created_at ?? 0) < Number(chat.retained_after ?? 0)) {
    return { state: 'not_found_locally' };
  }
  const redactor = configuredRedactor(store);
  const rawText = part === 'content'
    ? redactor.text(String(found.content ?? ''))
    : redactor.text(JSON.stringify(found.resources ?? []));
  return {
    message_id: found.message_id,
    sender_id: found.sender_id,
    sender_tenant: found.sender_tenant,
    sender_type: found.sender_type,
    message_type: found.message_type,
    created_at: found.created_at,
    parent_id: found.parent_id,
    root_id: found.root_id,
    thread_id: found.thread_id,
    part,
    offset,
    text: rawText.slice(offset, offset + limit),
    next_offset: offset + limit < rawText.length ? offset + limit : null,
    total_characters: rawText.length,
  };
}

async function readChatSummary(
  store: Store,
  chatId: string,
  args: Json,
  expectedFence?: string,
  namer?: (person: { id: string; tenant: string }) => string | undefined,
): Promise<Json> {
  return await queryTopicSummaries(
    store,
    chatId,
    {
      from: args.from as number | string | undefined,
      to: args.to as number | string | undefined,
      participant: args.participant as string | undefined,
      keyword: args.keyword as string | undefined,
      cursor: args.cursor as string | undefined,
      limit: args.limit as number | undefined,
    },
    { fence: expectedFence, namer },
  );
}

export interface ProjectConsolidationToolDeps {
  store: Store;
  manager: Manager;
  repositoryId: string;
  runId: string;
  guard: () => Promise<void>;
  mutations: ConsolidationMutationTracker;
  staging?: ProjectNotesStaging;
  now?: () => number;
}

export function createProjectConsolidationExecutor(deps: ProjectConsolidationToolDeps) {
  const { store, manager, repositoryId, runId, guard, mutations } = deps;
  const staging = deps.staging ?? new ProjectNotesStaging({ store, manager, repositoryId, runId, guard, mutations });
  const now = () => deps.now?.() ?? Date.now();
  const redactor = () => configuredRedactor(store);

  return async (name: string, rawArgs: unknown): Promise<Json> => {
    await guard();
    const args = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}) as Json;
    try {
      if (name === 'list_project_notes') {
        return await staging.list(args);
      }
      if (name === 'search_project_memory') {
        return await staging.search(args);
      }
      if (name === 'read_project_memory') {
        return await staging.read(args);
      }
      if (name === 'read_project_note_versions') {
        return await staging.versions(args);
      }
      if (name === 'save_project_note') {
        return await staging.save(args);
      }
      if (name === 'move_project_note') {
        return await staging.move(args);
      }
      if (name === 'delete_project_note') {
        return await staging.delete(args);
      }
      if (name === 'list_project_tasks') {
        return await readPagedTasks(store, repositoryId, args);
      }
      if (name === 'read_project_task') {
        return await readOneTask(store, repositoryId, args);
      }
      if (name === 'list_task_records') {
        fields(args, ['task_id', 'run_id', 'types', 'after', 'before', 'limit']);
        const taskId = text(args.task_id, 128);
        if (!(await store.pg.sql`SELECT 1 FROM tasks WHERE id=${taskId} AND repository_id=${repositoryId}`).length) {
          return { error: 'task_not_found' };
        }
        const limit = args.limit === undefined ? 50 : Number(args.limit);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail(400, 'invalid_pagination');
        const sql = store.pg.sql;
        const where = [sql`task_id=${taskId}`];
        if (typeof args.run_id === 'string' && args.run_id.trim()) where.push(sql`run_id=${args.run_id.trim()}`);
        if (Array.isArray(args.types) && args.types.length) {
          const types = args.types.filter((t): t is string => typeof t === 'string' && t.length > 0 && t.length <= 64).slice(0, 32);
          if (types.length) where.push(sql`type=ANY(${types})`);
        }
        const descending = args.before !== undefined;
        if (args.after !== undefined) {
          const after = Number(args.after);
          if (!Number.isSafeInteger(after) || after < 0) fail(400, 'invalid_pagination');
          where.push(sql`id>${after}`);
        }
        if (args.before !== undefined) {
          const before = Number(args.before);
          if (!Number.isSafeInteger(before) || before < 1) fail(400, 'invalid_pagination');
          where.push(sql`id<${before}`);
        }
        const filter = where.reduce((all, condition) => sql`${all} AND ${condition}`);
        const total = Number((await sql`SELECT count(*)::int AS n FROM task_history WHERE ${filter}`)[0]?.n ?? 0);
        const rows = oldRows(await sql`SELECT id,type,run_id,actor,source_ref,created_at,${sql.unsafe(historyBodyCharactersSql)} AS body_chars,
             CASE WHEN ${sql.unsafe(historyBodyNeedsSourceSql)} THEN NULL ELSE substr(data,1,400) END AS preview
           FROM task_history WHERE ${filter} ORDER BY id ${descending ? sql`DESC` : sql`ASC`} LIMIT ${limit + 1}`);
        const more = rows.length > limit;
        rows.splice(limit);
        const cleanRedactor = redactor();
        return {
          task_id: taskId,
          events: rows.map(r => ({
            id: Number(r.id),
            ref: 'task_history:' + r.id,
            type: r.type,
            run_id: r.run_id ?? null,
            actor: r.actor ?? null,
            source_ref: r.source_ref ?? null,
            created_at: r.created_at,
            body_chars: Number(r.body_chars ?? 0),
            preview: cleanRedactor.text(String(r.preview ?? '')),
            ...(r.preview === null ? { body_omitted: true } : {}),
          })),
          total,
          next_after: !descending && more && rows.length ? Number(rows.at(-1)!.id) : null,
          next_before: descending && more && rows.length ? Number(rows.at(-1)!.id) : null,
        };
      }
      if (name === 'read_task_record') {
        fields(args, ['task_id', 'ref', 'offset', 'limit']);
        const taskId = text(args.task_id, 128);
        const ref = text(args.ref, 200);
        const offset = args.offset === undefined ? 0 : Number(args.offset);
        const limit = args.limit === undefined ? DEFAULT_RECORD_CHARS : Number(args.limit);
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RECORD_CHARS) {
          fail(400, 'invalid_pagination');
        }
        if (!(await store.pg.sql`SELECT 1 FROM tasks WHERE id=${taskId} AND repository_id=${repositoryId}`).length) {
          return { error: 'task_not_found' };
        }
        const raw = await traceSource(store, taskId, ref);
        const cleaned = redactor().clean(traceClean(raw));
        const serialized = JSON.stringify(cleaned) ?? 'null';
        return {
          task_id: taskId,
          ref,
          offset,
          total_characters: serialized.length,
          next_offset: offset + limit < serialized.length ? offset + limit : null,
          text: serialized.slice(offset, offset + limit),
        };
      }
      if (name === 'list_dispatch_threads') {
        fields(args, ['object_type', 'object_number', 'updated_after', 'offset', 'limit']);
        const offset = args.offset === undefined ? 0 : Number(args.offset);
        const limit = args.limit === undefined ? 20 : Number(args.limit);
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
          fail(400, 'invalid_pagination');
        }
        const objectType = typeof args.object_type === 'string' && args.object_type.trim() ? args.object_type.trim() : null;
        let objectNumber: number | null = null;
        if (args.object_number !== undefined) {
          const parsed = Number(args.object_number);
          if (!Number.isSafeInteger(parsed) || parsed < 1) fail(400, 'invalid_arguments', 'object_number');
          objectNumber = parsed;
        }
        let updatedAfter: string | null = null;
        if (typeof args.updated_after === 'string' && args.updated_after.trim()) {
          const time = Date.parse(args.updated_after.trim());
          if (Number.isNaN(time)) fail(400, 'invalid_arguments', 'updated_after');
          updatedAfter = new Date(time).toISOString();
        }
        const sql = store.pg.sql;
        const repoPrefix = `${repositoryId}:`;
        const filters = [sql`TRUE`];
        if (objectType) filters.push(sql`object_type = ${objectType}`);
        if (objectNumber !== null) filters.push(sql`object_number = ${objectNumber}`);
        if (updatedAfter) filters.push(sql`last_activity_at >= ${updatedAfter}`);
        const whereClause = sql`WHERE ${filters.reduce((all, cond) => sql`${all} AND ${cond}`)}`;
        const rows = await sql`
          WITH dt AS (
            SELECT thread_key, object_type, object_number, messages, summary, active_task_id, updated_at
            FROM dispatch_threads
            WHERE repository_id = ${repositoryId}
          ),
          ev AS (
            SELECT
              thread_key,
              max(object_type) FILTER (WHERE object_type IS NOT NULL) AS object_type,
              max(object_number) FILTER (WHERE object_number IS NOT NULL) AS object_number,
              max(created_at) AS latest_event_at,
              count(*)::int AS event_count
            FROM dispatch_events
            WHERE repository_id = ${repositoryId}
            GROUP BY thread_key
          ),
          combined AS (
            SELECT
              COALESCE(dt.thread_key, ev.thread_key) AS thread_key,
              COALESCE(
                dt.object_type,
                CASE WHEN starts_with(ev.thread_key, ${repoPrefix}) THEN NULLIF(split_part(ev.thread_key, ':', 2), '') END,
                ev.object_type,
                'event'
              ) AS object_type,
              COALESCE(
                dt.object_number,
                CASE WHEN starts_with(ev.thread_key, ${repoPrefix}) AND split_part(ev.thread_key, ':', 3) ~ '^[0-9]{1,15}$'
                  THEN split_part(ev.thread_key, ':', 3)::bigint END,
                ev.object_number
              ) AS object_number,
              dt.messages,
              dt.summary,
              dt.active_task_id,
              dt.updated_at,
              ev.latest_event_at,
              COALESCE(ev.event_count, 0) AS event_count,
              (dt.thread_key IS NOT NULL) AS header_present,
              GREATEST(COALESCE(dt.updated_at, ''), COALESCE(ev.latest_event_at, '')) AS last_activity_at
            FROM dt
            FULL OUTER JOIN ev ON ev.thread_key = dt.thread_key
          )
          SELECT thread_key, object_type, object_number, messages, summary, active_task_id,
                 updated_at, latest_event_at, event_count, header_present, last_activity_at,
                 count(*) OVER ()::int AS total,
                 count(*) FILTER (WHERE header_present) OVER ()::int AS stored_total,
                 count(*) FILTER (WHERE NOT header_present) OVER ()::int AS event_only_total
          FROM combined
          ${whereClause}
          ORDER BY last_activity_at DESC, thread_key
          LIMIT ${limit} OFFSET ${offset}`;
        let total = 0;
        let storedTotal = 0;
        let eventOnlyTotal = 0;
        if (rows.length) {
          total = Number(rows[0]!.total ?? 0);
          storedTotal = Number(rows[0]!.stored_total ?? 0);
          eventOnlyTotal = Number(rows[0]!.event_only_total ?? 0);
        } else if (offset > 0) {
          const [totals] = await sql`
            WITH dt AS (
              SELECT thread_key, object_type, object_number, updated_at
              FROM dispatch_threads
              WHERE repository_id = ${repositoryId}
            ),
            ev AS (
              SELECT
                thread_key,
                max(object_type) FILTER (WHERE object_type IS NOT NULL) AS object_type,
                max(object_number) FILTER (WHERE object_number IS NOT NULL) AS object_number,
                max(created_at) AS latest_event_at
              FROM dispatch_events
              WHERE repository_id = ${repositoryId}
              GROUP BY thread_key
            ),
            combined AS (
              SELECT
                COALESCE(dt.thread_key, ev.thread_key) AS thread_key,
                COALESCE(
                  dt.object_type,
                  CASE WHEN starts_with(ev.thread_key, ${repoPrefix}) THEN NULLIF(split_part(ev.thread_key, ':', 2), '') END,
                  ev.object_type,
                  'event'
                ) AS object_type,
                COALESCE(
                  dt.object_number,
                  CASE WHEN starts_with(ev.thread_key, ${repoPrefix}) AND split_part(ev.thread_key, ':', 3) ~ '^[0-9]{1,15}$'
                    THEN split_part(ev.thread_key, ':', 3)::bigint END,
                  ev.object_number
                ) AS object_number,
                (dt.thread_key IS NOT NULL) AS header_present,
                GREATEST(COALESCE(dt.updated_at, ''), COALESCE(ev.latest_event_at, '')) AS last_activity_at
              FROM dt
              FULL OUTER JOIN ev ON ev.thread_key = dt.thread_key
            )
            SELECT count(*)::int AS total,
                   count(*) FILTER (WHERE header_present)::int AS stored_total,
                   count(*) FILTER (WHERE NOT header_present)::int AS event_only_total
            FROM combined
            ${whereClause}`;
          total = Number(totals?.total ?? 0);
          storedTotal = Number(totals?.stored_total ?? 0);
          eventOnlyTotal = Number(totals?.event_only_total ?? 0);
        }
        const hasMore = offset + rows.length < total;
        const cleanRedactor = redactor();
        const retention = projectDispatchRetentionWindow(retentionSettings(store), repositoryId, now());
        return {
          threads: rows.map(r => {
            const messages = parseJsonSafe(r.messages, []);
            return {
              thread_key: String(r.thread_key),
              object_type: String(r.object_type),
              object_number: r.object_number != null ? Number(r.object_number) : null,
              active_task_id: r.active_task_id ? String(r.active_task_id) : null,
              header_present: Boolean(r.header_present),
              updated_at: r.updated_at ? String(r.updated_at) : null,
              latest_event_at: r.latest_event_at ? String(r.latest_event_at) : null,
              last_activity_at: r.last_activity_at ? String(r.last_activity_at) : null,
              event_count: Number(r.event_count ?? 0),
              message_count: Array.isArray(messages) ? messages.length : 0,
              summary_preview: r.summary ? cleanRedactor.text(String(r.summary)).slice(0, 400) : null,
            };
          }),
          total,
          has_more: hasMore,
          next_offset: hasMore ? offset + rows.length : null,
          stored_threads_total: storedTotal,
          event_only_threads_total: eventOnlyTotal,
          retention: retention as unknown as Json,
        };
      }
      if (name === 'read_dispatch_thread') {
        fields(args, ['thread_key', 'include_events', 'offset', 'limit']);
        const rawKey = text(args.thread_key, 240);
        const offset = args.offset === undefined ? 0 : Number(args.offset);
        const limit = args.limit === undefined ? 20 : Number(args.limit);
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
          fail(400, 'invalid_pagination');
        }
        const sql = store.pg.sql;
        const repoPrefix = `${repositoryId}:`;
        const isUnprefixedShorthand = !rawKey.startsWith(repoPrefix) && /^(?:issue|pr|release|actions|schedule|caretaking|event)(?::|$)/.test(rawKey);
        const candidateKeys = isUnprefixedShorthand ? [`${repoPrefix}${rawKey}`, rawKey] : [rawKey];
        const retention = projectDispatchRetentionWindow(retentionSettings(store), repositoryId, now());

        let thread: DispatchThread | null = null;
        let resolvedKey = rawKey;
        let headerPresent = false;
        let eventsTotal = 0;
        let latestEventAt: string | null = null;

        for (const candidate of candidateKeys) {
          const found = await readDispatchThread(store, candidate, repositoryId);
          // A stored thread always has updated_at; a missing one comes back synthesized without it.
          if (found.updated_at !== null && found.repository_id === repositoryId) {
            thread = found;
            resolvedKey = candidate;
            headerPresent = true;
            break;
          }
        }

        if (!headerPresent) {
          for (const candidate of candidateKeys) {
            // Repository-prefixed keys hit dispatch_events_thread directly without scanning dispatch_events_repository (#1350).
            const repoFilter = candidate.startsWith(repoPrefix) ? sql`` : sql`AND repository_id = ${repositoryId}`;
            const [summaryRow] = await sql`
              SELECT
                count(*) FILTER (WHERE repository_id = ${repositoryId})::int AS n,
                max(created_at) FILTER (WHERE repository_id = ${repositoryId}) AS latest_event_at,
                max(object_type) FILTER (WHERE repository_id = ${repositoryId} AND object_type IS NOT NULL) AS object_type,
                max(object_number) FILTER (WHERE repository_id = ${repositoryId} AND object_number IS NOT NULL) AS object_number
              FROM dispatch_events
              WHERE thread_key = ${candidate} ${repoFilter}`;
            const count = Number(summaryRow?.n ?? 0);
            if (count > 0) {
              resolvedKey = candidate;
              eventsTotal = count;
              latestEventAt = summaryRow?.latest_event_at ? String(summaryRow.latest_event_at) : null;
              const synthesized = await readDispatchThread(store, candidate, repositoryId);
              thread = {
                ...synthesized,
                repository_id: repositoryId,
                object_type: candidate.startsWith(repoPrefix)
                  ? synthesized.object_type
                  : (summaryRow?.object_type ? String(summaryRow.object_type) : synthesized.object_type),
                object_number: candidate.startsWith(repoPrefix)
                  ? (synthesized.object_number ?? (summaryRow?.object_number != null ? Number(summaryRow.object_number) : null))
                  : (summaryRow?.object_number != null ? Number(summaryRow.object_number) : synthesized.object_number),
              };
              break;
            }
          }
        }

        if (!thread) {
          return {
            error: 'dispatch_thread_not_found',
            thread_key: rawKey,
            reason: 'no_matching_thread_or_events_within_retention',
            retention: retention as unknown as Json,
            hint: `No dispatch thread header or retained dispatch_events exist for "${rawKey}" in this project. Records older than the rolling retention cutoffs (threads before ${retention.dispatch_threads_pruned_before}, decided events before ${retention.dispatch_events_decided_pruned_before}, filtered events before ${retention.dispatch_events_filtered_pruned_before}) may have been pruned by RetentionCleanup rather than lost.`,
          };
        }

        let events: Json[] = [];
        const includeEvents = args.include_events !== false;
        const repoFilter = resolvedKey.startsWith(repoPrefix) ? sql`` : sql`AND repository_id = ${repositoryId}`;
        if (includeEvents) {
          // A repository-prefixed dispatch thread key filters dispatch_events by thread_key alone so PostgreSQL uses
          // dispatch_events_thread instead of scanning dispatch_events_repository (#1350).
          const rows = await sql`
            SELECT id,repository_id,type,source,object_type,object_number,summary,facts,state,decision,reason,brief,result,rule,error,created_at,decided_at,
              count(*) FILTER (WHERE repository_id = ${repositoryId}) OVER ()::int AS total,
              max(created_at) FILTER (WHERE repository_id = ${repositoryId}) OVER () AS latest_event_at
            FROM dispatch_events
            WHERE thread_key = ${resolvedKey} ${repoFilter}
            ORDER BY created_at DESC, seq DESC
            LIMIT ${limit} OFFSET ${offset}`;
          const scopedRows = rows.filter(ev => String(ev.repository_id) === repositoryId);
          if (rows.length) {
            eventsTotal = Number(rows[0]!.total ?? scopedRows.length);
            latestEventAt = rows[0]!.latest_event_at ? String(rows[0]!.latest_event_at) : latestEventAt;
          } else if (offset > 0 || headerPresent) {
            const [totals] = await sql`
              SELECT count(*) FILTER (WHERE repository_id = ${repositoryId})::int AS n,
                     max(created_at) FILTER (WHERE repository_id = ${repositoryId}) AS latest_event_at
              FROM dispatch_events
              WHERE thread_key = ${resolvedKey} ${repoFilter}`;
            eventsTotal = Number(totals?.n ?? 0);
            latestEventAt = totals?.latest_event_at ? String(totals.latest_event_at) : latestEventAt;
          }
          events = scopedRows.map(({ total: _total, latest_event_at: _latest, repository_id: _repoId, ...ev }) => ({
            ...ev,
            object_number: ev.object_number != null ? Number(ev.object_number) : null,
            facts: parseJsonSafe(ev.facts, ev.facts),
            result: parseJsonSafe(ev.result, ev.result),
            error: parseJsonSafe(ev.error, ev.error),
          }));
        } else if (headerPresent) {
          const [totals] = await sql`
            SELECT count(*) FILTER (WHERE repository_id = ${repositoryId})::int AS n,
                   max(created_at) FILTER (WHERE repository_id = ${repositoryId}) AS latest_event_at
            FROM dispatch_events
            WHERE thread_key = ${resolvedKey} ${repoFilter}`;
          eventsTotal = Number(totals?.n ?? 0);
          latestEventAt = totals?.latest_event_at ? String(totals.latest_event_at) : null;
        }
        const hasMore = includeEvents && offset + events.length < eventsTotal;
        return redactor().clean(traceClean({
          thread,
          header_present: headerPresent,
          latest_event_at: latestEventAt,
          events,
          events_total: eventsTotal,
          has_more: hasMore,
          next_offset: hasMore ? offset + events.length : null,
          retention,
          ...(!headerPresent ? {
            note: 'Stored dispatch_threads header is absent (either pruned past retention or all events on this object were filtered without an Object Manager turn); returning retained dispatch_events directly.',
          } : {}),
        }));
      }
      if (name === 'list_consolidation_runs') {
        fields(args, ['offset', 'limit']);
        const listed = await listConsolidationRuns(store, {
          scope_kind: 'project',
          scope_id: repositoryId,
          offset: args.offset === undefined ? 0 : Number(args.offset),
          limit: args.limit === undefined ? 20 : Math.min(50, Number(args.limit)),
        });
        return {
          ...listed,
          retention: consolidationRunRetentionWindow(retentionSettings(store), repositoryId, now()),
        } as unknown as Json;
      }
      return { error: 'tool_not_allowed' };
    } catch (error) {
      if (!(error instanceof HttpError || error instanceof TaskError)) throw error;
      await guard();
      return { error: error.code, ...(error instanceof TaskError && error.detail ? { detail: redactor().text(error.detail) } : {}) };
    }
  };
}

export interface GroupConsolidationToolDeps {
  store: Store;
  manager?: Manager;
  channels: ChannelService;
  chat: Row;
  binding: Row;
  fence: string;
  home: AssistantHomeAccessor;
  guard: () => Promise<void>;
  mutations: ConsolidationMutationTracker;
  staging?: AssistantMemoryStaging;
  now?: () => number;
}

export function createGroupConsolidationExecutor(deps: GroupConsolidationToolDeps) {
  const { store, manager, channels, chat, binding, fence, home, guard, mutations } = deps;
  const staging = deps.staging ?? new AssistantMemoryStaging({ store, home, guard, mutations });
  const now = () => deps.now?.() ?? Date.now();
  const scope = [bindingScope(binding.id)];
  const permissions = (): RolePermissions => channels.serviceBindings.permissions(binding);
  const redactor = () => configuredRedactor(store);

  return async (name: string, rawArgs: unknown): Promise<Json> => {
    await guard();
    const args = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}) as Json;
    try {
      const memResult = await staging.executeTool(name, args);
      if (memResult !== undefined) return memResult;

      if (name === 'search_conversation_history') {
        fields(args, ['chat_id', 'message_id', 'sender_id', 'reply_to', 'thread_id', 'from', 'to', 'keyword', 'cursor', 'limit', 'direction']);
        const res = await queryCleanLedger(store, channels, chat.id, args, scope, fence);
        const namer = await channels.members?.namer(chat);
        if (namer && Array.isArray(res.messages)) {
          res.messages = (res.messages as Json[]).map(m => {
            const known = m.sender_type === 'user' ? namer({ id: String(m.sender_id), tenant: String(m.sender_tenant) }) : undefined;
            return known ? { ...m, sender_name: known } : m;
          });
        }
        return res;
      }
      if (name === 'read_conversation_message') {
        fields(args, ['chat_id', 'message_id', 'part', 'offset', 'limit']);
        const res = await readCleanLedgerMessage(store, channels, chat.id, args, scope, fence);
        const namer = await channels.members?.namer(chat);
        if (namer && res.sender_type === 'user') {
          const known = namer({ id: String(res.sender_id), tenant: String(res.sender_tenant) });
          if (known) res.sender_name = known;
        }
        return res;
      }
      if (name === 'read_conversation_summary') {
        fields(args, ['chat_id', 'from', 'to', 'participant', 'keyword', 'cursor', 'limit']);
        return await readChatSummary(store, chat.id, args, fence, await channels.members?.namer(chat));
      }
      if (name === 'list_chat_members') {
        fields(args, ['query', 'offset', 'limit']);
        const offset = args.offset === undefined ? 0 : Number(args.offset);
        const limit = args.limit === undefined ? 100 : Number(args.limit);
        const query = args.query === undefined ? '' : text(args.query, 100).toLowerCase();
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
          return { error: 'invalid_arguments' };
        }
        // Cached local roster only: zero external Feishu network calls during nightly consolidation.
        const roster = await channels.members?.roster(chat);
        if (!roster) return { members: [], total: 0, next_offset: null, cached: false };
        const found = roster.members.filter(m => !query || m.id.toLowerCase().includes(query) || !!m.name?.toLowerCase().includes(query));
        const end = offset + limit;
        return {
          members: found.slice(offset, end).map(m => ({ id: m.id, ...(m.name ? { name: m.name } : {}), ...(m.tenant !== chat.installation_tenant ? { external: true } : {}) })),
          total: found.length,
          next_offset: end < found.length ? end : null,
          refreshed_at: roster.refreshed_at ? new Date(roster.refreshed_at).toISOString() : null,
          cached: true,
        };
      }
      if (name === 'list_own_tasks') {
        fields(args, ['offset', 'limit']);
        const offset = args.offset === undefined ? 0 : Number(args.offset);
        const limit = args.limit === undefined ? 20 : Number(args.limit);
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) return { error: 'invalid_pagination' };
        const {rows,total} = await pageOwnTasks(store,{kind:'channel',owner_id:String(chat.id),service_role_id:String(binding.service_role_id),principal_id:String(binding.principal_id),fence},limit,offset);
        return {
          own_tasks: rows.map(row => {
            const rounds = (store.secrets.open(String(row.history), 'own-task:' + row.id) as Json).rounds as any[];
            return {
              task_id: row.id,
              title: row.title,
              state: row.control ?? row.state,
              rounds: row.rounds,
              error: row.error ?? null,
              updated_at: row.updated_at,
              last_conclusion: redactor().text(String(rounds?.at(-1)?.conclusion ?? '')).slice(0, 2000),
            };
          }),
          total,
          next_offset: offset + rows.length < total ? offset + rows.length : null,
        };
      }
      if (name === 'read_own_task') {
        fields(args, ['task_id']);
        const row = await findOwnTask(store,{kind:'channel',owner_id:String(chat.id),service_role_id:String(binding.service_role_id),principal_id:String(binding.principal_id),fence},text(args.task_id,100));
        if (!row) return { error: 'own_task_not_found' };
        const rounds = (store.secrets.open(String(row.history), 'own-task:' + row.id) as Json).rounds;
        return redactor().clean(traceClean({ task_id: row.id, title: row.title, state: row.control ?? row.state, history: rounds }));
      }
      if (name === 'list_projects') {
        fields(args, []);
        const reach = channels.serviceBindings.reach(binding);
        return {
          scope: binding.scope,
          projects: reach.projects.map(p => ({ id: p.id, repository: p.full_name, private: p.private, enabled: p.enabled })),
        };
      }
      if (name === 'list_project_tasks' || name === 'read_project_task') {
        if (!permitsTool(permissions(), 'list_project_tasks')) return { error: 'tool_not_allowed' };
        const project = channels.serviceBindings.project(binding, args.repository, ['tasks.read']);
        if (!project) return { error: 'repository_out_of_scope' };
        await channels.serviceBindings.actor(binding, project.id, ['tasks.read']);
        return name === 'list_project_tasks'
          ? { repository: project.full_name, ...await readPagedTasks(store, project.id, args) }
          : { repository: project.full_name, ...(await readOneTask(store, project.id, args)) };
      }
      if (name === 'search_project_memory' || name === 'read_project_memory') {
        if (permissions().project_memory === 'none') return { error: 'tool_not_allowed' };
        if (!manager) return { error: 'notes_unavailable' };
        const project = channels.serviceBindings.project(binding, args.repository, ['knowledge.read']);
        if (!project) return { error: 'repository_out_of_scope' };
        await channels.serviceBindings.actor(binding, project.id, ['knowledge.read']);
        await migrateLegacyProjectMemories(store, manager, project.id);
        if (name === 'search_project_memory') {
          fields(args, ['repository', 'query', 'path', 'offset', 'limit']);
          const result = await searchProjectNotes(manager, project.id, String(args.query ?? ''), {
            path: typeof args.path === 'string' ? args.path : undefined,
            offset: args.offset === undefined ? undefined : Number(args.offset),
            limit: args.limit === undefined ? undefined : Number(args.limit),
          });
          await guard();
          return { repository: project.full_name, ...(result as unknown as Json) };
        }
        fields(args, ['repository', 'id', 'revision', 'offset', 'limit']);
        const offset = args.offset === undefined ? 0 : Number(args.offset);
        const limit = args.limit === undefined ? DEFAULT_RECORD_CHARS : Number(args.limit);
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RECORD_CHARS) {
          return { error: 'invalid_memory_offset' };
        }
        const file = await readProjectNote(manager, project.id, text(args.id, 500), args.revision === undefined ? undefined : Number(args.revision));
        await guard();
        if (file?.deleted) return { error: 'note_not_found' };
        if (file?.binary || file?.availability === 'unsupported_format') return { repository: project.full_name, id: file.id, path: file.path, availability: 'unsupported_format' };
        const body = redactor().text(String(file?.content ?? ''));
        return {
          repository: project.full_name,
          id: file.id,
          path: file.path,
          revision: Number(file.revision ?? 1),
          body: body.slice(offset, offset + limit),
          offset,
          next_offset: offset + limit < body.length ? offset + limit : null,
          total_characters: body.length,
        };
      }
      if (name === 'list_consolidation_runs') {
        fields(args, ['offset', 'limit']);
        const listed = await listConsolidationRuns(store, {
          scope_kind: 'group_assistant',
          scope_id: chat.id,
          offset: args.offset === undefined ? 0 : Number(args.offset),
          limit: args.limit === undefined ? 20 : Math.min(50, Number(args.limit)),
        });
        return {
          ...listed,
          retention: consolidationRunRetentionWindow(retentionSettings(store), undefined, now()),
        } as unknown as Json;
      }
      return { error: 'tool_not_allowed' };
    } catch (error) {
      if (!(error instanceof HttpError || error instanceof TaskError)) throw error;
      await guard();
      return { error: error.code, ...(error instanceof TaskError && error.detail ? { detail: redactor().text(error.detail) } : {}) };
    }
  };
}

export interface PersonalConsolidationToolDeps {
  store: Store;
  manager?: Manager;
  management: ManagementService;
  channels?: ChannelService;
  actor: ActorContext;
  scopeId: string;
  tenant: string;
  home: AssistantHomeAccessor;
  guard: () => Promise<void>;
  mutations: ConsolidationMutationTracker;
  staging?: AssistantMemoryStaging;
  now?: () => number;
}

export async function listBoundPersonalPrivateChats(store: Store, principalId: string, tenant: string): Promise<Row[]> {
  // A chat counts while its owner still has an active Feishu identity for that connector, tenant and actor.
  const now = Date.now();
  const bound = new Set(store.directory.identities(principalId)
    .filter(e => e.provider === 'feishu' && e.status === 'active' && (e.expires_at === null || e.expires_at > now))
    .map(e => JSON.stringify([e.connector, e.external_tenant, e.external_actor])));
  return (await channelAll(store,
    `SELECT h.*, c.app_name, c.tenant_name, c.owner_tenant AS c_owner_tenant, c.owner_tenants AS c_owner_tenants,
            c.id || ':' || c.app_id AS owner_connector, po.actor_tenant AS owner_actor_tenant, po.actor_id AS owner_actor
     FROM channel_personal_owners po
     JOIN channel_chats h ON h.id = po.chat_id
     JOIN channel_connectors c ON c.id = h.connector_id
     WHERE po.principal_id = ? AND h.chat_type = 'p2p' AND h.state = 'active' AND c.enabled = 1
     ORDER BY h.last_received_at DESC, h.id`,
    principalId,
  )).filter(row => (!tenant || applicationAllowsTenant({ owner_tenant: row.c_owner_tenant, owner_tenants: row.c_owner_tenants }, tenant))
      && bound.has(JSON.stringify([row.owner_connector, row.owner_actor_tenant, row.owner_actor])))
    .map(({ owner_connector: _connector, owner_actor_tenant: _tenant, owner_actor: _actor, c_owner_tenant: _cot, c_owner_tenants: _cots, ...row }) => row);
}

export function createPersonalConsolidationExecutor(deps: PersonalConsolidationToolDeps) {
  const { store, manager, management, channels, actor, scopeId, tenant, home, guard, mutations } = deps;
  const staging = deps.staging ?? new AssistantMemoryStaging({ store, home, guard, mutations });
  const now = () => deps.now?.() ?? Date.now();
  const authRev = actor.authorization_revision;
  const redactor = () => configuredRedactor(store);

  const visibleConversation = async (conversationId: string): Promise<Row | null> => {
    const row = await oldSql(store.pg).get("SELECT * FROM management_conversations WHERE id=? AND principal_id=? AND deleted_at IS NULL AND scope NOT LIKE 'onboarding:%'", conversationId, actor.principal_id);
    if (!row) return null;
    if (tenant && row.tenant_id && String(row.tenant_id) !== tenant) return null;
    return row;
  };

  const resolvePersonalChat = async (requestedChatId?: unknown): Promise<Row | { error: string; chats?: Json[] }> => {
    if (!channels) return { error: 'channels_unavailable' };
    const chats = await listBoundPersonalPrivateChats(store, actor.principal_id, tenant);
    if (!chats.length) return { error: 'no_bound_private_chat' };
    if (typeof requestedChatId === 'string' && requestedChatId.trim()) {
      const found = chats.find(c => c.id === requestedChatId.trim());
      return found ?? { error: 'channel_chat_not_found' };
    }
    if (chats.length === 1) return chats[0]!;
    return {
      error: 'multiple_private_chats',
      chats: chats.map(c => ({ chat_id: c.id, app_name: c.app_name || '', tenant_name: c.tenant_name || '', last_received_at: c.last_received_at })),
    };
  };

  const resolveProject = async (selected: unknown): Promise<Row | null> => {
    if (typeof selected !== 'string' || !selected.trim()) return null;
    const accessible = management.projects(actor);
    if (!accessible.length) return null;
    // By id or by full name (case-insensitive), among the projects this person may reach; an id match wins.
    const found = await oldSql(store.pg).get(`SELECT * FROM repositories WHERE id=ANY(?::text[]) AND (id=? OR lower(full_name)=?)
      ORDER BY id=? DESC, id LIMIT 1`, accessible as never, selected.trim(), selected.trim().toLowerCase(), selected.trim());
    return (found as Row | undefined) ?? null;
  };

  return async (name: string, rawArgs: unknown): Promise<Json> => {
    await guard();
    const args = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}) as Json;
    try {
      const memResult = await staging.executeTool(name, args);
      if (memResult !== undefined) return memResult;

      if (name === 'list_management_conversations') {
        fields(args, ['offset', 'limit']);
        const offset = args.offset === undefined ? 0 : Number(args.offset);
        const limit = args.limit === undefined ? 20 : Number(args.limit);
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) fail(400, 'invalid_pagination');
        const tenantClause = tenant ? " AND (c.tenant_id='' OR c.tenant_id=?)" : '';
        const tenantArgs = tenant ? [tenant] : [];
        // The page and its total in one statement.
        const rows = await oldSql(store.pg).all(
          `SELECT c.id,c.scope,c.tenant_id,c.created_at,
                  CASE WHEN c.title_revision=? THEN c.title END AS title,
                  (SELECT count(*)::int FROM management_messages m WHERE m.conversation_id=c.id AND m.authorization_revision=?) AS message_count,
                  coalesce((SELECT max(m.updated_at) FROM management_messages m WHERE m.conversation_id=c.id AND m.authorization_revision=?),c.created_at) AS last_activity_at,
                  count(*) OVER () AS total
           FROM management_conversations c
           WHERE c.principal_id=? AND c.deleted_at IS NULL AND c.scope NOT LIKE 'onboarding:%'${tenantClause}
           ORDER BY last_activity_at DESC, c.created_at DESC, c.id DESC LIMIT ? OFFSET ?`,
          authRev, authRev, authRev, actor.principal_id, ...tenantArgs, limit, offset,
        );
        const total = rows.length ? Number(rows[0]!.total) : offset ? Number((await oldSql(store.pg).get(
          `SELECT count(*)::int AS n FROM management_conversations c WHERE c.principal_id=? AND c.deleted_at IS NULL AND c.scope NOT LIKE 'onboarding:%'${tenantClause}`,
          actor.principal_id, ...tenantArgs))?.n ?? 0) : 0;
        return {
          conversations: rows.map(r => ({
            conversation_id: r.id,
            scope: r.scope,
            title: r.title ? redactor().text(String(r.title)) : null,
            message_count: Number(r.message_count ?? 0),
            created_at: r.created_at,
            last_activity_at: r.last_activity_at,
          })),
          total,
          next_offset: offset + rows.length < total ? offset + rows.length : null,
        };
      }
      if (name === 'read_management_conversation') {
        fields(args, ['conversation_id', 'include_events', 'offset', 'limit']);
        const conversationId = text(args.conversation_id, 128);
        const offset = args.offset === undefined ? 0 : Number(args.offset);
        const limit = args.limit === undefined ? 20 : Number(args.limit);
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) fail(400, 'invalid_pagination');
        const conv = await visibleConversation(conversationId);
        if (!conv) return { error: 'conversation_not_found' };
        // seq keeps the order rowid gave; management_messages_order serves the page.
        const msgs = await oldSql(store.pg).all(
          `SELECT id,source_message,input,state,created_at,updated_at,count(*) OVER () AS total FROM management_messages
           WHERE conversation_id=? AND authorization_revision=? ORDER BY seq ASC LIMIT ? OFFSET ?`,
          conversationId, authRev, limit, offset,
        );
        const total = msgs.length ? Number(msgs[0]!.total) : offset ? Number((await oldSql(store.pg).get(
          'SELECT count(*)::int AS n FROM management_messages WHERE conversation_id=? AND authorization_revision=?',
          conversationId, authRev))?.n ?? 0) : 0;
        const includeEvents = args.include_events !== false;
        // A message's events are in PostgreSQL (W4c); the first 200 of each returned message.
        const events = includeEvents && msgs.length ? oldRows(await store.pg.sql`SELECT sequence,message_id,type,data,created_at FROM (
            SELECT e.*, row_number() OVER (PARTITION BY message_id ORDER BY sequence) AS n FROM management_events e
            WHERE message_id=ANY(${msgs.map(m => String(m.id))})) x WHERE n<=200 ORDER BY sequence`) : [];
        const cleanRedactor = redactor();
        return cleanRedactor.clean(traceClean({
          conversation_id: conversationId,
          scope: conv.scope,
          title: conv.title_revision === authRev ? conv.title : null,
          messages: msgs.map(m => ({
            id: m.id,
            source_message: m.source_message,
            input: parseJsonSafe(m.input, m.input),
            state: m.state,
            created_at: m.created_at,
            updated_at: m.updated_at,
            ...(includeEvents ? {
              events: events.filter(e => e.message_id === m.id)
                .map(e => ({ sequence: e.sequence, type: e.type, data: parseJsonSafe(e.data, e.data), created_at: e.created_at })),
            } : {}),
          })),
          total,
          next_offset: offset + msgs.length < total ? offset + msgs.length : null,
        }));
      }
      if (name === 'list_feishu_private_chats') {
        fields(args, []);
        const chats = await listBoundPersonalPrivateChats(store, actor.principal_id, tenant);
        return {
          chats: chats.map(c => ({ chat_id: c.id, app_name: c.app_name || '', tenant_name: c.tenant_name || '', last_received_at: c.last_received_at })),
        };
      }
      if (name === 'search_conversation_history') {
        fields(args, ['chat_id', 'message_id', 'sender_id', 'reply_to', 'thread_id', 'from', 'to', 'keyword', 'cursor', 'limit', 'direction']);
        const target = await resolvePersonalChat(args.chat_id);
        if ('error' in target) return target as Json;
        return await queryCleanLedger(store, channels!, String(target.id), args);
      }
      if (name === 'read_conversation_message') {
        fields(args, ['chat_id', 'message_id', 'part', 'offset', 'limit']);
        const target = await resolvePersonalChat(args.chat_id);
        if ('error' in target) return target as Json;
        return await readCleanLedgerMessage(store, channels!, String(target.id), args);
      }
      if (name === 'read_conversation_summary') {
        fields(args, ['chat_id', 'from', 'to', 'participant', 'keyword', 'cursor', 'limit']);
        const target = await resolvePersonalChat(args.chat_id);
        if ('error' in target) return target as Json;
        return await readChatSummary(store, String(target.id), args);
      }
      if (name === 'list_own_tasks') {
        fields(args, ['offset', 'limit']);
        const offset = args.offset === undefined ? 0 : Number(args.offset);
        const limit = args.limit === undefined ? 20 : Number(args.limit);
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) fail(400, 'invalid_pagination');
        const tenantClause = tenant ? " AND (c.tenant_id='' OR c.tenant_id=?)" : '';
        const tenantArgs = tenant ? [tenant] : [];
        const ownerIds=(await oldSql(store.pg).all(`SELECT id FROM management_conversations c WHERE c.principal_id=? AND c.deleted_at IS NULL${tenantClause}`,
          actor.principal_id,...tenantArgs)).map(row=>String(row.id));
        const {rows,total} = await pageOwnTasks(store,{kind:'management',owner_id:'',service_role_id:managementAssistant,principal_id:actor.principal_id,fence:String(authRev)},limit,offset,ownerIds);
        return {
          own_tasks: rows.map(row => {
            const rounds = (store.secrets.open(String(row.history), 'own-task:' + row.id) as Json).rounds as any[];
            return {
              task_id: row.id,
              conversation_id: row.owner_id,
              title: row.title,
              state: row.control ?? row.state,
              rounds: row.rounds,
              error: row.error ?? null,
              updated_at: row.updated_at,
              last_conclusion: redactor().text(String(rounds?.at(-1)?.conclusion ?? '')).slice(0, 2000),
            };
          }),
          total,
          next_offset: offset + rows.length < total ? offset + rows.length : null,
        };
      }
      if (name === 'read_own_task') {
        fields(args, ['task_id']);
        const tenantClause = tenant ? " AND (c.tenant_id='' OR c.tenant_id=?)" : '';
        const tenantArgs = tenant ? [tenant] : [];
        const ownerIds=(await oldSql(store.pg).all(`SELECT id FROM management_conversations c WHERE c.principal_id=? AND c.deleted_at IS NULL${tenantClause}`,
          actor.principal_id,...tenantArgs)).map(row=>String(row.id));
        const row = await findOwnTask(store,{kind:'management',owner_id:'',service_role_id:managementAssistant,principal_id:actor.principal_id,fence:String(authRev)},text(args.task_id,100),ownerIds);
        if (!row) return { error: 'own_task_not_found' };
        const rounds = (store.secrets.open(String(row.history), 'own-task:' + row.id) as Json).rounds;
        return redactor().clean(traceClean({ task_id: row.id, conversation_id: row.owner_id, title: row.title, state: row.control ?? row.state, history: rounds }));
      }
      if (name === 'list_projects') {
        fields(args, []);
        const ids = management.projects(actor);
        // One read, in the order management.projects gave.
        const names = new Map((ids.length ? await store.pg.sql`SELECT id,full_name FROM repositories WHERE id=ANY(${ids}::text[])` : [])
          .map(r => [String(r.id), r.full_name]));
        const projects = ids.filter(id => names.has(id)).map(id => ({ id, repository: names.get(id) }));
        return { projects };
      }
      if (name === 'list_project_tasks' || name === 'read_project_task') {
        const project = await resolveProject(args.repository);
        if (!project) return { error: 'repository_not_found' };
        await management.scope(actor, String(project.id), 'tasks.read');
        return name === 'list_project_tasks'
          ? { repository: project.full_name, ...await readPagedTasks(store, String(project.id), args) }
          : { repository: project.full_name, ...(await readOneTask(store, String(project.id), args)) };
      }
      if (name === 'search_project_memory' || name === 'read_project_memory') {
        if (!manager) return { error: 'notes_unavailable' };
        const project = await resolveProject(args.repository);
        if (!project) return { error: 'repository_not_found' };
        memoryAuthorize({ actor }, String(project.id), false);
        await migrateLegacyProjectMemories(store, manager, String(project.id));
        if (name === 'search_project_memory') {
          fields(args, ['repository', 'query', 'path', 'offset', 'limit']);
          const result = await searchProjectNotes(manager, String(project.id), String(args.query ?? ''), {
            path: typeof args.path === 'string' ? args.path : undefined,
            offset: args.offset === undefined ? undefined : Number(args.offset),
            limit: args.limit === undefined ? undefined : Number(args.limit),
          });
          await guard();
          return { repository: project.full_name, ...(result as unknown as Json) };
        }
        fields(args, ['repository', 'id', 'revision', 'offset', 'limit']);
        const offset = args.offset === undefined ? 0 : Number(args.offset);
        const limit = args.limit === undefined ? DEFAULT_RECORD_CHARS : Number(args.limit);
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RECORD_CHARS) {
          return { error: 'invalid_memory_offset' };
        }
        const file = await readProjectNote(manager, String(project.id), text(args.id, 500), args.revision === undefined ? undefined : Number(args.revision));
        await guard();
        if (file?.deleted) return { error: 'note_not_found' };
        if (file?.binary || file?.availability === 'unsupported_format') return { repository: project.full_name, id: file.id, path: file.path, availability: 'unsupported_format' };
        const body = redactor().text(String(file?.content ?? ''));
        return {
          repository: project.full_name,
          id: file.id,
          path: file.path,
          revision: Number(file.revision ?? 1),
          body: body.slice(offset, offset + limit),
          offset,
          next_offset: offset + limit < body.length ? offset + limit : null,
          total_characters: body.length,
        };
      }
      if (name === 'list_consolidation_runs') {
        fields(args, ['offset', 'limit']);
        const listed = await listConsolidationRuns(store, {
          scope_kind: 'personal_assistant',
          scope_id: scopeId,
          offset: args.offset === undefined ? 0 : Number(args.offset),
          limit: args.limit === undefined ? 20 : Math.min(50, Number(args.limit)),
        });
        return {
          ...listed,
          retention: consolidationRunRetentionWindow(retentionSettings(store), undefined, now()),
        } as unknown as Json;
      }
      return { error: 'tool_not_allowed' };
    } catch (error) {
      if (!(error instanceof HttpError || error instanceof TaskError)) throw error;
      await guard();
      return { error: error.code, ...(error instanceof TaskError && error.detail ? { detail: redactor().text(error.detail) } : {}) };
    }
  };
}
