import type { Actor } from '../app/auth.js';
import type { Store } from '../storage/database.js';
import { explainFailure, type FailureCause } from '../agent/failures.js';
import { configuredRedactor } from '../core/redaction.js';
import { accountNamesVisible, taskStopCodes } from './stops.js';

/** Who did something to a task. `name` is null unless the reader may see account names. */
export type ActivityActor =
  | { by: 'self' | 'user'; name: string | null }
  | { by: 'manager' | 'platform' }
  | { by: 'role'; role: string };

type Said = { text: string; cut?: boolean };
/** What happened in a task between its role runs, as the task page writes it into its time line. */
export type ActivityEntry = { id: string; at: string } & (
  | { kind: 'created' | 'paused' | 'cancelled' | 'retried' | 'config_adopted' | 'contract_revised' | 'merge_approved'; actor: ActivityActor; reason?: string }
  | { kind: 'decided'; actor: ActivityActor; option: string | null; text?: string; cut?: boolean }
  | { kind: 'instruction'; actor: ActivityActor; reason?: string } & Said
  | { kind: 'steering'; actor: ActivityActor; guidance_id: string; state: 'submitted' | 'delivered' | 'absorbed' | 'unacknowledged'; role: string | null; state_at: string; reply?: string } & Said
  | { kind: 'priority'; actor: ActivityActor; from: string | null; to: string; reason: string | null }
  | { kind: 'timer_set'; actor: ActivityActor; wake_at: string | null; note: string | null }
  | { kind: 'timer_cancelled'; actor: ActivityActor; reason: string | null }
  | { kind: 'waiting'; actor: ActivityActor; events: string[]; hints: Record<string, unknown>; note: string | null; timeout_at: string | null }
  | { kind: 'wait_cancelled'; actor: ActivityActor; reason: string | null }
  | { kind: 'woken'; reason: string; event: string | null; action: string | null; summary: string | null }
  | { kind: 'stopped'; status: string; code: string | null; cause: FailureCause | null; label: string | null; asked?: ManagerStop }
  | { kind: 'finished'; status: string }
  | { kind: 'published'; what: string; url: string | null }
);
/** Why the project Manager stopped a task itself: in its own words, who has to act and when the task can go on. */
type ManagerStop = { reason: string | null; help_from: string | null; resume_condition: string | null };
export interface TaskActivity { entries: ActivityEntry[]; truncated: boolean }

const entryLimit = 200, textLimit = 4000;
const historyTypes = ['intervention', 'supplemental_instruction', 'human_decision_response', 'live_steering', 'steering_delivered', 'steering_absorbed',
  'steering_unacknowledged', 'manager_disposition', 'priority_changed', 'task_wakeup_scheduled', 'task_wakeup_cancelled', 'event_subscribed', 'event_subscription_cancelled', 'event_woken'];
const finishedStatuses = ['succeeded', 'pr_opened', 'completed', 'superseded'];
// The Manager's own reason for these stops is in the `manager_disposition` row before them.
const managerStops = ['manager_needs_help', 'manager_deferred'];
// A wait for an event is not listed: the `event_subscribed` row before it says what the task waits for.
const stoppedStatuses = ['waiting_configuration', 'waiting_environment', 'waiting_permission', 'waiting_coordination', 'waiting_pr_head', 'waiting_publication',
  'retry_wait', 'needs_help', 'needs_replan', 'failed', 'paused', 'cancelled'];
/**
 * What an `intervention` row says. An action in the console leaves two of them: its own (`pause`) and the audit's
 * (`task.pause`); only the actions that have no row of their own are read from the audit's.
 */
const interventions: Record<string, 'created' | 'paused' | 'cancelled' | 'retried' | 'config_adopted' | 'contract_revised' | 'merge_approved' | 'decided'> = {
  'task.create': 'created', pause: 'paused', cancel: 'cancelled', retry: 'retried', 'adopt-config': 'config_adopted', 'roles.apply': 'config_adopted',
  contract_revision: 'contract_revised', 'task.merge.authorized': 'merge_approved', respond_decision: 'decided',
};

/**
 * What people, the project Manager and outside events did to a task, and where it stopped, oldest first and at most the
 * newest 200. Everything is read from `task_history`; `truncated` says that something older was left out. The role runs
 * are not part of it: the page already has them and puts both in one order by time.
 */
