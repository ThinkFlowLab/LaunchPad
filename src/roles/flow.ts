import type { Store, Row } from '../storage/database.js';
import { fail, type Json } from '../core/security.js';
import { roleKind } from './catalog.js';
import { currentRoleConfiguration, entryEnabled, liveRoleConfiguration, type RoleConfiguration } from './definition.js';
import { memoryAuthorize, type MemoryAccess } from '../memory/access.js';
import { traceClean } from '../tasks/trace.js';
import { oldRows } from '../tasks/repo/shape.js';
import { historyBodyCharactersSql, roleEventResultFailure, ROLE_EVENT_TEXT_PREVIEW_CHARS, modelTextIdentity } from '../storage/history-bodies.js';
import { historyData, modelSnapshot, unreadable } from '../storage/payloads.js';
import { gatekeeperChecklist } from '../tasks/acceptance.js';

/** Attributes a due `queued` task under controller or direct executor-role dispatch. */
export function attributeControllerQueuedRole(task: Row, config: RoleConfiguration, origin?: Row | null): string | null {
  const enabled = new Set(config.roles.filter(r => r.enabled).map(r => r.role_id));
  if (task.phase === 'acceptance') return enabled.has('qa') ? 'qa' : null;
  const explicitRole = typeof origin?.executor_role === 'string' && origin.executor_role
    ? origin.executor_role
    : (() => { const r = parseJson(task.input)?.executor_role; return typeof r === 'string' && r ? r : null; })();
  if (explicitRole) {
    return enabled.has(explicitRole) ? explicitRole : null;
  }
  const kind = String(task.kind ?? '');
  let target: string | null = null;
  if (kind === 'development.issue' || kind === 'development.pr' || kind === 'task.development') {
    target = entryEnabled(config, 'development') ? config.controller.role : 'dev';
  } else if (kind === 'task.request') {
    target = entryEnabled(config, 'request') ? config.controller.role : 'dev';
  } else if (kind === 'review.issue' || kind === 'review.pr') {
    target = enabled.has('reviewer') ? 'reviewer' : entryEnabled(config, 'review') ? config.controller.role : 'dev';
  } else if (kind === 'actions.failures') {
    target = entryEnabled(config, 'actions') ? config.controller.role : 'dev';
  } else if (kind.startsWith('workflow.') || kind === 'release.observe' || kind === 'release.notes') {
    target = 'dev';
  }
  return target && enabled.has(target) ? target : null;
}

/** Resolves the exact role whose concurrency limit blocked a `status='retry_wait' & error_code='role_capacity'` task (#283). */
export async function attributeCapacityWaitingRole(store: Store, taskId: string, config: RoleConfiguration): Promise<string | null> {
  const enabled = new Set(config.roles.filter(r => r.enabled).map(r => r.role_id));
  const sql = store.pg.sql;
  const [stoppedRun] = await sql`SELECT role FROM task_runs WHERE task_id=${taskId} AND stop_reason='role_capacity' AND role IS NOT NULL ORDER BY seq DESC LIMIT 1`;
  if (stoppedRun?.role && enabled.has(String(stoppedRun.role))) return String(stoppedRun.role);
  const [admission] = await sql`SELECT task_history_field(data,'role') AS role FROM task_history WHERE task_id=${taskId} AND type='role_run_admission' ORDER BY id DESC LIMIT 1`;
  if (admission?.role && enabled.has(String(admission.role))) return String(admission.role);
  // task_history_json reads a log that is not JSON as NULL, where a cast would fail the query.
  const [fault] = await sql`SELECT task_history_json(content)->>'detail' AS detail FROM task_logs WHERE task_id=${taskId} AND length(content)<=4096
    AND task_history_json(content)->>'type'='fault' AND task_history_json(content)->>'code'='role_capacity' ORDER BY seq DESC LIMIT 1`;
  const prefix = typeof fault?.detail === 'string' ? /^([^：:\s]+)[：:]/.exec(fault.detail)?.[1] : null;
  return prefix && enabled.has(prefix) ? prefix : null;
}

function overlapObserverRuns(a: Row, b: Row): boolean {
  if (a.role === b.role) return false;
  if (a.candidate_version && b.candidate_version && a.candidate_version === b.candidate_version) return true;
  const aStart = Date.parse(String(a.started_at ?? ''));
  const bStart = Date.parse(String(b.started_at ?? ''));
  const aEnd = a.ended_at ? Date.parse(String(a.ended_at)) : Infinity;
  if (!Number.isNaN(aStart) && !Number.isNaN(bStart)) {
    return bStart <= aEnd + 1500;
  }
  return false;
}

function parseJson(raw: unknown): any {
  if (typeof raw !== 'string' || !raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function clipText(value: unknown, max = 140): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

const COMMAND_TOOL_NAMES = new Set(['run_command', 'bash', 'command', 'execute_command']);
const CONTROL_PLANE_TOOL_NAMES = new Set([
  'submit_acceptance', 'acceptance', 'submit_role_result', 'submit_delivery', 'nominate_delivery', 'finish_coordination',
  'delegate_role', 'delegate_roles', 'plan_task', 'submit_report', 'post_review', 'create_pull_request', 'finish_review',
  'push_bot_branch', 'merge_pull_request', 'submit_followup_plan', 'submit_retry_decision', 'read_task_record',
  'read_task_history', 'read_evidence', 'read_related_artifact', 'read_tool_result', 'manage_task', 'create_task',
  'grant_writes', 'subscribe_event', 'cancel_event_subscription', 'github_read', 'github_search', 'read_job_log',
  'download_artifact', 'fetch_github_media', 'record_progress', 'search_project_memory', 'read_project_memory',
  'remember_project_memory', 'submit_feedback', 'acceptance_review',
]);
const MODEL_TEXT_PREVIEW_CHARS = 1000;

function isCommandToolName(name: unknown): boolean {
  return COMMAND_TOOL_NAMES.has(String(name ?? '').toLowerCase());
}

function textFromContent(value: any): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(part => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (typeof part.text === 'string') return part.text;
      if (part.type && ['thinking', 'reasoning', 'redacted_thinking'].includes(String(part.type))) return '';
      if (typeof part.content === 'string') return part.content;
      if (part.content !== undefined) return textFromContent(part.content);
      return '';
    }).filter(Boolean).join('\n');
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (value.content !== undefined) return textFromContent(value.content);
  }
  return '';
}

function snapshotPayload(value: any): any {
  if (value && typeof value === 'object' && value.schema_version === 1 && 'data' in value) return value.data;
  return value;
}

