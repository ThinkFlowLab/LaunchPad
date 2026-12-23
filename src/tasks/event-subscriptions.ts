import type { Store, Row } from '../storage/database.js';
import { randomId, type Json } from '../core/security.js';
import { clip, stop } from '../agent/common.js';
import { traceEvent } from './trace.js';
import { insertTaskLog, storedInput, taskInput } from '../storage/payloads.js';
import { matchesBranchPattern } from '../public-board/extension-triggers.js';
import { resolveWorkflowJobMetadata, type ResolvedWorkflowJobMetadata } from '../triggers/storage.js';
import type { NormalizedWebhookContext } from '../events/webhook-intake.js';
import { expr, updateTask } from './repo/tasks.js';
import { oldRow } from './repo/shape.js';
import { repositoryActor } from './repo/reads.js';
import { oldShape } from '../db/old-sql.js';
import type { Queryable } from '../db/database.js';

export type EventSubscriptionState = 'active' | 'matched' | 'timed_out' | 'cancelled';
export type EventWakeReason = 'webhook_matched' | 'manager_assigned' | 'timeout' | 'operator_cancelled' | 'scheduled' | 'task_resumed';

export interface EventSubscriptionHints {
  run_id?: number;
  workflow?: string;
  job_name?: string;
  trigger_event?: string;
  created_after?: number;
  head_sha?: string;
  branch?: string;
  object_number?: number;
  action?: string;
  conclusion?: string;
  // A timer carries no event filter: `scheduled` marks it, and the two previous_* fields let a cancel put the task
  // back exactly where the person found it (#39).
  scheduled?: boolean;
  previous_status?: string;
  previous_error_code?: string | null;
  [key: string]: unknown;
}

export interface EventSubscriptionView {
  id: string;
  repository_id: string;
  task_id: string;
  thread_key: string | null;
  object_type: string | null;
  object_number: number | null;
  events: string[];
  hints: EventSubscriptionHints;
  note: string;
  state: EventSubscriptionState;
  timeout_at: number;
  wake_reason: string | null;
  matched_delivery_id: string | null;
  matched_event: string | null;
  matched_summary: string | null;
  fallback_eval_count: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

let wakeCallback: (() => void) | null = null;
export const onSubscriptionWake = (callback: (() => void) | null) => {
  wakeCallback = callback;
};
const notifyWake = () => {
  if (wakeCallback) queueMicrotask(() => wakeCallback?.());
};

// The PostgreSQL trigger event_subscriptions_task_ended (db/migrations/control/0016) names the same statuses.
export const terminalStatuses = ['succeeded', 'pr_opened', 'completed', 'cancelled', 'superseded', 'failed'];
/** Active task statuses whose subscriptions can be matched and continued via Object Manager fallback. */
export const subscriptionActiveTaskStatuses = [
  'queued',
  'retry_wait',
  'waiting_coordination',
  'waiting_event',
  'waiting_configuration',
  'waiting_environment',
  'waiting_permission',
  'waiting_publication',
  'running',
  'preparing',
  'implementing',
  'validating',
  'publishing',
  'result_ready',
] as const;

export interface SubscriptionFallbackSignal {
  event: string;
  action: string | null;
  object_numbers: number[];
  run_id?: number | null;
  workflow_candidates?: string[];
  job_name?: string | null;
  trigger_event?: string | null;
  created_at_ms?: number | null;
  head_sha?: string | null;
  branch?: string | null;
  conclusion?: string | null;
  merged?: boolean | null;
}

export interface SubscriptionFallbackConfig {
  debounceMs: number;
  cooldownMs: number;
  maxBatchSize: number;
  maxEvalsPerSubscription: number;
  now?: () => number;
}

export const DEFAULT_SUBSCRIPTION_FALLBACK: Readonly<Omit<SubscriptionFallbackConfig, 'now'>> = Object.freeze({
  debounceMs: 20_000,
  cooldownMs: 30_000,
  maxBatchSize: 50,
  maxEvalsPerSubscription: 10,
});

let globalFallbackConfig: SubscriptionFallbackConfig = { ...DEFAULT_SUBSCRIPTION_FALLBACK };

export function subscriptionFallbackConfig(): Readonly<SubscriptionFallbackConfig> {
  return globalFallbackConfig;
}

export function configureSubscriptionFallback(patch: Partial<SubscriptionFallbackConfig>): void {
  globalFallbackConfig = { ...globalFallbackConfig, ...patch };
}

export function resetSubscriptionFallbackConfig(): void {
  globalFallbackConfig = { ...DEFAULT_SUBSCRIPTION_FALLBACK };
}

export interface SubscriptionFallbackBatchItem {
  dedup_key: string;
  delivery_id: string;
  received_at: string;
  webhook_event: string;
  action: string | null;
  route: string;
  summary: string;
  run_id?: number;
  workflow_candidates?: string[];
  job_name?: string;
  trigger_event?: string;
  created_at_ms?: number;
  head_sha?: string;
  branch?: string;
  object_numbers?: number[];
  conclusion?: string;
  merged?: boolean;
  excerpt: Record<string, unknown>;
}

export interface SubscriptionFallbackBatchFacts {
  coalesced: true;
  batch: SubscriptionFallbackBatchItem[];
  batch_size: number;
  total_received: number;
  deduped_count: number;
  overflow_count: number;
  first_received_at: string;
  last_received_at: string;
  webhook_event: string;
  action: string | null;
  route: string;
  run_id?: number;
  workflow_candidates?: string[];
  job_name?: string;
  trigger_event?: string;
  created_at_ms?: number;
  head_sha?: string;
  branch?: string;
  object_numbers?: number[];
  conclusion?: string;
  merged?: boolean;
  [key: string]: unknown;
}

const defaultTimeoutSeconds = 1800;
const minTimeoutSeconds = 5;
const maxTimeoutSeconds = 7 * 86400;
const minTimerSeconds = 300;
const maxConsecutiveTimers = 3;
const maxActivePerTask = 10;
const completionDefaultEvents = new Set(['workflow_run', 'workflow_job', 'check_suite', 'check_run']);
const exactObjectEvents = new Set(['pull_request', 'issues']);
const conclusionEvents = new Set(['workflow_run', 'workflow_job', 'check_suite', 'check_run', 'deployment_status', 'status']);

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'function',
  function: {
    name,
    description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
  },
});

const hintProperties: Record<string, unknown> = {
  run_id: { type: 'integer', minimum: 1, description: 'Optional Actions workflow_run or check_run id (for example run_id from dispatch_workflow or workflow_run_id from github_write dispatch).' },
  workflow: { type: 'string', maxLength: 240, description: 'Optional workflow file name (e.g. bench.yml), path, name, or id.' },
  job_name: { type: 'string', maxLength: 240, description: 'Optional workflow_job name when subscribing to workflow_job completions.' },
  trigger_event: { type: 'string', maxLength: 80, description: 'Optional GitHub triggering event of workflow_run (e.g. "workflow_dispatch", "schedule", "push").' },
  created_after: { anyOf: [{ type: 'string', maxLength: 64 }, { type: 'integer', minimum: 1 }], description: 'Optional ISO-8601 timestamp or epoch ms (such as dispatched_at from dispatch_workflow) so only runs created on or after this timestamp match.' },
  head_sha: { type: 'string', maxLength: 64, description: 'Optional commit SHA or prefix.' },
  branch: { type: 'string', maxLength: 240, description: 'Optional branch name (without refs/heads/).' },
  object_number: { type: 'integer', minimum: 1, description: 'Optional Issue or PR number.' },
  action: { type: 'string', maxLength: 80, description: 'Optional webhook action (defaults to "completed" for workflow_run/workflow_job/check_suite/check_run when omitted).' },
  conclusion: { type: 'string', maxLength: 80, description: 'Optional expected conclusion (e.g. success, failure).' },
};

export const eventSubscriptionTools = [
  fn(
    'subscribe_event',
    `Wait without polling. A matching webhook or timeout resumes this task. The Manager may route near matches. Use events:[] with only note and timeout_seconds for a one-shot timer (minimum ${minTimerSeconds}s, at most ${maxConsecutiveTimers} consecutive timer wakes). Active waits block final delivery until resolved or cancelled.`,
    {
      events: {
        type: 'array',
        minItems: 0,
        maxItems: 10,
        items: { type: 'string', maxLength: 80 },
        description: 'Coarse GitHub webhook event types to watch, such as ["workflow_run"], ["check_suite", "check_run"], ["pull_request"], ["issue_comment"], ["issues"], ["push"], ["deployment_status"], or ["status"].',
      },
      ...hintProperties,
      hints: {
        type: 'object',
        description: 'Optional loose matching hints object (same optional keys as top-level: run_id, workflow, head_sha, branch, object_number, action, conclusion, or extra context keys).',
      },
      note: {
        type: 'string',
        maxLength: 2000,
        description: 'Natural-language note describing what external event you are waiting for and what to check when woken.',
      },
      timeout_seconds: {
        type: 'integer',
        minimum: minTimeoutSeconds,
        maximum: maxTimeoutSeconds,
        description: `Maximum wait time in seconds before automatic timeout wakeup (${minTimeoutSeconds}..${maxTimeoutSeconds}, default ${defaultTimeoutSeconds}).`,
      },
      release_slot: {
        type: 'boolean',
        description: 'Defaults to true: checkpoints workspace state and releases this task execution slot immediately until woken. Set false only to register multiple subscriptions before releasing.',
      },
    },
    ['events'],
  ),
  fn(
    'list_event_subscriptions',
    'List event subscriptions registered by this task (active and recent resolved) together with any received wakeup events.',
    {
      state: { type: 'string', enum: ['active', 'all'], description: 'Filter by active only or all subscriptions of this task (default all).' },
    },
  ),
  fn(
    'cancel_event_subscription',
    'Cancel an active event subscription belonging to this task.',
    {
      subscription_id: { type: 'string', maxLength: 120, description: 'Subscription id from subscribe_event or list_event_subscriptions.' },
      reason: { type: 'string', maxLength: 500, description: 'Optional reason for cancelling.' },
    },
    ['subscription_id'],
  ),
];

export const eventSubscriptionToolNames = eventSubscriptionTools.map(t => t.function.name);

export const managerEventSubscriptionTool = fn(
  'list_event_subscriptions',
  'Query event_subscriptions in this repository (active waiting task subscriptions by default, or recent resolved ones) to inspect what external GitHub events tasks are waiting for before deciding continue_task, create_task, or ignore_event.',
  {
    state: { type: 'string', enum: ['active', 'all'], description: 'Defaults to active.' },
    task_id: { type: 'string', maxLength: 120, description: 'Optional task_id filter.' },
  },
);

export const eventSubscriptionInstructions =
  ' When waiting for an external GitHub event (such as an Actions workflow_run or check_suite to finish after workflow_dispatch or rerun, or a PR/comment update), never sleep or poll in a loop: call subscribe_event with the coarse event type(s), any known hints (run_id, workflow, head_sha, branch, object_number, note) and timeout_seconds to release the execution slot cleanly. If woken with wake_reason="timeout", use github_read and read_job_log to verify actual state on GitHub before deciding whether to subscribe again, retry, or finish.';

// Subscriptions live in PostgreSQL (design/postgresql W5). A task that ends cancels the ones it still waits on through
// the trigger event_subscriptions_task_ended, whichever writer ended it. Resolving a subscription and waking its task
// is one transaction that locks the task first, then resolves the subscription only while it is still active, so two
// flows (a webhook and the timeout sweep) never both wake the task for one subscription.

/** Subscriptions in their view shape; PostgreSQL rows are read in the old SQLite shape first (ISO times). */
const views = (rows: readonly Record<string, unknown>[]) => (oldShape(rows) as Row[]).map(parseRow);

function normalizeEventName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === '*') return '*';
  const base = trimmed.split('.')[0]!;
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(base)) return null;
  return base === 'issue' ? 'issues' : base === 'pr' ? 'pull_request' : base;
}

function normalizeWebhookEvent(raw: string): string {
  return normalizeEventName(raw) ?? raw.trim().toLowerCase();
}

function parseRow(row: Row): EventSubscriptionView {
  let events: string[] = [];
  let hints: EventSubscriptionHints = {};
  try { events = JSON.parse(String(row.events || '[]')); } catch { events = []; }
  try { hints = JSON.parse(String(row.hints || '{}')); } catch { hints = {}; }
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    task_id: String(row.task_id),
    thread_key: row.thread_key ? String(row.thread_key) : null,
    object_type: row.object_type ? String(row.object_type) : null,
    object_number: row.object_number != null ? Number(row.object_number) : null,
    events,
    hints,
    note: String(row.note ?? ''),
    state: String(row.state) as EventSubscriptionState,
    timeout_at: Number(row.timeout_at),
    wake_reason: row.wake_reason ? String(row.wake_reason) : null,
    matched_delivery_id: row.matched_delivery_id ? String(row.matched_delivery_id) : null,
    matched_event: row.matched_event ? String(row.matched_event) : null,
    matched_summary: row.matched_summary ? String(row.matched_summary) : null,
    fallback_eval_count: Number(row.fallback_eval_count ?? 0),
    created_by: String(row.created_by ?? 'agent'),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    resolved_at: row.resolved_at ? String(row.resolved_at) : null,
  };
}