export async function taskActivity(store: Store, viewer: Pick<Actor, 'id' | 'role' | 'context'>, task: { id: string; repository_id: string }): Promise<TaskActivity> {
  const sql = store.pg.sql, redactor = configuredRedactor(store, task.repository_id);
  // A status is one stop however many rows its phase or attempt adds while it lasts, so each one is compared with the row before.
  const [rows, sent] = await Promise.all([
    sql`SELECT * FROM (
        SELECT id, type, actor, data, created_at FROM task_history WHERE task_id = ${task.id} AND type = ANY(${historyTypes}::text[])
        UNION ALL
        SELECT id, 'progress', actor, data, created_at FROM (
          SELECT id, actor, data, created_at, status, reason, lag(status) OVER w AS last_status, lag(reason) OVER w AS last_reason
          FROM (SELECT id, actor, data, created_at, task_history_field(data, 'status') AS status, task_history_field(data, 'reason') AS reason
            FROM task_history WHERE task_id = ${task.id} AND type = 'progress') p WINDOW w AS (ORDER BY id)) s
        WHERE status = ANY(${[...stoppedStatuses, ...finishedStatuses]}::text[]) AND (status, reason) IS DISTINCT FROM (last_status, last_reason)
      ) shown ORDER BY id DESC LIMIT ${entryLimit * 5 + 1}`,
    sql`SELECT min(h.id) AS id, min(h.created_at) AS created_at, e.kind, CASE WHEN pg_input_is_valid(e.response, 'jsonb') THEN e.response::jsonb ->> 'html_url' END AS url
      FROM github_effects e JOIN task_history h ON h.task_id = e.task_id AND h.type = 'publication' AND h.source_ref = 'github_effects:' || e.id
        AND task_history_json(h.data) #>> '{data,state}' = 'sent'
      WHERE e.task_id = ${task.id} AND e.state = 'sent' GROUP BY e.id, e.kind, e.response ORDER BY min(h.id) DESC LIMIT ${entryLimit + 1}`,
  ]);
  let truncated = rows.length > entryLimit * 5;
  const names = accountNamesVisible(viewer);
  const actorOf = (value: unknown): ActivityActor => {
    const actor = String(value ?? '');
    if (actor === 'role:manager') return { by: 'manager' };
    if (actor.startsWith('role:')) return { by: 'role', role: actor.slice(5) };
    const id = actor.replace(/^user:/, '');
    if (id === viewer.id) return { by: 'self', name: null };
    const account = store.directory.user(id);
    return actor.startsWith('user:') || account ? { by: 'user', name: names ? account?.username ?? null : null } : { by: 'platform' };
  };
  const line = (value: unknown) => typeof value === 'string' && value.trim() ? redactor.text(value.trim()).slice(0, 500) : null;
  /** The timer keeps its time in milliseconds, a subscription as ISO text. */
  const time = (value: unknown) => { const ms = typeof value === 'number' ? value : Date.parse(String(value ?? '')); return Number.isFinite(ms) ? new Date(ms).toISOString() : null; };
  const said = (value: unknown): Said => {
    const text = redactor.text(String(value ?? '').trim());
    return text.length > textLimit ? { text: text.slice(0, textLimit), cut: true } : { text };
  };
  const entries: Array<ActivityEntry & { order: number }> = [], steering = new Map<string, Extract<ActivityEntry, { kind: 'steering' }>>();
  let previous = '', disposition: ManagerStop | null = null;
  for (const row of [...rows.slice(0, entryLimit * 5)].reverse()) {
    const type = String(row.type), before = previous;
    previous = type;
    let data: Record<string, any>;
    try { data = JSON.parse(String(row.data)); } catch { continue; }
    if (!data || typeof data !== 'object') continue;
    const at = new Date(row.created_at as string | Date).toISOString(), base = { id: 'task_history:' + row.id, at, order: Number(row.id) };
    const reason = line(data.reason);
    switch (type) {
      case 'intervention': {
        const kind = Object.hasOwn(interventions, String(data.action)) ? interventions[String(data.action)]! : null, actor = actorOf(row.actor);
        if (kind === 'decided') entries.push({ ...base, kind, actor, option: line(data.option_title) ?? line(data.option_id), ...(data.instruction ? said(data.instruction) : {}) });
        // A revised goal names no reason of its own, only that a person did it.
        else if (kind) entries.push({ ...base, kind, actor, ...(reason && kind !== 'contract_revised' ? { reason } : {}) });
        break;
      }
      case 'supplemental_instruction':
        // An answered decision is followed by the instruction made from it, which says the same again.
        if (before !== 'human_decision_response') entries.push({ ...base, kind: 'instruction', actor: actorOf(data.actor ?? row.actor), ...said(data.instruction), ...(reason ? { reason } : {}) });
        break;
      case 'live_steering': {
        const entry = { ...base, kind: 'steering' as const, actor: actorOf(data.actor), guidance_id: String(data.guidance_id), state: 'submitted' as const, role: null, state_at: at, ...said(data.instruction) };
        steering.set(entry.guidance_id, entry);
        entries.push(entry);
        break;
      }
      case 'steering_delivered': case 'steering_absorbed': case 'steering_unacknowledged': {
        const entry = steering.get(String(data.guidance_id)), state = type.slice('steering_'.length) as 'delivered' | 'absorbed' | 'unacknowledged';
        // The role's answer is the last word; a later delivery of the same message changes nothing about it.
        if (!entry || entry.state === 'absorbed') break;
        Object.assign(entry, { state, role: line(data.role), state_at: at, ...(state === 'absorbed' && line(data.summary) ? { reply: line(data.summary) } : {}) });
        break;
      }
      case 'manager_disposition':
        disposition = { reason, help_from: line(data.help_from), resume_condition: line(data.resume_condition) };
        break;
      case 'priority_changed':
        entries.push({ ...base, kind: 'priority', actor: actorOf(row.actor), from: line(data.previous), to: String(data.priority), reason });
        break;
      case 'task_wakeup_scheduled':
        entries.push({ ...base, kind: 'timer_set', actor: actorOf(row.actor), wake_at: time(data.wake_at), note: line(data.note) });
        break;
      case 'task_wakeup_cancelled':
        entries.push({ ...base, kind: 'timer_cancelled', actor: actorOf(row.actor), reason });
        break;
      case 'event_subscribed':
        entries.push({ ...base, kind: 'waiting', actor: actorOf(row.actor), events: Array.isArray(data.events) ? data.events.map(String) : [],
          hints: data.hints && typeof data.hints === 'object' ? redactor.clean(data.hints) as Record<string, unknown> : {}, note: line(data.note), timeout_at: time(data.timeout_at) });
        break;
      case 'event_subscription_cancelled':
        entries.push({ ...base, kind: 'wait_cancelled', actor: actorOf(row.actor), reason });
        break;
      case 'event_woken':
        // The cancellation before it already says why the task goes on.
        if (data.wake_reason !== 'operator_cancelled') entries.push({ ...base, kind: 'woken', reason: String(data.wake_reason ?? ''), event: line(data.event), action: line(data.action), summary: line(data.summary) });
        break;
      case 'progress': {
        const status = String(data.status), code = typeof data.reason === 'string' && data.reason ? data.reason : null;
        if (finishedStatuses.includes(status)) { entries.push({ ...base, kind: 'finished', status }); break; }
        // A person's or the Manager's pause or cancellation has a row of its own.
        if (code && Object.hasOwn(taskStopCodes, code)) break;
        const cause = explainFailure(code, status);
        entries.push({ ...base, kind: 'stopped', status, code, cause: (cause?.cause ?? null) as FailureCause | null, label: cause?.label ?? null,
          ...(code && managerStops.includes(code) && disposition ? { asked: disposition } : {}) });
        break;
      }
    }
  }
  for (const row of sent) {
    entries.push({ id: 'task_history:' + row.id, at: new Date(row.created_at as string | Date).toISOString(), order: Number(row.id), kind: 'published', what: String(row.kind), url: line(row.url) });
  }
  entries.sort((a, b) => a.order - b.order);
  if (entries.length > entryLimit) { truncated = true; entries.splice(0, entries.length - entryLimit); }
  return { entries: entries.map(({ order: _order, ...entry }) => entry as ActivityEntry), truncated };
}