/** Model-visible text of a stored response snapshot; reasoning/thinking fields are never included. */
function visibleResponseText(value: any): string {
  const data = snapshotPayload(value);
  if (!data || typeof data !== 'object') return '';
  if (Array.isArray(data.choices) && data.choices[0]) {
    const choice = data.choices[0];
    return textFromContent(choice.message?.content ?? choice.text ?? '');
  }
  if (typeof data.output_text === 'string' && !data.output) return data.output_text;
  if (Array.isArray(data.output)) {
    let text = '';
    for (const item of data.output) {
      if (!item || typeof item !== 'object' || item.type === 'reasoning') continue;
      if (item.type === 'message') text += textFromContent(item.content);
      else if (item.type === 'output_text' && typeof item.text === 'string') text += item.text;
    }
    return text || (typeof data.output_text === 'string' ? data.output_text : '');
  }
  if (Array.isArray(data.content)) {
    return data.content.filter((b: any) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string')
      .map((b: any) => b.text).join('');
  }
  if (typeof data.content === 'string') return data.content;
  return '';
}

interface RunStepSummary {
  steps: number;
  tools: number;
  commands: number;
  has_error: boolean;
}

function emptyStepSummary(): RunStepSummary {
  return { steps: 0, tools: 0, commands: 0, has_error: false };
}

function modelStateIsError(state: unknown): boolean {
  return ['http_error', 'transport_error', 'invalid_response', 'guard_failed', 'interrupted'].includes(String(state ?? ''));
}

function summarizeHistorySteps(steps: any[]): RunStepSummary {
  const summary = emptyStepSummary();
  for (const step of steps) {
    const kind = String(step?.kind ?? '');
    if (kind === 'tool') {
      summary.steps++;
      if (isCommandToolName(step.tool)) summary.commands++;
      else if (step.tool) summary.tools++;
      if (step.status === 'error') summary.has_error = true;
    } else if (kind === 'model') {
      summary.steps++;
      if (step.status === 'error') summary.has_error = true;
    } else if (['role_result', 'nomination', 'acceptance', 'event'].includes(kind)) {
      summary.steps++;
      if (step.status === 'error') summary.has_error = true;
    }
  }
  return summary;
}

async function modelRequestViews(store: Store, rows: Row[], allowPrivate: boolean): Promise<Map<string, { model: string | null; preview: string; truncated: boolean }>> {
  const views = new Map<string, { model: string | null; preview: string; truncated: boolean }>();
  const ids = [...new Set(rows.filter(row => row.type === 'model_request' && row.model_request_id).map(row => String(row.model_request_id)))];
  if (!ids.length) return views;
  const requests = oldRows(await store.pg.sql`SELECT id,model_name,response_snapshot,response_ref FROM model_requests WHERE id=ANY(${ids})`);
  // Snapshot files are independent: read them together instead of one request after another.
  await Promise.all(requests.map(async request => {
    const model = request.model_name ? String(request.model_name) : null;
    let text = '';
    if (allowPrivate) {
      try {
        const snapshot = await modelSnapshot(store, request, 'response');
        if (snapshot) text = traceClean(visibleResponseText(JSON.parse(snapshot))).trim();
      } catch { /* unreadable or uncaptured response: the full-text source reports it on demand */ }
    }
    const truncated = text.length > MODEL_TEXT_PREVIEW_CHARS;
    views.set(String(request.id), { model, preview: truncated ? text.slice(0, MODEL_TEXT_PREVIEW_CHARS) : text, truncated });
  }));
  return views;
}

interface CompactHistoryStep {
  kind: 'tool' | 'model' | 'event';
  tool?: string | null;
  call_id?: string | null;
  transport?: string | null;
  arguments?: { command?: string; path?: string } | null;
  created_at?: unknown;
  status?: string;
  model_request?: boolean;
  request_id?: string | null;
  output_preview?: string | null;
  output_text_hash?: string | null;
}

interface RunStepMeta {
  summary: RunStepSummary;
  prompt_source: string | null;
  steps: CompactHistoryStep[];
}

function isTrueFlag(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true' || value === 't';
}

function compactArgs(command: unknown, path: unknown): { command?: string; path?: string } | null {
  const args: { command?: string; path?: string } = {};
  if (typeof command === 'string' && command) args.command = command;
  if (typeof path === 'string' && path) args.path = path;
  return Object.keys(args).length ? args : null;
}

function boundedPreview(text: unknown): string | null {
  return typeof text === 'string' && text ? text.slice(0, ROLE_EVENT_TEXT_PREVIEW_CHARS) : null;
}

/**
 * Compact, per-run history step descriptors for the detail summary and task_logs dedupe. This is one grouped metadata
 * query over task_history: it reads only small classifier fields (never bodies over 64 KiB), opens legacy blob headers
 * only when their old format has no classifier fields, and never reads model response snapshots. Expanded /steps still
 * builds full history steps with previews on demand.
 */
async function loadRunStepMetadata(store: Store, taskId: string, onlyRunId?: string): Promise<Map<string, RunStepMeta>> {
  const characters = () => store.pg.sql.unsafe('(' + historyBodyCharactersSql + ')');
  const header = store.pg.sql.unsafe("starts_with(data,'{\"$historyBody\":')");
  const legacy = store.pg.sql.unsafe("(type='role_run_event' AND starts_with(data,'{\"$historyBody\":') AND task_history_field(data,'type') IS NULL)");
  const failureFor = (key: string) => `(jsonb_typeof(task_history_json(data)#>'{data,${key}}')='object' AND (
    coalesce(task_history_json(data)#>>'{data,${key},error}','') NOT IN ('','false','null')
    OR task_history_json(data)#>>'{data,${key},isError}'='true'
    OR task_history_json(data)#>>'{data,${key},is_error}'='true'
    OR task_history_json(data)#>>'{data,${key},failed}'='true'))`;
  const failures = store.pg.sql.unsafe(`(${failureFor('result')} OR ${failureFor('output')} OR ${failureFor('rawOutput')})`);
  const runFilter = onlyRunId ? store.pg.sql`AND run_id=${onlyRunId}` : store.pg.sql``;
  const rows = oldRows(await store.pg.sql`SELECT id,run_id,type,created_at,
      ${characters()} AS body_characters,
      ${legacy} AS legacy_header,
      CASE WHEN ${header} THEN 1 ELSE 0 END AS is_header,
      CASE WHEN type='role_run_event' AND ${header}
        AND task_history_field(data,'type')='message'
        AND task_history_field(data,'event_has_text') IS NOT NULL
        AND task_history_field(data,'event_text_preview') IS NULL THEN true ELSE false END AS missing_text_preview,
      CASE WHEN type='role_run_event' AND ${header}
        AND task_history_field(data,'type')='message'
        AND task_history_field(data,'event_has_text') IS NOT NULL
        AND task_history_field(data,'event_text_hash') IS NULL THEN true ELSE false END AS missing_text_hash,
      CASE WHEN type='role_run_event' AND ${header}
        AND task_history_field(data,'type') IN ('tool_call','tool_result')
        AND task_history_field(data,'event_is_error') IS NULL THEN true ELSE false END AS missing_failure_field,
      CASE WHEN type='role_run_event' AND ${header} AND (
        task_history_field(data,'type') IS NULL
        OR (task_history_field(data,'type')='message' AND task_history_field(data,'event_has_text') IS NOT NULL
          AND (task_history_field(data,'event_text_preview') IS NULL OR task_history_field(data,'event_text_hash') IS NULL)
          AND ${characters()}<=65536)
        OR (task_history_field(data,'type') IN ('tool_call','tool_result') AND task_history_field(data,'event_is_error') IS NULL)
      ) THEN data END AS legacy_data,
      CASE WHEN type='tool_started' THEN task_history_field(data,'name') END AS tool_name,
      CASE WHEN type='tool_started' THEN task_history_field(data,'call_id') END AS tool_call_id,
      CASE WHEN type='tool_started' THEN task_history_field(data,'transport') END AS tool_transport,
      CASE WHEN type='tool_started' AND ${characters()}<=65536 AND task_history_json(data) IS NOT NULL
        THEN task_history_json(data)#>>'{arguments,command}' END AS tool_command,
      CASE WHEN type='tool_started' AND ${characters()}<=65536 AND task_history_json(data) IS NOT NULL
        THEN task_history_json(data)#>>'{arguments,path}' END AS tool_path,
      CASE WHEN type='tool_observation' THEN task_history_field(data,'call_id') END AS observation_call_id,
      CASE WHEN type='tool_observation' THEN task_history_field(data,'observation_error') END AS observation_error,
      CASE WHEN type='model_request' THEN task_history_field(data,'state') END AS model_state,
      CASE WHEN type='model_request' THEN task_history_field(data,'request_source') END AS request_source,
      CASE WHEN type='model_request' THEN task_history_field(data,'request_id') END AS request_id,
      CASE WHEN type='model_request' OR type='role_run_event' THEN task_history_field(data,'type') END AS event_type,
      CASE WHEN type='role_run_event' THEN
        CASE WHEN ${header} THEN task_history_field(data,'event_harness_event')
             WHEN task_history_json(data) IS NOT NULL THEN task_history_json(data)#>>'{data,harness_event}' END
      END AS event_harness_event,
      CASE WHEN type='role_run_event' THEN
        CASE WHEN ${header} THEN task_history_field(data,'event_name')
             WHEN task_history_json(data) IS NOT NULL THEN coalesce(task_history_json(data)#>>'{data,name}',task_history_json(data)#>>'{data,title}') END
      END AS event_name,
      CASE WHEN type='role_run_event' THEN
        CASE WHEN ${header} THEN task_history_field(data,'event_call_id')
             WHEN task_history_json(data) IS NOT NULL THEN coalesce(task_history_json(data)#>>'{data,call_id}',task_history_json(data)#>>'{data,callId}',task_history_json(data)#>>'{data,toolCallId}') END
      END AS event_call_id,
      CASE WHEN type='role_run_event' THEN
        CASE WHEN ${header} THEN coalesce(task_history_field(data,'event_is_error'),'false')
             WHEN task_history_json(data) IS NOT NULL THEN CASE WHEN task_history_json(data)#>>'{data,isError}'='true'
               OR task_history_json(data)#>>'{data,is_error}'='true' OR task_history_json(data)#>>'{data,failed}'='true'
               OR task_history_json(data)#>>'{data,status}' IN ('failed','error')
               OR ${failures}
               THEN 'true' ELSE 'false' END
             ELSE 'false' END
      END AS event_is_error,
      CASE WHEN type='role_run_event' THEN
        CASE WHEN ${header} THEN task_history_field(data,'event_status')
             WHEN task_history_json(data) IS NOT NULL THEN task_history_json(data)#>>'{data,status}' END
      END AS event_status,
      CASE WHEN type='role_run_event' THEN
        CASE WHEN ${header} THEN task_history_field(data,'event_has_text') IS NOT NULL
             WHEN task_history_json(data) IS NOT NULL THEN length(btrim(coalesce(task_history_json(data)#>>'{data,text}','')))>0
             ELSE false END
      END AS event_has_text,
      CASE WHEN type='role_run_event' THEN
        CASE WHEN ${header} THEN task_history_field(data,'event_text_preview')
             WHEN ${characters()}<=65536 AND task_history_json(data) IS NOT NULL
               THEN left(task_history_json(data)#>>'{data,text}', ${ROLE_EVENT_TEXT_PREVIEW_CHARS}) END
      END AS event_text_preview,
      CASE WHEN type='role_run_event' THEN
        CASE WHEN ${header} THEN task_history_field(data,'event_text_hash') END
      END AS event_text_hash,
      CASE WHEN type='role_run_event' AND NOT ${header} AND ${characters()}<=65536 AND task_history_json(data) IS NOT NULL
        AND task_history_json(data)->>'type'='message'
        THEN task_history_json(data)#>>'{data,text}'
      END AS event_text_full,
      CASE WHEN type='role_run_event' THEN
        CASE WHEN ${header} THEN NULL
             WHEN task_history_json(data) IS NOT NULL THEN task_history_json(data)#>>'{data,phase}' END
      END AS event_phase,
      CASE WHEN type='role_run_event' AND NOT ${header} AND ${characters()}<=65536 AND task_history_json(data) IS NOT NULL THEN
        coalesce(task_history_json(data)#>>'{data,arguments,command}', task_history_json(data)#>>'{data,input,command}',
          task_history_json(data)#>>'{data,rawInput,command}', task_history_json(data)#>>'{data,command}')
      END AS event_command,
      CASE WHEN type='role_run_event' AND NOT ${header} AND ${characters()}<=65536 AND task_history_json(data) IS NOT NULL THEN
        coalesce(task_history_json(data)#>>'{data,arguments,path}', task_history_json(data)#>>'{data,input,path}',
          task_history_json(data)#>>'{data,rawInput,path}', task_history_json(data)#>>'{data,path}')
      END AS event_path,
      CASE WHEN ${header} THEN true ELSE task_history_json(data) IS NOT NULL END AS valid_json
    FROM task_history WHERE task_id=${taskId} AND run_id IS NOT NULL ${runFilter}
      AND type IN ('tool_started','tool_observation','role_run_event','model_request','role_result','delivery_nominated','manager_direct_delivery','acceptance','acceptance_evaluated')
    ORDER BY id ASC`);

  const byRun = new Map<string, Row[]>();
  for (const row of rows) {
    const runId = String(row.run_id ?? '');
    if (!runId) continue;
    const list = byRun.get(runId) ?? [];
    list.push(row);
    byRun.set(runId, list);
  }
  const meta = new Map<string, RunStepMeta>();
  for (const [runId, runRows] of byRun) {
    const steps: CompactHistoryStep[] = [];
    const obsError = new Map<string, boolean>();
    let anyObservationError = false;
    for (const row of runRows) {
      if (row.type !== 'tool_observation') continue;
      const callId = row.observation_call_id != null && String(row.observation_call_id) ? String(row.observation_call_id) : null;
      const error = isTrueFlag(row.observation_error);
      if (error) anyObservationError = true;
      if (callId) obsError.set(callId, error);
    }
    const toolStartRows = runRows.filter(row => row.type === 'tool_started');
    const hasNativeTools = toolStartRows.some(row => Number(row.body_characters) <= 65536 && isTrueFlag(row.valid_json));
    const nativeCallIds = new Set<string>();
    for (const row of toolStartRows) {
      const callId = row.tool_call_id != null && String(row.tool_call_id) ? String(row.tool_call_id) : '';
      if (callId) nativeCallIds.add(callId);
    }
    const isNativeDuplicate = (callId: string | null) => callId ? nativeCallIds.has(callId) : hasNativeTools;
    const eventToolSteps = new Map<string, CompactHistoryStep>();
    const eventToolOpenByName = new Map<string, CompactHistoryStep[]>();
    // Legacy headers (and older new-style message headers without a stored preview) need their blob body decoded.
    // Decode them in bounded parallel batches instead of one sequential await per row on the detail poll path.
    const decodeRows = runRows.filter(row => isTrueFlag(row.legacy_header) || isTrueFlag(row.missing_text_preview)
      || isTrueFlag(row.missing_text_hash) || isTrueFlag(row.missing_failure_field));
    const decodedBodies = new Map<string, any>();
    const decodeBatch = 8;
    for (let index = 0; index < decodeRows.length; index += decodeBatch) {
      await Promise.all(decodeRows.slice(index, index + decodeBatch).map(async row => {
        let body: any = null;
        try { body = parseJson(await historyData(store, { ...row, data: row.legacy_data })); } catch { body = null; }
        decodedBodies.set(String(row.id), body);
      }));
    }

    for (const row of runRows) {
      const type = String(row.type ?? '');
      if (type === 'tool_observation') continue;
      if (type === 'tool_started') {
        const bodyCharacters = Number(row.body_characters) || 0;
        const rawCallId = row.tool_call_id != null && String(row.tool_call_id) ? String(row.tool_call_id) : '';
        const callId = rawCallId || (bodyCharacters <= 65536 ? String(row.id) : '');
        const tool = String(row.tool_name || 'tool');
        const error = !!(callId && obsError.get(callId));
        steps.push({
          kind: 'tool', tool, call_id: callId || null,
          transport: row.tool_transport != null && String(row.tool_transport) ? String(row.tool_transport) : null,
          arguments: compactArgs(row.tool_command, row.tool_path), created_at: row.created_at,
          status: error ? 'error' : 'ok',
        });
        continue;
      }
      if (type === 'model_request') {
        steps.push({
          kind: 'model', tool: null, call_id: null, arguments: null, created_at: row.created_at,
          status: modelRequestStepStatus(String(row.model_state ?? '')),
          model_request: true, request_id: row.request_id != null ? String(row.request_id) : null, output_preview: null,
        });
        continue;
      }
      if (type === 'role_result' || type === 'delivery_nominated' || type === 'manager_direct_delivery'
        || type === 'acceptance' || type === 'acceptance_evaluated') {
        steps.push({ kind: 'event', tool: null, arguments: null, created_at: row.created_at, status: 'ok' });
        continue;
      }
      if (type !== 'role_run_event') continue;

      let evType = row.event_type != null ? String(row.event_type) : '';
      let evHarness = row.event_harness_event != null ? String(row.event_harness_event) : '';
      let evName = row.event_name != null ? String(row.event_name) : '';
      let callId = row.event_call_id != null && String(row.event_call_id) ? String(row.event_call_id) : null;
      let failed = isTrueFlag(row.event_is_error);
      let phase = row.event_phase != null ? String(row.event_phase) : '';
      let hasText = isTrueFlag(row.event_has_text);
      let command = row.event_command;
      let path = row.event_path;
      let textPreview = row.event_text_preview != null && String(row.event_text_preview) ? String(row.event_text_preview) : null;
      let textHash = row.event_text_hash != null && String(row.event_text_hash) ? String(row.event_text_hash) : null;
      if (!textHash && typeof row.event_text_full === 'string' && row.event_text_full) textHash = modelTextIdentity(row.event_text_full);
      if (!textPreview && typeof row.event_text_full === 'string' && row.event_text_full) textPreview = boundedPreview(row.event_text_full);
      let legacyHeader = isTrueFlag(row.legacy_header);
      const bodyCharacters = Number(row.body_characters) || 0;
      if (legacyHeader) {
        const body = decodedBodies.get(String(row.id));
        if (!body) {
          steps.push({ kind: 'event', tool: null, arguments: null, created_at: row.created_at, status: 'ok' });
          continue;
        }
        evType = body.type != null ? String(body.type) : '';
        const evData = body.data && typeof body.data === 'object' ? body.data : {};
        evHarness = typeof evData.harness_event === 'string' ? evData.harness_event : '';
        evName = String(evData.name ?? evData.title ?? '');
        const rawLegacyCall = evData.call_id ?? evData.callId ?? evData.toolCallId ?? null;
        callId = rawLegacyCall != null && String(rawLegacyCall) ? String(rawLegacyCall) : null;
        failed = roleEventResultFailure(evData);
        phase = String(evData.phase ?? '');
        hasText = typeof evData.text === 'string' && evData.text.trim().length > 0;
        textPreview = hasText ? boundedPreview(evData.text) : null;
        textHash = hasText ? modelTextIdentity(evData.text) : null;
        const rawArgs = evData.arguments !== undefined ? evData.arguments
          : evData.input !== undefined ? evData.input : evData.rawInput;
        const argsObj = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
        command = typeof argsObj.command === 'string' ? argsObj.command : (typeof evData.command === 'string' ? evData.command : null);
        path = typeof argsObj.path === 'string' ? argsObj.path : (typeof evData.path === 'string' ? evData.path : null);
      } else {
        const body = decodedBodies.get(String(row.id));
        const evData = body?.data && typeof body.data === 'object' ? body.data : null;
        if (evData && (isTrueFlag(row.missing_text_preview) || isTrueFlag(row.missing_text_hash))) {
          if (typeof evData.text === 'string' && evData.text.trim()) {
            if (!textPreview) textPreview = boundedPreview(evData.text);
            if (!textHash) textHash = modelTextIdentity(evData.text);
          }
        }
        if (evData && isTrueFlag(row.missing_failure_field)) failed = roleEventResultFailure(evData);
      }

      const isToolEvent = evHarness === 'tool' && (evType === 'tool_call' || evType === 'tool_result');
      if (isToolEvent) {
        if (isNativeDuplicate(callId)) continue;
        const name = evName || 'tool';
        const isCompletion = evType === 'tool_result' || phase === 'completed';
        const openForName = eventToolOpenByName.get(name) ?? [];
        let existing: CompactHistoryStep | null = null;
        if (callId && eventToolSteps.has(callId)) existing = eventToolSteps.get(callId)!;
        else existing = openForName.find(step => !step.call_id) ?? null;
        if (isCompletion) {
          if (existing) {
            if (!existing.arguments) existing.arguments = compactArgs(command, path);
            if (failed) existing.status = 'error';
            else if (existing.status === 'running' || existing.status === 'unknown') existing.status = 'ok';
            const index = openForName.indexOf(existing);
            if (index !== -1) openForName.splice(index, 1);
            eventToolOpenByName.set(name, openForName);
          } else {
            const step: CompactHistoryStep = {
              kind: 'tool', tool: name, call_id: callId, transport: null,
              arguments: compactArgs(command, path), created_at: row.created_at,
              status: failed ? 'error' : 'ok',
            };
            if (callId) eventToolSteps.set(callId, step);
            steps.push(step);
          }
        } else {
          const step: CompactHistoryStep = {
            kind: 'tool', tool: name, call_id: callId, transport: null,
            arguments: compactArgs(command, path), created_at: row.created_at,
            status: failed ? 'error' : 'running',
          };
          if (callId) eventToolSteps.set(callId, step);
          openForName.push(step);
          eventToolOpenByName.set(name, openForName);
          steps.push(step);
        }
        continue;
      }

      if (legacyHeader) {
        if (bodyCharacters > 65536) {
          steps.push({ kind: 'event', tool: null, arguments: null, created_at: row.created_at, status: 'ok' });
        } else if (evType === 'message' && hasText) {
          steps.push({ kind: 'model', tool: null, call_id: null, arguments: null, created_at: row.created_at, status: 'ok', output_preview: textPreview, output_text_hash: textHash });
        }
        continue;
      }
      if (!isTrueFlag(row.valid_json)) {
        steps.push({ kind: 'event', tool: null, arguments: null, created_at: row.created_at, status: 'ok' });
        continue;
      }
      if (bodyCharacters > 65536) {
        steps.push({ kind: 'event', tool: null, arguments: null, created_at: row.created_at, status: 'ok' });
        continue;
      }
      if (evType === 'message' && hasText) {
        steps.push({ kind: 'model', tool: null, call_id: null, arguments: null, created_at: row.created_at, status: 'ok', output_preview: textPreview, output_text_hash: textHash });
      }
    }

    let promptSource: string | null = null;
    for (const row of runRows) {
      if (row.type !== 'model_request') continue;
      const requestSource = row.request_source != null && String(row.request_source) ? String(row.request_source) : null;
      const requestId = row.request_id != null && String(row.request_id) ? String(row.request_id) : null;
      const source = requestSource || (requestId ? `model_requests:${requestId}:request` : null);
      if (source) { promptSource = source; break; }
    }
    const summary = summarizeHistorySteps(steps as any[]);
    if (anyObservationError) summary.has_error = true;
    meta.set(runId, { summary, prompt_source: promptSource, steps });
  }
  return meta;
}

async function loadRunStepRows(store: Store, taskId: string, runId: string): Promise<Row[]> {
  const characters = () => store.pg.sql.unsafe('(' + historyBodyCharactersSql + ')');
  const failureFor = (key: string) => `(jsonb_typeof(task_history_json(data)#>'{data,${key}}')='object' AND (
    coalesce(task_history_json(data)#>>'{data,${key},error}','') NOT IN ('','false','null')
    OR task_history_json(data)#>>'{data,${key},isError}'='true'
    OR task_history_json(data)#>>'{data,${key},is_error}'='true'
    OR task_history_json(data)#>>'{data,${key},failed}'='true'))`;
  const failures = store.pg.sql.unsafe(`(${failureFor('result')} OR ${failureFor('output')} OR ${failureFor('rawOutput')})`);
  const legacyClassification = store.pg.sql.unsafe(`task_history_field(data,'type') IS NULL
    OR (task_history_field(data,'type') IN ('tool_call','tool_result') AND task_history_field(data,'event_is_error') IS NULL)`);
  return oldRows(await store.pg.sql`SELECT id,task_id,type,run_id,created_at,
      CASE WHEN ${characters()}<=65536
        OR (type='role_run_event' AND starts_with(data,'{"$historyBody":') AND (${legacyClassification}))
        THEN data END AS data,
      CASE WHEN ${characters()}>65536 AND type='role_run_event'
        AND starts_with(data,'{"$historyBody":') AND (${legacyClassification}) THEN true ELSE false END AS oversize_legacy,
      CASE WHEN ${characters()}>65536 THEN task_history_field(data,'transport') END AS oversize_transport,
      CASE WHEN ${characters()}>65536 THEN coalesce(task_history_field(data,'call_id'), task_history_field(data,'event_call_id'),
        CASE WHEN task_history_json(data) IS NOT NULL THEN coalesce(task_history_json(data)#>>'{data,call_id}',task_history_json(data)#>>'{data,callId}',task_history_json(data)#>>'{data,toolCallId}') END) END AS oversize_call_id,
      CASE WHEN ${characters()}>65536 THEN coalesce(task_history_field(data,'name'), task_history_field(data,'event_name'),
        CASE WHEN task_history_json(data) IS NOT NULL THEN coalesce(task_history_json(data)#>>'{data,name}',task_history_json(data)#>>'{data,title}') END) END AS oversize_name,
      CASE WHEN ${characters()}>65536 THEN
        CASE WHEN type='role_run_event' THEN
          coalesce(task_history_field(data,'event_is_error'),'false')='true'
          OR task_history_field(data,'event_status') IN ('failed','error')
          OR (task_history_json(data) IS NOT NULL AND (
            task_history_json(data)#>>'{data,isError}'='true' OR task_history_json(data)#>>'{data,is_error}'='true'
            OR task_history_json(data)#>>'{data,failed}'='true' OR task_history_json(data)#>>'{data,status}' IN ('failed','error')
            OR ${failures}
          ))
        ELSE task_history_field(data,'observation_error')='true' END
      END AS oversize_error,
      CASE WHEN ${characters()}>65536 AND type='role_run_event' THEN task_history_field(data,'type') END AS oversize_event_type,
      CASE WHEN ${characters()}>65536 AND type='role_run_event' THEN
        coalesce(task_history_field(data,'event_harness_event'),
          CASE WHEN task_history_json(data) IS NOT NULL THEN task_history_json(data)#>>'{data,harness_event}' END)
      END AS oversize_harness_event,
      CASE WHEN type='model_request' THEN task_history_field(data,'request_id') END AS model_request_id
    FROM task_history WHERE task_id=${taskId} AND run_id=${runId}
      AND type IN ('tool_started','tool_observation','role_run_event','model_request','role_result','delivery_nominated','manager_direct_delivery','acceptance','acceptance_evaluated')
    ORDER BY id ASC`);
}

async function loadRunStepLogs(store: Store, taskId: string, afterSeq?: number): Promise<Row[]> {
  if (afterSeq !== undefined) {
    return oldRows(await store.pg.sql`SELECT id,seq,run_id,created_at,content,
        CASE WHEN content_ref IS NOT NULL THEN 1 ELSE 0 END AS content_truncated
      FROM task_logs
      WHERE task_id=${taskId} AND seq>${afterSeq}
        AND task_history_json(content)->>'type' IN ('tool','command','model','tool_start')
      ORDER BY seq ASC`);
  }
  return oldRows(await store.pg.sql`SELECT id,seq,run_id,created_at,content,
      CASE WHEN content_ref IS NOT NULL THEN 1 ELSE 0 END AS content_truncated
    FROM task_logs
    WHERE task_id=${taskId}
      AND task_history_json(content)->>'type' IN ('tool','command','model','tool_start')
    ORDER BY seq ASC`);
}
function timeMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  return Date.parse(String(value ?? ''));
}

