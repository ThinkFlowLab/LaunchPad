import { historyStatuses } from './task-states.js';
import { taskOriginsForDisplay } from '../tasks/origin-display.js';
import {taskRelations} from '../tasks/priority.js';
import { logContent, unreadable } from '../storage/payloads.js';
import { taskDispatch } from '../dispatch/store.js';
import { taskWritesDetail } from '../tasks/grants.js';
import { taskBasis } from '../dispatch/basis.js';
import { taskTrace, traceClean } from '../tasks/trace.js';
import { runsApi } from './runs.js';
import { oldRow, oldRows } from '../tasks/repo/shape.js';
import { readDelivery } from '../storage/repo/event-intake.js';
import { TaskRecords } from '../tasks/service.js';
import { type Row, type Store } from '../storage/database.js';
import { type Actor, pgScope, repository } from './auth.js';
import { authorize } from '../identity/authorization.js';
import { deliveryViews } from '../review/delivery.js';
import { readDeliveryBody, DeliveryBodyError } from '../storage/webhook-bodies.js';
import { fail, type Json } from '../core/security.js';
import { redactEgress } from '../core/redaction.js';
import { withTaskMetrics } from '../metrics/accounting.js';
import { legacyTaskCategories } from '../projects/legacy-kinds.js';
import { explainFailure } from '../agent/failures.js';
import { rejectedArchiveState } from './delivery-audit.js';
import { listBrowserEvidence } from '../browser/evidence.js';
import { attachExternalLinks, externalLinkFacts } from '../tasks/external-links.js';
import { attachTaskStops } from '../tasks/stops.js';
import { taskActivity } from '../tasks/activity.js';
import { automaticAuditActor, routineAuditActions } from './audit-routine.js';
import { taskRoleTrace, taskRunSteps } from '../roles/flow.js';
import { readTaskProgress } from '../tasks/progress.js';
import { readTaskDeliverySummary } from '../tasks/delivery-summary.js';
import { taskEventSubscriptionsDetail } from '../tasks/event-subscriptions.js';
import { loadDeliveryMainlineForObject } from '../board/delivery-progress.js';
import { classifyTaskDeliveryStage } from '../board/delivery-timeline.js';
import { isReviewTaskRow } from '../tasks/classification.js';
import {
  faultDetails,
  publicTask,
  publicTaskSelect,
  readTasksList,
  taskListGroups,
  type TasksListQueryInput,
  completeTasksList,
} from './queries-read.js';

// The console exits and the outbound subscriber copy share one rule for a credential-named field (see core/redaction.ts).
export { redactEgress } from '../core/redaction.js';
// A webhook body is stored as the text the sender sent: only a body that actually carries a named key is re-encoded, so
// every other body keeps its exact bytes. A body that parses but cannot be walked to the end (a nesting deep enough to
// exhaust the stack, say) is not returned raw: that would hand the caller the credential this exit exists to remove,
// so it comes back as a placeholder instead. Only a parse failure returns the raw text, because text that is not JSON
// cannot carry a named field.
const redactionFailed = JSON.stringify({redacted:true,reason:'redaction_failed'});
const redactedBody = (raw: string) => {
  let value: any;
  try { value = JSON.parse(raw); } catch { return raw; }
  if (!value || typeof value !== 'object') return raw;
  try {
    const clean = redactEgress(value);
    return JSON.stringify(clean) !== JSON.stringify(value) ? JSON.stringify(clean) : raw;
  } catch { return redactionFailed; }
};
// Faults are classified when read, so logs written before a cause existed are explained the same way.
function faultCause(log:Record<string,any>){
  if(!String(log.content).startsWith('{"type":"fault"'))return log;
  try{const value=JSON.parse(log.content);return {...log,cause:explainFailure(value.code,value.state,value.detail,value.retry_cycle_started_at)};}catch{return log;}
}


