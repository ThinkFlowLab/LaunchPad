import type { Store, Row } from '../storage/database.js';
import { randomId, type Json } from '../core/security.js';
import { stop } from '../agent/common.js';
import { traceEvent } from './trace.js';
import { insertTaskLog, storedInput, taskInput } from '../storage/payloads.js';
import {
  buildNormalizedWebhookContext,
  createNormalizedWebhookContextFromPayload,
  type NormalizedWebhookContext,
} from '../events/webhook-intake.js';
import {
  buildNormalizedWebhookExcerpt,
  formatTaskWaitFilterDiagnostic,
  matchTaskWaitSubscriptions,
  parseTaskWaitFilterDiagnostic,
  summarizeNormalizedWebhook,
  TASK_WAIT_SCRIPT_LIMITS,
  type TaskWaitFilterDiagnostic,
  type TaskWaitHints,
} from '../events/matcher.js';
import { validateFilterScript } from '../events/sandbox.js';
import { EVENT_FILTER_LIMITS } from '../events/types.js';
import { expr, updateTask } from './repo/tasks.js';
import { oldRow } from './repo/shape.js';
import { repositoryActor } from './repo/reads.js';
import { oldShape } from '../db/old-sql.js';
import type { Queryable } from '../db/database.js';

export type EventSubscriptionState = 'active' | 'matched' | 'timed_out' | 'cancelled';
export type EventWakeReason =
  | 'webhook_matched'
  | 'webhook_script_matched'
  | 'manager_assigned'
  | 'timeout'
  | 'operator_cancelled'
  | 'scheduled'
  | 'task_resumed';

export type EventSubscriptionHints = TaskWaitHints;

export interface EventSubscriptionView {
  id: string;
  repository_id: string;
  task_id: string;
  thread_key: string | null;
  object_type: string | null;
  object_number: number | null;
  events: string[];
  hints: EventSubscriptionHints;
  filter_script: string | null;
  last_filter_error: string | null;
  note: string;
  state: EventSubscriptionState;
  timeout_at: number;
  wake_reason: string | null;
  matched_delivery_id: string | null;
  matched_event: string | null;
  matched_summary: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

let wakeCallback: (() => void) | null = null;
export const onSubscriptionWake = (callback: (() => void) | null) => {
  wakeCallback = callback;
};
const notifyWake = (store: Store) => {
  if (wakeCallback) store.pg.outside(() => queueMicrotask(() => wakeCallback?.()));
};

// The PostgreSQL trigger event_subscriptions_task_ended (db/migrations/control/0016) names the same statuses.
export const terminalStatuses = ['succeeded', 'pr_opened', 'completed', 'cancelled', 'superseded', 'failed'];

const defaultTimeoutSeconds = 1800;
const minTimeoutSeconds = 5;
const maxTimeoutSeconds = 7 * 86400;
const minTimerSeconds = 300;
const maxConsecutiveTimers = 3;
const maxActivePerTask = 10;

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
  job_name: { type: 'string', maxLength: 240, description: 'Optional workflow_job name (supports * / ? wildcards) when subscribing to workflow_job completions.' },
  trigger_event: { type: 'string', maxLength: 80, description: 'Optional GitHub triggering event of workflow_run (e.g. "workflow_dispatch", "schedule", "push").' },
  created_after: { anyOf: [{ type: 'string', maxLength: 64 }, { type: 'integer', minimum: 1 }], description: 'Optional ISO-8601 timestamp or epoch ms (such as dispatched_at from dispatch_workflow) so only runs created on or after this timestamp match.' },
  head_sha: { type: 'string', maxLength: 64, description: 'Optional commit SHA or prefix.' },
  branch: { type: 'string', maxLength: 240, description: 'Optional branch name (without refs/heads/).' },
  object_number: { type: 'integer', minimum: 1, description: 'Optional Issue or PR number.' },
  action: { type: 'string', maxLength: 80, description: 'Optional webhook action (defaults to "completed" for workflow_run/workflow_job/check_suite/check_run when omitted; pull_request action "merged" matches closed with merged=true).' },
  conclusion: { type: 'string', maxLength: 80, description: 'Optional expected conclusion (e.g. success, failure).' },
};