/** Attribute legacy task_logs with NULL/unknown run_id exactly as the console timeline does (run time span). */
function assignStepLogsToRuns(logs: Row[], runs: Row[]): Map<string, Row[]> {
  const byRun = new Map<string, Row[]>(runs.map(run => [String(run.id), []]));
  const spans = runs.map(run => ({
    id: String(run.id),
    role: run.role,
    start: timeMs(run.started_at) || 0,
    end: run.ended_at ? (timeMs(run.ended_at) || Infinity) : Infinity,
  }));
  for (const log of logs) {
    const logRunId = log.run_id != null ? String(log.run_id) : '';
    if (logRunId && byRun.has(logRunId)) {
      byRun.get(logRunId)!.push(log);
      continue;
    }
    const at = timeMs(log.created_at);
    let chosen: string | null = null;
    if (!Number.isNaN(at) && spans.length) {
      const matching = spans.filter(span => at >= span.start - 500 && at <= span.end + 500);
      chosen = (matching.find(span => span.role !== 'manager') || matching.at(-1))?.id || null;
      if (!chosen) chosen = at < spans[0]!.start ? spans[0]!.id : spans.at(-1)!.id;
    } else if (spans.length) {
      chosen = spans.at(-1)!.id;
    }
    if (chosen && byRun.has(chosen)) byRun.get(chosen)!.push(log);
  }
  return byRun;
}

async function loadAssignedStepLogs(store: Store, taskId: string, runs: Row[]): Promise<Map<string, Row[]>> {
  const logs = await loadRunStepLogs(store, taskId);
  return assignStepLogsToRuns(logs, runs);
}

interface TaskDetailStepCache {
  version: string;
  historyMaxId: number;
  logMaxSeq: number;
  meta: Map<string, RunStepMeta>;
  logs: Row[];
  metaRows: number;
  metaBytes: number;
  rows: number;
  bytes: number;
}

const taskDetailStepCaches = new WeakMap<Store, Map<string, TaskDetailStepCache>>();
const TASK_DETAIL_STEP_CACHE_LIMIT = 32;
const TASK_DETAIL_STEP_CACHE_MAX_ROWS = 5000;
const TASK_DETAIL_STEP_CACHE_MAX_BYTES = 8 * 1024 * 1024;

function metaSize(meta: Map<string, RunStepMeta>): { rows: number; bytes: number } {
  let rows = 0, bytes = 0;
  for (const item of meta.values()) {
    rows += item.steps.length;
    bytes += 160;
    for (const step of item.steps) {
      bytes += 192 + (typeof step.output_preview === 'string' ? step.output_preview.length * 2 : 0);
    }
  }
  return { rows, bytes: bytes + 64 };
}

function logSize(row: Row): { rows: number; bytes: number } {
  return { rows: 1, bytes: 256 + (typeof row.content === 'string' ? row.content.length * 2 : 0) };
}

function trimTaskDetailCache(byTask: Map<string, TaskDetailStepCache>, keepTaskId: string): void {
  const kept = byTask.get(keepTaskId);
  if (kept && (kept.rows > TASK_DETAIL_STEP_CACHE_MAX_ROWS || kept.bytes > TASK_DETAIL_STEP_CACHE_MAX_BYTES)) {
    byTask.delete(keepTaskId);
    return;
  }
  while (byTask.size > TASK_DETAIL_STEP_CACHE_LIMIT) {
    const oldest = byTask.keys().next().value;
    if (oldest === undefined) break;
    byTask.delete(oldest);
  }
  while (byTask.size > 1) {
    let rows = 0, bytes = 0;
    for (const entry of byTask.values()) { rows += entry.rows; bytes += entry.bytes; }
    if (rows <= TASK_DETAIL_STEP_CACHE_MAX_ROWS && bytes <= TASK_DETAIL_STEP_CACHE_MAX_BYTES) return;
    const oldest = byTask.keys().next().value;
    if (oldest === undefined) break;
    byTask.delete(oldest);
  }
}

/**
 * Bounded, incrementally maintained cache for the detail poll path. Unchanged polls reuse everything; a new
 * task_logs row appends only rows after the cached max(seq), and new task_history rows reload only the affected run's
 * compact metadata (so earlier runs keep their decoded legacy headers). Cache entries are bounded by task count,
 * total rows and approximate bytes.
 */
async function loadTaskDetailStepData(store: Store, taskId: string): Promise<TaskDetailStepCache> {
  const [versionRow] = oldRows(await store.pg.sql`SELECT
    (SELECT coalesce(max(id), 0) FROM task_history WHERE task_id=${taskId})::text AS history_max,
    (SELECT coalesce(max(seq), 0) FROM task_logs WHERE task_id=${taskId})::text AS log_max`);
  const historyMaxId = Number(versionRow?.history_max) || 0;
  const logMaxSeq = Number(versionRow?.log_max) || 0;
  const version = `${historyMaxId}:${logMaxSeq}`;
  let byTask = taskDetailStepCaches.get(store);
  if (!byTask) {
    byTask = new Map();
    taskDetailStepCaches.set(store, byTask);
  }
  const cached = byTask.get(taskId);
  if (cached && cached.version === version) {
    byTask.delete(taskId);
    byTask.set(taskId, cached);
    return cached;
  }
  let entry: TaskDetailStepCache;
  const canUpdate = !!cached && historyMaxId >= cached.historyMaxId && logMaxSeq >= cached.logMaxSeq;
  if (canUpdate && cached) {
    const loadedLogs = logMaxSeq > cached.logMaxSeq ? await loadRunStepLogs(store, taskId, cached.logMaxSeq) : [];
    let loadedMaxSeq = 0;
    for (const row of loadedLogs) {
      const seq = Number(row.seq);
      if (Number.isFinite(seq) && seq > loadedMaxSeq) loadedMaxSeq = seq;
    }
    // A row may commit between the version snapshot and the log query. Pin the cursor to the rows actually loaded
    // (and the snapshot) so the next poll never reloads them; seq/id dedupe is an extra guard.
    const effectiveLogMaxSeq = Math.max(logMaxSeq, cached.logMaxSeq, loadedMaxSeq);
    const seenSeqs = new Set<string>(), seenIds = new Set<string>();
    for (const row of cached.logs) {
      if (row.seq !== undefined && row.seq !== null) seenSeqs.add(String(row.seq));
      if (row.id !== undefined && row.id !== null) seenIds.add(String(row.id));
    }
    const newLogs: Row[] = [];
    for (const row of loadedLogs) {
      const seqKey = row.seq !== undefined && row.seq !== null ? String(row.seq) : null;
      const idKey = row.id !== undefined && row.id !== null ? String(row.id) : null;
      if ((seqKey && seenSeqs.has(seqKey)) || (idKey && seenIds.has(idKey))) continue;
      if (seqKey) seenSeqs.add(seqKey);
      if (idKey) seenIds.add(idKey);
      newLogs.push(row);
    }
    let nextMeta = cached.meta;
    let metaRows = cached.metaRows;
    let metaBytes = cached.metaBytes;
    if (historyMaxId > cached.historyMaxId) {
      const affectedRows = oldRows(await store.pg.sql`SELECT DISTINCT run_id FROM task_history
        WHERE task_id=${taskId} AND id>${cached.historyMaxId} AND run_id IS NOT NULL
          AND type IN ('tool_started','tool_observation','role_run_event','model_request','role_result','delivery_nominated','manager_direct_delivery','acceptance','acceptance_evaluated')
        ORDER BY run_id ASC`);
      const affected = affectedRows.map(row => String(row.run_id));
      if (affected.length) {
        if (affected.length > 4) {
          nextMeta = await loadRunStepMetadata(store, taskId);
        } else {
          nextMeta = new Map(cached.meta);
          for (const runId of affected) {
            const partial = await loadRunStepMetadata(store, taskId, runId);
            const updated = partial.get(runId);
            if (updated) nextMeta.set(runId, updated);
            else nextMeta.delete(runId);
          }
        }
        const size = metaSize(nextMeta);
        metaRows = size.rows;
        metaBytes = size.bytes;
      }
    }
    let rowCount = nextMeta === cached.meta ? cached.metaRows : metaRows;
    let byteCount = nextMeta === cached.meta ? cached.metaBytes : metaBytes;
    let logRows = cached.logs.length;
    let logBytes = cached.bytes - cached.metaBytes;
    for (const row of newLogs) {
      const size = logSize(row);
      logRows += size.rows;
      logBytes += size.bytes;
    }
    entry = {
      version: `${historyMaxId}:${effectiveLogMaxSeq}`, historyMaxId, logMaxSeq: effectiveLogMaxSeq,
      meta: nextMeta, logs: newLogs.length ? cached.logs.concat(newLogs) : cached.logs,
      metaRows: rowCount, metaBytes: byteCount,
      rows: rowCount + logRows, bytes: byteCount + logBytes,
    };
  } else {
    const [meta, logs] = await Promise.all([loadRunStepMetadata(store, taskId), loadRunStepLogs(store, taskId)]);
    const metaStats = metaSize(meta);
    let logRows = 0, logBytes = 0, loadedMaxSeq = 0;
    for (const row of logs) {
      const size = logSize(row);
      logRows += size.rows;
      logBytes += size.bytes;
      const seq = Number(row.seq);
      if (Number.isFinite(seq) && seq > loadedMaxSeq) loadedMaxSeq = seq;
    }
    const effectiveLogMaxSeq = Math.max(logMaxSeq, loadedMaxSeq);
    entry = {
      version: `${historyMaxId}:${effectiveLogMaxSeq}`, historyMaxId, logMaxSeq: effectiveLogMaxSeq,
      meta, logs,
      metaRows: metaStats.rows, metaBytes: metaStats.bytes,
      rows: metaStats.rows + logRows, bytes: metaStats.bytes + logBytes,
    };
  }
  byTask.delete(taskId);
  byTask.set(taskId, entry);
  trimTaskDetailCache(byTask, taskId);
  return entry;
}