async function detailState(store:Store,id:string){
 const state=await new TaskRecords(store).get(id),candidate=state.candidate;
 if(candidate)state.candidate={...candidate,claims:{preview:JSON.stringify(candidate.claims??null).slice(0,1500),body_omitted:true},artifacts:candidate.artifacts.map(({content,...a})=>({...a,content:{body_omitted:true}})),evidence:candidate.evidence.map(({result,...e})=>({...e,result:{body_omitted:true}}))};
 return state;
}
async function detailHistory(store:Store,id:string){
 const rows=oldRows(await store.pg.sql`SELECT id,type,created_at,run_id FROM task_history WHERE task_id=${id} ORDER BY id DESC LIMIT 51`),more=rows.length>50;rows.splice(50);rows.reverse();
 return {history:rows.map(h=>({...h,event_id:'task_history:'+h.id,source_ref:'task_history:'+h.id})),history_page:{has_older:more,events_url:'/api/tasks/'+id+'/events',limit:50}};
}
function parseTasksListQuery(store: Store, user: Actor, url: URL): TasksListQueryInput {
  const repo = url.searchParams.get('repository_id');
  if (repo) repository(store, user, repo);
  // The projects in scope, narrowed by the project, account and owner filters from the directory (no read).
  let repositories: string[] | null = user.role === 'super_admin' && !user.context?.tenant_id ? null : [...user.repositories];
  const narrow = (ids: string[]) => { repositories = repositories ? repositories.filter(id => ids.includes(id)) : ids; };
  if (repo) narrow([repo]);
  for (const key of ['account_id', 'owner_id'] as const) {
    const value = url.searchParams.get(key);
    if (value) narrow(store.directory.projects().filter(project => project[key] === value).map(project => project.id));
  }
  const trigger = url.searchParams.get('trigger');
  if (trigger && trigger !== 'scheduled') fail(400, 'invalid_task_trigger');
  // Filter before pagination: an old blocked task must not disappear behind newer completed work.
  const attention = url.searchParams.get('attention');
  if (attention && attention !== '1') fail(400, 'invalid_attention_filter');
  // Review and development tasks are listed on separate pages.
  const priority=url.searchParams.get('priority');if(priority&&!['P0','P1','P2','P3'].includes(priority))fail(400,'invalid_task_priority');
  const kind=url.searchParams.get('kind');if(kind&&!['review','development'].includes(kind))fail(400,'invalid_task_kind');
  const workflow=url.searchParams.get('workflow');
  let workflowFilter: TasksListQueryInput['workflow'] = null;
  if(workflow){
    const selected=legacyTaskCategories.find(work=>work.id===workflow);
    if(!selected)fail(400,'invalid_task_workflow');
    workflowFilter=workflow==='reply'?{prefix:'workflow.'}:{kinds:[...selected!.kinds]};
  }
  const group=url.searchParams.get('group');
  if(group && group!=='all' && !Object.hasOwn(taskListGroups,group)) fail(400,'invalid_task_group');
  if(attention && group && group!=='attention') fail(400,'conflicting_task_filters');
  let history: TasksListQueryInput['history'];
  if (group === 'history') {
    if (!repo) fail(400, 'history_requires_repository');
    const get = (key: string) => url.searchParams.get(key)?.trim() ?? '';
    const role = get('role'), status = get('status'), from = get('from'), until = get('until');
    if (role && !/^[a-z][a-z0-9_-]{0,31}$/.test(role)) fail(400, 'invalid_task_role');
    if (status && !historyStatuses.some(s => s === status)) fail(400, 'invalid_task_status');
    for (const stamp of [from, until]) {
      if (stamp && (!Number.isFinite(Date.parse(stamp)) || new Date(stamp).toISOString() !== stamp)) fail(400, 'invalid_history_range');
    }
    if (from && until && Date.parse(from) >= Date.parse(until)) fail(400, 'invalid_history_range');
    history = { role, status, from, until };
  }
  const summaryRequested=url.searchParams.get('summary');
  if(summaryRequested && summaryRequested!=='1') fail(400,'invalid_task_summary');
  const scheduledCountRequested = url.searchParams.get('scheduled_count');
  if (scheduledCountRequested && scheduledCountRequested !== '1') fail(400, 'invalid_scheduled_task_count');
  const flowRequested=url.searchParams.get('flow');
  if(flowRequested && flowRequested!=='1') fail(400,'invalid_task_flow');
  const rawSearch=url.searchParams.get('q')?.trim().slice(0,200) ?? '';
  // A number too large for a task's number matches none (SQLite compared it; PostgreSQL would refuse the parameter).
  const digits=/^#?(\d+)$/.exec(rawSearch)?.[1], searchNumber=digits!==undefined&&Number.isSafeInteger(Number(digits))?Number(digits):null;
  const selected=attention?'attention':group;
  const limit=Math.min(100,Math.max(1,Number(url.searchParams.get('limit'))||50)),offset=Math.max(0,Number(url.searchParams.get('offset'))||0);
  if(!Number.isSafeInteger(limit)||!Number.isSafeInteger(offset))fail(400,'invalid_pagination');
  return {
    repositories,
    repo,
    priority,
    kindPrefix: kind ? kind + '.' : null,
    workflow: workflowFilter,
    trigger,
    rawSearch,
    searchNumber,
    selected, history,
    summaryRequested: Boolean(summaryRequested),
    scheduledCountRequested: summaryRequested === '1' && scheduledCountRequested === '1',
    flowRequested: Boolean(flowRequested),
    limit,
    offset,
    nowMs: Date.now(),
  };
}
/**
 * `GET /api/audit`: the newest 100 rows the user may see, of one repository when asked. Rows this process is still
 * writing outside a transaction are waited for, so a change the user just made is in the list. Routine background rows are
 * left out before the limit applies, or they would push older changes out of it; `routine=1` lists them too.
 */