function inferTaskObject(task: Row): { object_type: string | null; object_number: number | null; thread_key: string | null } {
  let parsedInput: any = {};
  // Only the target is read: it stays readable in the row, as a value or as a blob reference's summary (#1403).
  try { parsedInput = JSON.parse(String(task.input || '{}')); } catch { parsedInput = {}; }
  const targetType = parsedInput?.target?.type === 'pr' || String(task.kind || '').endsWith('.pr')
    ? 'pr'
    : parsedInput?.target?.type === 'issue' || String(task.kind || '').endsWith('.issue')
      ? 'issue'
      : null;
  const number = Number.isSafeInteger(parsedInput?.target?.number)
    ? Number(parsedInput.target.number)
    : Number.isSafeInteger(task.object_number)
      ? Number(task.object_number)
      : null;
  const thread_key = targetType && number ? `${task.repository_id}:${targetType}:${number}` : null;
  return { object_type: targetType, object_number: number, thread_key };
}

function sanitizeHints(rawArgs: Record<string, unknown>): { hints: EventSubscriptionHints; implicitAction?: string } | { error: string; detail: string } {
  const merged: Record<string, unknown> = {};
  if (rawArgs.hints !== undefined) {
    if (!rawArgs.hints || typeof rawArgs.hints !== 'object' || Array.isArray(rawArgs.hints)) {
      return { error: 'invalid_arguments', detail: 'hints must be a JSON object when provided.' };
    }
    for (const [k, v] of Object.entries(rawArgs.hints as Record<string, unknown>)) {
      if (v !== undefined && v !== null && v !== '') merged[k] = v;
    }
  }
  for (const key of ['run_id', 'workflow', 'job_name', 'trigger_event', 'created_after', 'head_sha', 'branch', 'object_number', 'action', 'conclusion']) {
    if (rawArgs[key] !== undefined && rawArgs[key] !== null && rawArgs[key] !== '') merged[key] = rawArgs[key];
  }

  const out: EventSubscriptionHints = {};
  if (merged.run_id !== undefined) {
    const n = Number(merged.run_id);
    if (!Number.isSafeInteger(n) || n < 1) return { error: 'invalid_arguments', detail: 'run_id must be a positive integer.' };
    out.run_id = n;
  }
  if (merged.object_number !== undefined) {
    const n = Number(merged.object_number);
    if (!Number.isSafeInteger(n) || n < 1) return { error: 'invalid_arguments', detail: 'object_number must be a positive integer.' };
    out.object_number = n;
  }
  if (merged.workflow !== undefined) {
    const s = String(merged.workflow).trim();
    if (s.length > 240) return { error: 'invalid_arguments', detail: 'workflow hint exceeds 240 characters.' };
    if (s) out.workflow = s;
  }
  if (merged.job_name !== undefined) {
    const s = String(merged.job_name).trim();
    if (s.length > 240) return { error: 'invalid_arguments', detail: 'job_name hint exceeds 240 characters.' };
    if (s) out.job_name = s;
  }
  if (merged.trigger_event !== undefined) {
    const s = String(merged.trigger_event).trim().toLowerCase();
    if (s.length > 80) return { error: 'invalid_arguments', detail: 'trigger_event hint exceeds 80 characters.' };
    if (s) out.trigger_event = s;
  }
  if (merged.created_after !== undefined) {
    const raw = merged.created_after;
    const ms = typeof raw === 'number'
      ? (Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : NaN)
      : typeof raw === 'string' && /^\d{10,16}$/.test(raw.trim())
        ? Number(raw.trim())
        : Date.parse(String(raw));
    if (!Number.isSafeInteger(ms) || ms <= 0) {
      return { error: 'invalid_arguments', detail: 'created_after must be a valid ISO-8601 timestamp or positive epoch milliseconds.' };
    }
    out.created_after = ms;
  }
  if (merged.head_sha !== undefined) {
    const s = String(merged.head_sha).trim().toLowerCase();
    if (!/^[a-f0-9]{4,40}$/.test(s)) return { error: 'invalid_arguments', detail: 'head_sha hint must be a 4-to-40 character hex commit SHA/prefix.' };
    out.head_sha = s;
  }
  if (merged.branch !== undefined) {
    const s = String(merged.branch).trim().replace(/^refs\/heads\//, '');
    if (s.length > 240) return { error: 'invalid_arguments', detail: 'branch hint exceeds 240 characters.' };
    if (s) out.branch = s;
  }
  if (merged.action !== undefined) {
    const s = String(merged.action).trim().toLowerCase();
    if (s.length > 80) return { error: 'invalid_arguments', detail: 'action hint exceeds 80 characters.' };
    if (s) out.action = s;
  }
  if (merged.conclusion !== undefined) {
    const s = String(merged.conclusion).trim().toLowerCase();
    if (s.length > 80) return { error: 'invalid_arguments', detail: 'conclusion hint exceeds 80 characters.' };
    if (s) out.conclusion = s;
  }
  for (const [key, value] of Object.entries(merged)) {
    if (Object.hasOwn(out, key) || ['run_id', 'workflow', 'job_name', 'trigger_event', 'created_after', 'head_sha', 'branch', 'object_number', 'action', 'conclusion'].includes(key)) continue;
    if (['string', 'number', 'boolean'].includes(typeof value)) {
      out[key.slice(0, 64)] = typeof value === 'string' ? value.slice(0, 240) : value;
    }
  }
  if (Buffer.byteLength(JSON.stringify(out)) > 8192) {
    return { error: 'invalid_arguments', detail: 'hints exceed 8 KiB.' };
  }
  return { hints: out };
}

export async function hasActiveEventSubscriptions(store: Store, taskId: string): Promise<boolean> {
  return (await store.pg.sql`SELECT 1 FROM event_subscriptions WHERE task_id=${taskId} AND state='active' LIMIT 1`).length > 0;
}

export async function nextEventSubscriptionTimeout(store: Store, taskId: string): Promise<number | null> {
  const [row] = await store.pg.sql`SELECT min(timeout_at) AS next_timeout FROM event_subscriptions WHERE task_id=${taskId} AND state='active'`;
  return row?.next_timeout != null ? Number(row.next_timeout) : null;
}

export async function taskEventSubscriptionsDetail(store: Store, taskId: string): Promise<EventSubscriptionView[]> {
  return views(await store.pg.sql`SELECT * FROM event_subscriptions WHERE task_id=${taskId}
    ORDER BY CASE WHEN state='active' THEN 0 ELSE 1 END, created_at DESC, seq DESC LIMIT 30`);
}

export async function taskEventSubscriptionContext(store: Store, taskId: string): Promise<Record<string, unknown> | undefined> {
  const subs = await taskEventSubscriptionsDetail(store, taskId);
  const [taskRow] = await store.pg.sql`SELECT input FROM tasks WHERE id=${taskId}`;
  let wakeups: any[] = [];
  try {
    const parsed = taskInput(store, taskRow?.input);
    if (Array.isArray(parsed.event_wakeups)) wakeups = parsed.event_wakeups;
  } catch {
    wakeups = [];
  }
  if (!subs.length && !wakeups.length) return undefined;
  const latest = wakeups.at(-1);
  const timedOut = latest?.wake_reason === 'timeout';
  const scheduled = latest?.wake_reason === 'scheduled';
  return {
    instruction: scheduled && latest.hints?.agent_timer === true
      ? 'Your one-shot timer fired. Read the wakeup note and verify current state before continuing.'
      : scheduled
      ? 'A scheduled wakeup arranged by a person woke this task at the arranged time. Inspect the current state of the work (CI, pull request, discussion) before deciding how to continue; do not assume anything changed while it waited.'
      : timedOut
      ? 'One or more event subscriptions timed out before a matching webhook arrived. Do not assume the external workflow or action succeeded or failed: use github_read and read_job_log to inspect the actual current state on GitHub, then decide whether to subscribe again, retry, or finish and report.'
      : wakeups.length
        ? 'Subscribed repository event(s) woke this task (see wakeups). Inspect actual outcome, logs or artifacts as needed and continue the task.'
        : 'Current event subscriptions registered on this task.',
    active: subs.filter(s => s.state === 'active'),
    recent: subs.filter(s => s.state !== 'active').slice(0, 10),
    wakeups: wakeups.slice(-10),
  };
}

export async function executeTaskSubscriptionTool(
  store: Store,
  task: Row,
  name: string,
  rawArgs: unknown,
  options: { actor?: string; log?: (entry: any) => void } = {},
): Promise<any> {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : null;
  if (!args) return { error: 'invalid_arguments' };
  const actor = options.actor ?? (task.active_role ? 'role:' + String(task.active_role) : 'agent');

  if (name === 'list_event_subscriptions') {
    if (Object.keys(args).some(k => k !== 'state') || (args.state !== undefined && !['active', 'all'].includes(String(args.state)))) {
      return { error: 'invalid_arguments' };
    }
    const all = await taskEventSubscriptionsDetail(store, String(task.id));
    const filtered = args.state === 'active' ? all.filter(s => s.state === 'active') : all;
    const ctx = await taskEventSubscriptionContext(store, String(task.id));
    return {
      subscriptions: filtered,
      wakeups: (ctx?.wakeups as any[] | undefined) ?? [],
    };
  }

  if (name === 'cancel_event_subscription') {
    if (
      Object.keys(args).some(k => !['subscription_id', 'reason'].includes(k)) ||
      typeof args.subscription_id !== 'string' ||
      !args.subscription_id.trim() ||
      (args.reason !== undefined && typeof args.reason !== 'string')
    ) {
      return { error: 'invalid_arguments' };
    }
    return cancelTaskEventSubscription(store, String(task.id), args.subscription_id.trim(), actor, typeof args.reason === 'string' ? args.reason.trim() : undefined);
  }

  if (name !== 'subscribe_event') return { error: 'tool_not_allowed' };

  const allowedKeys = new Set(['events', 'hints', 'note', 'timeout_seconds', 'release_slot', 'run_id', 'workflow', 'job_name', 'trigger_event', 'created_after', 'head_sha', 'branch', 'object_number', 'action', 'conclusion']);
  if (Object.keys(args).some(k => !allowedKeys.has(k))) {
    return { error: 'invalid_arguments', detail: 'Unsupported field in subscribe_event.' };
  }
  if (!Array.isArray(args.events) || args.events.length > 10) {
    return { error: 'invalid_arguments', detail: 'events must be an array of up to 10 GitHub webhook event names.' };
  }
  const events: string[] = [];
  for (const rawEvent of args.events) {
    const normalized = normalizeEventName(rawEvent);
    if (!normalized) return { error: 'invalid_arguments', detail: `Invalid webhook event name: ${JSON.stringify(rawEvent)}` };
    const dotAction = typeof rawEvent === 'string' && rawEvent.includes('.') ? rawEvent.split('.').slice(1).join('.').trim().toLowerCase() : '';
    if (dotAction && args.action === undefined && !(args.hints && typeof args.hints === 'object' && 'action' in (args.hints as any))) {
      args.action = dotAction;
    }
    if (!events.includes(normalized)) events.push(normalized);
  }

  const parsedHints = sanitizeHints(args);
  if ('error' in parsedHints) return parsedHints;
  const hints = parsedHints.hints;

  const note = args.note === undefined ? '' : typeof args.note === 'string' ? args.note.trim() : null;
  if (note === null || note.length > 2000) {
    return { error: 'invalid_arguments', detail: 'note must be a string of up to 2000 characters.' };
  }

  const timeoutSeconds = args.timeout_seconds === undefined ? defaultTimeoutSeconds : Number(args.timeout_seconds);
  if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < minTimeoutSeconds || timeoutSeconds > maxTimeoutSeconds) {
    return { error: 'invalid_arguments', detail: `timeout_seconds must be an integer between ${minTimeoutSeconds} and ${maxTimeoutSeconds}.` };
  }
  if (args.release_slot !== undefined && typeof args.release_slot !== 'boolean') {
    return { error: 'invalid_arguments', detail: 'release_slot must be a boolean.' };
  }
  const releaseSlot = args.release_slot !== false;

  const timer = events.length === 0;
  if (timer) {
    if (!note || !releaseSlot || !Number.isSafeInteger(args.timeout_seconds) || timeoutSeconds < minTimerSeconds ||
        Object.keys(args).some(key => !['events', 'note', 'timeout_seconds', 'release_slot'].includes(key))) {
      return { error: 'invalid_arguments', detail: `A timer needs a note, timeout_seconds >= ${minTimerSeconds}, no filters and immediate slot release.` };
    }
    Object.assign(hints, { scheduled: true, agent_timer: true, previous_status: 'paused' });
  }

  const nowMs = (globalFallbackConfig.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const timeoutAt = nowMs + timeoutSeconds * 1000;
  const meta = inferTaskObject(task);
  const eventsJson = JSON.stringify(events);
  const hintsJson = JSON.stringify(hints);

  // The task's row is locked first: two subscribe calls of one task count each other against the limit.
  const created: { error: string; detail: string } | { row: EventSubscriptionView; replayed: boolean; trace: Record<string, unknown> | null } = await store.pg.transaction(async sql => {
    const [owner] = await sql`SELECT id, status, input, claim_token FROM tasks WHERE id=${String(task.id)} FOR UPDATE`;
    if (!owner) return { error: 'task_not_found', detail: 'The task no longer exists.' };
    if (timer) {
      if (owner.status !== 'running' || (task.claim_token && task.claim_token !== owner.claim_token)) {
        return { error: 'task_not_running', detail: 'Only the current running task may set a timer.' };
      }
      if ((await scheduledWakeups(store, String(task.id), sql)).length) {
        return { error: 'timer_exists', detail: 'A timer is already active.' };
      }
      const history = taskInput(store, owner.input).event_wakeups;
      if (Array.isArray(history) && history.length >= maxConsecutiveTimers &&
          history.slice(-maxConsecutiveTimers).every(w => w?.wake_reason === 'scheduled' && w.hints?.agent_timer === true)) {
        return { error: 'timer_limit', detail: 'Consecutive timer limit reached. Wait for a real event or report your progress.' };
      }
    }
    const [duplicate] = views(await sql`SELECT * FROM event_subscriptions WHERE task_id=${String(task.id)} AND state='active'
      AND events=${eventsJson} AND hints=${hintsJson} AND note=${note} ORDER BY seq LIMIT 1`);
    if (duplicate) {
      await sql`UPDATE event_subscriptions SET timeout_at=${timeoutAt}, updated_at=${new Date(nowMs)} WHERE id=${duplicate.id}`;
      store.audit(actor, 'task.event_subscribed', duplicate.id, String(task.repository_id));
      const trace = releaseSlot
        ? {
            subscription_id: duplicate.id,
            events,
            hints,
            note: note || null,
            timeout_at: new Date(timeoutAt).toISOString(),
            release_slot: releaseSlot,
            replayed: true,
          }
        : null;
      return { row: { ...duplicate, timeout_at: timeoutAt, updated_at: nowIso }, replayed: true, trace };
    }
    const [count] = await sql`SELECT count(*)::int AS n FROM event_subscriptions WHERE task_id=${String(task.id)} AND state='active'`;
    if (Number(count?.n ?? 0) >= maxActivePerTask) {
      return { error: 'event_subscription_limit', detail: `A task may hold at most ${maxActivePerTask} active subscriptions at once. Cancel an existing subscription first.` };
    }
    const id = randomId();
    const [saved] = views(await sql`INSERT INTO event_subscriptions (
        id, repository_id, task_id, thread_key, object_type, object_number, events, hints, note, state, timeout_at, created_by, created_at, updated_at
      ) VALUES (${id}, ${String(task.repository_id)}, ${String(task.id)}, ${meta.thread_key}, ${meta.object_type}, ${meta.object_number},
        ${eventsJson}, ${hintsJson}, ${note}, 'active', ${timeoutAt}, ${actor}, ${new Date(nowMs)}, ${new Date(nowMs)})
      RETURNING *`);
    const trace = {
      subscription_id: id,
      events,
      hints,
      note: note || null,
      timeout_at: new Date(timeoutAt).toISOString(),
      release_slot: releaseSlot,
    };
    store.audit(actor, 'task.event_subscribed', id, String(task.repository_id));
    return { row: saved!, replayed: false, trace };
  });

  if ('error' in created) return created;
  if (created.trace) await traceEvent(store, String(task.id), 'event_subscribed', created.trace, task.trace_run_id ?? null, actor);

  const summary = formatSubscriptionWaitSummary(created.row);
  if (options.log) {
    options.log({
      type: 'event_subscribed',
      subscription_id: created.row.id,
      events,
      hints,
      note: note || null,
      timeout_at: new Date(timeoutAt).toISOString(),
      release_slot: releaseSlot,
      detail: summary,
    });
  } else {
    await insertTaskLog(
      store,
      task,
      JSON.stringify({
        type: 'event_subscribed',
        subscription_id: created.row.id,
        events,
        hints,
        note: note || null,
        timeout_at: new Date(timeoutAt).toISOString(),
        release_slot: releaseSlot,
        detail: summary,
      }),
    );
  }

  if (releaseSlot) {
    return stop('event_subscription_pending', 'waiting_event', summary);
  }

  return {
    subscribed: true,
    replayed: created.replayed,
    released_slot: false,
    subscription: created.row,
  };
}

function formatSubscriptionWaitSummary(sub: EventSubscriptionView): string {
  const timeoutIso = new Date(sub.timeout_at).toISOString().replace('.000Z', 'Z');
  if (sub.events.length === 0 && sub.hints.scheduled === true) {
    return `定时唤醒时间 ${timeoutIso}${sub.note ? `：${sub.note.slice(0, 160)}` : ''}。`;
  }
  const hintParts: string[] = [];
  if (sub.hints.run_id) hintParts.push(`run_id=${sub.hints.run_id}`);
  if (sub.hints.workflow) hintParts.push(`workflow=${sub.hints.workflow}`);
  if (sub.hints.job_name) hintParts.push(`job=${sub.hints.job_name}`);
  if (sub.hints.trigger_event) hintParts.push(`trigger_event=${sub.hints.trigger_event}`);
  if (sub.hints.created_after) hintParts.push(`created_after=${new Date(sub.hints.created_after).toISOString().replace('.000Z', 'Z')}`);
  if (sub.hints.head_sha) hintParts.push(`head_sha=${String(sub.hints.head_sha).slice(0, 12)}`);
  if (sub.hints.branch) hintParts.push(`branch=${sub.hints.branch}`);
  if (sub.hints.object_number) hintParts.push(`#${sub.hints.object_number}`);
  if (sub.hints.action) hintParts.push(`action=${sub.hints.action}`);
  if (sub.hints.conclusion) hintParts.push(`conclusion=${sub.hints.conclusion}`);
  return `等待事件 ${sub.events.join(' / ')}${hintParts.length ? `（${hintParts.join('，')}）` : ''}${sub.note ? `：${sub.note.slice(0, 160)}` : ''}；超时唤醒时间 ${timeoutIso}。`;
}

export async function cancelTaskEventSubscription(
  store: Store,
  taskId: string,
  subscriptionId: string,
  actor: string,
  reason?: string,
): Promise<{ ok?: boolean; cancelled?: boolean; error?: string; subscription?: EventSubscriptionView; task_woken?: boolean }> {
  const now = new Date(), nowIso = now.toISOString();
  // Cancelling, its timeline row and the wake of a task an operator released commit together.
  const out = await store.pg.transaction(async sql => {
    await sql`SELECT 1 FROM tasks WHERE id=${taskId} FOR UPDATE`;
    const [existing] = views(await sql`SELECT * FROM event_subscriptions WHERE id=${subscriptionId} AND task_id=${taskId} FOR UPDATE`);
    if (!existing) return { error: 'subscription_not_found' };
    if (existing.state !== 'active') return { ok: true, cancelled: false, subscription: existing };
    const [updated] = views(await sql`UPDATE event_subscriptions SET state='cancelled', wake_reason=${actor.startsWith('user:') ? 'operator_cancelled' : 'agent_cancelled'},
      updated_at=${now}, resolved_at=${now} WHERE id=${subscriptionId} AND state='active' RETURNING *`);
    await traceEvent(
      store,
      taskId,
      'event_subscription_cancelled',
      { subscription_id: subscriptionId, reason: reason ?? null, actor },
      null,
      actor,
    );
    let wokeTask = false;
    if (actor.startsWith('user:') && !await hasActiveEventSubscriptions(store, taskId)) {
      wokeTask = await wakeTaskFromSubscription(store, taskId, {
        subscription_id: subscriptionId,
        wake_reason: 'operator_cancelled',
        woken_at: nowIso,
        delivery_id: null,
        event: null,
        action: null,
        summary: reason ? `人工取消事件订阅：${reason}` : '人工取消了最后一条等待中的事件订阅，任务恢复排队。',
        note: updated!.note || null,
        hints: updated!.hints,
        payload_excerpt: null,
      }, true);
    }
    return { ok: true, cancelled: true, subscription: updated!, task_woken: wokeTask };
  });
  if (out.task_woken) notifyWake();
  return out;
}

export interface ExtractedWebhookFacts {
  event: string;
  action: string | null;
  route: string;
  run_id: number | null;
  workflow_candidates: string[];
  job_name: string | null;
  trigger_event: string | null;
  created_at_ms: number | null;
  head_sha: string | null;
  branch: string | null;
  object_numbers: number[];
  conclusion: string | null;
  merged: boolean | null;
  summary: string;
  excerpt: Record<string, unknown>;
}

function basenameOf(path: unknown): string | null {
  if (typeof path !== 'string' || !path.trim()) return null;
  const parts = path.trim().split('/');
  return parts.at(-1) || null;
}

export function extractWebhookSubscriptionFactsFromContext(ctx: NormalizedWebhookContext): ExtractedWebhookFacts {
  const p = ctx.payload as any;
  const normalizedEvent = ctx.normalizedEvent;
  const action = ctx.action;
  const route = ctx.route;
  const run_id = normalizedEvent === 'check_suite' ? null : ctx.run_id;
  const workflow_candidates = [...ctx.workflow_candidates];
  const head_sha = ctx.head_sha;
  const branch = ctx.branch ? ctx.branch.toLowerCase() : null;
  const object_numbers = [...ctx.object_numbers];
  const conclusion = ctx.conclusion;
  const merged = ctx.merged;
  const job_name = ctx.job_name ? ctx.job_name.toLowerCase() : null;
  const trigger_event = ctx.trigger_event;
  const created_at_ms = ctx.created_at_ms;
  const resolvedJobPath = normalizedEvent === 'workflow_job' ? ctx.workflow_path : null;
  const resolvedJobWorkflowName = normalizedEvent === 'workflow_job' ? (ctx.resolvedJobMeta?.workflow_name ?? null) : null;

  let summary = route;
  if (normalizedEvent === 'workflow_run' && p?.workflow_run) {
    summary = `workflow_run.${action ?? 'event'} ${p.workflow_run.name || p.workflow_run.path || '#' + p.workflow_run.id} (${p.workflow_run.conclusion || p.workflow_run.status || 'unknown'})`;
  } else if (normalizedEvent === 'workflow_job' && p?.workflow_job) {
    summary = `workflow_job.${action ?? 'event'} ${p.workflow_job.name || '#' + p.workflow_job.id} (${p.workflow_job.conclusion || p.workflow_job.status || 'unknown'})`;
  } else if (normalizedEvent === 'check_suite' && p?.check_suite) {
    summary = `check_suite.${action ?? 'event'} (${p.check_suite.conclusion || p.check_suite.status || 'unknown'}) on ${(head_sha || '').slice(0, 12)}`;
  } else if (normalizedEvent === 'check_run' && p?.check_run) {
    summary = `check_run.${action ?? 'event'} ${p.check_run.name || '#' + p.check_run.id} (${p.check_run.conclusion || p.check_run.status || 'unknown'})`;
  } else if (p?.pull_request?.number) {
    summary = `${route} PR #${p.pull_request.number}: ${String(p.pull_request.title || '').slice(0, 120)}`;
  } else if (p?.issue?.number) {
    summary = `${route} #${p.issue.number}: ${String(p.issue.title || '').slice(0, 120)}`;
  }

  const excerpt: Record<string, unknown> = {
    event: normalizedEvent,
    action,
    ...(run_id ? { run_id } : {}),
    ...(head_sha ? { head_sha } : {}),
    ...(branch ? { branch } : {}),
    ...(object_numbers.length ? { object_numbers } : {}),
    ...(conclusion ? { conclusion } : {}),
    ...(p?.sender?.login ? { sender: String(p.sender.login) } : {}),
  };
  if (p?.workflow_run) {
    excerpt.workflow_run = {
      id: p.workflow_run.id,
      name: p.workflow_run.name ?? null,
      path: p.workflow_run.path ?? null,
      workflow_id: p.workflow_run.workflow_id ?? null,
      run_number: p.workflow_run.run_number ?? null,
      run_attempt: p.workflow_run.run_attempt ?? null,
      event: p.workflow_run.event ?? null,
      status: p.workflow_run.status ?? null,
      conclusion: p.workflow_run.conclusion ?? null,
      head_branch: p.workflow_run.head_branch ?? null,
      head_sha: p.workflow_run.head_sha ?? null,
      created_at: p.workflow_run.created_at ?? null,
      html_url: p.workflow_run.html_url ?? null,
    };
  }
  if (p?.workflow_job) {
    excerpt.workflow_job = {
      id: p.workflow_job.id,
      run_id: p.workflow_job.run_id ?? null,
      name: p.workflow_job.name ?? null,
      workflow_name: p.workflow_job.workflow_name ?? resolvedJobWorkflowName ?? null,
      ...(resolvedJobPath ? { workflow_path: resolvedJobPath } : {}),
      ...(trigger_event ? { trigger_event } : {}),
      status: p.workflow_job.status ?? null,
      conclusion: p.workflow_job.conclusion ?? null,
      head_branch: p.workflow_job.head_branch ?? null,
      head_sha: p.workflow_job.head_sha ?? null,
      started_at: p.workflow_job.started_at ?? null,
      completed_at: p.workflow_job.completed_at ?? null,
      html_url: p.workflow_job.html_url ?? null,
    };
  }
  if (p?.check_suite) {
    excerpt.check_suite = {
      id: p.check_suite.id,
      status: p.check_suite.status ?? null,
      conclusion: p.check_suite.conclusion ?? null,
      head_branch: p.check_suite.head_branch ?? null,
      head_sha: p.check_suite.head_sha ?? null,
      app: p.check_suite.app?.slug ?? p.check_suite.app?.name ?? null,
    };
  }
  if (p?.check_run) {
    excerpt.check_run = {
      id: p.check_run.id,
      name: p.check_run.name ?? null,
      status: p.check_run.status ?? null,
      conclusion: p.check_run.conclusion ?? null,
      head_sha: p.check_run.head_sha ?? null,
      html_url: p.check_run.html_url ?? null,
    };
  }
  if (p?.comment) {
    excerpt.comment = {
      id: p.comment.id,
      author: p.comment.user?.login ?? null,
      html_url: p.comment.html_url ?? null,
      body: clip(p.comment.body, 1500),
    };
  }
  if (p?.review) {
    excerpt.review = {
      id: p.review.id,
      state: p.review.state ?? null,
      author: p.review.user?.login ?? null,
      html_url: p.review.html_url ?? null,
      body: clip(p.review.body, 1500),
    };
  }
  if (p?.pull_request) {
    excerpt.pull_request = {
      number: p.pull_request.number,
      state: p.pull_request.state ?? null,
      merged: p.pull_request.merged ?? null,
      draft: p.pull_request.draft ?? null,
      title: String(p.pull_request.title ?? '').slice(0, 240),
      head_sha: p.pull_request.head?.sha ?? null,
      head_ref: p.pull_request.head?.ref ?? null,
      base_ref: p.pull_request.base?.ref ?? null,
      html_url: p.pull_request.html_url ?? null,
    };
  } else if (p?.issue) {
    excerpt.issue = {
      number: p.issue.number,
      state: p.issue.state ?? null,
      title: String(p.issue.title ?? '').slice(0, 240),
      html_url: p.issue.html_url ?? null,
    };
  }

  return {
    event: normalizedEvent,
    action,
    route,
    run_id,
    workflow_candidates,
    job_name,
    trigger_event,
    created_at_ms,
    head_sha,
    branch,
    object_numbers,
    conclusion,
    merged,
    summary: summary.slice(0, 300),
    excerpt,
  };
}

export function extractWebhookSubscriptionFacts(
  event: string,
  payload: Json,
  resolvedJobMeta?: ResolvedWorkflowJobMetadata,
): ExtractedWebhookFacts {
  const p = payload as any;
  const action = typeof p?.action === 'string' && p.action ? p.action.toLowerCase() : null;
  const normalizedEvent = normalizeWebhookEvent(event);
  const route = normalizedEvent + (action ? `.${action}` : '');

  const runIdRaw = p?.workflow_run?.id ?? p?.workflow_job?.run_id ?? p?.check_run?.id ?? null;
  const run_id = Number.isSafeInteger(Number(runIdRaw)) && Number(runIdRaw) > 0 ? Number(runIdRaw) : null;

  const resolvedJobPath = normalizedEvent === 'workflow_job'
    ? (resolvedJobMeta?.workflow_path ?? (typeof p?.workflow?.path === 'string' && p.workflow.path.trim() ? p.workflow.path.trim() : null))
    : null;
  const resolvedJobWorkflowName = normalizedEvent === 'workflow_job'
    ? (resolvedJobMeta?.workflow_name ?? null)
    : null;

  const workflowCandidatesRaw = [
    p?.workflow_run?.name,
    p?.workflow_run?.path,
    basenameOf(p?.workflow_run?.path),
    p?.workflow_run?.workflow_id != null ? String(p.workflow_run.workflow_id) : null,
    p?.workflow?.name,
    p?.workflow?.path,
    basenameOf(p?.workflow?.path),
    p?.workflow?.id != null ? String(p.workflow.id) : null,
    resolvedJobPath,
    basenameOf(resolvedJobPath),
    resolvedJobWorkflowName,
    p?.workflow_job?.workflow_name,
    p?.workflow_job?.name,
    p?.check_run?.name,
    p?.check_suite?.app?.slug,
    p?.check_suite?.app?.name,
  ];
  const workflow_candidates = [...new Set(workflowCandidatesRaw.filter((v): v is string => typeof v === 'string' && !!v.trim()).map(v => v.trim().toLowerCase()))];

  const shaRaw =
    p?.workflow_run?.head_sha ??
    p?.workflow_job?.head_sha ??
    p?.check_suite?.head_sha ??
    p?.check_run?.head_sha ??
    p?.pull_request?.head?.sha ??
    p?.deployment?.sha ??
    p?.sha ??
    (typeof p?.after === 'string' && !/^0+$/.test(p.after) ? p.after : null);
  const head_sha = typeof shaRaw === 'string' && /^[a-f0-9]{7,40}$/i.test(shaRaw.trim()) ? shaRaw.trim().toLowerCase() : null;

  const branchRaw =
    p?.workflow_run?.head_branch ??
    p?.workflow_job?.head_branch ??
    p?.check_suite?.head_branch ??
    p?.pull_request?.head?.ref ??
    (typeof p?.ref === 'string' && p.ref.startsWith('refs/heads/') ? p.ref.slice(11) : null);
  const branch = typeof branchRaw === 'string' && branchRaw.trim() ? branchRaw.trim().toLowerCase() : null;

  const nums = new Set<number>();
  for (const candidate of [
    p?.issue?.number,
    p?.pull_request?.number,
    ...(normalizedEvent === 'workflow_job' && resolvedJobMeta?.pr_number ? [resolvedJobMeta.pr_number] : []),
    ...(Array.isArray(p?.workflow_run?.pull_requests) ? p.workflow_run.pull_requests.map((pr: any) => pr?.number) : []),
    ...(Array.isArray(p?.check_suite?.pull_requests) ? p.check_suite.pull_requests.map((pr: any) => pr?.number) : []),
    ...(Array.isArray(p?.check_run?.pull_requests) ? p.check_run.pull_requests.map((pr: any) => pr?.number) : []),
    ...(Array.isArray(p?.check_run?.check_suite?.pull_requests) ? p.check_run.check_suite.pull_requests.map((pr: any) => pr?.number) : []),
  ]) {
    if (Number.isSafeInteger(Number(candidate)) && Number(candidate) > 0) nums.add(Number(candidate));
  }
  const object_numbers = [...nums];

  const conclusionRaw =
    p?.workflow_run?.conclusion ??
    p?.workflow_job?.conclusion ??
    p?.check_suite?.conclusion ??
    p?.check_run?.conclusion ??
    p?.deployment_status?.state ??
    p?.state ??
    null;
  const conclusion = typeof conclusionRaw === 'string' && conclusionRaw.trim() ? conclusionRaw.trim().toLowerCase() : null;
  const merged = typeof p?.pull_request?.merged === 'boolean' ? p.pull_request.merged : null;

  const job_name = typeof p?.workflow_job?.name === 'string' && p.workflow_job.name.trim()
    ? p.workflow_job.name.trim().toLowerCase()
    : null;
  const triggerEventRaw = p?.workflow_run?.event ?? (normalizedEvent === 'workflow_job' ? resolvedJobMeta?.trigger_event : null) ?? null;
  const trigger_event = typeof triggerEventRaw === 'string' && triggerEventRaw.trim()
    ? triggerEventRaw.trim().toLowerCase()
    : null;
  const createdRaw = p?.workflow_run?.created_at ?? p?.workflow_job?.created_at ?? p?.workflow_job?.started_at ?? null;
  const parsedCreatedMs = typeof createdRaw === 'string' ? Date.parse(createdRaw) : NaN;
  const created_at_ms = Number.isFinite(parsedCreatedMs) ? parsedCreatedMs : null;

  let summary = route;
  if (normalizedEvent === 'workflow_run' && p?.workflow_run) {
    summary = `workflow_run.${action ?? 'event'} ${p.workflow_run.name || p.workflow_run.path || '#' + p.workflow_run.id} (${p.workflow_run.conclusion || p.workflow_run.status || 'unknown'})`;
  } else if (normalizedEvent === 'workflow_job' && p?.workflow_job) {
    summary = `workflow_job.${action ?? 'event'} ${p.workflow_job.name || '#' + p.workflow_job.id} (${p.workflow_job.conclusion || p.workflow_job.status || 'unknown'})`;
  } else if (normalizedEvent === 'check_suite' && p?.check_suite) {
    summary = `check_suite.${action ?? 'event'} (${p.check_suite.conclusion || p.check_suite.status || 'unknown'}) on ${(head_sha || '').slice(0, 12)}`;
  } else if (normalizedEvent === 'check_run' && p?.check_run) {
    summary = `check_run.${action ?? 'event'} ${p.check_run.name || '#' + p.check_run.id} (${p.check_run.conclusion || p.check_run.status || 'unknown'})`;
  } else if (p?.pull_request?.number) {
    summary = `${route} PR #${p.pull_request.number}: ${String(p.pull_request.title || '').slice(0, 120)}`;
  } else if (p?.issue?.number) {
    summary = `${route} #${p.issue.number}: ${String(p.issue.title || '').slice(0, 120)}`;
  }

  const excerpt: Record<string, unknown> = {
    event: normalizedEvent,
    action,
    ...(run_id ? { run_id } : {}),
    ...(head_sha ? { head_sha } : {}),
    ...(branch ? { branch } : {}),
    ...(object_numbers.length ? { object_numbers } : {}),
    ...(conclusion ? { conclusion } : {}),
    ...(p?.sender?.login ? { sender: String(p.sender.login) } : {}),
  };
  if (p?.workflow_run) {
    excerpt.workflow_run = {
      id: p.workflow_run.id,
      name: p.workflow_run.name ?? null,
      path: p.workflow_run.path ?? null,
      workflow_id: p.workflow_run.workflow_id ?? null,
      run_number: p.workflow_run.run_number ?? null,
      run_attempt: p.workflow_run.run_attempt ?? null,
      event: p.workflow_run.event ?? null,
      status: p.workflow_run.status ?? null,
      conclusion: p.workflow_run.conclusion ?? null,
      head_branch: p.workflow_run.head_branch ?? null,
      head_sha: p.workflow_run.head_sha ?? null,
      created_at: p.workflow_run.created_at ?? null,
      html_url: p.workflow_run.html_url ?? null,
    };
  }
  if (p?.workflow_job) {
    excerpt.workflow_job = {
      id: p.workflow_job.id,
      run_id: p.workflow_job.run_id ?? null,
      name: p.workflow_job.name ?? null,
      workflow_name: p.workflow_job.workflow_name ?? resolvedJobWorkflowName ?? null,
      ...(resolvedJobPath ? { workflow_path: resolvedJobPath } : {}),
      ...(trigger_event ? { trigger_event } : {}),
      status: p.workflow_job.status ?? null,
      conclusion: p.workflow_job.conclusion ?? null,
      head_branch: p.workflow_job.head_branch ?? null,
      head_sha: p.workflow_job.head_sha ?? null,
      started_at: p.workflow_job.started_at ?? null,
      completed_at: p.workflow_job.completed_at ?? null,
      html_url: p.workflow_job.html_url ?? null,
    };
  }
  if (p?.check_suite) {
    excerpt.check_suite = {
      id: p.check_suite.id,
      status: p.check_suite.status ?? null,
      conclusion: p.check_suite.conclusion ?? null,
      head_branch: p.check_suite.head_branch ?? null,
      head_sha: p.check_suite.head_sha ?? null,
      app: p.check_suite.app?.slug ?? p.check_suite.app?.name ?? null,
    };
  }
  if (p?.check_run) {
    excerpt.check_run = {
      id: p.check_run.id,
      name: p.check_run.name ?? null,
      status: p.check_run.status ?? null,
      conclusion: p.check_run.conclusion ?? null,
      head_sha: p.check_run.head_sha ?? null,
      html_url: p.check_run.html_url ?? null,
    };
  }
  if (p?.comment) {
    excerpt.comment = {
      id: p.comment.id,
      author: p.comment.user?.login ?? null,
      html_url: p.comment.html_url ?? null,
      body: clip(p.comment.body, 1500),
    };
  }
  if (p?.review) {
    excerpt.review = {
      id: p.review.id,
      state: p.review.state ?? null,
      author: p.review.user?.login ?? null,
      html_url: p.review.html_url ?? null,
      body: clip(p.review.body, 1500),
    };
  }
  if (p?.pull_request) {
    excerpt.pull_request = {
      number: p.pull_request.number,
      state: p.pull_request.state ?? null,
      merged: p.pull_request.merged ?? null,
      draft: p.pull_request.draft ?? null,
      title: String(p.pull_request.title ?? '').slice(0, 240),
      head_sha: p.pull_request.head?.sha ?? null,
      head_ref: p.pull_request.head?.ref ?? null,
      base_ref: p.pull_request.base?.ref ?? null,
      html_url: p.pull_request.html_url ?? null,
    };
  } else if (p?.issue) {
    excerpt.issue = {
      number: p.issue.number,
      state: p.issue.state ?? null,
      title: String(p.issue.title ?? '').slice(0, 240),
      html_url: p.issue.html_url ?? null,
    };
  }

  return {
    event: normalizedEvent,
    action,
    route,
    run_id,
    workflow_candidates,
    job_name,
    trigger_event,
    created_at_ms,
    head_sha,
    branch,
    object_numbers,
    conclusion,
    merged,
    summary: summary.slice(0, 300),
    excerpt,
  };
}

async function isBotCommentEcho(store: Store, repositoryId: string, event: string, payload: Json): Promise<boolean> {
  const p = payload as any;
  let body = '';
  let authorId: string | null = null;
  if (event === 'issue_comment' || event === 'pull_request_review_comment') {
    body = String(p?.comment?.body ?? '');
    authorId = p?.comment?.user?.id != null ? String(p.comment.user.id) : p?.sender?.id != null ? String(p.sender.id) : null;
  } else if (event === 'pull_request_review') {
    body = String(p?.review?.body ?? '');
    authorId = p?.review?.user?.id != null ? String(p.review.user.id) : p?.sender?.id != null ? String(p.sender.id) : null;
  } else {
    return false;
  }

  // Verify against recorded effects/writes or the repository's own authenticated bot actor (never a bare spoofable HTML comment).
  const botActor = (await repositoryActor(store, repositoryId))?.actor_id ?? null;
  if (botActor && authorId && String(botActor) === authorId) return true;

  for (const match of body.matchAll(/<!-- dept-bot:([a-f0-9]{48}) -->/g)) {
    if ((await store.pg.sql`SELECT 1 FROM github_effects e JOIN tasks t ON t.id=e.task_id WHERE e.id=${match[1]!} AND t.repository_id=${repositoryId}`).length) {
      return true;
    }
  }
  for (const match of body.matchAll(/<!-- dept-bot-write:([a-f0-9]{24}) -->/g)) {
    if ((await store.pg.sql`SELECT 1 FROM github_writes WHERE marker=${match[1]!} AND repository_id=${repositoryId}`).length) {
      return true;
    }
  }
  return false;
}

export function subscriptionDirectlyMatches(
  sub: Pick<EventSubscriptionView, 'events' | 'hints'>,
  facts: ExtractedWebhookFacts,
  now = Date.now(),
): boolean {
  if (isScheduledWakeup(sub) || sub.events.length === 0) return false;
  const eventMatched = sub.events.includes('*') || sub.events.includes(facts.event);
  if (!eventMatched) return false;

  const expectedAction = typeof sub.hints.action === 'string' && sub.hints.action.trim()
    ? sub.hints.action.trim().toLowerCase()
    : null;
  if (expectedAction && expectedAction !== '*') {
    if (expectedAction === 'merged' && facts.event === 'pull_request') {
      if (!(facts.action === 'merged' || (facts.action === 'closed' && facts.merged === true))) return false;
    } else if (facts.action !== expectedAction) {
      return false;
    }
  } else if (!expectedAction && completionDefaultEvents.has(facts.event)) {
    if (facts.action !== 'completed') return false;
  }

  if (sub.hints.run_id !== undefined && facts.run_id !== Number(sub.hints.run_id)) return false;

  if (sub.hints.workflow !== undefined) {
    const wanted = String(sub.hints.workflow).trim().toLowerCase();
    const wantedBase = basenameOf(wanted) ?? wanted;
    const matchedWorkflow = facts.workflow_candidates.some(candidate => candidate === wanted || candidate === wantedBase || basenameOf(candidate) === wantedBase);
    if (!matchedWorkflow) return false;
  }

  if (sub.hints.job_name !== undefined) {
    const wantedJob = String(sub.hints.job_name).trim().toLowerCase();
    if (!facts.job_name || !matchesBranchPattern(facts.job_name, wantedJob)) return false;
  }

  if (sub.hints.trigger_event !== undefined) {
    const wantedTrigger = String(sub.hints.trigger_event).trim().toLowerCase();
    if (!facts.trigger_event || facts.trigger_event !== wantedTrigger) return false;
  }

  if (sub.hints.created_after !== undefined) {
    const minMs = Number(sub.hints.created_after);
    // Allow 15s clock skew between control plane dispatch timestamp and GitHub's run.created_at.
    const observedMs = facts.created_at_ms ?? now;
    if (Number.isFinite(minMs) && observedMs < minMs - 15_000) return false;
  }

  if (sub.hints.head_sha !== undefined) {
    const wantedSha = String(sub.hints.head_sha).trim().toLowerCase();
    if (!facts.head_sha || !facts.head_sha.startsWith(wantedSha)) return false;
  }

  if (sub.hints.branch !== undefined) {
    const wantedBranch = String(sub.hints.branch).trim().replace(/^refs\/heads\//, '').toLowerCase();
    if (facts.branch !== wantedBranch) return false;
  }

  if (sub.hints.object_number !== undefined) {
    const wantedNumber = Number(sub.hints.object_number);
    // When hints.run_id already matched facts.run_id exactly, GitHub may omit pull_requests[] on fork/dispatched
    // workflow_run / workflow_job / check_run webhooks (facts.object_numbers = []); never reject an exact run_id hit
    // solely for an empty object_numbers array, while still rejecting explicit conflicts with non-empty object_numbers.
    const runIdMatched = sub.hints.run_id !== undefined && facts.run_id === Number(sub.hints.run_id);
    if (facts.object_numbers.length > 0) {
      if (!facts.object_numbers.includes(wantedNumber)) return false;
    } else if (!runIdMatched) {
      return false;
    }
  }

  if (sub.hints.conclusion !== undefined) {
    if (facts.conclusion !== String(sub.hints.conclusion).trim().toLowerCase()) return false;
  }

  return true;
}

/** A timer carries no event filter and marks itself, so one predicate separates it from a webhook subscription (#39). */
export function isScheduledWakeup(sub: Pick<EventSubscriptionView, 'events' | 'hints'>): boolean {
  return sub.events.length === 0 && sub.hints.scheduled === true;
}

/**
 * Subscriptions that declare a deterministic unique key (`hints.run_id`, or `pull_request`/`issues` with
 * `hints.object_number` and an explicit non-wildcard `hints.action`) rely strictly on deterministic `webhook_matched`
 * and timeout wakeups, and never generate `subscription.check` Manager fallback events (#300).
 */
export function isExactKeySubscription(sub: Pick<EventSubscriptionView, 'events' | 'hints'>): boolean {
  if (isScheduledWakeup(sub) || sub.events.length === 0) return false;
  const runId = sub.hints.run_id !== undefined ? Number(sub.hints.run_id) : NaN;
  if (Number.isSafeInteger(runId) && runId > 0) return true;

  const objectNumber = sub.hints.object_number !== undefined ? Number(sub.hints.object_number) : NaN;
  const action = typeof sub.hints.action === 'string' ? sub.hints.action.trim().toLowerCase() : '';
  if (
    Number.isSafeInteger(objectNumber)
    && objectNumber > 0
    && action.length > 0
    && action !== '*'
    && sub.events.every(ev => exactObjectEvents.has(normalizeWebhookEvent(ev)))
  ) {
    return true;
  }
  return false;
}

/** Whether a subscription still has remaining Manager fallback evaluation budget. */
export function subscriptionHasFallbackBudget(
  sub: Pick<EventSubscriptionView, 'fallback_eval_count'>,
  cfg: Pick<SubscriptionFallbackConfig, 'maxEvalsPerSubscription'> = globalFallbackConfig,
): boolean {
  if (cfg.maxEvalsPerSubscription <= 0) return true;
  return Number(sub.fallback_eval_count ?? 0) < cfg.maxEvalsPerSubscription;
}

export function factsToFallbackSignal(facts: ExtractedWebhookFacts): SubscriptionFallbackSignal {
  return {
    event: facts.event,
    action: facts.action,
    object_numbers: facts.object_numbers,
    ...(facts.run_id != null ? { run_id: facts.run_id } : {}),
    ...(facts.workflow_candidates.length ? { workflow_candidates: facts.workflow_candidates } : {}),
    ...(facts.job_name ? { job_name: facts.job_name } : {}),
    ...(facts.trigger_event ? { trigger_event: facts.trigger_event } : {}),
    ...(facts.created_at_ms != null ? { created_at_ms: facts.created_at_ms } : {}),
    ...(facts.head_sha ? { head_sha: facts.head_sha } : {}),
    ...(facts.branch ? { branch: facts.branch } : {}),
    ...(facts.conclusion ? { conclusion: facts.conclusion } : {}),
    ...(facts.merged !== null ? { merged: facts.merged } : {}),
  };
}

/**
 * Strict Manager fallback eligibility check for one subscription against an incoming webhook signal (#263, #300):
 * - Excludes pure scheduled wakeups / empty-event timers and exact-key subscriptions.
 * - Requires the subscription to watch this webhook event type (`*` or exact normalized event).
 * - Evaluates `completionDefaultEvents` non-terminal action filtering per subscription (not across unrelated rows).
 * - Rejects every explicitly declared hint (`run_id`, `workflow`, `head_sha`, `branch`, `job_name`, `trigger_event`,
 *   `created_after`, `conclusion`, `object_number`, `action`) when the incoming webhook conflicts with it.
 */
export function subscriptionMatchesFallback(
  sub: Pick<EventSubscriptionView, 'events' | 'hints'>,
  signal: SubscriptionFallbackSignal,
): boolean {
  if (isScheduledWakeup(sub) || sub.events.length === 0) return false;
  if (isExactKeySubscription(sub)) return false;

  const normalizedEvent = normalizeWebhookEvent(signal.event);
  if (!sub.events.includes('*') && !sub.events.includes(normalizedEvent)) return false;

  const action = typeof signal.action === 'string' && signal.action.trim()
    ? signal.action.trim().toLowerCase()
    : null;
  const expectedAction = typeof sub.hints.action === 'string' && sub.hints.action.trim()
    ? sub.hints.action.trim().toLowerCase()
    : null;
  if (completionDefaultEvents.has(normalizedEvent) && action !== 'completed') {
    const wantsNonTerminal = expectedAction === '*' || (expectedAction !== null && expectedAction === action);
    if (!wantsNonTerminal) return false;
  }
  if (expectedAction && expectedAction !== '*' && action !== null) {
    if (expectedAction === 'merged' && normalizedEvent === 'pull_request') {
      if (!(action === 'merged' || (action === 'closed' && signal.merged !== false))) return false;
    } else if (action !== expectedAction) {
      return false;
    }
  }

  if (sub.hints.run_id !== undefined) {
    const wantedRunId = Number(sub.hints.run_id);
    if (signal.run_id != null && signal.run_id !== wantedRunId) return false;
  }

  if (sub.hints.workflow !== undefined) {
    if (!completionDefaultEvents.has(normalizedEvent)) return false;
    const candidates = Array.isArray(signal.workflow_candidates)
      ? signal.workflow_candidates.filter((v): v is string => typeof v === 'string' && !!v.trim()).map(v => v.trim().toLowerCase())
      : [];
    if (candidates.length > 0) {
      const wanted = String(sub.hints.workflow).trim().toLowerCase();
      const wantedBase = basenameOf(wanted) ?? wanted;
      const matchedWorkflow = candidates.some(
        candidate => candidate === wanted || candidate === wantedBase || basenameOf(candidate) === wantedBase,
      );
      if (!matchedWorkflow) return false;
    }
  }

  if (sub.hints.job_name !== undefined) {
    if (normalizedEvent !== 'workflow_job') return false;
    const wantedJob = String(sub.hints.job_name).trim().toLowerCase();
    const observedJob = typeof signal.job_name === 'string' && signal.job_name.trim()
      ? signal.job_name.trim().toLowerCase()
      : null;
    if (observedJob !== null && !matchesBranchPattern(observedJob, wantedJob)) return false;
  }

  if (sub.hints.trigger_event !== undefined) {
    if (normalizedEvent !== 'workflow_run' && normalizedEvent !== 'workflow_job') return false;
    const wantedTrigger = String(sub.hints.trigger_event).trim().toLowerCase();
    const observedTrigger = typeof signal.trigger_event === 'string' && signal.trigger_event.trim()
      ? signal.trigger_event.trim().toLowerCase()
      : null;
    if (observedTrigger !== null && observedTrigger !== wantedTrigger) return false;
  }

  if (sub.hints.created_after !== undefined) {
    const minMs = Number(sub.hints.created_after);
    const observedMs = signal.created_at_ms;
    if (Number.isFinite(minMs) && observedMs != null && Number.isFinite(observedMs) && observedMs < minMs - 15_000) {
      return false;
    }
  }

  if (sub.hints.head_sha !== undefined) {
    const wantedSha = String(sub.hints.head_sha).trim().toLowerCase();
    const observedSha = typeof signal.head_sha === 'string' && signal.head_sha.trim()
      ? signal.head_sha.trim().toLowerCase()
      : null;
    if (observedSha !== null && !observedSha.startsWith(wantedSha)) return false;
  }

  if (sub.hints.branch !== undefined) {
    const wantedBranch = String(sub.hints.branch).trim().replace(/^refs\/heads\//, '').toLowerCase();
    const observedBranch = typeof signal.branch === 'string' && signal.branch.trim()
      ? signal.branch.trim().replace(/^refs\/heads\//, '').toLowerCase()
      : null;
    if (observedBranch !== null && observedBranch !== wantedBranch) return false;
  }

  if (sub.hints.conclusion !== undefined) {
    if (!conclusionEvents.has(normalizedEvent)) return false;
    const wantedConclusion = String(sub.hints.conclusion).trim().toLowerCase();
    const observedConclusion = typeof signal.conclusion === 'string' && signal.conclusion.trim()
      ? signal.conclusion.trim().toLowerCase()
      : null;
    if (observedConclusion !== null && observedConclusion !== wantedConclusion) return false;
  }

  if (sub.hints.object_number !== undefined) {
    const wantedNumber = Number(sub.hints.object_number);
    if (
      Number.isSafeInteger(wantedNumber)
      && wantedNumber > 0
      && signal.object_numbers.length > 0
      && !signal.object_numbers.includes(wantedNumber)
    ) {
      return false;
    }
  }

  return true;
}

function signalFromFactsRecord(record: Record<string, any>, fallbackObjectNumber?: unknown): SubscriptionFallbackSignal | null {
  const rawEvent = typeof record?.webhook_event === 'string' && record.webhook_event.trim()
    ? record.webhook_event.trim()
    : typeof record?.event === 'string' && record.event.trim()
      ? record.event.trim()
      : null;
  if (!rawEvent) return null;
  const action = typeof record?.action === 'string' && record.action.trim()
    ? record.action.trim().toLowerCase()
    : null;
  const nums = new Set<number>();
  if (Array.isArray(record?.object_numbers)) {
    for (const candidate of record.object_numbers) {
      const n = Number(candidate);
      if (Number.isSafeInteger(n) && n > 0) nums.add(n);
    }
  }
  if (!nums.size) {
    for (const candidate of [record?.pull_request?.number, record?.issue?.number, fallbackObjectNumber]) {
      const n = Number(candidate);
      if (Number.isSafeInteger(n) && n > 0) nums.add(n);
    }
  }

  const excerpt = record?.excerpt && typeof record.excerpt === 'object' ? record.excerpt : record;
  const runIdRaw = record?.run_id ?? excerpt?.run_id ?? excerpt?.workflow_run?.id ?? excerpt?.workflow_job?.run_id ?? excerpt?.check_run?.id ?? null;
  const run_id = Number.isSafeInteger(Number(runIdRaw)) && Number(runIdRaw) > 0 ? Number(runIdRaw) : undefined;

  let workflow_candidates: string[] | undefined;
  if (Array.isArray(record?.workflow_candidates) && record.workflow_candidates.length) {
    workflow_candidates = [...new Set(record.workflow_candidates
      .filter((v: unknown): v is string => typeof v === 'string' && !!v.trim())
      .map((v: string) => v.trim().toLowerCase()))];
  } else {
    const derived = [
      excerpt?.workflow_run?.name,
      excerpt?.workflow_run?.path,
      basenameOf(excerpt?.workflow_run?.path),
      excerpt?.workflow_run?.workflow_id != null ? String(excerpt.workflow_run.workflow_id) : null,
      excerpt?.workflow_job?.workflow_path,
      basenameOf(excerpt?.workflow_job?.workflow_path),
      excerpt?.workflow_job?.workflow_name,
      excerpt?.workflow_job?.name,
      excerpt?.check_run?.name,
      excerpt?.check_suite?.app,
    ].filter((v): v is string => typeof v === 'string' && !!v.trim()).map(v => v.trim().toLowerCase());
    if (derived.length) workflow_candidates = [...new Set(derived)];
  }

  const jobNameRaw = record?.job_name ?? excerpt?.workflow_job?.name ?? null;
  const job_name = typeof jobNameRaw === 'string' && jobNameRaw.trim() ? jobNameRaw.trim().toLowerCase() : undefined;

  const triggerRaw = record?.trigger_event ?? excerpt?.workflow_run?.event ?? excerpt?.workflow_job?.trigger_event ?? null;
  const trigger_event = typeof triggerRaw === 'string' && triggerRaw.trim() ? triggerRaw.trim().toLowerCase() : undefined;

  let created_at_ms: number | undefined;
  if (typeof record?.created_at_ms === 'number' && Number.isFinite(record.created_at_ms)) {
    created_at_ms = record.created_at_ms;
  } else {
    const rawCreated = excerpt?.workflow_run?.created_at ?? excerpt?.workflow_job?.started_at ?? null;
    const parsed = typeof rawCreated === 'string' ? Date.parse(rawCreated) : NaN;
    if (Number.isFinite(parsed)) created_at_ms = parsed;
  }

  const shaRaw = record?.head_sha ?? excerpt?.head_sha ?? excerpt?.workflow_run?.head_sha ?? excerpt?.workflow_job?.head_sha
    ?? excerpt?.check_suite?.head_sha ?? excerpt?.check_run?.head_sha ?? excerpt?.pull_request?.head_sha ?? null;
  const head_sha = typeof shaRaw === 'string' && shaRaw.trim() ? shaRaw.trim().toLowerCase() : undefined;

  const branchRaw = record?.branch ?? excerpt?.branch ?? excerpt?.workflow_run?.head_branch ?? excerpt?.workflow_job?.head_branch
    ?? excerpt?.check_suite?.head_branch ?? excerpt?.pull_request?.head_ref ?? null;
  const branch = typeof branchRaw === 'string' && branchRaw.trim() ? branchRaw.trim().replace(/^refs\/heads\//, '').toLowerCase() : undefined;

  const conclusionRaw = record?.conclusion ?? excerpt?.conclusion ?? excerpt?.workflow_run?.conclusion ?? excerpt?.workflow_job?.conclusion
    ?? excerpt?.check_suite?.conclusion ?? excerpt?.check_run?.conclusion ?? null;
  const conclusion = typeof conclusionRaw === 'string' && conclusionRaw.trim() ? conclusionRaw.trim().toLowerCase() : undefined;

  const mergedRaw = record?.merged ?? excerpt?.pull_request?.merged;
  const merged = typeof mergedRaw === 'boolean' ? mergedRaw : undefined;

  return {
    event: normalizeWebhookEvent(rawEvent),
    action,
    object_numbers: [...nums],
    ...(run_id !== undefined ? { run_id } : {}),
    ...(workflow_candidates?.length ? { workflow_candidates } : {}),
    ...(job_name !== undefined ? { job_name } : {}),
    ...(trigger_event !== undefined ? { trigger_event } : {}),
    ...(created_at_ms !== undefined ? { created_at_ms } : {}),
    ...(head_sha !== undefined ? { head_sha } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(conclusion !== undefined ? { conclusion } : {}),
    ...(merged !== undefined ? { merged } : {}),
  };
}

/** Extracts the webhook signal stored on a single-event `subscription.check` dispatch event (or latest batch item). */
export function extractDispatchEventFallbackSignal(event: Record<string, any>): SubscriptionFallbackSignal | null {
  let facts: Record<string, any> = {};
  try {
    facts = typeof event.facts === 'string' ? JSON.parse(event.facts || '{}') : (event.facts ?? {});
  } catch {
    facts = {};
  }
  return signalFromFactsRecord(facts, event.object_number);
}

/** Extracts fallback signals for all coalesced candidates in `facts.batch` (falling back to single-event facts). */
export function extractDispatchEventFallbackSignals(event: Record<string, any>): SubscriptionFallbackSignal[] {
  let facts: Record<string, any> = {};
  try {
    facts = typeof event.facts === 'string' ? JSON.parse(event.facts || '{}') : (event.facts ?? {});
  } catch {
    facts = {};
  }
  if (Array.isArray(facts?.batch) && facts.batch.length > 0) {
    const out: SubscriptionFallbackSignal[] = [];
    for (const item of facts.batch) {
      if (!item || typeof item !== 'object') continue;
      const sig = signalFromFactsRecord(item as Record<string, any>);
      if (sig) out.push(sig);
    }
    if (out.length > 0) return out;
  }
  const single = signalFromFactsRecord(facts, event.object_number);
  return single ? [single] : [];
}

function compactBatchExcerpt(excerpt: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...excerpt };
  if (out.comment && typeof out.comment === 'object') {
    const c = out.comment as Record<string, unknown>;
    out.comment = { ...c, ...(typeof c.body === 'string' ? { body: clip(c.body, 500) } : {}) };
  }
  if (out.review && typeof out.review === 'object') {
    const r = out.review as Record<string, unknown>;
    out.review = { ...r, ...(typeof r.body === 'string' ? { body: clip(r.body, 500) } : {}) };
  }
  return out;
}

function batchDedupKey(facts: ExtractedWebhookFacts, payload: Json, deliveryRecordId: string): string {
  const p = payload as any;
  const act = facts.action ?? '';
  if (facts.event === 'workflow_run') {
    return `workflow_run:${act}:${p?.workflow_run?.id ?? facts.run_id ?? deliveryRecordId}:${p?.workflow_run?.run_attempt ?? 1}:${facts.conclusion ?? ''}`;
  }
  if (facts.event === 'workflow_job') {
    return `workflow_job:${act}:${p?.workflow_job?.id ?? deliveryRecordId}:${p?.workflow_job?.run_id ?? facts.run_id ?? ''}:${facts.conclusion ?? ''}`;
  }
  if (facts.event === 'check_run') {
    return `check_run:${act}:${p?.check_run?.id ?? facts.run_id ?? deliveryRecordId}:${facts.conclusion ?? ''}`;
  }
  if (facts.event === 'check_suite') {
    return `check_suite:${act}:${p?.check_suite?.id ?? deliveryRecordId}:${facts.head_sha ?? ''}:${facts.conclusion ?? ''}`;
  }
  if (facts.event === 'pull_request') {
    return `pull_request:${act}:${p?.pull_request?.number ?? facts.object_numbers[0] ?? deliveryRecordId}:${facts.head_sha ?? ''}:${facts.merged ?? ''}`;
  }
  if (facts.event === 'issues') {
    return `issues:${act}:${p?.issue?.number ?? facts.object_numbers[0] ?? deliveryRecordId}`;
  }
  if (facts.event === 'issue_comment' || facts.event === 'pull_request_review_comment') {
    return `${facts.event}:${act}:${p?.comment?.id ?? deliveryRecordId}`;
  }
  if (facts.event === 'pull_request_review') {
    return `pull_request_review:${act}:${p?.review?.id ?? deliveryRecordId}`;
  }
  if (facts.event === 'push') {
    return `push:${facts.branch ?? ''}:${facts.head_sha ?? deliveryRecordId}`;
  }
  if (facts.event === 'status') {
    return `status:${typeof p?.context === 'string' ? p.context : ''}:${facts.head_sha ?? ''}:${facts.conclusion ?? ''}`;
  }
  if (facts.event === 'deployment_status') {
    return `deployment_status:${p?.deployment?.id ?? deliveryRecordId}:${facts.conclusion ?? ''}`;
  }
  return `${facts.event}:${act}:${facts.run_id ?? ''}:${facts.object_numbers.join(',')}:${facts.head_sha ?? ''}:${facts.branch ?? ''}:${facts.conclusion ?? ''}:${facts.summary}`;
}

export function buildSubscriptionFallbackBatchItem(
  facts: ExtractedWebhookFacts,
  deliveryRecordId: string,
  payload: Json,
  now = Date.now(),
): SubscriptionFallbackBatchItem {
  return {
    dedup_key: batchDedupKey(facts, payload, deliveryRecordId),
    delivery_id: deliveryRecordId,
    received_at: new Date(now).toISOString(),
    webhook_event: facts.event,
    action: facts.action,
    route: facts.route,
    summary: facts.summary,
    ...(facts.run_id != null ? { run_id: facts.run_id } : {}),
    ...(facts.workflow_candidates.length ? { workflow_candidates: facts.workflow_candidates } : {}),
    ...(facts.job_name ? { job_name: facts.job_name } : {}),
    ...(facts.trigger_event ? { trigger_event: facts.trigger_event } : {}),
    ...(facts.created_at_ms != null ? { created_at_ms: facts.created_at_ms } : {}),
    ...(facts.head_sha ? { head_sha: facts.head_sha } : {}),
    ...(facts.branch ? { branch: facts.branch } : {}),
    ...(facts.object_numbers.length ? { object_numbers: facts.object_numbers } : {}),
    ...(facts.conclusion ? { conclusion: facts.conclusion } : {}),
    ...(facts.merged !== null ? { merged: facts.merged } : {}),
    excerpt: compactBatchExcerpt(facts.excerpt),
  };
}

function buildTopLevelBatchFacts(
  batch: SubscriptionFallbackBatchItem[],
  meta: { total_received: number; deduped_count: number; overflow_count: number; first_received_at: string; last_received_at: string },
): SubscriptionFallbackBatchFacts {
  const latest = batch.at(-1)!;
  return {
    coalesced: true,
    batch,
    batch_size: batch.length,
    total_received: meta.total_received,
    deduped_count: meta.deduped_count,
    overflow_count: meta.overflow_count,
    first_received_at: meta.first_received_at,
    last_received_at: meta.last_received_at,
    webhook_event: latest.webhook_event,
    action: latest.action,
    route: latest.route,
    ...(latest.run_id != null ? { run_id: latest.run_id } : {}),
    ...(latest.workflow_candidates?.length ? { workflow_candidates: latest.workflow_candidates } : {}),
    ...(latest.job_name ? { job_name: latest.job_name } : {}),
    ...(latest.trigger_event ? { trigger_event: latest.trigger_event } : {}),
    ...(latest.created_at_ms != null ? { created_at_ms: latest.created_at_ms } : {}),
    ...(latest.head_sha ? { head_sha: latest.head_sha } : {}),
    ...(latest.branch ? { branch: latest.branch } : {}),
    ...(latest.object_numbers?.length ? { object_numbers: latest.object_numbers } : {}),
    ...(latest.conclusion ? { conclusion: latest.conclusion } : {}),
    ...(latest.merged !== undefined ? { merged: latest.merged } : {}),
    ...latest.excerpt,
  };
}

export function createSubscriptionFallbackFacts(
  item: SubscriptionFallbackBatchItem,
  now = Date.now(),
): SubscriptionFallbackBatchFacts {
  const ts = item.received_at || new Date(now).toISOString();
  return buildTopLevelBatchFacts([item], {
    total_received: 1,
    deduped_count: 0,
    overflow_count: 0,
    first_received_at: ts,
    last_received_at: ts,
  });
}

export function mergeSubscriptionFallbackBatch(
  existingFacts: Record<string, any> | null | undefined,
  item: SubscriptionFallbackBatchItem,
  maxBatchSize = globalFallbackConfig.maxBatchSize,
  now = Date.now(),
): SubscriptionFallbackBatchFacts {
  const cap = Math.max(1, Math.floor(maxBatchSize || DEFAULT_SUBSCRIPTION_FALLBACK.maxBatchSize));
  const nowIso = item.received_at || new Date(now).toISOString();
  let batch: SubscriptionFallbackBatchItem[] = [];
  let totalReceived = 0;
  let dedupedCount = 0;
  let overflowCount = 0;
  let firstReceivedAt = nowIso;

  if (existingFacts && Array.isArray(existingFacts.batch) && existingFacts.batch.length > 0) {
    batch = existingFacts.batch.filter((entry: unknown): entry is SubscriptionFallbackBatchItem => !!entry && typeof entry === 'object');
    totalReceived = Number.isFinite(Number(existingFacts.total_received)) ? Number(existingFacts.total_received) : batch.length;
    dedupedCount = Number.isFinite(Number(existingFacts.deduped_count)) ? Number(existingFacts.deduped_count) : 0;
    overflowCount = Number.isFinite(Number(existingFacts.overflow_count)) ? Number(existingFacts.overflow_count) : 0;
    if (typeof existingFacts.first_received_at === 'string' && existingFacts.first_received_at) {
      firstReceivedAt = existingFacts.first_received_at;
    }
  } else if (existingFacts && typeof existingFacts.webhook_event === 'string' && existingFacts.webhook_event) {
    const legacySig = signalFromFactsRecord(existingFacts);
    if (legacySig) {
      batch = [{
        dedup_key: `legacy:${legacySig.event}:${legacySig.action ?? ''}:${legacySig.run_id ?? ''}:${legacySig.object_numbers.join(',')}`,
        delivery_id: String(existingFacts.delivery_id ?? 'legacy'),
        received_at: nowIso,
        webhook_event: legacySig.event,
        action: legacySig.action,
        route: String(existingFacts.route ?? (legacySig.event + (legacySig.action ? '.' + legacySig.action : ''))),
        summary: String(existingFacts.summary ?? existingFacts.route ?? legacySig.event),
        ...(legacySig.run_id != null ? { run_id: legacySig.run_id } : {}),
        ...(legacySig.workflow_candidates?.length ? { workflow_candidates: legacySig.workflow_candidates } : {}),
        ...(legacySig.job_name ? { job_name: legacySig.job_name } : {}),
        ...(legacySig.trigger_event ? { trigger_event: legacySig.trigger_event } : {}),
        ...(legacySig.created_at_ms != null ? { created_at_ms: legacySig.created_at_ms } : {}),
        ...(legacySig.head_sha ? { head_sha: legacySig.head_sha } : {}),
        ...(legacySig.branch ? { branch: legacySig.branch } : {}),
        ...(legacySig.object_numbers.length ? { object_numbers: legacySig.object_numbers } : {}),
        ...(legacySig.conclusion ? { conclusion: legacySig.conclusion } : {}),
        ...(typeof legacySig.merged === 'boolean' ? { merged: legacySig.merged } : {}),
        excerpt: existingFacts,
      }];
      totalReceived = 1;
    }
  }

  const dupIdx = batch.findIndex(entry => entry.dedup_key === item.dedup_key);
  if (dupIdx >= 0) {
    batch = [...batch.slice(0, dupIdx), ...batch.slice(dupIdx + 1), item];
    dedupedCount += 1;
  } else {
    batch = [...batch, item];
  }
  totalReceived += 1;

  if (batch.length > cap) {
    const evicted = batch.length - cap;
    batch = batch.slice(-cap);
    overflowCount += evicted;
  }

  return buildTopLevelBatchFacts(batch, {
    total_received: totalReceived,
    deduped_count: dedupedCount,
    overflow_count: overflowCount,
    first_received_at: firstReceivedAt,
    last_received_at: nowIso,
  });
}

export function formatSubscriptionFallbackSummary(facts: SubscriptionFallbackBatchFacts): string {
  const latest = facts.batch.at(-1);
  const latestSummary = latest?.summary ?? facts.route;
  if (facts.total_received <= 1) {
    return `订阅事件核对：${latestSummary}`.slice(0, 300);
  }
  const overflow = facts.overflow_count > 0 ? `，溢出 ${facts.overflow_count} 条` : '';
  return `订阅事件核对（聚合 ${facts.batch.length} 条${overflow}，共 ${facts.total_received} 次投递）：最新 ${latestSummary}`.slice(0, 300);
}

/**
 * Withdraws every pending timer of a task; used when the task moves again for another reason. Runs in the caller's
 * transaction (`sql`) so it observes the subscription state that same transaction just wrote.
 */
export async function cancelScheduledWakeups(
  store: Store,
  taskId: string,
  wakeReason: EventWakeReason = 'task_resumed',
  now = Date.now(),
  sql: Queryable = store.pg.sql,
): Promise<string[]> {
  const at = new Date(now);
  const timers = await scheduledWakeups(store, taskId, sql);
  for (const timer of timers) {
    await sql`UPDATE event_subscriptions SET state='cancelled', wake_reason=${wakeReason}, updated_at=${at}, resolved_at=${at}
      WHERE id=${timer.id} AND state='active'`;
  }
  return timers.map(timer => timer.id);
}

/** The active timers of a task, read in the caller's transaction when it has one (schedule and cancel lock the task first). */
export async function scheduledWakeups(store: Store, taskId: string, sql: Queryable = store.pg.sql): Promise<EventSubscriptionView[]> {
  return views(await sql`SELECT * FROM event_subscriptions WHERE task_id=${taskId} AND state='active'`).filter(isScheduledWakeup);
}

/**
 * Records a wakeup in the task's input and, for a task parked in waiting_event, queues it again; true when it was queued.
 * The task row is locked while its input is rewritten. onlyWaiting: change nothing unless the task waits in waiting_event.
 */
function wakeTaskFromSubscription(
  store: Store,
  taskId: string,
  wakeup: {
    subscription_id: string;
    wake_reason: EventWakeReason;
    woken_at: string;
    delivery_id: string | null;
    event: string | null;
    action: string | null;
    summary: string;
    note: string | null;
    hints: EventSubscriptionHints;
    payload_excerpt: Record<string, unknown> | null;
  },
  onlyWaiting = false,
): Promise<boolean> {
  return store.pg.transaction(async sql => {
    const [locked] = await sql`SELECT * FROM tasks WHERE id=${taskId} FOR UPDATE`;
    if (!locked) return false;
    const task = oldRow(locked);
    if (onlyWaiting && task.status !== 'waiting_event') return false;
    let input: Record<string, any> = {};
    try { input = taskInput(store, task.input); } catch { input = {}; }
    const existingWakeups = Array.isArray(input.event_wakeups) ? input.event_wakeups : [];
    const nextWakeups = [...existingWakeups, wakeup].slice(-20);
    store.audit('framework', 'task.event_woken', wakeup.subscription_id, String(task.repository_id));
    await updateTask(store, taskId, { input: await storedInput(store, { ...input, event_wakeups: nextWakeups }, String(task.repository_id)), updated_at: wakeup.woken_at });

    await traceEvent(
      store,
      String(task.id),
      'event_woken',
      wakeup,
      null,
      'framework',
    );
    await insertTaskLog(
      store,
      task,
      JSON.stringify({
        type: 'event_wakeup',
        subscription_id: wakeup.subscription_id,
        wake_reason: wakeup.wake_reason,
        event: wakeup.event,
        action: wakeup.action,
        detail:
          wakeup.wake_reason === 'scheduled'
            ? `定时唤醒到点，任务恢复执行：${wakeup.summary}`
            : wakeup.wake_reason === 'timeout'
            ? `事件订阅已达超时时间，自动唤醒任务核对最新状态：${wakeup.summary}`
            : wakeup.wake_reason === 'manager_assigned'
              ? `Manager 将仓库事件关联到该订阅并唤醒任务：${wakeup.summary}`
              : wakeup.wake_reason === 'operator_cancelled'
                ? wakeup.summary
                : `命中订阅事件，自动唤醒任务继续执行：${wakeup.summary}`,
      }),
    );

    // Only transition to queued immediately if the task is currently parked in waiting_event.
    // If the task is still tearing down its runner (status='running') or already queued/running,
    // TaskEngine.run catch & resumeExpiredEventSubscriptions will observe the wakeup cleanly.
    if (task.status === 'waiting_event') {
      const targetPhase = task.phase === 'prepare' ? 'prepare' : 'model';
      const resumed = await updateTask(store, taskId, {
        status: 'queued',
        phase: targetPhase,
        error_code: null,
        next_run_at: 0,
        wait_count: 0,
        attempt: expr(sql => sql`attempt+1`),
        updated_at: wakeup.woken_at,
      }, sql => sql`status='waiting_event'`);
      if (!resumed) return false;
      // The task is moving again: a timer still pending has nothing left to wake, and leaving it active would later
      // log a wakeup that never happened. The timer that did the waking is already `timed_out` and is not touched.
      await cancelScheduledWakeups(store, taskId, 'task_resumed', Date.parse(wakeup.woken_at) || Date.now(), sql);
      return true;
    }
    return false;
  });
}

export async function matchWebhookSubscriptions(
  store: Store,
  repositoryId: string,
  event: string,
  payload: Json,
  deliveryRecordId: string,
  now = (globalFallbackConfig.now ?? Date.now)(),
  options: { normalized?: NormalizedWebhookContext | null } = {},
): Promise<{ matched: string[]; tasksWoken: string[] }> {
  if (await isBotCommentEcho(store, repositoryId, event, payload)) {
    return { matched: [], tasksWoken: [] };
  }
  const activeRows = views(await store.pg.sql`SELECT * FROM event_subscriptions WHERE repository_id=${repositoryId} AND state='active'
    AND timeout_at>${now} AND events <> '[]' ORDER BY created_at, seq`);
  if (!activeRows.length) return { matched: [], tasksWoken: [] };

  const facts = options.normalized
    ? extractWebhookSubscriptionFactsFromContext(options.normalized)
    : extractWebhookSubscriptionFacts(
        event,
        payload,
        event === 'workflow_job' ? await resolveWorkflowJobMetadata(store, repositoryId, payload) : undefined,
      );
  const matched: string[] = [];
  const tasksWoken = new Set<string>();
  const nowIso = new Date(now).toISOString();

  for (const sub of activeRows) {
    if (!subscriptionDirectlyMatches(sub, facts, now)) continue;
    const outcome = await store.pg.transaction(async sql => {
      const [task] = await sql`SELECT id,status FROM tasks WHERE id=${sub.task_id} AND repository_id=${repositoryId} FOR UPDATE`;
      if (!task || terminalStatuses.includes(String(task.status))) {
        await sql`UPDATE event_subscriptions SET state='cancelled', wake_reason='task_inactive', updated_at=${new Date(now)}, resolved_at=${new Date(now)}
          WHERE id=${sub.id} AND state='active'`;
        return null;
      }
      const changed = await sql`UPDATE event_subscriptions
        SET state='matched', wake_reason='webhook_matched', matched_delivery_id=${deliveryRecordId}, matched_event=${facts.route},
          matched_summary=${facts.summary}, updated_at=${new Date(now)}, resolved_at=${new Date(now)}
        WHERE id=${sub.id} AND state='active'`;
      if (!changed.count) return null;
      return wakeTaskFromSubscription(store, sub.task_id, {
        subscription_id: sub.id,
        wake_reason: 'webhook_matched',
        woken_at: nowIso,
        delivery_id: deliveryRecordId,
        event: facts.event,
        action: facts.action,
        summary: facts.summary,
        note: sub.note || null,
        hints: sub.hints,
        payload_excerpt: facts.excerpt,
      });
    });
    if (outcome === null) continue;
    matched.push(sub.id);
    if (outcome) tasksWoken.add(sub.task_id);
  }

  if (tasksWoken.size) notifyWake();
  return { matched, tasksWoken: [...tasksWoken] };
}

export async function shouldFallbackWebhookToManager(
  store: Store,
  repositoryId: string,
  event: string,
  payload: Json,
  now = (globalFallbackConfig.now ?? Date.now)(),
  options: { normalized?: NormalizedWebhookContext | null } = {},
): Promise<boolean> {
  const cfg = globalFallbackConfig;
  const activeRows = views(await store.pg.sql`SELECT s.* FROM event_subscriptions s
    JOIN tasks t ON t.id = s.task_id
    WHERE s.repository_id=${repositoryId} AND s.state='active' AND s.timeout_at>${now}
      AND s.events <> '[]'
      AND t.status = ANY(${[...subscriptionActiveTaskStatuses]}::text[])`)
    .filter(sub => !isScheduledWakeup(sub) && sub.events.length > 0 && !isExactKeySubscription(sub) && subscriptionHasFallbackBudget(sub, cfg));
  if (!activeRows.length) return false;

  const normalizedEvent = options.normalized?.normalizedEvent ?? normalizeWebhookEvent(event);
  if (!activeRows.some(sub => sub.events.includes('*') || sub.events.includes(normalizedEvent))) {
    return false;
  }
  if (await isBotCommentEcho(store, repositoryId, event, payload)) return false;

  const facts = options.normalized
    ? extractWebhookSubscriptionFactsFromContext(options.normalized)
    : extractWebhookSubscriptionFacts(
        event,
        payload,
        normalizedEvent === 'workflow_job' ? await resolveWorkflowJobMetadata(store, repositoryId, payload) : undefined,
      );
  const signal = factsToFallbackSignal(facts);
  return activeRows.some(sub => subscriptionMatchesFallback(sub, signal));
}

export async function activeRepositorySubscriptions(
  store: Store,
  repositoryId: string,
  now = (globalFallbackConfig.now ?? Date.now)(),
  filterSignal?: SubscriptionFallbackSignal | SubscriptionFallbackSignal[] | null,
) {
  const cfg = globalFallbackConfig;
  const signals = filterSignal == null
    ? null
    : (Array.isArray(filterSignal) ? filterSignal : [filterSignal]);
  const rows = oldShape(await store.pg.sql`SELECT s.*, t.summary AS task_summary, t.status AS task_status, t.kind AS task_kind
    FROM event_subscriptions s JOIN tasks t ON t.id = s.task_id
    WHERE s.repository_id=${repositoryId} AND s.state='active' AND s.timeout_at>${now}
      AND s.events <> '[]'
      AND t.status = ANY(${[...subscriptionActiveTaskStatuses]}::text[])
    ORDER BY s.created_at, s.seq`) as Row[];
  const out = [];
  for (const row of rows) {
    const parsed = parseRow(row);
    if (isScheduledWakeup(parsed) || parsed.events.length === 0) continue;
    if (signals !== null) {
      if (isExactKeySubscription(parsed) || !subscriptionHasFallbackBudget(parsed, cfg)) continue;
      if (!signals.length || !signals.some(sig => subscriptionMatchesFallback(parsed, sig))) continue;
    }
    out.push({
      subscription_id: parsed.id,
      task_id: parsed.task_id,
      task_kind: String(row.task_kind),
      task_status: String(row.task_status),
      task_summary: String(row.task_summary).slice(0, 200),
      object: parsed.object_number ? { type: parsed.object_type, number: parsed.object_number } : null,
      events: parsed.events,
      hints: parsed.hints,
      note: parsed.note || null,
      fallback_eval_count: parsed.fallback_eval_count,
      timeout_at: new Date(parsed.timeout_at).toISOString(),
      created_at: parsed.created_at,
    });
    if (out.length >= 30) break;
  }
  return out;
}

export async function listRepositorySubscriptionsForManager(store: Store, repositoryId: string, rawArgs: unknown): Promise<Json> {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
  if (Object.keys(args).some(k => !['state', 'task_id'].includes(k))) return { error: 'invalid_arguments' };
  const stateFilter = args.state === 'all' ? 'all' : 'active';
  const taskId = typeof args.task_id === 'string' && args.task_id.trim() ? args.task_id.trim() : null;

  const sql = store.pg.sql;
  const rows = oldShape(await sql`SELECT s.*, t.summary AS task_summary, t.status AS task_status, t.kind AS task_kind
    FROM event_subscriptions s JOIN tasks t ON t.id = s.task_id
    WHERE s.repository_id=${repositoryId}
      ${stateFilter === 'active' ? sql`AND s.state='active' AND s.timeout_at>${(globalFallbackConfig.now ?? Date.now)()}` : sql``}
      ${taskId ? sql`AND s.task_id=${taskId}` : sql``}
    ORDER BY CASE WHEN s.state='active' THEN 0 ELSE 1 END, s.created_at DESC, s.seq DESC
    LIMIT 50`) as Row[];
  return {
    subscriptions: rows.map(row => {
      const parsed = parseRow(row);
      return {
        subscription_id: parsed.id,
        task_id: parsed.task_id,
        task_kind: String(row.task_kind),
        task_status: String(row.task_status),
        task_summary: String(row.task_summary).slice(0, 200),
        state: parsed.state,
        events: parsed.events,
        hints: parsed.hints,
        note: parsed.note || null,
        fallback_eval_count: parsed.fallback_eval_count,
        timeout_at: new Date(parsed.timeout_at).toISOString(),
        wake_reason: parsed.wake_reason,
        matched_event: parsed.matched_event,
        created_at: parsed.created_at,
        resolved_at: parsed.resolved_at,
      };
    }),
  };
}

/**
 * The Manager continues a task with a dispatch event: the task's active subscriptions matching the event (else its
 * oldest one) resolve and wake it, in the caller's transaction when it has one (the dispatch decision's).
 */
export async function resolveSubscriptionsByManager(store: Store, taskId: string, dispatchEvent: Row, reason: string): Promise<boolean> {
  const now = new Date(), nowIso = now.toISOString();
  let eventFacts: Record<string, unknown> = {};
  try { eventFacts = JSON.parse(String(dispatchEvent.facts || '{}')); } catch { eventFacts = {}; }
  const batchItems: SubscriptionFallbackBatchItem[] = Array.isArray((eventFacts as any)?.batch)
    ? ((eventFacts as any).batch as unknown[]).filter((item): item is SubscriptionFallbackBatchItem => !!item && typeof item === 'object')
    : [];
  const outcome = await store.pg.transaction(async sql => {
    const [task] = await sql`SELECT status FROM tasks WHERE id=${taskId} FOR UPDATE`;
    if (!task) return { resolved: false, woke: false };
    const active = views(await sql`SELECT * FROM event_subscriptions WHERE task_id=${taskId} AND state='active' ORDER BY created_at, seq FOR UPDATE`);

    if (active.length) {
      const normalizedFamily = (raw: unknown): string | null => {
        if (typeof raw !== 'string') return null;
        const head = raw.trim().split('.')[0] ?? '';
        return normalizeEventName(head);
      };
      const matchedItemBySub = new Map<string, SubscriptionFallbackBatchItem>();
      let matching: EventSubscriptionView[] = [];
      if (batchItems.length > 0) {
        // For coalesced subscription.check batches, match each active subscription against the newest satisfying batch
        // item (preferring strict fallback match, then coarse event-family match) so each task receives its own item.
        const newestFirst = [...batchItems].reverse();
        for (const sub of active) {
          if (isScheduledWakeup(sub) || sub.events.length === 0) continue;
          const strictItem = newestFirst.find(item => {
            const sig = signalFromFactsRecord(item as Record<string, any>);
            return sig !== null && subscriptionMatchesFallback(sub, sig);
          });
          const familyItem = strictItem ?? newestFirst.find(item => {
            const fam = normalizedFamily(item.webhook_event);
            return fam !== null && (sub.events.includes('*') || sub.events.includes(fam));
          });
          if (familyItem) {
            matching.push(sub);
            matchedItemBySub.set(sub.id, familyItem);
          }
        }
      } else {
        // Prefer subscriptions whose event type matches the real webhook event (or the dispatch event family for synthetic
        // control-plane events like `pull_request.patrol` whose `facts.event` is `'bot_pr_patrol'`), else resolve the oldest active subscription.
        const eventCandidates = [
          normalizedFamily((eventFacts as any)?.webhook_event),
          dispatchEvent.source === 'github' ? normalizedFamily((eventFacts as any)?.event) : null,
          normalizedFamily(dispatchEvent.type),
        ].filter((value, index, list): value is string => !!value && list.indexOf(value) === index);
        for (const candidate of eventCandidates) {
          matching = active.filter(s => s.events.includes('*') || s.events.includes(candidate));
          if (matching.length) break;
        }
      }
      const nonTimers = active.filter(s => !isScheduledWakeup(s) && s.events.length > 0);
      const targets = matching.length ? matching : nonTimers.length ? [nonTimers[0]!] : [active[0]!];
      for (const sub of targets) {
        const item = matchedItemBySub.get(sub.id) ?? batchItems.at(-1) ?? null;
        const matchedDeliveryId = item?.delivery_id ?? (dispatchEvent.delivery_id ? String(dispatchEvent.delivery_id) : null);
        const matchedEvent = item?.route ?? String(dispatchEvent.type);
        const matchedSummary = (item?.summary ?? String(dispatchEvent.summary)).slice(0, 300);
        const wakeAction = item ? item.action : (typeof (eventFacts as any)?.action === 'string' ? String((eventFacts as any).action) : null);
        const wakeEvent = item?.webhook_event ?? String(dispatchEvent.type);
        const wakeExcerpt = item?.excerpt ?? eventFacts;
        await sql`UPDATE event_subscriptions
          SET state='matched', wake_reason='manager_assigned', matched_delivery_id=${matchedDeliveryId},
            matched_event=${matchedEvent}, matched_summary=${matchedSummary},
            updated_at=${now}, resolved_at=${now}
          WHERE id=${sub.id} AND state='active'`;
        await wakeTaskFromSubscription(store, taskId, {
          subscription_id: sub.id,
          wake_reason: 'manager_assigned',
          woken_at: nowIso,
          delivery_id: matchedDeliveryId,
          event: wakeEvent,
          action: wakeAction,
          summary: `${matchedSummary}（Manager：${reason.slice(0, 200)}）`,
          note: sub.note || null,
          hints: sub.hints,
          payload_excerpt: wakeExcerpt,
        });
      }
      const [fresh] = await sql`SELECT status FROM tasks WHERE id=${taskId}`;
      return { resolved: true, woke: fresh?.status === 'queued' };
    }

    if (task.status === 'waiting_event') {
      const woke = await wakeTaskFromSubscription(store, taskId, {
        subscription_id: 'manager:' + String(dispatchEvent.id),
        wake_reason: 'manager_assigned',
        woken_at: nowIso,
        delivery_id: dispatchEvent.delivery_id ? String(dispatchEvent.delivery_id) : null,
        event: String(dispatchEvent.type),
        action: null,
        summary: `${String(dispatchEvent.summary)}（Manager：${reason.slice(0, 200)}）`,
        note: null,
        hints: {},
        payload_excerpt: eventFacts,
      }, true);
      return { resolved: woke, woke };
    }
    return { resolved: false, woke: false };
  });
  // The engine looks for the queued task once the transaction that queued it committed.
  if (outcome.woke) await store.pg.afterCommit(notifyWake);
  return outcome.resolved;
}

/** Resolves the subscriptions a dispatch decision of the SQLite version handed off (`subscriptions` handoffs). */
export async function resolveHandedOffSubscriptions(store: Store, ids: string[], event: Row, at: string): Promise<void> {
  await store.pg.sql`UPDATE event_subscriptions SET state='matched', wake_reason='manager_assigned', matched_delivery_id=${event.delivery_id ?? null},
    matched_event=${String(event.type)}, matched_summary=${String(event.summary).slice(0, 300)}, updated_at=${new Date(at)}, resolved_at=${new Date(at)}
    WHERE id = ANY(${ids}::text[]) AND state='active'`;
}

export async function resumeExpiredEventSubscriptions(store: Store, active: (taskId: string) => boolean, now = Date.now()): Promise<string[]> {
  const woken: string[] = [];
  const nowIso = new Date(now).toISOString();

  const expired = views(await store.pg.sql`SELECT * FROM event_subscriptions WHERE state='active' AND timeout_at<=${now}
    ORDER BY timeout_at, seq LIMIT 100`);

  for (const sub of expired) {
    if (active(sub.task_id)) continue;
    const woke = await store.pg.transaction(async sql => {
      const [task] = await sql`SELECT id,status FROM tasks WHERE id=${sub.task_id} FOR UPDATE`;
      // A timer is an event subscription with no event filter and its own marker (#39).
      const scheduled = isScheduledWakeup(sub);
      if (!task || terminalStatuses.includes(String(task.status))) {
        await sql`UPDATE event_subscriptions SET state='cancelled', wake_reason='task_inactive', updated_at=${new Date(now)}, resolved_at=${new Date(now)}
          WHERE id=${sub.id} AND state='active'`;
        return false;
      }
      // The task already resumed for another reason (webhook, Manager, a manual resume): cancel the timer instead of
      // recording a wakeup that did not happen.
      if (scheduled && String(task.status) !== 'waiting_event') {
        await sql`UPDATE event_subscriptions SET state='cancelled', wake_reason='task_resumed', updated_at=${new Date(now)}, resolved_at=${new Date(now)}
          WHERE id=${sub.id} AND state='active'`;
        return false;
      }
      // A timer is not a fallback for a missing event: it is the reason the task waited, so it wakes with its own
      // reason and summary instead of reporting an event that never arrived (#39).
      const changed = await sql`UPDATE event_subscriptions
        SET state='timed_out', wake_reason=${scheduled ? 'scheduled' : 'timeout'},
          matched_summary=${scheduled ? '定时唤醒到点' : `等待 ${sub.events.join('/')} 超时`},
          updated_at=${new Date(now)}, resolved_at=${new Date(now)}
        WHERE id=${sub.id} AND state='active'`;
      if (!changed.count) return false;
      return wakeTaskFromSubscription(store, sub.task_id, {
        subscription_id: sub.id,
        wake_reason: scheduled ? 'scheduled' : 'timeout',
        woken_at: nowIso,
        delivery_id: null,
        event: sub.events[0] ?? null,
        action: null,
        summary: formatSubscriptionWaitSummary(sub),
        note: sub.note || null,
        hints: sub.hints,
        payload_excerpt: null,
      });
    });
    if (woke) woken.push(sub.task_id);
  }

  // Safety net: if a webhook matched while a task was still finishing its runner teardown into waiting_event,
  // resume any waiting_event task that no longer holds an active subscription.
  const stranded = (await store.pg.sql`SELECT t.id FROM tasks t WHERE t.status='waiting_event'
    AND NOT EXISTS (SELECT 1 FROM event_subscriptions s WHERE s.task_id=t.id AND s.state='active') LIMIT 100`).map(row => String(row.id));
  for (const id of stranded) {
    if (active(id)) continue;
    const resumed = await updateTask(store, id, {
      status: 'queued',
      phase: expr(sql => sql`CASE WHEN phase='prepare' THEN 'prepare' ELSE 'model' END`),
      error_code: null,
      next_run_at: 0,
      wait_count: 0,
      attempt: expr(sql => sql`attempt+1`),
      updated_at: nowIso,
    }, sql => sql`status='waiting_event'`);
    if (resumed) woken.push(id);
  }

  return woken;
}

/** Deletes a repository's resolved subscriptions older than `beforeIso`, oldest first, at most `limit` at a time. */
export async function pruneEventSubscriptions(store: Store, repositoryId: string, beforeIso: string, limit = 500): Promise<number> {
  return (await store.pg.sql`DELETE FROM event_subscriptions WHERE id IN (
      SELECT id FROM event_subscriptions WHERE repository_id=${repositoryId} AND state<>'active' AND COALESCE(resolved_at, updated_at)<${new Date(beforeIso)}
      ORDER BY updated_at LIMIT ${limit})`).count;
}