interface MergeLogStep {
  type: 'tool' | 'model';
  name: string;
  callId: string | null;
  atMs: number;
  args: any;
  command: string | null;
  path: string | null;
  content: string;
  failed: boolean;
  isCommand: boolean;
  truncated: boolean;
  textMissing: boolean;
  argsMissing: boolean;
  textHash?: string | null;
  rowIds: string[];
}

function prepareLogStepsForMerge(logRows: Row[]): MergeLogStep[] {
  const out: MergeLogStep[] = [];
  const byCall = new Map<string, MergeLogStep>();
  for (const row of logRows) {
    const value = parseJson(row.content);
    if (!value || !['tool', 'command', 'model', 'tool_start'].includes(String(value.type))) continue;
    const atMs = timeMs(row.created_at);
    if (value.type === 'command') {
      const failed = value.isError === true || value.is_error === true || value.failed === true
        || value.status === 'failed' || value.status === 'error'
        || (value.exit_code !== undefined && value.exit_code !== null && Number(value.exit_code) !== 0);
      const truncated = isTrueFlag(row.content_truncated);
      const command = typeof value.command === 'string' ? value.command : '';
      const rawCommandCallId = value.call_id ?? value.callId ?? value.toolCallId ?? null;
      const commandCallId = rawCommandCallId !== null && rawCommandCallId !== undefined && String(rawCommandCallId) ? String(rawCommandCallId) : null;
      out.push({
        type: 'tool', name: 'run_command', callId: commandCallId, atMs, args: { command }, command, path: null,
        content: '', failed, isCommand: true, truncated, textMissing: false, argsMissing: truncated && !command,
        rowIds: [String(row.id)],
      });
      continue;
    }
    if (value.type === 'model') {
      const truncated = isTrueFlag(row.content_truncated);
      const hasContent = typeof value.content === 'string';
      const content = hasContent ? value.content : '';
      const headerHash = typeof value.model_text_hash === 'string' && value.model_text_hash ? value.model_text_hash : null;
      const textHash = headerHash ?? (hasContent && content ? modelTextIdentity(content) : null);
      out.push({
        type: 'model', name: '', callId: null, atMs, args: null, command: null, path: null,
        content, failed: false, isCommand: false, truncated,
        textMissing: !hasContent, argsMissing: false, textHash, rowIds: [String(row.id)],
      });
      continue;
    }
    const rawCallId = value.call_id ?? value.callId ?? value.toolCallId ?? null;
    const callId = rawCallId !== null && rawCallId !== undefined && String(rawCallId) ? String(rawCallId) : null;
    const resultObj = value.result && typeof value.result === 'object' ? value.result : null;
    const failed = value.isError === true || value.is_error === true || value.failed === true
      || value.status === 'failed' || value.status === 'error'
      || !!(resultObj && ((resultObj.error !== undefined && resultObj.error !== null && resultObj.error !== false)
        || resultObj.isError === true || resultObj.failed === true || resultObj.is_error === true));
    const truncated = isTrueFlag(row.content_truncated);
    const args = value.arguments !== undefined ? value.arguments : value.input;
    const argsObj = args && typeof args === 'object' ? args : {};
    const command = typeof argsObj.command === 'string' ? argsObj.command : (typeof value.command === 'string' ? value.command : null);
    const path = typeof argsObj.path === 'string' ? argsObj.path : (typeof value.path === 'string' ? value.path : null);
    const parsed: MergeLogStep = {
      type: 'tool', name: String(value.name || 'tool'), callId, atMs, args, command, path, content: '', failed, isCommand: false,
      truncated, textMissing: false, argsMissing: truncated && !command && !path, rowIds: [String(row.id)],
    };
    if (callId) {
      const existing = byCall.get(callId);
      if (existing) {
        existing.rowIds.push(String(row.id));
        existing.name = existing.name || parsed.name;
        if (existing.args === undefined && parsed.args !== undefined) existing.args = parsed.args;
        if (!existing.command && parsed.command) existing.command = parsed.command;
        if (!existing.path && parsed.path) existing.path = parsed.path;
        if (value.phase === 'completed' || value.result !== undefined || failed) existing.atMs = atMs || existing.atMs;
        existing.failed = existing.failed || failed;
        continue;
      }
      byCall.set(callId, parsed);
    }
    out.push(parsed);
  }
  return out;
}

function isHistoryModelRequestStep(step: any): boolean {
  if (step?.kind !== 'model') return false;
  if (step.model_request === true) return true;
  if (step.input_missing === true) return false;
  return !!(String(step.input_source ?? '').startsWith('model_requests:')
    || String(step.output_source ?? '').startsWith('model_requests:')
    || step.input_omitted === true || step.output_omitted === true
    || step.body_omitted === true || !!step.model);
}

/** Combines normalized history steps with only the task_log step rows not already covered by them. */
function mergeLogStepsIntoSummary(historySteps: any[], logRows: Row[]): { summary: RunStepSummary; matchedLogIds: string[] } {
  const summary = summarizeHistorySteps(historySteps);
  const logs = prepareLogStepsForMerge(logRows);
  if (!logs.length) return { summary, matchedLogIds: [] };
  const matchedLogIds = new Set<string>();
  const markMatched = (entry: MergeLogStep) => {
    for (const id of entry.rowIds) matchedLogIds.add(String(id));
  };
  const toolCandidates = historySteps.filter(step => step?.kind === 'tool').map(step => ({ step, matched: false }));
  const modelCandidates = historySteps.filter(step => step?.kind === 'model').map(step => ({ step, matched: false, request: isHistoryModelRequestStep(step) }));
  const normalize = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim();
  const matchTool = (entry: MergeLogStep) => {
    const logName = entry.isCommand ? 'run_command' : (entry.name || 'tool');
    const logCommand = entry.isCommand ? (entry.command || '').trim() : (entry.command || '').trim() || null;
    const logPath = entry.path || null;
    for (const candidate of toolCandidates) {
      if (candidate.matched) continue;
      const step = candidate.step;
      const tool = String(step.tool || '');
      if (!tool) continue;
      const rawStepCallId = step.call_id ?? step.callId ?? null;
      const stepCallId = rawStepCallId !== null && rawStepCallId !== undefined && String(rawStepCallId) ? String(rawStepCallId) : null;
      if (entry.callId && stepCallId) {
        if (entry.callId === stepCallId) { candidate.matched = true; return true; }
        if (!(step.transport === 'mailbox' || CONTROL_PLANE_TOOL_NAMES.has(tool))) continue;
      }
      const sameName = tool === logName || (isCommandToolName(tool) && (isCommandToolName(logName) || entry.isCommand));
      if (!sameName) continue;
      const hArgs = step.arguments && typeof step.arguments === 'object' ? step.arguments : {};
      const hCommand = typeof hArgs.command === 'string' && hArgs.command ? hArgs.command.trim() : null;
      if (logCommand && hCommand) {
        if (logCommand === hCommand) { candidate.matched = true; return true; }
        continue;
      }
      const hPath = typeof hArgs.path === 'string' && hArgs.path ? hArgs.path.trim() : null;
      if (logPath && hPath) {
        if (logPath.trim() === hPath) { candidate.matched = true; return true; }
        continue;
      }
      const ht = timeMs(step.created_at);
      if (!Number.isNaN(entry.atMs) && !Number.isNaN(ht)) {
        const argsUnavailable = entry.argsMissing || entry.truncated || !logCommand && !logPath || !hCommand && !hPath;
        const limit = argsUnavailable ? 60000 : (entry.callId ? 15000 : 5000);
        if (Math.abs(entry.atMs - ht) <= limit) { candidate.matched = true; return true; }
        continue;
      }
      if (!logCommand && !logPath && !hCommand && !hPath) { candidate.matched = true; return true; }
    }
    return false;
  };
  const modelTextsMatch = (text: string, hText: string, allowSubstring: boolean) => {
    if (text === hText) return true;
    if (allowSubstring && (text.includes(hText) || hText.includes(text))) return true;
    const compactText = text.replace(/\s+/g, ''), compactHistory = hText.replace(/\s+/g, '');
    if (!compactText || !compactHistory) return false;
    if (compactText === compactHistory) return true;
    return allowSubstring && (compactText.includes(compactHistory) || compactHistory.includes(compactText));
  };
  const matchModel = (entry: MergeLogStep) => {
    const text = normalize(entry.content);
    const timeDeltaFor = (step: any) => {
      const ht = timeMs(step.created_at);
      return Number.isNaN(entry.atMs) || Number.isNaN(ht) ? null : Math.abs(entry.atMs - ht);
    };
    const tryMessage = (candidate: { step: any; matched: boolean }) => {
      if (candidate.matched) return false;
      const step = candidate.step;
      const hText = normalize(step.output_preview ?? (typeof step.output === 'string' ? step.output : ''));
      const timeDelta = timeDeltaFor(step);
      const stepHash = typeof step.output_text_hash === 'string' && step.output_text_hash ? step.output_text_hash : null;
      if (stepHash && entry.textHash) {
        if (stepHash !== entry.textHash) return false;
        if (timeDelta !== null && timeDelta > 60000) return false;
        candidate.matched = true;
        return true;
      }
      if (text && hText) {
        const allowSubstring = text.length < ROLE_EVENT_TEXT_PREVIEW_CHARS && hText.length < ROLE_EVENT_TEXT_PREVIEW_CHARS;
        if (!modelTextsMatch(text, hText, allowSubstring)) return false;
        if (timeDelta !== null && timeDelta > 60000) return false;
      } else if (!text && hText) {
        // A task_logs row over 2 KiB keeps only a payload header in SQL; its model text is in content_ref and is not
        // read on the detail/summary path. Fall back to a one-to-one time match so the duplicate model step is not
        // counted twice. A genuinely short, empty model log still has textMissing=false and does not match.
        if (!entry.textMissing) return false;
        if (timeDelta !== null && timeDelta > 60000) return false;
      } else if (text && !hText) {
        const previewMissing = step.body_omitted === true || step.input_missing === true
          || (step.output_preview == null && step.output == null);
        if (!previewMissing) return false;
        if (timeDelta !== null && timeDelta > 60000) return false;
      } else if (!hText) {
        if (timeDelta !== null && timeDelta > 60000) return false;
      } else return false;
      candidate.matched = true;
      return true;
    };
    // A model_request step is matched one-to-one by request time. Its response preview may join multiple text blocks
    // differently from the compact task_log (e.g. newline vs concatenated), and reading snapshots on the detail path is
    // forbidden; the frontend applies the same time rule for request steps.
    for (const candidate of modelCandidates) {
      if (candidate.matched || !candidate.request) continue;
      const timeDelta = timeDeltaFor(candidate.step);
      if (timeDelta !== null && timeDelta > 60000) continue;
      candidate.matched = true;
      return true;
    }
    for (const candidate of modelCandidates) {
      if (candidate.request) continue;
      if (tryMessage(candidate)) return true;
    }
    return false;
  };
  for (const entry of logs) {
    if (entry.type === 'model') {
      if (matchModel(entry)) markMatched(entry);
      else summary.steps++;
      continue;
    }
    if (matchTool(entry)) {
      markMatched(entry);
      continue;
    }
    summary.steps++;
    if (entry.isCommand || isCommandToolName(entry.name)) summary.commands++;
    else if (entry.name) summary.tools++;
    if (entry.failed) summary.has_error = true;
  }
  return { summary, matchedLogIds: [...matchedLogIds] };
}