export const eventSubscriptionTools = [
  fn(
    'subscribe_event',
    `Wait without polling. A matching webhook or timeout resumes this task deterministically (the platform never calls Manager AI to guess vague subscriptions). Use structured hints (run_id, workflow, job_name, head_sha, branch, object_number, action, conclusion) for exact matching, and optional filter_script (QuickJS WASM sandbox) for complex conditions. Use events:[] with only note and timeout_seconds for a one-shot timer (minimum ${minTimerSeconds}s, at most ${maxConsecutiveTimers} consecutive timer wakes). Active waits block final delivery until resolved or cancelled.`,
    {
      events: {
        type: 'array',
        minItems: 0,
        maxItems: 10,
        items: { type: 'string', maxLength: 80 },
        description: 'Coarse GitHub webhook event types to watch, such as ["workflow_run"], ["workflow_job"], ["check_suite", "check_run"], ["pull_request"], ["issue_comment"], ["issues"], ["push"], ["deployment_status"], or ["status"].',
      },
      ...hintProperties,
      hints: {
        type: 'object',
        description: 'Optional structured matching hints object (same optional keys as top-level: run_id, workflow, job_name, trigger_event, created_after, head_sha, branch, object_number, action, conclusion, or extra context keys).',
      },
      filter_script: {
        type: 'string',
        maxLength: EVENT_FILTER_LIMITS.max_script_bytes,
        description: `Optional deterministic JavaScript filter run inside an isolated QuickJS WASM sandbox (<= ${EVENT_FILTER_LIMITS.max_script_bytes} bytes, 16 MiB memory, ${TASK_WAIT_SCRIPT_LIMITS.timeout_ms}ms timeout, zero I/O) after coarse events/hints match. Must define \`function filter(event, helpers)\` returning \`{ decision: "match" | "ignore" | "unknown", reason: string }\`, where \`event\` is the Draft 2020-12 CanonicalEventEnvelope (\`event.event_type\`, \`event.actor\`, \`event.project\`, \`event.data\`). Use structured parameters for exact keys and filter_script for complex conditions (for example matching dynamic display_title or comment text). Unknown or error results never invoke Manager AI; diagnostics are recorded in last_filter_error and delivered on timeout.`,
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
    'List event subscriptions registered by this task (active and recent resolved) together with any received wakeup events and filter_script diagnostics.',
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

export const eventSubscriptionInstructions =
  ' When waiting for an external GitHub event (such as an Actions workflow_run or check_suite to finish after workflow_dispatch or rerun, or a PR/comment update), never sleep or poll in a loop: call subscribe_event with the coarse event type(s), exact structured hints (run_id, workflow, job_name, head_sha, branch, object_number, action, conclusion) — or an optional QuickJS filter_script for complex matching rules — plus note and timeout_seconds to release the execution slot cleanly. The platform matches task waits deterministically without Manager AI guessing. If woken with wake_reason="timeout", inspect any last_filter_error diagnostic and use github_read and read_job_log to verify actual state on GitHub before deciding whether to adjust filters/subscribe again, retry, or finish.';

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
    filter_script: typeof row.filter_script === 'string' && row.filter_script.trim() ? row.filter_script : null,
    last_filter_error: typeof row.last_filter_error === 'string' && row.last_filter_error.trim() ? row.last_filter_error : null,
    note: String(row.note ?? ''),
    state: String(row.state) as EventSubscriptionState,
    timeout_at: Number(row.timeout_at),
    wake_reason: row.wake_reason ? String(row.wake_reason) : null,
    matched_delivery_id: row.matched_delivery_id ? String(row.matched_delivery_id) : null,
    matched_event: row.matched_event ? String(row.matched_event) : null,
    matched_summary: row.matched_summary ? String(row.matched_summary) : null,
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

function sanitizeHints(rawArgs: Record<string, unknown>): { hints: EventSubscriptionHints } | { error: string; detail: string } {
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

function compactScriptPreview(script: string, maxChars = 240): string {
  const collapsed = script.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1)}…`;
}

function summarizeSubscriptionForPrompt(sub: EventSubscriptionView): Record<string, unknown> {
  const { filter_script, ...rest } = sub;
  return {
    ...rest,
    has_filter_script: Boolean(filter_script),
    filter_script_bytes: filter_script ? Buffer.byteLength(filter_script, 'utf8') : 0,
    filter_script_preview: filter_script ? compactScriptPreview(filter_script, 240) : null,
  };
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
  const managerAssigned = latest?.wake_reason === 'manager_assigned';
  const hasFilterDiagnostic = Boolean(
    latest?.filter_error
    || subs.some(s => Boolean(s.last_filter_error)),
  );
  return {
    instruction: scheduled && latest.hints?.agent_timer === true
      ? 'Your one-shot timer fired. Read the wakeup note and verify current state before continuing.'
      : scheduled
      ? 'A scheduled wakeup arranged by a person woke this task at the arranged time. Inspect the current state of the work (CI, pull request, discussion) before deciding how to continue; do not assume anything changed while it waited.'
      : managerAssigned
      ? 'A new dispatch event on this object resumed this waiting task (see wakeups and merged updates). Inspect the latest discussion or state before continuing.'
      : timedOut
      ? 'One or more event subscriptions timed out before a matching webhook arrived. Do not assume the external workflow or action succeeded or failed: use github_read and read_job_log to inspect the actual current state on GitHub, then decide whether to subscribe again, retry, or finish and report.'
        + (hasFilterDiagnostic ? ' Also inspect filter_error / last_filter_error (and call list_event_subscriptions if you need the full filter_script source) to see why filter_script returned unknown or error, and fix the script or use structured hints if re-subscribing.' : '')
      : wakeups.length
        ? 'Subscribed repository event(s) woke this task (see wakeups). Inspect actual outcome, logs or artifacts as needed and continue the task.'
        : 'Current event subscriptions registered on this task.',
    active: subs.filter(s => s.state === 'active').map(summarizeSubscriptionForPrompt),
    recent: subs.filter(s => s.state !== 'active').slice(0, 10).map(summarizeSubscriptionForPrompt),
    wakeups: wakeups.slice(-10),
  };
}

export async function executeTaskSubscriptionTool(
  store: Store,
  task: Row,
  name: string,
  rawArgs: unknown,
  options: { actor?: string; log?: (entry: any) => void; now?: number } = {},
): Promise<any> {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? { ...(rawArgs as Record<string, unknown>) } : null;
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

  const allowedKeys = new Set([
    'events',
    'hints',
    'filter_script',
    'note',
    'timeout_seconds',
    'release_slot',
    'run_id',
    'workflow',
    'job_name',
    'trigger_event',
    'created_after',
    'head_sha',
    'branch',
    'object_number',
    'action',
    'conclusion',
  ]);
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

  let filterScript: string | null = null;
  if (args.filter_script !== undefined && args.filter_script !== null) {
    if (typeof args.filter_script !== 'string') {
      return { error: 'invalid_arguments', detail: 'filter_script must be a string when provided.' };
    }
    if (args.filter_script.trim()) {
      // Validate strictly inside isolated QuickJS WASM sandbox outside any DB transaction/lock.
      const validation = await validateFilterScript(args.filter_script, { timeoutMs: TASK_WAIT_SCRIPT_LIMITS.timeout_ms });
      if (!validation.valid) {
        return {
          error: 'invalid_filter_script',
          error_code: validation.error_code ?? 'syntax_error',
          detail: validation.reason ?? 'Filter script validation failed.',
          line: validation.line ?? null,
          column: validation.column ?? null,
        };
      }
      filterScript = args.filter_script;
    }
  }

  const nowMs = options.now ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const timeoutAt = nowMs + timeoutSeconds * 1000;
  const meta = inferTaskObject(task);
  const eventsJson = JSON.stringify(events);
  const hintsJson = JSON.stringify(hints);
  const filterScriptKey = filterScript ?? '';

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
      AND events=${eventsJson} AND hints=${hintsJson} AND COALESCE(filter_script, '')=${filterScriptKey} AND note=${note} ORDER BY seq LIMIT 1`);
    if (duplicate) {
      await sql`UPDATE event_subscriptions SET timeout_at=${timeoutAt}, updated_at=${new Date(nowMs)} WHERE id=${duplicate.id}`;
      store.audit(actor, 'task.event_subscribed', duplicate.id, String(task.repository_id));
      const trace = releaseSlot
        ? {
            subscription_id: duplicate.id,
            events,
            hints,
            has_filter_script: Boolean(filterScript),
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
        id, repository_id, task_id, thread_key, object_type, object_number, events, hints, filter_script, note, state, timeout_at, created_by, created_at, updated_at
      ) VALUES (${id}, ${String(task.repository_id)}, ${String(task.id)}, ${meta.thread_key}, ${meta.object_type}, ${meta.object_number},
        ${eventsJson}, ${hintsJson}, ${filterScript}, ${note}, 'active', ${timeoutAt}, ${actor}, ${new Date(nowMs)}, ${new Date(nowMs)})
      RETURNING *`);
    const trace = {
      subscription_id: id,
      events,
      hints,
      has_filter_script: Boolean(filterScript),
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
      has_filter_script: Boolean(filterScript),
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
        has_filter_script: Boolean(filterScript),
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
  if (sub.filter_script) hintParts.push('含筛选脚本');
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
  if (out.task_woken) notifyWake(store);
  return out;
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

/** A timer carries no event filter and marks itself, so one predicate separates it from a webhook subscription (#39). */
export function isScheduledWakeup(sub: Pick<EventSubscriptionView, 'events' | 'hints'>): boolean {
  return sub.events.length === 0 && sub.hints.scheduled === true;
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
    script_reason?: string | null;
    script_tags?: string[];
    filter_error?: TaskWaitFilterDiagnostic | null;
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
            : wakeup.wake_reason === 'webhook_script_matched'
              ? `筛选脚本命中订阅事件，自动唤醒任务继续执行：${wakeup.summary}`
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

export interface MatchWebhookSubscriptionsOptions {
  normalized?: NormalizedWebhookContext | null;
  scriptTimeoutMs?: number;
  maxScriptsPerWebhook?: number;
  maxTotalScriptMs?: number;
  diagnosticRateLimitMs?: number;
}

export async function matchWebhookSubscriptions(
  store: Store,
  repositoryId: string,
  event: string,
  payload: Json,
  deliveryRecordId: string,
  now = Date.now(),
  options: MatchWebhookSubscriptionsOptions = {},
): Promise<{ matched: string[]; tasksWoken: string[]; scriptMatched: string[]; diagnosticsRecorded: number }> {
  if (await isBotCommentEcho(store, repositoryId, event, payload)) {
    return { matched: [], tasksWoken: [], scriptMatched: [], diagnosticsRecorded: 0 };
  }
  // Uses partial index `event_subscriptions_repo_webhook_active (repository_id, timeout_at, seq) WHERE state = 'active' AND events <> '[]'`.
  const activeRows = views(await store.pg.sql`SELECT * FROM event_subscriptions
    WHERE repository_id=${repositoryId} AND state='active' AND timeout_at>${now} AND events <> '[]'
    ORDER BY timeout_at, seq`);
  if (!activeRows.length) return { matched: [], tasksWoken: [], scriptMatched: [], diagnosticsRecorded: 0 };

  const ctx = options.normalized
    ?? (event === 'workflow_job'
      ? await buildNormalizedWebhookContext(store, {
          repositoryId,
          event,
          payload,
          deliveryRecordId,
          nowMs: now,
          enrich: true,
        })
      : createNormalizedWebhookContextFromPayload({
          repositoryId,
          event,
          payload,
          deliveryRecordId,
          nowMs: now,
        }));

  // Two-stage deterministic evaluation runs strictly OUTSIDE any PostgreSQL transaction or row lock.
  const outcomes = await matchTaskWaitSubscriptions(activeRows, ctx, {
    store,
    nowMs: now,
    scriptTimeoutMs: options.scriptTimeoutMs,
    maxScriptsPerWebhook: options.maxScriptsPerWebhook,
    maxTotalScriptMs: options.maxTotalScriptMs,
    diagnosticRateLimitMs: options.diagnosticRateLimitMs,
  });

  const subById = new Map(activeRows.map(sub => [sub.id, sub]));
  const matched: string[] = [];
  const scriptMatched: string[] = [];
  const tasksWoken = new Set<string>();
  const diagnosticUpdates: Array<{ id: string; serialized: string }> = [];
  let diagnosticsRecorded = 0;

  const hasAnyMatch = outcomes.some(o => o.outcome === 'match');
  const summary = hasAnyMatch ? summarizeNormalizedWebhook(ctx) : '';
  const excerpt = hasAnyMatch ? buildNormalizedWebhookExcerpt(ctx) : null;
  const nowIso = new Date(now).toISOString();

  for (const result of outcomes) {
    const sub = subById.get(result.subscription_id);
    if (!sub) continue;

    if (result.outcome === 'match') {
      const wakeSummary = result.wake_reason === 'webhook_script_matched' && result.script_reason
        ? `${summary}（筛选脚本：${result.script_reason}）`.slice(0, 300)
        : summary;
      const woke = await store.pg.transaction(async sql => {
        const [task] = await sql`SELECT id,status FROM tasks WHERE id=${sub.task_id} AND repository_id=${repositoryId} FOR UPDATE`;
        if (!task || terminalStatuses.includes(String(task.status))) {
          await sql`UPDATE event_subscriptions SET state='cancelled', wake_reason='task_inactive', updated_at=${new Date(now)}, resolved_at=${new Date(now)}
            WHERE id=${sub.id} AND state='active'`;
          return null;
        }
        const changed = await sql`UPDATE event_subscriptions
          SET state='matched', wake_reason=${result.wake_reason}, matched_delivery_id=${deliveryRecordId}, matched_event=${ctx.route},
            matched_summary=${wakeSummary}, updated_at=${new Date(now)}, resolved_at=${new Date(now)}
          WHERE id=${sub.id} AND state='active'`;
        if (!changed.count) return null;
        return wakeTaskFromSubscription(store, sub.task_id, {
          subscription_id: sub.id,
          wake_reason: result.wake_reason,
          woken_at: nowIso,
          delivery_id: deliveryRecordId,
          event: ctx.normalizedEvent,
          action: ctx.action,
          summary: wakeSummary,
          note: sub.note || null,
          hints: sub.hints,
          payload_excerpt: excerpt,
          ...(result.wake_reason === 'webhook_script_matched'
            ? {
                ...(result.script_reason ? { script_reason: result.script_reason } : {}),
                ...(result.script_tags.length ? { script_tags: result.script_tags } : {}),
              }
            : {}),
        });
      });
      if (woke === null) continue;
      matched.push(sub.id);
      if (result.wake_reason === 'webhook_script_matched') scriptMatched.push(sub.id);
      if (woke) tasksWoken.add(sub.task_id);
      continue;
    }

    if ((result.outcome === 'unknown' || result.outcome === 'error') && result.should_persist_diagnostic) {
      diagnosticUpdates.push({ id: sub.id, serialized: result.serialized_diagnostic });
    }
  }

  if (diagnosticUpdates.length > 0) {
    const updated = await store.pg.sql`UPDATE event_subscriptions AS s
      SET last_filter_error = v.err, updated_at = ${new Date(now)}
      FROM unnest(${diagnosticUpdates.map(u => u.id)}::text[], ${diagnosticUpdates.map(u => u.serialized)}::text[]) AS v(id, err)
      WHERE s.id = v.id AND s.state = 'active'`;
    diagnosticsRecorded = Number(updated.count ?? 0);
  }

  if (tasksWoken.size) notifyWake(store);
  return { matched, tasksWoken: [...tasksWoken], scriptMatched, diagnosticsRecorded };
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
      // The task already resumed for another reason (webhook, manual resume, same-object continuation): cancel the timer
      // instead of recording a wakeup that did not happen.
      if (scheduled && String(task.status) !== 'waiting_event') {
        await sql`UPDATE event_subscriptions SET state='cancelled', wake_reason='task_resumed', updated_at=${new Date(now)}, resolved_at=${new Date(now)}
          WHERE id=${sub.id} AND state='active'`;
        return false;
      }
      const filterError = scheduled ? null : parseTaskWaitFilterDiagnostic(sub.last_filter_error);
      const matchedSummary = scheduled
        ? '定时唤醒到点'
        : filterError
          ? `等待 ${sub.events.join('/')} 超时；最近脚本诊断：${formatTaskWaitFilterDiagnostic(filterError)}`.slice(0, 300)
          : `等待 ${sub.events.join('/')} 超时`;
      // A timer is not a fallback for a missing event: it is the reason the task waited, so it wakes with its own
      // reason and summary instead of reporting an event that never arrived (#39).
      const changed = await sql`UPDATE event_subscriptions
        SET state='timed_out', wake_reason=${scheduled ? 'scheduled' : 'timeout'},
          matched_summary=${matchedSummary},
          updated_at=${new Date(now)}, resolved_at=${new Date(now)}
        WHERE id=${sub.id} AND state='active'`;
      if (!changed.count) return false;
      const baseSummary = formatSubscriptionWaitSummary(sub);
      return wakeTaskFromSubscription(store, sub.task_id, {
        subscription_id: sub.id,
        wake_reason: scheduled ? 'scheduled' : 'timeout',
        woken_at: nowIso,
        delivery_id: null,
        event: sub.events[0] ?? null,
        action: null,
        summary: filterError
          ? `${baseSummary} 最近筛选脚本诊断：${formatTaskWaitFilterDiagnostic(filterError)}`
          : baseSummary,
        note: sub.note || null,
        hints: sub.hints,
        payload_excerpt: null,
        ...(filterError ? { filter_error: filterError } : {}),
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