async function readAuditList(store: Store, user: Actor, repo: string | null, routine: string | null): Promise<Json> {
  if (routine !== null && routine !== '1') fail(400, 'invalid_audit_filter');
  await store.auditWritten();
  const sql = store.pg.sql;
  const rows = await sql`SELECT id,user_id,repository_id,action,resource_id,created_at FROM audit
    WHERE ${pgScope(sql, user, 'repository_id')} ${repo ? sql`AND repository_id=${repo}` : sql``}
      ${routine ? sql`` : sql`AND NOT (action = ANY(${[...routineAuditActions]}::text[]) AND user_id ~ ${automaticAuditActor})`}
    ORDER BY created_at DESC, seq DESC LIMIT 100`;
  return { audit: oldRows(rows) };
}
export async function queries(store: Store, user: Actor, url: URL): Promise<Json | undefined> {
  const path = url.pathname, repo = url.searchParams.get('repository_id');
  if (repo) repository(store, user, repo);
  const sql = store.pg.sql, visible = (column: string) => pgScope(sql, user, column);
  if (path === '/api/events') {
    const filters = [visible('d.repository_id')];
    for (const key of ['repository_id', 'account_id', 'event', 'status', 'delivery_id']) {
      const value = url.searchParams.get(key);
      if (value) filters.push(sql`${sql('d.' + key)} = ${value}`);
    }
    const owner = url.searchParams.get('owner_id');
    if (owner) filters.push(sql`d.repository_id IN (SELECT id FROM repositories WHERE owner_id = ${owner})`);
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
    if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset)) fail(400, 'invalid_pagination');
    // Page by id first: sorting whole rows sorted every archived payload (30k deliveries, ~700 MB). Only the page's rows
    // are read in full, in the same statement.
    const rows = oldRows(await sql`SELECT d.*, r.full_name FROM (SELECT d.id, d.received_at FROM deliveries d
        WHERE ${filters.reduce((all, part) => sql`${all} AND ${part}`)} ORDER BY d.received_at DESC, d.id DESC LIMIT ${limit} OFFSET ${offset}) page
      JOIN deliveries d ON d.id = page.id LEFT JOIN repositories r ON r.id = d.repository_id ORDER BY page.received_at DESC, page.id DESC`);
    const views = await deliveryViews(store, rows);
    return { events: rows.map(row=>{const {payload,response,request_headers,seq,...safe}=row;return {...safe,...views.get(String(row.id))};}),
      // What the refused archive holds and the bounds it enforces, for the global operator only: a scoped list must not
      // turn a project's page into an all-platform count.
      ...(user.role === 'super_admin' && !user.context?.tenant_id ? { rejected_archive: await rejectedArchiveState(store) } : {}) };
  }
  const event = /^\/api\/events\/([^/]+)$/.exec(path);
  if (event) {
    const [found] = await sql`SELECT d.id FROM deliveries d WHERE d.id = ${event[1]!} AND ${visible('d.repository_id')}`;
    const row = found ? await readDelivery(sql, String(found.id)) : undefined;
    if (!row) return fail(404, 'event_not_found');
    return { event: { ...row, request_headers: redactEgress(JSON.parse(row.request_headers)),
      ...await deliveryBodyView(store, row), response: redactEgress(JSON.parse(row.response)), ...(await deliveryViews(store, [row])).get(String(row.id)) } };
  }
  if (path === '/api/tasks') {
    const input = parseTasksListQuery(store, user, url);
    return completeTasksList(store, user, await readTasksList(store, input), input.flowRequested);
  }
  // The project-level run read model (#75): `/api/runs`, `/api/runs/:id` and `/api/runs/:id/events`.
  const runs = await runsApi(store, user, url);
  if (runs !== undefined) return runs;
  const visibleTask = async (id: string) => (await sql`SELECT t.id,t.repository_id FROM tasks t WHERE t.id = ${id} AND ${visible('t.repository_id')}`)[0];
  const progress = /^\/api\/tasks\/([^/]+)\/progress$/.exec(path);
  if (progress) {
    const row = await visibleTask(progress[1]!);
    if (!row) fail(404, 'task_not_found');
    return await readTaskProgress(store, String(row!.id), { now: Date.now() }) as any;
  }
  const deliverySummary = /^\/api\/tasks\/([^/]+)\/delivery-summary$/.exec(path);
  if (deliverySummary) {
    const row = await visibleTask(deliverySummary[1]!);
    if (!row) fail(404, 'task_not_found');
    const summary = await readTaskDeliverySummary(store, String(row!.id), { now: Date.now() });
    if (!summary) fail(404, 'task_not_found');
    return summary as any;
  }
  const relations=/^\/api\/tasks\/([^/]+)\/relations$/.exec(path);
  if(relations){const task=await visibleTask(relations[1]!);if(!task)fail(404,'task_not_found');const offset=Number(url.searchParams.get('offset')??0);if(!Number.isSafeInteger(offset)||offset<0)fail(400,'invalid_pagination');return await taskRelations(store,task!.id,offset);}
  const runSteps=/^\/api\/tasks\/([^/]+)\/runs\/([^/]+)\/steps$/.exec(path);
  if(runSteps){const row=await visibleTask(runSteps[1]!);if(!row)fail(404,'task_not_found');return await taskRunSteps(store,row!,decodeURIComponent(runSteps[2]!),user.context?{actor:user.context}:undefined) as any;}
  const trace=/^\/api\/tasks\/([^/]+)\/(events|runs|source|lineage)$/.exec(path);
  if(trace){const row=await visibleTask(trace[1]!);if(!row)fail(404,'task_not_found');return await taskTrace(store,trace[1]!,url,trace[2]!,user.context?{actor:user.context}:undefined) as any;}
  const task = /^\/api\/tasks\/([^/]+)(\/logs)?$/.exec(path);
  if (task) {
    const [found] = await sql`SELECT ${publicTaskSelect(sql, true)} FROM tasks t LEFT JOIN repositories r ON r.id = t.repository_id
      WHERE t.id = ${task[1]!} AND ${visible('t.repository_id')}`;
    if (!found) return fail(404, 'task_not_found');
    const row = oldRow(found) as Row;
    if (task[2]) {
      const limit = Number(url.searchParams.get('limit') ?? 100), after = url.searchParams.get('after'), before = url.searchParams.get('before');
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || after !== null && before !== null ||
        [after, before].some(value => value !== null && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))))) fail(400, 'invalid_pagination');
      const ascending = after !== null, cursor = after ?? before;
      const rows = oldRows(await sql`SELECT seq AS sequence,id,content,content_ref,created_at,run_id,role FROM task_logs WHERE task_id=${String(row.id)}
        ${cursor === null ? sql`` : ascending ? sql`AND seq>${Number(cursor)}` : sql`AND seq<${Number(cursor)}`} ORDER BY seq ${ascending ? sql`ASC` : sql`DESC`} LIMIT ${limit + 1}`);
      const more = rows.length > limit; rows.splice(limit); if (!ascending) rows.reverse();
      // A large log's text is in its run's trajectory file; one that fails verification says so instead.
      const logs = (await Promise.all(rows.map(async log => { const { content_ref, ...rest } = log; let text: string; try { text = await logContent(store, log); } catch (error) { text = JSON.stringify({ type: 'log_unreadable', ...unreadable(error) }); } return { ...rest, content: text }; })))
        .map(faultCause).map(log => {
        let content = log.content;
        // Historical legacy model logs may contain private fields. Tool/file contents remain literal public evidence.
        try {
          const value = JSON.parse(content);
          if (value.type === 'model') {
            const clean = traceClean(value);
            if (typeof value.content === 'string') clean.content = traceClean({ encoding: 'utf8', content: value.content }).content;
            content = JSON.stringify(clean);
          }
        } catch { /* Plain output remains readable. */ }
        return { ...log, content };
      });
      return { logs, log_page: { has_older: ascending ? false : more, has_newer: ascending && more,
        first_sequence: rows[0]?.sequence ?? null, last_sequence: rows.at(-1)?.sequence ?? null } };
    }
    row.error_detail=(await faultDetails(store,[row])).get(String(row.id))??null;
    const state=await detailState(store,row.id),base=(await withTaskMetrics(store,[publicTask(row)]))[0]!,blocked=row.status==='waiting_coordination'&&row.error_code==='task_children_pending'?state.children?.blocked:null;
    // The parent itself waits on task_children_pending. When every unreturned child is blocked on the environment or
    // configuration, the parent's summary comes from the aggregate each child's own failure cause produced; the callout
    // carries the aggregate action, so the progress sentence keeps only the short label.
    const baseTask = {...base,origin:(await taskOriginsForDisplay(store, [row.id], true)).get(row.id) ?? null,structured:state,error_detail:row.error_detail||null,
      ...(blocked?{error_cause:{...(base.error_cause||{}),cause:blocked.cause??base.error_cause?.cause??null,label:blocked.label,action:''}}:{})};
    await attachTaskStops(store, user, [baseTask]);
    const taskWithLinks = (await attachExternalLinks(store, [baseTask], await externalLinkFacts(store, [String(row.id)])))[0]!;
    const mainlineTargets: Array<{ type: 'issue' | 'pr'; number: number }> = [];
    const pushTarget = (type: 'issue' | 'pr', raw: unknown) => {
      const n = Number(raw);
      if (!Number.isSafeInteger(n) || n < 1) return;
      if (mainlineTargets.some(t => t.type === type && t.number === n)) return;
      mainlineTargets.push({ type, number: n });
    };
    const ext = (taskWithLinks as any).external;
    const targetObj = (taskWithLinks as any).target;
    const kindStr = String(row.kind || '');
    const taskTargetsPr = targetObj?.type === 'pr'
      || kindStr.endsWith('.pr')
      || (!targetObj?.type && !ext?.issue?.number && Boolean(ext?.pull_request?.number));
    if (taskTargetsPr) {
      if (targetObj?.type === 'pr' && targetObj.number != null) pushTarget('pr', targetObj.number);
      if (ext?.pull_request?.number) pushTarget('pr', ext.pull_request.number);
      if (row.object_number != null) pushTarget('pr', row.object_number);
      if (ext?.issue?.number) pushTarget('issue', ext.issue.number);
    } else {
      if (targetObj?.type === 'issue' && targetObj.number != null) pushTarget('issue', targetObj.number);
      if (ext?.issue?.number) pushTarget('issue', ext.issue.number);
      if (row.object_number != null) pushTarget('issue', row.object_number);
      if (ext?.pull_request?.number) pushTarget('pr', ext.pull_request.number);
    }
    const parsedInput = (() => {
      if (row.input && typeof row.input === 'object') return row.input as Record<string, any>;
      if (typeof row.input !== 'string' || !row.input.trim()) return null;
      try { const p = JSON.parse(row.input); return p && typeof p === 'object' ? p as Record<string, any> : null; } catch { return null; }
    })();
    const resolvedEndpoint = typeof state?.contract?.endpoint === 'string' && state.contract.endpoint
      ? state.contract.endpoint
      : typeof parsedInput?.contract?.endpoint === 'string' && parsedInput.contract.endpoint
        ? parsedInput.contract.endpoint
        : typeof parsedInput?.endpoint === 'string' && parsedInput.endpoint
          ? parsedInput.endpoint
          : null;
    const writesDetail = await taskWritesDetail(store, row);
    const isReview = isReviewTaskRow({
      kind: kindStr,
      input: parsedInput,
      writes: writesDetail?.granted ?? null,
      contractEndpoint: resolvedEndpoint,
      originExecutorRole: baseTask.origin?.executor_role ?? null,
    });
    const deliveryTaskStage = classifyTaskDeliveryStage({
      kind: kindStr,
      role_kind: isReview ? 'review' : null,
      endpoint: resolvedEndpoint,
      target_type: taskTargetsPr ? 'pr' : (targetObj?.type === 'issue' || ext?.issue?.number || row.object_number != null ? 'issue' : null),
      object_number: row.object_number == null ? null : Number(row.object_number),
    });
    const [roleTrace, deliveryMainline] = await Promise.all([
      taskRoleTrace(store, taskWithLinks, user.context ? { actor: user.context } : undefined),
      (async () => {
        for (const t of mainlineTargets) {
          const ml = await loadDeliveryMainlineForObject(store, String(row.repository_id), t.type, t.number).catch(() => null);
          if (ml) return ml;
        }
        return null;
      })(),
    ]);
    const canManage = (() => { try { if (user.context) authorize(user.context, 'tasks.write', { project_id: row.repository_id }); return true; } catch { return false; } })();
    const publications=(await store.pg.sql`SELECT kind,state,response FROM github_effects WHERE task_id=${String(row.id)}`).map(p=>({...p,response:p.response?JSON.parse(p.response):null}));
    return { task: taskWithLinks, delivery_mainline: deliveryMainline as unknown as Json, delivery_task_stage: deliveryMainline ? deliveryTaskStage : null, can_manage: canManage, ...roleTrace, ...await detailHistory(store,row.id),publications,
      // What people, the Manager and outside events did to it and where it stopped, for the page's time line.
      activity:await taskActivity(store,user,{id:String(row.id),repository_id:String(row.repository_id)}) as unknown as Json,
      // Why the Manager created or continued this task, with the events behind it.
      dispatch:await taskDispatch(store,row.id),
      // Active and recent webhook event subscriptions registered by this task (#1168).
      event_subscriptions:await taskEventSubscriptionsDetail(store,row.id),
      browser_evidence:await listBrowserEvidence(store,row.id),
      // The writes a generic task holds and the delivery tools each run had (#814); null for older tasks.
      writes: writesDetail,
      // Why this development was allowed to start (#815); null when none was recorded.
      basis:await taskBasis(store,row.id) };
  }
  if (path === '/api/audit') return readAuditList(store, user, repo, url.searchParams.get('routine'));
  return undefined;
}

/** The console's reads; every one reads PostgreSQL, so nothing goes to the SQLite read pool any more. */
export const queriesAsync = queries;

/** A delivery's body for the console's detail view; a body file that cannot be read says why instead of failing the view. */
async function deliveryBodyView(store: Store, row: Row): Promise<{ payload: string; payload_unreadable?: string }> {
  try { return { payload: redactedBody((await readDeliveryBody(store, row)).toString('utf8')) }; }
  catch (error) { if (error instanceof DeliveryBodyError) return { payload: '', payload_unreadable: error.code }; throw error; }
}