async function loadRunSteering(store: Store, taskId: string, run: Row): Promise<Json[]> {
  const rows = oldRows(await store.pg.sql`SELECT id,type,data,run_id,created_at FROM task_history WHERE task_id=${taskId}
    AND type IN ('live_steering','steering_delivered','steering_absorbed','steering_unacknowledged') ORDER BY id ASC`);
  if (!rows.length) return [];
  const runId = String(run.id);
  const runRole = String(run.role ?? '');
  const started = Date.parse(String(run.started_at ?? ''));
  const ended = run.ended_at ? Date.parse(String(run.ended_at)) : Infinity;
  const byId = new Map<string, any>();
  const ensure = (id: string) => {
    let item = byId.get(id);
    if (!item) {
      item = { guidance_id: id, instruction: '', actor: '', source: '', submitted_at: null, deliveries: [], absorbed: null, unacknowledged: null };
      byId.set(id, item);
    }
    return item;
  };
  for (const row of rows) {
    let data: any;
    try { data = JSON.parse(String(row.data ?? '')); } catch { continue; }
    const id = typeof data?.guidance_id === 'string' ? data.guidance_id : '';
    if (!id) continue;
    const item = ensure(id);
    if (row.type === 'live_steering') {
      if (typeof data.instruction === 'string') item.instruction = data.instruction;
      if (typeof data.actor === 'string') item.actor = data.actor;
      if (typeof data.source === 'string') item.source = data.source;
      item.submitted_at = row.created_at ? String(row.created_at) : item.submitted_at;
      item.submitted_run_id = row.run_id ? String(row.run_id) : null;
    } else if (row.type === 'steering_delivered') {
      item.deliveries.push({ attempt: Number(data.attempt) || 1, role: String(data.role ?? ''), mode: String(data.mode ?? ''),
        run_id: row.run_id ? String(row.run_id) : null, at: row.created_at ? String(row.created_at) : null });
    } else if (row.type === 'steering_absorbed') {
      if (!item.absorbed) item.absorbed = { summary: String(data.summary ?? ''), role: String(data.role ?? ''),
        run_id: row.run_id ? String(row.run_id) : null, at: row.created_at ? String(row.created_at) : null };
    } else if (row.type === 'steering_unacknowledged') {
      if (!item.unacknowledged) item.unacknowledged = { role: String(data.role ?? ''), attempts: Number(data.attempts) || 0,
        run_id: row.run_id ? String(row.run_id) : null, at: row.created_at ? String(row.created_at) : null };
    }
  }
  const out: Json[] = [];
  for (const item of byId.values()) {
    const deliveries = item.deliveries as any[];
    const ownDeliveries = deliveries.filter(d => d.run_id === runId || (!d.run_id && d.role && d.role === runRole));
    const absorbed = item.absorbed && (item.absorbed.run_id === runId || (!item.absorbed.run_id && item.absorbed.role === runRole)) ? item.absorbed : null;
    const unacked = item.unacknowledged && (item.unacknowledged.run_id === runId || (!item.unacknowledged.run_id && item.unacknowledged.role === runRole)) ? item.unacknowledged : null;
    const submittedAt = item.submitted_at ? Date.parse(String(item.submitted_at)) : NaN;
    const pendingInWindow = !deliveries.length && !item.absorbed && !item.unacknowledged
      && (item.submitted_run_id === runId || (!Number.isNaN(started) && !Number.isNaN(submittedAt) && submittedAt >= started - 500 && submittedAt <= ended + 500));
    if (!ownDeliveries.length && !absorbed && !unacked && !pendingInWindow) continue;
    const phases: any[] = [];
    if (item.submitted_at) phases.push({ phase: 'submitted', at: item.submitted_at });
    for (const delivery of ownDeliveries) {
      phases.push({ phase: 'delivered', role: delivery.role || runRole || null, attempt: delivery.attempt, at: delivery.at });
    }
    if (absorbed) phases.push({ phase: 'absorbed', role: absorbed.role || runRole || null, at: absorbed.at, summary: absorbed.summary || null });
    if (unacked) phases.push({ phase: 'unacknowledged', role: unacked.role || runRole || null, attempts: unacked.attempts, at: unacked.at });
    const at = absorbed?.at ?? ownDeliveries.at(-1)?.at ?? item.submitted_at ?? null;
    out.push({
      guidance_id: item.guidance_id,
      instruction: item.instruction,
      actor: item.actor,
      source: item.source,
      status: absorbed ? 'absorbed' : unacked ? 'unacknowledged' : ownDeliveries.length ? 'delivered' : 'submitted',
      role: absorbed?.role ?? ownDeliveries.at(-1)?.role ?? runRole ?? null,
      summary: absorbed?.summary ?? null,
      attempt: ownDeliveries.at(-1)?.attempt ?? null,
      at,
      phases,
    });
  }
  out.sort((a: any, b: any) => (Date.parse(String(a.at ?? '')) || 0) - (Date.parse(String(b.at ?? '')) || 0));
  return out;
}

const QA_DEFAULT_PASS_REASON = 'Lightweight gatekeeper QA passed.';

function acceptanceVerdictOf(acc: any): any {
  if (!acc || typeof acc !== 'object') return null;
  if ('outcome' in acc || 'pass' in acc || 'issues' in acc || 'gaps' in acc) return acc;
  if (acc.verdict && typeof acc.verdict === 'object') return acc.verdict;
  return null;
}

function explicitVerdictReason(verdict: any): string | null {
  const reason = typeof verdict?.reason === 'string' ? verdict.reason.trim() : '';
  return reason && reason !== QA_DEFAULT_PASS_REASON ? reason : null;
}

function candidateSummary(value: any, idValue: unknown, revisionValue?: unknown) {
  if (typeof idValue !== 'string' || !idValue) return null;
  const currentId = value && typeof value.id === 'string' ? value.id : null;
  const currentRevision = Number.isSafeInteger(value?.revision) ? value.revision : null;
  const revision = Number.isSafeInteger(revisionValue) ? revisionValue
    : currentId === idValue ? currentRevision : null;
  const matchesCurrent = currentId === idValue && (revisionValue === undefined || revisionValue === null || currentRevision === revisionValue);
  const artifacts = matchesCurrent && Array.isArray(value?.artifacts)
    ? value.artifacts.slice(0, 20).map((a: any) => ({
      kind: typeof a?.kind === 'string' ? a.kind : null,
      reference: typeof a?.reference === 'string' ? a.reference : null,
      version: typeof a?.version === 'string' ? a.version : null,
    }))
    : [];
  return { id: idValue, revision, artifacts };
}

interface BuiltFlow {
  flow: Json;
  blocks: Record<string, any>[];
}

async function developmentRequestIds(store: Store, tasks: Record<string, any>[]): Promise<Set<string>> {
  const out = new Set<string>();
  const unresolved: string[] = [];
  for (const task of tasks) {
    if (String(task.kind ?? '') !== 'task.request') continue;
    const id = String(task.id);
    const input = typeof task.input === 'string' ? parseJson(task.input) : task.input;
    if (input?.intent === 'development' || input?.contract?.endpoint === 'reviewable_pull_request') {
      out.add(id);
    } else {
      unresolved.push(id);
    }
  }
  if (!unresolved.length) return out;
  // The stored input (a caller's row may hold a cut-down one) or the `pull_request` write grant, in one read.
  for (const row of await store.pg.sql`SELECT t.id FROM tasks t WHERE t.id=ANY(${unresolved})
      AND (t.input->>'intent'='development' OR t.input#>>'{contract,endpoint}'='reviewable_pull_request'
        OR EXISTS (SELECT 1 FROM task_write_grants g WHERE g.task_id=t.id AND jsonb_typeof(g.writes)='array' AND g.writes ? 'pull_request'))`) {
    out.add(String(row.id));
  }
  return out;
}

async function buildTaskFlow(
  store: Store,
  task: Record<string, any>,
  config: RoleConfiguration,
  runs: Row[],
  snapshots: Map<string, any>,
  historyRows: Row[],
  origin: Row | null,
  logCounts: Map<string, number>,
  isDevRequest = false,
  runStepMeta: Map<string, RunStepMeta> = new Map(),
): Promise<BuiltFlow> {
  const roleDefs = new Map(config.roles.map(r => [r.role_id, r]));
  const controllerRole = config.controller.role;
  const controllerName = roleDefs.get(controllerRole)?.name || controllerRole;
  const activeWorkerRun = runs.find(r => r.status === 'running' && r.role !== controllerRole) ?? null;

  const resultByRun = new Map<string, any>();
  const resultByAssignment = new Map<string, any>();
  const handoffByAssignment = new Map<string, any>();
  const handoffsByRun = new Map<string, any[]>();
  const nominatedRuns = new Set<string>();
  const dispositionByRun = new Map<string, any>();
  const acceptanceByRun = new Map<string, any>();
  const candidateProducerRun = new Map<string, string>();
  let latestAcceptance: any = null;
  const runsById = new Map(runs.map(run => [String(run.id), run]));
  const childRunByParent = new Map<string, Row>();
  for (const run of runs) {
    if (run.parent_run_id && !childRunByParent.has(String(run.parent_run_id))) childRunByParent.set(String(run.parent_run_id), run);
  }

  for (const row of historyRows) {
    const data = parseJson(row.data);
    if (!data && row.type !== 'candidate') continue;
    const runId = row.run_id ? String(row.run_id) : null;
    if (row.type === 'candidate') {
      const candidateId = typeof row.candidate_id === 'string' ? row.candidate_id : typeof data?.id === 'string' ? data.id : null;
      if (candidateId && runId) candidateProducerRun.set(candidateId, runId);
    } else if (row.type === 'role_result') {
      if (runId) resultByRun.set(runId, data);
      if (data.assignment_id) resultByAssignment.set(String(data.assignment_id), data);
    } else if (row.type === 'role_handoff') {
      if (data.assignment_id) handoffByAssignment.set(String(data.assignment_id), data);
      if (runId) {
        const list = handoffsByRun.get(runId) ?? [];
        list.push(data);
        handoffsByRun.set(runId, list);
      }
    } else if ((row.type === 'delivery_nominated' || row.type === 'manager_direct_delivery') && runId) {
      nominatedRuns.add(runId);
    } else if (row.type === 'manager_disposition' && runId) {
      dispositionByRun.set(runId, data);
    } else if (row.type === 'acceptance' || row.type === 'acceptance_evaluated') {
      latestAcceptance = data;
      if (runId) {
        // Real QA evaluations write acceptance rows on the verification run, with the QA execution run as its child.
        const target = runsById.get(runId) ?? childRunByParent.get(runId);
        if (target && String(target.role) === 'qa') {
          const previous = acceptanceByRun.get(String(target.id));
          acceptanceByRun.set(String(target.id), previous && typeof previous === 'object' ? { ...previous, ...data } : data);
        }
      }
    }
  }

  // Group runs into sequential stages, merging adjacent overlapping observer runs into parallel groups.
  const groups: Row[][] = [];
  for (const run of runs) {
    const kind = roleDefs.get(String(run.role))?.kind ?? roleKind(String(run.role));
    const prev = groups.at(-1);
    if (kind === 'observer' && prev && prev.every(p => (roleDefs.get(String(p.role))?.kind ?? roleKind(String(p.role))) === 'observer') && prev.some(p => overlapObserverRuns(p, run))) {
      prev.push(run);
    } else {
      groups.push([run]);
    }
  }

  let devSeq = 0;
  const stages: { parallel: boolean; nodes: Record<string, any>[] }[] = [];
  const blocks: Record<string, any>[] = [];
  const wakeSinceController: Record<string, any>[] = [];

  groups.forEach((group, groupIdx) => {
    const stageNum = groupIdx + 1;
    const isParallel = group.length > 1;
    const stageNodes: Record<string, any>[] = [];

    group.forEach((run, subIdx) => {
      const runId = String(run.id);
      const role = String(run.role);
      const def = roleDefs.get(role);
      const kind = def?.kind ?? roleKind(role);
      const snap = run.role_snapshot ? snapshots.get(String(run.role_snapshot)) : null;
      const indexLabel = isParallel ? `${stageNum}${String.fromCharCode(97 + subIdx)}` : `${stageNum}`;
      const name = (snap?.name ?? def?.name) || role;
      if (role === 'dev') devSeq++;
      const currentDevRound = role === 'dev' ? devSeq : 0;

      const roleRes = resultByRun.get(runId) ?? (run.assignment_id ? resultByAssignment.get(String(run.assignment_id)) : null);
      const handoff = run.assignment_id ? handoffByAssignment.get(String(run.assignment_id)) : null;
      const resBody = roleRes?.result ?? null;
      const findings = Array.isArray(resBody?.findings) ? resBody.findings : [];
      const acc = kind === 'evaluator' ? (acceptanceByRun.get(runId) ?? null) : null;
      const verdictSource = kind === 'evaluator' ? (acceptanceVerdictOf(acc) ?? acceptanceVerdictOf(resBody)) : null;
      const gaps = Array.isArray(verdictSource?.gaps) ? verdictSource.gaps : Array.isArray(verdictSource?.issues) ? verdictSource.issues : [];
      const evaluatorPassed = verdictSource
        ? (typeof verdictSource.pass === 'boolean' ? verdictSource.pass : ['pass', 'pass_with_issues'].includes(String(verdictSource.outcome)))
        : null;

      const isDelegatedController = role === controllerRole && run.status === 'running' && !!activeWorkerRun;
      const isLastRun = run === runs.at(-1);
      const taskPausedState = ['paused', 'waiting_configuration', 'waiting_permission', 'waiting_environment', 'needs_help'].includes(String(task.status));

      let state: string;
      let badge: string;
      let verdictBadge: string;

      if (isDelegatedController) {
        state = 'delegated';
        badge = '✓';
        verdictBadge = '已委派';
      } else if (run.status === 'running') {
        state = 'running';
        badge = kind === 'controller' ? '规划中' : kind === 'observer' ? (role === 'test' ? '测试中' : '检视中') : kind === 'evaluator' ? '验收中' : currentDevRound > 1 ? '返工中' : '实现中';
        verdictBadge = '正在执行';
      } else if (run.status === 'succeeded') {
        if (kind === 'observer' && findings.length > 0) {
          state = 'returned';
          badge = `↩ ${findings.length}问题`;
          verdictBadge = `退回 ${findings.length} 项问题`;
        } else if (kind === 'observer') {
          state = 'completed';
          badge = '✓';
          verdictBadge = '通过 · 0 问题';
        } else if (kind === 'evaluator' && verdictSource && evaluatorPassed === false) {
          state = 'returned';
          badge = gaps.length ? `↩ ${gaps.length}差距` : '↩ 未通过';
          verdictBadge = gaps.length ? `验收退回 · ${gaps.length} 项差距` : '验收未通过';
        } else if (kind === 'evaluator' && !verdictSource) {
          state = 'completed';
          badge = '✓';
          verdictBadge = '未记录验收结论';
        } else if (kind === 'evaluator') {
          state = 'completed';
          badge = '✓';
          verdictBadge = '验收通过';
        } else if (kind === 'writer') {
          state = 'completed';
          badge = '✓';
          verdictBadge = currentDevRound > 1 ? `返工候选 v${currentDevRound}` : '已交回候选';
        } else {
          state = 'completed';
          badge = '✓';
          verdictBadge = nominatedRuns.has(runId) ? '已提名交付' : '已完成';
        }
      } else if (isLastRun && taskPausedState) {
        state = 'paused';
        badge = task.status === 'paused' ? '暂停' : '待处理';
        verdictBadge = task.status === 'paused' ? '已暂停' : '等待介入';
      } else if (run.stop_reason === 'maintenance_paused') {
        // #1463: saved at a safe point before a version update; a later run of the same role continued its session.
        const continued = runs.slice(runs.indexOf(run) + 1).some(later => later.role === run.role);
        state = continued ? 'completed' : 'paused';
        badge = continued ? '✓' : '暂停';
        verdictBadge = continued ? '维护后已续接' : '因维护暂停，更新后自动继续';
      } else if (run.stop_reason === 'role_revision_checkpoint') {
        state = 'completed';
        badge = '✓';
        verdictBadge = '配置热续接';
      } else {
        state = 'failed';
        badge = '✕ 中断';
        verdictBadge = run.stop_reason ? `中断 · ${run.stop_reason}` : '执行中断';
      }

      let summary: string | null = null;
      if (kind === 'observer') {
        summary = clipText(resBody?.summary) ?? clipText(handoff?.purpose);
      } else if (kind === 'writer') {
        summary = clipText(resBody?.summary ?? resBody?.overview) ?? clipText(handoff?.purpose);
      } else if (kind === 'evaluator') {
        const explicitReason = explicitVerdictReason(verdictSource);
        if (verdictSource) {
          summary = clipText(explicitReason) ?? (evaluatorPassed
            ? 'QA 判定通过，未给出说明'
            : clipText(gaps.join('；')) ?? (verdictSource.outcome ? `QA 判定：${verdictSource.outcome}` : 'QA 未通过'));
        } else summary = null;
      } else if (kind === 'controller') {
        const disp = dispositionByRun.get(runId);
        const handoffs = handoffsByRun.get(runId) ?? [];
        if (nominatedRuns.has(runId)) summary = '已完成各棒审查并提名候选进入独立 QA 验收';
        else if (disp?.reason) summary = clipText(disp.reason);
        else if (handoffs.length) {
          const rolesList = [...new Set(handoffs.map((h: any) => roleDefs.get(h.role)?.name || h.role))].join(' → ');
          const firstPurpose = clipText(handoffs.at(-1)?.purpose, 90);
          summary = `已派发 ${rolesList}${firstPurpose ? '：' + firstPurpose : ''}`;
        } else {
          summary = state === 'running' ? '正在分析任务目标与规划角色分工' : '已完成任务主控编排';
        }
      }

      let wakeForRun: { reason: string; source: string } | null = null;
      if (kind === 'controller') {
        const events = wakeSinceController.splice(0);
        if (events.length) {
          const parts = events.map(event => {
            if (event.kind === 'evaluator') {
              const verdictText = event.passed === false ? '未通过' : '通过';
              return `独立 QA 验收${verdictText}：${event.summary || '未给出说明'}`;
            }
            return `${event.name || event.role} 交回结果：${event.summary || '未提供摘要'}${event.findingsCount ? `（${event.findingsCount} 项发现）` : ''}`;
          });
          wakeForRun = {
            reason: clipText(parts.join('；'), 300) || '上一棒交回结果',
            source: [...new Set(events.map(event => String(event.role || event.name || '')).filter(Boolean))].join('、'),
          };
        }
      }
      if (kind !== 'controller' && (resBody || acc)) {
        wakeSinceController.push({
          role,
          name,
          kind,
          summary,
          findingsCount: kind === 'evaluator' ? gaps.length : findings.length,
          passed: evaluatorPassed,
        });
      }

      const startMs = Date.parse(String(run.started_at ?? ''));
      // When Manager is waiting on delegated child runs, show its planning lead-time up to the first child run rather than ticking alongside the worker.
      let endIso = run.ended_at ? String(run.ended_at) : null;
      if (isDelegatedController) {
        const firstChild = runs.find(r => r.role !== controllerRole && Date.parse(String(r.started_at ?? '')) >= startMs);
        if (firstChild?.started_at) endIso = String(firstChild.started_at);
      }
      const endMs = endIso ? Date.parse(endIso) : Date.now();
      const durationMs = !Number.isNaN(startMs) && !Number.isNaN(endMs) ? Math.max(0, endMs - startMs) : null;
      const harness = String(snap?.harness?.id ?? run.harness ?? def?.harness_ref?.id ?? '');
      const model = snap?.model?.name && snap.model.name !== 'external' ? String(snap.model.name) : null;

      const node = {
        key: runId,
        run_id: runId,
        index_label: indexLabel,
        role,
        name: role === 'dev' && currentDevRound > 1 ? `${name} (v${currentDevRound})` : name,
        full_name: role === 'dev' && currentDevRound > 1 ? `${name}（返工修复 v${currentDevRound}）` : name,
        kind,
        state,
        badge,
        findings_count: kind === 'evaluator' ? gaps.length : findings.length,
        summary,
      };
      stageNodes.push(node);

      const contract = task.structured?.contract && typeof task.structured.contract === 'object' ? task.structured.contract : null;
      const taskCandidate = task.structured?.candidate ?? task.candidate ?? null;
      const currentCandidateId = taskCandidate && typeof taskCandidate.id === 'string' ? taskCandidate.id : null;
      const evaluatorCandidateId = typeof acc?.candidate_id === 'string' ? acc.candidate_id
        : typeof run.candidate_id === 'string' ? run.candidate_id : null;
      const evaluatorCandidateRevision = Number.isSafeInteger(acc?.revision) ? acc.revision
        : Number.isSafeInteger(Number(run.revision)) ? Number(run.revision) : undefined;
      const evaluatorCandidate = kind === 'evaluator' ? candidateSummary(taskCandidate, evaluatorCandidateId, evaluatorCandidateRevision) : null;
      // A new writer run starts with the previous candidate already on task_records; only the run named by the
      // candidate history row produced the current candidate (and it must have completed its role result).
      const producerRunId = currentCandidateId ? candidateProducerRun.get(currentCandidateId) ?? null : null;
      const writerCandidate = kind === 'writer' && currentCandidateId && producerRunId === runId
        && (run.status === 'succeeded' || resultByRun.has(runId))
        ? candidateSummary(taskCandidate, currentCandidateId, Number.isSafeInteger(taskCandidate?.revision) ? taskCandidate.revision : undefined)
        : null;
      const evaluatorReason = explicitVerdictReason(verdictSource);
      const verdict = kind === 'evaluator' && verdictSource ? {
        pass: evaluatorPassed === true,
        outcome: verdictSource.outcome ?? (evaluatorPassed ? 'pass' : 'return'),
        issues: (Array.isArray(verdictSource.issues) ? verdictSource.issues : gaps).slice(0, 50),
        reason: evaluatorReason,
        reason_was_default: !evaluatorReason && typeof verdictSource.reason === 'string' && verdictSource.reason.trim() === QA_DEFAULT_PASS_REASON,
        method: typeof acc?.method === 'string' ? acc.method : null,
      } : null;
      const stepMeta = runStepMeta.get(runId);
      const runInput = {
        role,
        ...(handoff ? { dispatched_by: controllerName } : {}),
        purpose: clipText(handoff?.purpose, 300),
        refs: Array.isArray(handoff?.refs) ? handoff.refs.filter((ref: unknown) => typeof ref === 'string').slice(0, 20) : [],
        goal: contract && typeof contract.goal === 'string' ? clipText(contract.goal, 300) : clipText(task.summary, 300),
        ...(contract && Array.isArray(contract.criteria) ? { criteria: contract.criteria.slice(0, 10).map((item: unknown) => clipText(item, 200)).filter(Boolean) } : {}),
        ...(wakeForRun ? { wake_reason: wakeForRun.reason, wake_source: wakeForRun.source } : {}),
        ...(stepMeta?.prompt_source ? { prompt_source: stepMeta.prompt_source } : {}),
        ...(kind === 'evaluator' ? { candidate: evaluatorCandidate, checklist: gatekeeperChecklist } : {}),
      };
      const runOutput = {
        summary,
        findings: (kind === 'evaluator' ? [] : findings).slice(0, 10),
        ...(kind === 'evaluator' ? { verdict } : verdict ? { verdict } : {}),
        ...(writerCandidate ? { candidate: writerCandidate } : {}),
        ...(kind === 'controller' ? {
          handoffs: (handoffsByRun.get(runId) ?? []).slice(0, 20).map((h: any) => ({ role: h.role ?? null, purpose: clipText(h.purpose, 200) })),
          nominated: nominatedRuns.has(runId),
        } : {}),
      };
      blocks.push({
        run_id: runId,
        assignment_id: run.assignment_id ?? null,
        index_label: indexLabel,
        parallel_group: isParallel ? stageNum : null,
        role,
        name: node.full_name,
        short_name: name,
        kind,
        state,
        verdict_badge: verdictBadge,
        summary,
        purpose: clipText(handoff?.purpose, 300),
        findings_count: node.findings_count,
        findings: (kind === 'evaluator' ? gaps : findings).slice(0, 10),
        run_input: runInput,
        run_output: runOutput,
        harness: harness || null,
        model,
        started_at: run.started_at,
        ended_at: run.ended_at ?? null,
        duration_ms: durationMs,
        default_open: true,
        log_count: logCounts.get(runId) ?? 0,
        steps_summary: stepMeta?.summary ?? emptyStepSummary(),
        steps_loaded: false,
        prompt_source: stepMeta?.prompt_source ?? null,
        raw_record: kind === 'evaluator' ? (acc ?? roleRes?.result ?? roleRes ?? null) : (roleRes?.result ?? roleRes ?? null),
      });
    });

    stages.push({ parallel: isParallel, nodes: stageNodes });
  });

  // Append queued / capacity-waiting node if currently queued
  const status = String(task.status ?? '');
  if (status === 'queued' || (status === 'retry_wait' && task.error_code === 'role_capacity')) {
    const targetRole = status === 'retry_wait'
      ? await attributeCapacityWaitingRole(store, String(task.id), config)
      : attributeControllerQueuedRole(task as Row, config, origin);
    if (targetRole) {
      const def = roleDefs.get(targetRole);
      stages.push({
        parallel: false,
        nodes: [{
          key: `queued:${targetRole}`,
          run_id: null,
          index_label: null,
          role: targetRole,
          name: def?.name || targetRole,
          full_name: def?.name || targetRole,
          kind: def?.kind ?? roleKind(targetRole),
          state: 'queued',
          badge: status === 'retry_wait' ? '等并发名额' : '排队中',
          findings_count: 0,
          summary: status === 'retry_wait' ? '等待角色并发限额空闲并发名额' : '等待调度器拉起执行',
        }],
      });
    }
  }

  // Append mandatory independent QA gate for development tasks when still ahead
  const terminalCancel = ['cancelled', 'superseded', 'obsolete'].includes(status);
  if (!terminalCancel) {
    const isDevTask = ['development.issue', 'development.pr', 'task.development'].includes(String(task.kind ?? '')) || isDevRequest || task.phase === 'acceptance';
    const qaRanPass = runs.some(r => String(r.role) === 'qa' && r.status === 'succeeded') && (!latestAcceptance || ['pass', 'pass_with_issues'].includes(String(latestAcceptance.outcome)));
    const alreadyQueuedQa = stages.some(s => s.nodes.some(n => n.role === 'qa'));
    if (isDevTask && !qaRanPass && !alreadyQueuedQa && !['succeeded', 'pr_opened', 'completed'].includes(status)) {
      const qaDef = roleDefs.get('qa');
      stages.push({
        parallel: false,
        nodes: [{
          key: 'pending:qa',
          run_id: null,
          index_label: null,
          role: 'qa',
          name: qaDef?.name || 'qa',
          full_name: qaDef?.name || 'qa',
          kind: 'evaluator',
          state: 'pending',
          badge: '验收',
          findings_count: 0,
          summary: '待提交候选后执行独立验收',
        }],
      });
    }
  }

  const prNumber = Number.isSafeInteger(task.result?.pr_number) && task.result.pr_number > 0 ? Number(task.result.pr_number) : null;
  if (prNumber && ['pr_opened', 'completed', 'succeeded'].includes(status)) {
    stages.push({
      parallel: false,
      nodes: [{
        key: `pr:${prNumber}`,
        run_id: null,
        index_label: null,
        role: 'pr',
        name: `PR #${prNumber}`,
        full_name: `Pull Request #${prNumber}`,
        kind: 'delivery',
        state: 'completed',
        badge: '✓',
        findings_count: 0,
        summary: typeof task.result?.pr_url === 'string' ? task.result.pr_url : null,
      }],
    });
  }

  const activeNode = stages.flatMap(s => s.nodes).find(n => n.state === 'running') ?? null;
  return {
    flow: {
      stages,
      active_role: activeNode?.role ?? null,
      active_run_id: activeNode?.run_id ?? null,
      has_runs: runs.length > 0,
    },
    blocks,
  };
}

/**
 * The role runs of `ids` in run order, without those a capacity limit stopped, each with its assignment's candidate
 * version from its assignment.
 */
async function roleRuns(store: Store, ids: string[]): Promise<Row[]> {
  return oldRows(await store.pg.sql`SELECT r.id,r.task_id,r.kind,r.status,r.started_at,r.ended_at,r.stop_reason,r.role,r.assignment_id,r.role_snapshot,r.harness,r.revision,r.parent_run_id,r.candidate_id,a.candidate_version
    FROM task_runs r LEFT JOIN role_assignments a ON a.id=r.assignment_id
    WHERE r.task_id=ANY(${ids}) AND r.role IS NOT NULL AND r.stop_reason IS DISTINCT FROM 'role_capacity' ORDER BY r.seq`);
}

/** The role snapshots `ids` name, parsed, in one read. */
async function roleSnapshots(store: Store, ids: string[]): Promise<Map<string, any>> {
  if (!ids.length) return new Map();
  return new Map((await store.pg.sql`SELECT id,snapshot FROM role_snapshots WHERE id = ANY(${ids}::text[])`).map(row => [String(row.id), parseJson(row.snapshot)]));
}

/** Batch-attaches `role_flow` onto a list of public task rows with zero N+1 queries. */
export async function attachTaskRoleFlows<T extends Record<string, any>>(store: Store, tasks: T[]): Promise<(T & { role_flow: Json })[]> {
  if (!tasks.length) return [];
  const ids = tasks.map(t => String(t.id));

  // One configuration per project on the page, in parallel (kept in memory per project: currentRoleConfiguration).
  const repoIds = [...new Set(tasks.map(task => String(task.repository_id ?? '')).filter(Boolean))];
  const configsByRepo = new Map<string, RoleConfiguration>(await Promise.all(repoIds.map(async id => [id, await currentRoleConfiguration(store, id)] as const)));

  const runsByTask = new Map<string, Row[]>();
  const snapshotIds = new Set<string>();
  for (const row of await roleRuns(store, ids)) {
    const list = runsByTask.get(String(row.task_id)) ?? [];
    list.push(row);
    runsByTask.set(String(row.task_id), list);
    if (row.role_snapshot) snapshotIds.add(String(row.role_snapshot));
  }

  const snapshots = await roleSnapshots(store, [...snapshotIds]);

  const historyByTask = new Map<string, Row[]>();
  for (const row of oldRows(await store.pg.sql`SELECT id,task_id,type,run_id,created_at,CASE WHEN length(data)<=32768 THEN data END AS data,
      CASE WHEN type='candidate' THEN task_history_field(data,'id') END AS candidate_id
    FROM task_history WHERE task_id=ANY(${ids})
    AND type IN ('role_result','role_handoff','delivery_nominated','manager_direct_delivery','manager_disposition','acceptance','acceptance_evaluated','candidate')
    ORDER BY id ASC`)) {
    const list = historyByTask.get(String(row.task_id)) ?? [];
    list.push(row);
    historyByTask.set(String(row.task_id), list);
  }

  const originsByTask = new Map<string, Row>();
  for (const row of await store.pg.sql`SELECT task_id,source_kind,executor_role FROM task_origins WHERE task_id=ANY(${ids})`) {
    originsByTask.set(String(row.task_id), row as Row);
  }

  const emptyLogCounts = new Map<string, number>();
  const devRequests = await developmentRequestIds(store, tasks);
  const flows: (T & { role_flow: Json })[] = [];
  for (const task of tasks) {
    const id = String(task.id);
    const config = configsByRepo.get(String(task.repository_id ?? ''))!;
    const { flow } = await buildTaskFlow(
      store,
      task,
      config,
      runsByTask.get(id) ?? [],
      snapshots,
      historyByTask.get(id) ?? [],
      originsByTask.get(id) ?? null,
      emptyLogCounts,
      devRequests.has(id),
    );
    flows.push({ ...task, role_flow: flow });
  }
  return flows;
}

function canReadPrivateRunEvents(access: MemoryAccess | undefined, repoId: string): boolean {
  if (!access?.actor) return true;
  try { memoryAuthorize(access, repoId, true); return true; } catch { return false; }
}

/**
 * #1207: `model_requests.state` is not a success flag. A request accounted for by the executor is a completed call,
 * several states are real failures, and anything else stays unknown instead of being reported as a failure.
 */
function modelRequestStepStatus(state: string): 'ok' | 'error' | 'unknown' {
  if (state === 'received' || state === 'external_received' || state === 'external_usage_unknown') return 'ok';
  if (state === 'http_error' || state === 'transport_error' || state === 'invalid_response'
    || state === 'guard_failed' || state === 'interrupted') return 'error';
  return 'unknown';
}

/** Builds normalized per-run step summaries for non-`task_logs` harnesses (`claude_code`, `codex`, and runs recorded on the retired `native` and `process`) while enforcing memory ACLs. */
async function buildHistoryStepsForRun(
  store: Store,
  _repoId: string,
  runId: string,
  events: Row[],
  allowPrivate: boolean,
  _access?: MemoryAccess,
  previews?: Map<string, { model: string | null; preview: string; truncated: boolean }>,
): Promise<Json[]> {
  const safe = (v: any) => traceClean(v);
  const steps: Json[] = [];
  const observationsByCall = new Map<string, { row: Row; data: any; oversize?: boolean }>();
  const decoded = new Map<string, any>();
  const read = async (row: Row) => {
    const key = String(row.id);
    if (decoded.has(key)) return decoded.get(key);
    let value: any = null;
    if (row.data) {
      try { value = parseJson(await historyData(store, row)); } catch (error) { unreadable(error); value = null; }
    }
    decoded.set(key, value);
    return value;
  };

  for (const row of events) {
    if (row.type !== 'tool_observation') continue;
    const data = await read(row);
    if (!data) {
      // A masked observation still proves the call finished, and its body is read on demand from its own source.
      const callId = row.oversize_call_id ? String(row.oversize_call_id) : '';
      if (callId) observationsByCall.set(callId, { row, data: null, oversize: true });
      continue;
    }
    if (data?.call_id) observationsByCall.set(String(data.call_id), { row, data });
  }

  // A run with native tool rows lists every call as its own step; a harness `role_run_event` tool event duplicates one
  // only when it names the same call id. Legacy synthetic events without a call id keep the old whole-run dedupe.
  const hasNativeTools = events.some(row => row.type === 'tool_started' && !!parseJson(row.data));
  const nativeCallIds = new Set<string>();
  for (const row of events) {
    if (row.type !== 'tool_started') continue;
    const data = await read(row);
    const callId = row.oversize_call_id ? String(row.oversize_call_id) : (data?.call_id != null ? String(data.call_id) : '');
    if (callId) nativeCallIds.add(callId);
  }
  const isNativeDuplicate = (callId: string | null) => callId ? nativeCallIds.has(callId) : hasNativeTools;
  // Pi emits a started tool event with `arguments` and a completed one with `result`/`isError`, linked by `call_id`.
  // Merge both into one execution step while still supporting the older single `tool_call` event shape.
  const eventToolSteps = new Map<string, any>();
  const eventToolOpenByName = new Map<string, any[]>();
  for (const row of events) {
    if (row.type === 'tool_observation') continue;
    const data = await read(row);
    if ((row as any).oversize_legacy) {
      // Legacy blob headers (before role_run_event header fields existed) cannot be classified in SQL. Decode only
      // those legacy rows here, merge oversized native tool events like current ones, and keep their bodies behind
      // on-demand sources instead of shipping them in the response.
      const evType = data?.type ? String(data.type) : '';
      const evData = data?.data && typeof data.data === 'object' ? data.data : {};
      if (evData.harness_event === 'tool' && (evType === 'tool_call' || evType === 'tool_result')) {
        const rawCallId = evData.call_id ?? evData.callId ?? evData.toolCallId ?? null;
        const callId = rawCallId !== null && rawCallId !== undefined && String(rawCallId) ? String(rawCallId) : null;
        if (isNativeDuplicate(callId)) continue;
        const name = String(evData.name ?? evData.title ?? 'tool');
        const failed = roleEventResultFailure(evData);
        const isCompletion = evType === 'tool_result' || String(evData.phase ?? '') === 'completed';
        const openForName = eventToolOpenByName.get(name) ?? [];
        let existing: any = null;
        if (callId && eventToolSteps.has(callId)) existing = eventToolSteps.get(callId);
        else if (callId) existing = openForName.find(step => !step.call_id) ?? null;
        else existing = openForName.find(step => !step.call_id) ?? null;
        if (isCompletion) {
          if (existing) {
            existing.output = null;
            existing.output_omitted = true;
            existing.oversize = true;
            if (allowPrivate) existing.output_source = `task_history:${row.id}`;
            if (failed) existing.status = 'error';
            else if (existing.status === 'running' || existing.status === 'unknown') existing.status = 'ok';
            if (allowPrivate) existing.source_ref = existing.input_source || existing.output_source || `task_history:${row.id}`;
            const index = openForName.indexOf(existing);
            if (index !== -1) openForName.splice(index, 1);
            eventToolOpenByName.set(name, openForName);
          } else {
            const step: any = {
              id: `hist:${row.id}`,
              kind: 'tool',
              tool: name,
              call_id: callId,
              created_at: row.created_at,
              status: failed ? 'error' : 'ok',
              source_ref: allowPrivate ? `task_history:${row.id}` : null,
              input_source: null,
              output_source: allowPrivate ? `task_history:${row.id}` : null,
              arguments: null,
              output: null,
              output_omitted: true,
              oversize: true,
              body_omitted: !allowPrivate,
            };
            if (callId) eventToolSteps.set(callId, step);
            steps.push(step);
          }
        } else {
          const step: any = {
            id: `hist:${row.id}`,
            kind: 'tool',
            tool: name,
            call_id: callId,
            created_at: row.created_at,
            status: failed ? 'error' : 'running',
            source_ref: allowPrivate ? `task_history:${row.id}` : null,
            input_source: allowPrivate ? `task_history:${row.id}` : null,
            output_source: null,
            arguments: null,
            output: null,
            input_omitted: true,
            oversize: true,
            body_omitted: !allowPrivate,
          };
          if (callId) eventToolSteps.set(callId, step);
          openForName.push(step);
          eventToolOpenByName.set(name, openForName);
          steps.push(step);
        }
      } else {
        steps.push({
          id: `hist:${row.id}`,
          kind: 'event',
          tool: null,
          created_at: row.created_at,
          status: 'ok',
          source_ref: allowPrivate ? `task_history:${row.id}` : null,
          arguments: null,
          output: null,
          body_omitted: true,
          oversize: true,
        });
      }
      continue;
    }
    if (!data) {
      // A body over 64 KiB is not shipped with the task detail: keep a placeholder step that reads it on demand.
      const callId = row.oversize_call_id ? String(row.oversize_call_id) : '';
      if (row.type === 'tool_started') {
        // #1207: the call itself stays a step; its arguments and a masked observation are read through their sources
        // instead of the whole call disappearing or claiming a finished call is still running.
        const obs = callId ? observationsByCall.get(callId) : undefined;
        const obsOversize = !!obs?.oversize;
        const obsPayload = obsOversize ? null : (obs?.data?.observation?.data ?? obs?.data?.observation ?? null);
        // A masked argument row only hides the call's own body: the observation still decides whether it failed.
        const obsError = !!(obs?.row as any)?.oversize_error
          || !!(obsPayload && typeof obsPayload === 'object' && (obsPayload as any).error);
        steps.push({
          id: `hist:${row.id}`,
          kind: 'tool',
          tool: row.oversize_name ? String(row.oversize_name) : 'tool',
          call_id: callId || null,
          transport: row.oversize_transport ? String(row.oversize_transport) : null,
          created_at: row.created_at,
          status: !obs ? 'unknown' : obsError ? 'error' : 'ok',
          source_ref: allowPrivate ? (obs ? `task_history:${obs.row.id}` : `task_history:${row.id}`) : null,
          input_source: allowPrivate ? `task_history:${row.id}` : null,
          output_source: allowPrivate && obs ? `task_history:${obs.row.id}` : null,
          arguments: null,
          output: allowPrivate && obsPayload !== null ? safe(obsPayload) : null,
          input_omitted: true,
          output_omitted: obsOversize,
          oversize: true,
          body_omitted: !allowPrivate,
        });
      } else if (row.type === 'role_run_event'
        && (row.oversize_event_type === 'tool_call' || row.oversize_event_type === 'tool_result')
        && row.oversize_harness_event === 'tool') {
        // Pi/Codex native tool events can exceed the detail limit too. Their blob header still carries call_id, name,
        // type and failure state, so merge them with the matching started step just like small events and keep a
        // source-backed fold for the oversized arguments or result.
        const evType = String(row.oversize_event_type);
        const callId = row.oversize_call_id ? String(row.oversize_call_id) : null;
        if (isNativeDuplicate(callId)) continue;
        const name = String(row.oversize_name || 'tool');
        const failed = row.oversize_error === true || row.oversize_error === 'true' || Number(row.oversize_error) === 1;
        const openForName = eventToolOpenByName.get(name) ?? [];
        let existing: any = null;
        if (callId && eventToolSteps.has(callId)) existing = eventToolSteps.get(callId);
        else if (callId) existing = openForName.find(step => !step.call_id) ?? null;
        else existing = openForName.find(step => !step.call_id) ?? null;
        if (evType === 'tool_result') {
          if (existing) {
            existing.output = null;
            existing.output_omitted = true;
            existing.oversize = true;
            if (allowPrivate) existing.output_source = `task_history:${row.id}`;
            if (failed) existing.status = 'error';
            else if (existing.status === 'running' || existing.status === 'unknown') existing.status = 'ok';
            if (allowPrivate) existing.source_ref = existing.input_source || existing.output_source || `task_history:${row.id}`;
            const index = openForName.indexOf(existing);
            if (index !== -1) openForName.splice(index, 1);
            eventToolOpenByName.set(name, openForName);
          } else {
            const step: any = {
              id: `hist:${row.id}`,
              kind: 'tool',
              tool: name,
              call_id: callId,
              created_at: row.created_at,
              status: failed ? 'error' : 'ok',
              source_ref: allowPrivate ? `task_history:${row.id}` : null,
              input_source: null,
              output_source: allowPrivate ? `task_history:${row.id}` : null,
              arguments: null,
              output: null,
              output_omitted: true,
              oversize: true,
              body_omitted: !allowPrivate,
            };
            if (callId) eventToolSteps.set(callId, step);
            steps.push(step);
          }
        } else {
          const step: any = {
            id: `hist:${row.id}`,
            kind: 'tool',
            tool: name,
            call_id: callId,
            created_at: row.created_at,
            status: failed ? 'error' : 'running',
            source_ref: allowPrivate ? `task_history:${row.id}` : null,
            input_source: allowPrivate ? `task_history:${row.id}` : null,
            output_source: null,
            arguments: null,
            output: null,
            input_omitted: true,
            oversize: true,
            body_omitted: !allowPrivate,
          };
          if (callId) eventToolSteps.set(callId, step);
          openForName.push(step);
          eventToolOpenByName.set(name, openForName);
          steps.push(step);
        }
      } else {
        // Any other step row whose body exceeds the detail limit keeps a placeholder that reads the original through
        // its source on demand; when the viewer cannot read the run, it carries the omission reason instead.
        steps.push({
          id: `hist:${row.id}`,
          kind: 'event',
          tool: null,
          created_at: row.created_at,
          status: 'ok',
          source_ref: allowPrivate ? `task_history:${row.id}` : null,
          arguments: null,
          output: null,
          body_omitted: true,
          oversize: true,
        });
      }
      continue;
    }
    if (row.type === 'tool_started') {
      const callId = String(data.call_id ?? row.id);
      const name = String(data.name ?? 'tool');
      const obs = observationsByCall.get(callId);
      const obsOversize = !!obs?.oversize;
      const obsPayload = obsOversize ? null : (obs?.data?.observation?.data ?? obs?.data?.observation ?? null);
      const isError = !!(obs?.row as any)?.oversize_error
        || !!(obsPayload && typeof obsPayload === 'object' && obsPayload.error);
      steps.push({
        id: `hist:${row.id}`,
        kind: 'tool',
        tool: name,
        call_id: callId,
        transport: typeof data.transport === 'string' ? data.transport : null,
        created_at: row.created_at,
        status: !obs ? 'running' : isError ? 'error' : 'ok',
        source_ref: allowPrivate ? (obs ? `task_history:${obs.row.id}` : `task_history:${row.id}`) : null,
        input_source: allowPrivate ? `task_history:${row.id}` : null,
        output_source: allowPrivate && obs ? `task_history:${obs.row.id}` : null,
        arguments: allowPrivate ? safe(data.arguments ?? {}) : null,
        output: allowPrivate && obsPayload !== null ? safe(obsPayload) : null,
        output_omitted: obsOversize,
        oversize: obsOversize,
        body_omitted: !allowPrivate,
      });
    } else if (row.type === 'model_request') {
      // #1207: the recorded request/response pair is this step's input and output. Their bodies stay in the
      // trajectory and are read through their own sources, so a prompt is never sliced into the list payload.
      const requestId = String(data.request_id ?? '');
      const state = String(data.state ?? '');
      const requestSource = typeof data.request_source === 'string' ? data.request_source
        : requestId ? `model_requests:${requestId}:request` : null;
      const responseSource = typeof data.response_source === 'string' ? data.response_source
        : requestId ? `model_requests:${requestId}:response` : null;
      const preview = allowPrivate ? previews?.get(requestId) : undefined;
      steps.push({
        id: `hist:${row.id}`,
        kind: 'model',
        tool: null,
        created_at: row.created_at,
        status: modelRequestStepStatus(state),
        source_ref: allowPrivate ? `task_history:${row.id}` : null,
        input_source: allowPrivate ? requestSource : null,
        output_source: allowPrivate ? responseSource : null,
        input_omitted: true,
        output_omitted: true,
        model: row.model_name ? String(row.model_name) : (preview?.model ?? null),
        arguments: null,
        output: null,
        ...(preview ? { output_preview: preview.preview, output_preview_truncated: preview.truncated } : {}),
        body_omitted: !allowPrivate,
      });
    } else if (row.type === 'role_run_event') {
      const evType = String(data.type ?? '');
      const evData = data.data && typeof data.data === 'object' ? data.data : {};
      if (evData.harness_event === 'tool' && (evType === 'tool_call' || evType === 'tool_result')) {
        const rawCallId = evData.call_id ?? evData.callId ?? evData.toolCallId ?? null;
        const callId = rawCallId !== null && rawCallId !== undefined && String(rawCallId) ? String(rawCallId) : null;
        if (isNativeDuplicate(callId)) continue;
        const name = String(evData.name ?? evData.title ?? 'tool');
        const argsPresent = evData.arguments !== undefined || evData.input !== undefined || evData.rawInput !== undefined;
        const argsValue = evData.arguments !== undefined ? evData.arguments : evData.input !== undefined ? evData.input : evData.rawInput;
        const resultPresent = evData.result !== undefined || evData.output !== undefined || evData.rawOutput !== undefined;
        const resultValue = evData.result !== undefined ? evData.result : evData.output !== undefined ? evData.output : evData.rawOutput;
        const failed = roleEventResultFailure(evData);
        const isCompletion = evType === 'tool_result' || String(evData.phase ?? '') === 'completed';
        const openForName = eventToolOpenByName.get(name) ?? [];
        let existing: any = null;
        if (callId && eventToolSteps.has(callId)) existing = eventToolSteps.get(callId);
        else if (callId) existing = openForName.find(step => !step.call_id) ?? null;
        else existing = openForName.find(step => !step.call_id) ?? null;
        if (isCompletion) {
          if (existing) {
            if (argsPresent && existing.arguments === null && !existing.input_omitted) {
              existing.arguments = allowPrivate ? safe(argsValue) : null;
              if (allowPrivate) existing.input_source = `task_history:${row.id}`;
            }
            if (resultPresent) {
              existing.output = allowPrivate ? safe(resultValue) : null;
              existing.output_omitted = false;
              if (allowPrivate) existing.output_source = `task_history:${row.id}`;
            }
            if (failed) existing.status = 'error';
            else if (resultPresent || existing.status === 'running' || existing.status === 'unknown') existing.status = 'ok';
            if (allowPrivate) existing.source_ref = existing.output_source || existing.input_source || `task_history:${row.id}`;
            const index = openForName.indexOf(existing);
            if (index !== -1) openForName.splice(index, 1);
            eventToolOpenByName.set(name, openForName);
          } else {
            const step: any = {
              id: `hist:${row.id}`,
              kind: 'tool',
              tool: name,
              call_id: callId,
              created_at: row.created_at,
              status: failed ? 'error' : 'ok',
              source_ref: allowPrivate ? `task_history:${row.id}` : null,
              input_source: allowPrivate && argsPresent ? `task_history:${row.id}` : null,
              output_source: allowPrivate ? `task_history:${row.id}` : null,
              arguments: allowPrivate && argsPresent ? safe(argsValue) : null,
              output: allowPrivate && resultPresent ? safe(resultValue) : null,
              body_omitted: !allowPrivate,
            };
            if (callId) eventToolSteps.set(callId, step);
            steps.push(step);
          }
        } else {
          const step: any = {
            id: `hist:${row.id}`,
            kind: 'tool',
            tool: name,
            call_id: callId,
            created_at: row.created_at,
            status: failed ? 'error' : (resultPresent || evData.status === 'ok' ? 'ok' : 'running'),
            source_ref: allowPrivate ? `task_history:${row.id}` : null,
            input_source: allowPrivate && argsPresent ? `task_history:${row.id}` : null,
            output_source: allowPrivate && resultPresent ? `task_history:${row.id}` : null,
            arguments: allowPrivate && argsPresent ? safe(argsValue) : null,
            output: allowPrivate && resultPresent ? safe(resultValue) : null,
            output_omitted: false,
            body_omitted: !allowPrivate,
          };
          if (callId) eventToolSteps.set(callId, step);
          openForName.push(step);
          eventToolOpenByName.set(name, openForName);
          steps.push(step);
        }
      } else if (evType === 'message' && typeof evData.text === 'string' && evData.text.trim()) {
        const rawText = String(evData.text);
        const text = String(safe(rawText));
        // The visible text is a preview; the row keeps the whole message and is read on demand when it was cut.
        const truncated = text.length > 6000;
        steps.push({
          id: `hist:${row.id}`,
          kind: 'model',
          tool: null,
          created_at: row.created_at,
          status: 'ok',
          source_ref: allowPrivate ? `task_history:${row.id}` : null,
          input_missing: true,
          arguments: null,
          output: allowPrivate ? text.slice(0, 6000) : null,
          output_truncated: allowPrivate && truncated,
          output_source: allowPrivate && truncated ? `task_history:${row.id}` : null,
          ...(allowPrivate ? { output_text_hash: modelTextIdentity(rawText) } : {}),
          body_omitted: !allowPrivate,
        });
      }
    } else if (row.type === 'role_result') {
      steps.push({
        id: `hist:${row.id}`,
        kind: 'role_result',
        tool: 'submit_role_result',
        created_at: row.created_at,
        status: Array.isArray(data.result?.findings) && data.result.findings.length > 0 ? 'returned' : 'ok',
        source_ref: `task_history:${row.id}`,
        arguments: null,
        output: safe(data.result ?? data),
        body_omitted: false,
      });
    } else if (row.type === 'delivery_nominated' || row.type === 'manager_direct_delivery') {
      steps.push({
        id: `hist:${row.id}`,
        kind: 'nomination',
        tool: row.type === 'manager_direct_delivery' ? String(data.tool || 'submit_report') : 'nominate_delivery',
        created_at: row.created_at,
        status: 'ok',
        source_ref: `task_history:${row.id}`,
        arguments: null,
        output: safe(data),
        body_omitted: false,
      });
    } else if (row.type === 'acceptance' || row.type === 'acceptance_evaluated') {
      steps.push({
        id: `hist:${row.id}`,
        kind: 'acceptance',
        tool: 'acceptance',
        created_at: row.created_at,
        status: ['pass', 'pass_with_issues'].includes(String(data.outcome)) ? 'ok' : 'returned',
        source_ref: `task_history:${row.id}`,
        arguments: null,
        output: safe(data),
        body_omitted: false,
      });
    }
  }
  return steps;
}

async function buildHistoryStepsOnly(store: Store, repoId: string, run: Row, allowPrivate: boolean, access?: MemoryAccess): Promise<Json[]> {
  const taskId = String(run.task_id);
  const runId = String(run.id);
  const rows = await loadRunStepRows(store, taskId, runId);
  const previews = await modelRequestViews(store, rows, allowPrivate);
  return buildHistoryStepsForRun(store, repoId, runId, rows, allowPrivate, access, previews);
}

/** Builds one run's normalized execution steps, model-text previews and grouped steering records. */
async function buildRunSteps(store: Store, repoId: string, run: Row, allowPrivate: boolean, access?: MemoryAccess): Promise<{ steps: Json[]; steering: Json[]; summary: RunStepSummary }> {
  const taskId = String(run.task_id);
  const steps = await buildHistoryStepsOnly(store, repoId, run, allowPrivate, access);
  const steering = allowPrivate ? await loadRunSteering(store, taskId, run) : [];
  return { steps, steering, summary: summarizeHistorySteps(steps) };
}

/** Per-run execution steps loaded on demand: no global recent-step limit applies across the task. */
export async function taskRunSteps(store: Store, task: Record<string, any>, runId: string, access?: MemoryAccess): Promise<Json> {
  const taskId = String(task.id);
  const run = oldRows(await store.pg.sql`SELECT id,task_id,role,started_at,ended_at,status FROM task_runs WHERE id=${runId} AND task_id=${taskId}`)[0];
  if (!run) return fail(404, 'task_run_not_found');
  const allowPrivate = canReadPrivateRunEvents(access, String(task.repository_id));
  const data = await buildRunSteps(store, String(task.repository_id), run as Row, allowPrivate, access);
  const allRuns = await roleRuns(store, [taskId]);
  const runsForLogs = allRuns.some(item => String(item.id) === runId) ? allRuns : [...allRuns, run as Row];
  const logRows = (await loadAssignedStepLogs(store, taskId, runsForLogs)).get(runId) ?? [];
  const meta = (await loadRunStepMetadata(store, taskId, runId)).get(runId);
  const merged = logRows.length ? mergeLogStepsIntoSummary((meta?.steps ?? []) as any[], logRows) : null;
  const summary = merged?.summary ?? (meta?.summary ?? data.summary);
  return {
    run_id: runId,
    role: run.role ?? null,
    steps_loaded: true,
    history_steps: data.steps,
    steering: data.steering,
    steps_summary: summary,
    matched_log_ids: merged?.matchedLogIds ?? [],
  };
}

/** Detailed role flow + per-role execution blocks (including non-`task_logs` harness steps) for `GET /api/tasks/:id/roles` & `GET /api/tasks/:id`. */
export async function taskRoleTrace(store: Store, task: Record<string, any>, access?: MemoryAccess): Promise<{ role_flow: Json; role_runs: Json[] }> {
  const taskId = String(task.id);
  const repoId = String(task.repository_id);
  const config = await liveRoleConfiguration(store, repoId);
  const sql = store.pg.sql;

  const runs = await roleRuns(store, [taskId]);

  const snapshots = await roleSnapshots(store, [...new Set(runs.map(r => r.role_snapshot).filter(Boolean).map(String))]);

  const structural = oldRows(await sql`SELECT id,task_id,type,run_id,created_at,CASE WHEN length(data)<=65536 THEN data END AS data,
      CASE WHEN type='candidate' THEN task_history_field(data,'id') END AS candidate_id
    FROM task_history WHERE task_id=${taskId}
    AND type IN ('role_result','role_handoff','delivery_nominated','manager_direct_delivery','manager_disposition','acceptance','acceptance_evaluated','candidate')
    ORDER BY id ASC`);

  const [origin = null] = await sql<Row[]>`SELECT task_id,source_kind,executor_role FROM task_origins WHERE task_id=${taskId}`;

  const logCounts = new Map<string, number>();
  if (runs.length) {
    for (const row of await sql`SELECT run_id,count(*)::int AS n FROM task_logs WHERE task_id=${taskId} AND run_id IS NOT NULL GROUP BY run_id`) {
      logCounts.set(String(row.run_id), Number(row.n));
    }
  }

  const stepData = await loadTaskDetailStepData(store, taskId);
  const runStepMeta = stepData.meta;
  const { flow, blocks } = await buildTaskFlow(store, task, config, runs, snapshots, structural, origin, logCounts, (await developmentRequestIds(store, [task])).has(taskId), runStepMeta);
  const allowPrivate = canReadPrivateRunEvents(access, repoId);
  const runsById = new Map(runs.map(run => [String(run.id), run]));
  const logRowsByRun = runs.length ? assignStepLogsToRuns(stepData.logs, runs) : new Map<string, Row[]>();

  const safeFindings = (items: any[]) => traceClean(items);
  const role_runs: Json[] = [];
  for (const block of blocks) {
    const runId = String(block.run_id);
    const run = runsById.get(runId);
    // Completed runs load their steps per run on demand (GET /api/tasks/:id/runs/:runId/steps); the currently
    // running run keeps its live steps in the detail payload so polling can append without extra requests.
    let stepsData: { steps: Json[]; steering: Json[]; summary: RunStepSummary } | null = null;
    if (run && run.status === 'running') stepsData = await buildRunSteps(store, repoId, run, allowPrivate, access);
    const meta = runStepMeta.get(runId);
    const logRows = logRowsByRun.get(runId) ?? [];
    let summary = meta?.summary ?? stepsData?.summary ?? emptyStepSummary();
    let matchedLogIds: string[] = [];
    if (logRows.length) {
      const historySteps = meta?.steps ?? stepsData?.steps ?? [];
      const merged = mergeLogStepsIntoSummary(historySteps as any[], logRows);
      summary = merged.summary;
      matchedLogIds = merged.matchedLogIds;
    }
    role_runs.push({
      ...block,
      summary: block.summary ? traceClean(block.summary) : null,
      purpose: block.purpose ? traceClean(block.purpose) : null,
      findings: safeFindings(block.findings),
      history_steps: stepsData?.steps ?? [],
      steering: stepsData?.steering ?? [],
      steps_loaded: !!stepsData,
      steps_summary: summary,
      matched_log_ids: matchedLogIds,
      prompt_source: meta?.prompt_source ?? null,
    });
  }

  return { role_flow: flow, role_runs };
}
