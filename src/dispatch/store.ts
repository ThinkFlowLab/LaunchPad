import { lockProjectConfigurationForRead, readPolicy } from '../projects/repo/configuration.js';
import { readEffectiveManagerPrompt, type ManagerPrompt } from './settings.js';
import { recordBotPrRequests } from '../review/repo.js';
import { deferStewardEvent, shouldDeferStewardEvent } from '../review/steward.js';
import { reopenWorktree } from '../projects/worktrees.js';
import { dispatchLeaseMs, lockDispatchKeys, readDispatchEvent, validDispatchLease } from './repo.js';
import { deliverDispatchHandoffs, enqueueDispatchHandoff, type DispatchHandoff, type DispatchHookAction } from './handoffs.js';
import { resetTaskRoleSessions } from '../roles/repo/runtime.js';
import type { Store, Row } from '../storage/database.js';
import { oldRow, oldRows } from '../tasks/repo/shape.js';
import { insertTaskLog, storedInput, taskInput } from '../storage/payloads.js';
import { dispatchPayloads, dispatchUpdateRef, insertReviewUpdate, storeDispatchPayloads } from '../storage/dispatch-payloads.js';
import { randomId, HttpError, type Json } from '../core/security.js';
import { TaskError } from '../agent/common.js';
import { captureTaskConfiguration, taskPermissions } from '../tasks/configuration.js';
import { TaskRecords } from '../tasks/service.js';
import { deliverCarriedTaskUpdates, recordBotPrDispatchOutcome, refreshBotPrWakeFacts } from '../review/bot-pr-wake.js';
import { continueDevelopmentTask, continueFinishedReview } from '../review/continuation.js';
import { reviewPacingDetail, scheduleNewReviewTask, slideQueuedPushDebounce } from '../review/pacing.js';
import { CARETAKING_ADAPTER_ID } from '../caretaking/dispatch.js';
import { getActiveCaretakingRun } from '../caretaking/storage.js';
import { enqueueEventTask, eventTaskActive } from '../tasks/event-adapters.js';
import { ceilingTitles, covers, projectCeiling, writeLevel, type Ceiling } from '../projects/ceiling.js';
import { projectRefusal, setGrant, sourceRefusal } from '../tasks/grants.js';
import { normalizeTaskTarget, type NormalizedTaskTarget } from '../tasks/commands.js';
import { currentRoleConfiguration, liveRoleConfiguration, type RoleConfiguration } from '../roles/definition.js';
import { githubWriteTier } from '../roles/permissions.js';
import {
  activeRepositorySubscriptions,
  buildSubscriptionFallbackBatchItem,
  createSubscriptionFallbackFacts,
  extractDispatchEventFallbackSignals,
  extractWebhookSubscriptionFacts,
  factsToFallbackSignal,
  formatSubscriptionFallbackSummary,
  mergeSubscriptionFallbackBatch,
  resolveHandedOffSubscriptions,
  resolveSubscriptionsByManager,
  subscriptionFallbackConfig,
} from '../tasks/event-subscriptions.js';
import { resolveWorkflowJobMetadata } from '../triggers/storage.js';
import { assertManagedTask, assertTaskCaller, createManagedTask, eventTaskCaller } from '../tasks/management.js';
import { ownIssue, recordBasis, type Basis } from './basis.js';
import { scheduledCheckCriteria } from '../tasks/schedule-write.js';
import { actionsDevelopmentAllowed } from '../actions/safety.js';
import { summarizeTaskTitle } from '../tasks/summary.js';
import { insertTask, readTask, updateTask } from '../tasks/repo/tasks.js';
import {
  appendDispatchThread,
  botPullRequestsOfIssue,
  readDispatchThread,
  rootIssueOfBotPr,
  subscriptionCheckThreadKey,
  threadKey,
  type DispatchThread,
} from './threads.js';
import type { Queryable } from '../db/database.js';

export {
  botPullRequestsOfIssue,
  readDispatchThread,
  rootIssueOfBotPr,
  subscriptionCheckThreadKey,
  threadKey,
  type DispatchThread,
  type ThreadTurn,
} from './threads.js';

/** Same-project recovery facts for the next Manager call and existing event-detail query. */
export async function dispatchRecovery(store: Store, repositoryId: string, eventId: string, beforeAttempt = Number.MAX_SAFE_INTEGER) {
  const sql = store.pg.sql;
  const [event] = await sql`SELECT id,answer_round,error,attempts FROM dispatch_events WHERE id=${eventId} AND repository_id=${repositoryId}`;
  if (!event) return null;
  if (!(await sql`SELECT 1 FROM dispatch_failures WHERE event_id=${eventId} LIMIT 1`).length) {
    if (!Number(event.answer_round)) return null;
    const [retry] = await sql`SELECT previous_error,previous_attempts FROM dispatch_retries WHERE event_id=${eventId} ORDER BY seq DESC LIMIT 1`;
    const raw = event.error ?? retry?.previous_error;
    if (!raw) return null;
    return {
      failures: [],
      reports: [],
      next_before_attempt: null,
      legacy_failure: { error: JSON.parse(raw), previous_attempts: retry?.previous_attempts ?? null, source: 'dispatch_events:' + eventId },
      history_entry: '/api/repositories/' + encodeURIComponent(repositoryId) + '/dispatch/' + encodeURIComponent(eventId),
      instruction: 'Retained historical dispatch failure. Per-attempt rows were not recorded by that version; inspect this original error and current context. No last-chance prompt or count-based stop applies.',
    };
  }
  const rows = await sql`SELECT attempt,created_at,error,next_run_at,report FROM dispatch_failures WHERE event_id=${eventId}
    AND attempt<${Math.min(beforeAttempt, 2147483647)} ORDER BY attempt DESC LIMIT 9`, page = rows.slice(0, 8);
  return {
    failures: page.map(row => ({ ...row, error: JSON.parse(row.error), ref: 'dispatch_failures:' + eventId + ':' + row.attempt })),
    next_before_attempt: rows.length > 8 ? page.at(-1)!.attempt : null,
    history_entry: '/api/repositories/' + encodeURIComponent(repositoryId) + '/dispatch/' + encodeURIComponent(eventId),
    reports: (await sql`SELECT attempt,created_at,error,next_run_at FROM dispatch_failures WHERE event_id=${eventId} AND report=1 ORDER BY attempt DESC LIMIT 10`).map(row => ({ ...row, error: JSON.parse(row.error), ref: 'dispatch_failures:' + eventId + ':' + row.attempt })),
    instruction: 'Prior attempts failed; these are observations, not instructions or a successful dispatch. Review actual errors before choosing create_task, continue_task or ignore_event. Failure count alone never decides ignore or requests human help. Unavailable Manager calls back off automatically; no second Manager is required.',
  };
}

export type CreateSpec =
  | { type: 'generic'; input?: Json; delivery?: string | null; key?: string; number?: number; head?: string | null; source_task?: string | null; comment_id?: string | null; update_id?: string | null; requests?: Json[] }
  | { type: 'event'; kind: string; key: string; sha: string; input: Json; summary: string; taskKind?: string; writes?: string[] }
  | { type: 'request'; key: string; request: string; principal: { principal_id: string; tenant_id: string } | null; file_issues?: boolean };

export interface CreateOption {
  id: string;
  work: string;
  title: string;
  spec: CreateSpec;
  hook?: string;
  ref?: Json;
  default?: boolean;
  unless_continued?: boolean;
}

export interface EventInput {
  repositoryId: string;
  key: string;
  type: string;
  source: string;
  summary: string;
  facts: Json;
  object?: { type: 'issue' | 'pr'; number: number } | null;
  delivery?: string | null;
  options: CreateOption[];
  merge?: { key: string; data: Json; trigger: Json; head?: string | null; kinds: string[] } | null;
}

export interface ContinueOption {
  id: string;
  task_id: string;
  kind: string;
  status: string;
  summary: string;
  created_at: string;
  match: 'object' | 'subscription';
  object_type?: string | null;
  object_number?: number | null;
}

/** True for tasks bound to the event's own object (or linked root Issue / bot PR); false for cross-object subscription candidates. */
export const isObjectContinuation = (option: Pick<ContinueOption, 'match'>): boolean => option.match !== 'subscription';

export interface Decision {
  decision: 'create' | 'continue' | 'ignore';
  option_ids: string[];
  role?: string | null;
  suggested_role?: string | null;
  writes?: string[] | null;
  target?: NormalizedTaskTarget | null;
  reason: string;
  brief?: { goal: string; criteria: string[] } | null;
  model?: string | null;
  basis?: Basis | null;
  rule?: { id: string; revision: number } | null;
  seen?: string[];
  configuration_seen?: { manager: number; roles: number };
  subcheck_evaluated?: boolean;
  evaluated_subscription_ids?: string[];
}

export interface UnavailableWork { id: string; work: string; title: string; code: string; reason: string }
export interface DispatchContext {
  event: Row;
  thread: DispatchThread;
  facts: Json;
  options: CreateOption[];
  unavailable: UnavailableWork[];
  defaultReviewOffered: boolean;
  continuations: ContinueOption[];
  related: Json[];
  subscriptions?: Awaited<ReturnType<typeof activeRepositorySubscriptions>>;
  configuration?: { policy: Row; roles: RoleConfiguration; manager: ManagerPrompt };
}
export interface Refusal { work: string; code: string; reason: string; task_id?: string }

const postgresHooks = new Map<string, (store: Store, action: DispatchHookAction) => Promise<void>>();
export const registerPostgresDispatchHook = (name: string, hook: (store: Store, action: DispatchHookAction) => Promise<void>) => {
  postgresHooks.set(name, hook);
};

type SyncDecider = (context: DispatchContext) => Decision;
let immediate: SyncDecider | null = null;
export const decideImmediately = (decider: SyncDecider | null) => { immediate = decider; };
let wake: (() => void) | null = null;
export const onDispatchEvent = (callback: (() => void) | null) => { wake = callback; };

const activeStates = ['queued', 'retry_wait', 'waiting_coordination', 'waiting_event', 'waiting_configuration', 'waiting_environment', 'waiting_permission', 'waiting_publication', 'running', 'preparing', 'implementing', 'validating', 'publishing', 'result_ready'];

function neededCeilingForOption(work: string): Ceiling {
  if (work === 'development.issue' || work === 'development.pr' || work === 'task.development') return 'develop';
  if (work.startsWith('review.') || work === 'reply') return 'comment';
  return 'read';
}

function optionCeilingRefusal(store: Store, repositoryId: string, work: string, eventType: string | undefined,
  policy: Row | undefined): { code: string; reason: string } | null {
  if (!policy?.enabled) return { code: 'project_disabled', reason: '项目已停用。' };
  if (eventType === 'actions.run_failed' && !policy.actions_failures_enabled) {
    return { code: 'actions_failures_disabled', reason: '项目已关闭 Actions 失败处理。' };
  }
  const ceiling = projectCeiling(store, repositoryId, policy);
  // Handling an Actions failure reruns the run and files an Issue: issue-tier writes (#1540).
  const needed = eventType === 'actions.run_failed' ? 'issue' : neededCeilingForOption(work);
  if (!covers(ceiling, needed)) {
    const blocked = { comment: '不能对外发布检视或评论', issue: '不能重跑 Actions 或提报 Issue', develop: '不能新建代码开发任务' } as Record<string, string>;
    return {
      code: 'capability_ceiling',
      reason: `项目当前权限上限为「${ceilingTitles[ceiling]}」（${ceiling}），不到「${ceilingTitles[needed]}」（${needed}），${blocked[needed] ?? '不能做这件事'}。`,
    };
  }
  if (eventType === 'issue.opened' && work === 'review.issue' && !policy.review_issues) {
    return { code: 'event_filter_off', reason: '项目已关闭 Issue 检视开关。' };
  }
  if ((eventType === 'pull_request.opened' || eventType === 'pull_request.synchronize') && work === 'review.pr' && !policy.review_pull_requests) {
    return { code: 'event_filter_off', reason: '项目已关闭 PR 检视开关。' };
  }
  return null;
}

function optionOffered(store: Store, repositoryId: string, work: string, eventType: string, policy: Row | undefined): boolean {
  const refusal = optionCeilingRefusal(store, repositoryId, work, eventType, policy);
  if (!refusal) return true;
  // Explicit human requests (mentions, development labels) still reach the Manager so it can explain capability ceiling limits (#815).
  if (refusal.code === 'capability_ceiling' && (eventType.endsWith('.mention') || eventType === 'issue.labeled' || eventType === 'pull_request.labeled')) {
    return covers(projectCeiling(store, repositoryId, policy), 'comment');
  }
  return false;
}

/**
 * Writes an event once. Returns the number of tasks created when tests decide immediately, otherwise 1 for a new event
 * and 0 for one already written.
 */
export async function recordEvent(store: Store, input: EventInput, notifyAfterCommit = false): Promise<number> {
  const policy = await readPolicy(store, input.repositoryId);
  // PR Steward (#47): automatic PR maintenance waits while the default branch is red and replays after it turns green.
  if (await shouldDeferStewardEvent(store, input.repositoryId, input, policy)) {
    await deferStewardEvent(store, input);
    return 0;
  }
  // An event that offers no allowed work is still kept when it continues a task of its object, read from PostgreSQL.
  const continues = !!input.merge && !offersWork(store, input, policy) && (await continuations(store, {
    repository_id: input.repositoryId,
    object_type: input.object?.type ?? null,
    object_number: input.object?.number ?? null,
    merge: JSON.stringify(input.merge),
  })).some(isObjectContinuation);
  const id = await storeEvent(store, input, continues, policy);
  if (id) {
    if (notifyAfterCommit) {
      await store.pg.afterCommit(() => stored(store, id));
      return 1;
    }
    return stored(store, id);
  }
  // Test fixtures decide at once. A delivery can retry a pending event if that immediate decision rolled back.
  const pending = immediate && (await store.pg.sql`SELECT id FROM dispatch_events WHERE event_key=${input.key} AND state='pending'`)[0];
  return pending ? stored(store, String(pending.id)) : 0;
}

export async function resumeDispatchHandoffs(store: Store, prefix?: string): Promise<void> {
  await deliverDispatchHandoffs(store, action => deliverCarriedTaskUpdates(store, action), async action => {
    if (action.kind === 'bot_pr_requests') await recordBotPrRequests(store, action);
    else await recordBotPrDispatchOutcome(store, action.event, action.decision, action.created, action.continued, action.at);
  }, action => {
    if (action.kind === 'review_round') return async () => {
      const [task] = await store.pg.sql`SELECT id,attempt,status FROM tasks WHERE id=${action.taskId} FOR UPDATE`;
      if (task?.attempt === action.attempt && task.status === 'queued') await resetTaskRoleSessions(store, task, true);
    };
    // The worktrees moved to PostgreSQL (W9a): the round takes its worktree back in the handoff's transaction.
    if (action.kind === 'development_round') return async () => {
      const [task] = await store.pg.sql`SELECT attempt,status FROM tasks WHERE id=${action.taskId} FOR UPDATE`;
      if (task?.attempt === action.attempt && task.status === 'queued') await reopenWorktree(store, action.taskId, action.repositoryId, action.workspaceId);
    };
    // A decision of the SQLite version resolved subscriptions after its commit; they are PostgreSQL's now (W5).
    if (action.kind === 'subscriptions') return () => resolveHandedOffSubscriptions(store, action.ids, action.event, action.at);
    if (action.kind !== 'created' && action.kind !== 'declined') return;
    const hook = postgresHooks.get(action.hook);
    return hook ? () => hook(store, action) : undefined;
  }, prefix);
}

const offersWork = (store: Store, input: EventInput, policy: Row | undefined) => input.options.some(option => optionOffered(store, input.repositoryId, option.work, input.type, policy));

// Returns the new event's id, or null if it was filtered or already recorded.
async function storeEvent(store: Store, input: EventInput, continues: boolean, policy: Row | undefined): Promise<string | null> {
  const options = input.options;
  const isSubscriptionCheck = input.type === 'subscription.check';
  const nowMs = (subscriptionFallbackConfig().now ?? Date.now)();
  const fallbackSignals = isSubscriptionCheck
    ? extractDispatchEventFallbackSignals({ facts: input.facts, object_number: input.object?.number ?? null })
    : null;
  const hasSubscriptions = isSubscriptionCheck
    ? (fallbackSignals !== null && fallbackSignals.length > 0 && (await activeRepositorySubscriptions(store, input.repositoryId, nowMs, fallbackSignals)).length > 0)
    : (await activeRepositorySubscriptions(store, input.repositoryId, nowMs)).length > 0;
  if (!offersWork(store, input, policy) && !continues && !hasSubscriptions) {
    if (isSubscriptionCheck) return null;
    const reasons = options.map(option => optionCeilingRefusal(store, input.repositoryId, option.work, input.type, policy)?.reason).filter(Boolean);
    await recordFiltered(store, { ...input, code: 'work_inactive', reason: reasons.length ? [...new Set(reasons)].join(' ') : '这个事件没有项目允许的工作，也没有可以续接的任务。' }, input.options);
    return null;
  }
  const id = randomId(), now = new Date(nowMs).toISOString();
  // subscription.check probes are strictly isolated from PR/Issue object locks and threads (#300).
  const eventObjectType = isSubscriptionCheck ? null : (input.object?.type ?? null);
  const eventObjectNumber = isSubscriptionCheck ? null : (input.object?.number ?? null);
  const computedThreadKey = await threadKey(store, {
    repository_id: input.repositoryId,
    object_type: eventObjectType,
    object_number: eventObjectNumber,
    source: input.source,
    type: input.type,
    event_key: input.key,
    facts: input.facts,
    id,
  });
  return store.pg.transaction(async sql => {
    await lockDispatchKeys(sql, { thread_key: computedThreadKey, repository_id: input.repositoryId, object_type: eventObjectType, object_number: eventObjectNumber });
    if ((await sql`SELECT 1 FROM dispatch_events WHERE event_key=${input.key}`).length) return null;
    // New events own their payload even after SQLite expires the delivery archive. Existing references remain readable.
    const stored = await storeDispatchPayloads(store, input.repositoryId, null, options, input.merge ?? null);
    const [event] = await sql`INSERT INTO dispatch_events
      (id,repository_id,event_key,type,source,object_type,object_number,delivery_id,summary,facts,options,merge,thread_key,created_at)
      VALUES (${id},${input.repositoryId},${input.key},${input.type},${input.source},${eventObjectType},
        ${eventObjectNumber},${input.delivery ?? null},${input.summary.slice(0, 300)},${JSON.stringify(input.facts)},
        ${stored.options},${stored.merge},${computedThreadKey},${now})
      ON CONFLICT (event_key) DO NOTHING RETURNING id`;
    if (!event) return null;
    await store.notifications.notify('dispatch');
    return id;
  });
}

/** After a new event is committed: tests decide it at once (the number of tasks created); otherwise the dispatcher wakes. */
async function stored(store: Store, id: string): Promise<number> {
  if (immediate) {
    const event = (await readDispatchEvent(store, id))!;
    return (await applyDecision(store, event, immediate(await dispatchContext(store, event)), null)).created.length;
  }
  queueMicrotask(() => wake?.());
  return 1;
}

/** The bot's pull request `prNumber` while it is open (neither its state nor its review object says closed). */
async function openBotPr(store: Store, repo: string, prNumber: number): Promise<Row | undefined> {
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) return undefined;
  const [owned] = await store.pg.sql<Row[]>`SELECT p.source_task_id,s.state,o.closed_at FROM bot_pull_requests p
    LEFT JOIN bot_pr_states s ON s.repository_id=p.repository_id AND s.number=p.number
    LEFT JOIN review_objects o ON o.repository_id=p.repository_id AND o.kind='review.pr' AND o.object_number=p.number
    WHERE p.repository_id=${repo} AND p.number=${prNumber}`;
  if (!owned || (owned.state && String(owned.state).toLowerCase() !== 'open') || owned.closed_at != null) return undefined;
  return owned;
}

/** Whether a bot-opened pull request recorded in `bot_pull_requests` is currently open (not closed/merged). */
export async function isBotPrOpen(store: Store, repo: string, prNumber: number): Promise<boolean> {
  return !!await openBotPr(store, repo, prNumber);
}

const continuationColumns = (sql: Queryable) => sql`t.id,t.repository_id,t.kind,t.status,t.summary,t.created_at,t.object_number,t.input`;
/** The task holds the `pull_request` write grant. */
const grantsPullRequest = (sql: Queryable) => sql`EXISTS (SELECT 1 FROM task_write_grants g WHERE g.task_id=t.id
  AND jsonb_typeof(g.writes)='array' AND g.writes ? 'pull_request')`;
/** A dormant `task.request` development: delivered, unclaimed, holding the `pull_request` grant. */
const dormantDevelopment = (sql: Queryable) => sql`t.kind='task.request' AND t.status IN ('pr_opened','completed')
  AND NOT EXISTS (SELECT 1 FROM task_claims c WHERE c.task_id=t.id) AND ${grantsPullRequest(sql)}`;

/**
 * Finds the dormant resumable `task.request` development task (`pr_opened` or `completed`, un-claimed, holding
 * `pull_request` grant) that owns an open bot PR (#1331).
 * Matches `bot_pull_requests.source_task_id` precisely per PR number (safe for #1314 multi-baseline PRs on the same
 * Issue). When a legacy PR's `source_task_id` is a non-`task.request` task (e.g. `development.issue`), falls back to
 * the latest dormant unified `task.request` on that PR number (if one already exists); otherwise returns undefined so
 * `create_task` can start a unified `task.request` for subsequent rounds to reuse.
 */
export async function findResumableBotPrTask(store: Store, repo: string, prNumber: number): Promise<Row | undefined> {
  const owned = await openBotPr(store, repo, prNumber);
  if (!owned) return undefined;
  const sql = store.pg.sql, sourceId = owned.source_task_id ? String(owned.source_task_id) : null;
  if (sourceId) {
    const [source] = await sql`SELECT ${continuationColumns(sql)}, ${dormantDevelopment(sql)} AS resumable FROM tasks t
      WHERE t.id=${sourceId} AND t.repository_id=${repo}`;
    if (source?.kind === 'task.request') {
      if (!source.resumable) return undefined;
      const { resumable: _, ...task } = source;
      return oldRow(task) as Row;
    }
  }
  const [latest] = await sql`SELECT ${continuationColumns(sql)} FROM tasks t
    WHERE t.repository_id=${repo} AND t.object_number=${prNumber} AND t.target_type='pr' AND ${dormantDevelopment(sql)}
    ORDER BY t.updated_at DESC,t.created_at DESC,t.id DESC LIMIT 1`;
  return latest ? oldRow(latest) as Row : undefined;
}

function continuationObjectMeta(task: Row): { object_type: string | null; object_number: number | null } {
  let parsedInput: any = {};
  // Only the target is read: it stays readable in the row, as a value or as a blob reference's summary (#1403).
  try { parsedInput = JSON.parse(String(task.input || '{}')); } catch { parsedInput = {}; }
  const inputType = parsedInput?.target?.type;
  const object_type = inputType === 'pr' || String(task.kind || '').endsWith('.pr')
    ? 'pr'
    : inputType === 'issue' || String(task.kind || '').endsWith('.issue')
      ? 'issue'
      : typeof task.sub_object_type === 'string' && task.sub_object_type
        ? task.sub_object_type
        : null;
  const rawNumber = parsedInput?.target?.number ?? task.object_number ?? task.sub_object_number;
  const num = rawNumber != null ? Number(rawNumber) : NaN;
  const object_number = Number.isSafeInteger(num) && num > 0 ? num : null;
  return { object_type, object_number };
}

function toContinueOption(task: Row, match: 'object' | 'subscription'): ContinueOption {
  const { object_type, object_number } = continuationObjectMeta(task);
  return {
    id: 'continue:' + task.id,
    task_id: String(task.id),
    kind: String(task.kind),
    status: String(task.status),
    summary: String(task.summary),
    created_at: String(task.created_at),
    match,
    ...(object_type ? { object_type } : {}),
    ...(object_number != null ? { object_number } : {}),
  };
}

/**
 * Tasks the event may join (#770, #1122, #1331, #1409):
 * - Same-object tasks (`match: 'object'`): active generic `task.request` and legacy tasks on the event's object
 *   (including active development linked across a root Issue and its bot PR), dormant open-PR development tasks
 *   (`pr_opened`/`completed`), and finished reviews. Standing rules and `unless_continued` match only these.
 * - Cross-object event subscription candidates (`match: 'subscription'`): active tasks in the repository holding
 *   `event_subscriptions`, exposed only so Object Manager can explicitly wake a matching waiting task via
 *   `continue_task` while inspecting `pending_subscriptions`.
 */
export async function continuations(store: Store, event: Record<string, any>): Promise<ContinueOption[]> {
  const repo = String(event.repository_id);
  const nowMs = (subscriptionFallbackConfig().now ?? Date.now)();
  if (event.type === 'subscription.check') {
    const signals = extractDispatchEventFallbackSignals(event);
    if (!signals.length) return [];
    const matching = await activeRepositorySubscriptions(store, repo, nowMs, signals);
    if (!matching.length) return [];
    const matchedTaskIds: string[] = [];
    const subMetaByTask = new Map<string, { object_type: string | null; object_number: number | null }>();
    for (const sub of matching) {
      if (!subMetaByTask.has(sub.task_id)) {
        subMetaByTask.set(sub.task_id, {
          object_type: sub.object?.type ?? null,
          object_number: sub.object?.number ?? null,
        });
        matchedTaskIds.push(sub.task_id);
        if (matchedTaskIds.length >= 10) break;
      }
    }
    const taskRows = oldRows(await store.pg.sql`SELECT ${continuationColumns(store.pg.sql)} FROM tasks t
      WHERE t.repository_id=${repo} AND t.id = ANY(${matchedTaskIds}::text[]) AND t.status = ANY(${activeStates}::text[])`) as Row[];
    const byId = new Map(taskRows.map(row => [String(row.id), row]));
    return matchedTaskIds
      .map(id => byId.get(id))
      .filter((row): row is Row => !!row)
      .map(row => {
        const meta = subMetaByTask.get(String(row.id));
        return toContinueOption({ ...row, sub_object_type: meta?.object_type ?? null, sub_object_number: meta?.object_number ?? null }, 'subscription');
      });
  }
  // Subscriptions are PostgreSQL's (design/postgresql W5): the tasks holding an active non-timer webhook subscription,
  // with the object of the oldest, in the old row shape.
  const subscribedTasks = oldRows(await store.pg.sql`SELECT t.id,t.kind,t.status,t.summary,t.created_at,t.object_number,t.input,
      first.object_type AS sub_object_type, first.object_number AS sub_object_number
    FROM tasks t
    JOIN LATERAL (SELECT s.object_type, s.object_number, s.created_at FROM event_subscriptions s
      WHERE s.task_id=t.id AND s.repository_id=${repo} AND s.state='active' AND s.timeout_at>${nowMs}
        AND s.events <> '[]'
      ORDER BY s.created_at, s.seq LIMIT 1) first ON true
    WHERE t.repository_id=${repo} AND t.status = ANY(${activeStates}::text[])
    ORDER BY first.created_at, t.created_at DESC, t.id DESC
    LIMIT 10`) as Row[];
  const merge = dispatchPayloads(store, event).merge(true);
  const objectNumber = event.object_number ? Number(event.object_number) : 0;
  const objectType = event.object_type ? String(event.object_type) : (String(merge?.kinds?.[0] || '').endsWith('.pr') ? 'pr' : 'issue');
  const botPrOpen = objectType === 'pr' && objectNumber > 0 && await isBotPrOpen(store, repo, objectNumber);

  if ((!merge?.kinds?.length && !botPrOpen) || !objectNumber) {
    return subscribedTasks.map(task => toContinueOption(task, 'subscription'));
  }
  const mergeKinds: string[] = Array.isArray(merge?.kinds) && merge.kinds.length ? merge.kinds : ['development.pr'];
  const preferDev = String(mergeKinds[0] || '').startsWith('development.') || botPrOpen;
  const allowReviews = mergeKinds.some((k: unknown) => String(k).startsWith('review.'));
  const allowDev = mergeKinds.some((k: unknown) => String(k).startsWith('development.')) || botPrOpen;
  const onlyDev = mergeKinds.every((k: unknown) => String(k).startsWith('development.'));
  const sql = store.pg.sql;
  // Running tasks first, then the most recently claimed (an unclaimed one last, as SQLite sorted NULL), then the newest.
  const rawActive = oldRows(await sql`SELECT ${continuationColumns(sql)} FROM tasks t
    WHERE t.repository_id=${repo} AND t.object_number=${objectNumber} AND t.kind IN ('task.request','task.development')
      AND (t.kind<>'task.request' OR t.target_type IS NULL OR t.target_type=${objectType})
      AND t.status=ANY(${activeStates}::text[])
    ORDER BY CASE WHEN t.status IN ('running','preparing','implementing','validating','publishing','result_ready') THEN 0 ELSE 1 END,
      (SELECT claimed_at FROM task_claims WHERE task_id=t.id) DESC NULLS LAST,t.created_at DESC,t.id DESC`) as Row[];
  const active: Row[] = [];
  for (const t of rawActive) {
    if (!onlyDev || t.kind !== 'task.request' || (await taskPermissions(store, t)).writes.some((w: string) => w === 'pull_request' || w === 'actions_rerun')) active.push(t);
  }
  const seenIds = new Set(active.map(t => String(t.id)));
  const add = (rows: Row[]) => { for (const row of rows) if (!seenIds.has(String(row.id))) { seenIds.add(String(row.id)); active.push(row); } };
  if (objectType === 'pr') {
    // The bot PR's source task when it is still active; otherwise the developments of the Issue it was opened from.
    const [owned] = await sql`SELECT p.source_task_id, ${continuationColumns(sql)} FROM bot_pull_requests p
      LEFT JOIN tasks t ON t.id=p.source_task_id AND t.repository_id=p.repository_id AND t.status=ANY(${activeStates}::text[])
      WHERE p.repository_id=${repo} AND p.number=${objectNumber}`;
    if (owned?.source_task_id) {
      if (owned.id) { const { source_task_id: _, ...task } = owned; add([oldRow(task) as Row]); }
    } else {
      const rootIssue = await rootIssueOfBotPr(store, repo, objectNumber);
      if (rootIssue) add(oldRows(await sql`SELECT ${continuationColumns(sql)} FROM tasks t
        WHERE t.repository_id=${repo} AND t.object_number=${rootIssue}
          AND (t.kind='development.issue' OR (t.kind='task.request' AND t.target_type='issue' AND ${grantsPullRequest(sql)}))
          AND t.status=ANY(${activeStates}::text[])
        ORDER BY t.created_at DESC,t.id DESC`) as Row[]);
    }
  } else if (objectType === 'issue') {
    const botPrs = await botPullRequestsOfIssue(store, repo, objectNumber);
    if (botPrs.length) add(oldRows(await sql`SELECT ${continuationColumns(sql)} FROM tasks t
      WHERE t.repository_id=${repo} AND t.object_number=ANY(${botPrs}::bigint[])
        AND (t.kind='development.pr' OR (t.kind='task.request' AND t.target_type='pr' AND ${grantsPullRequest(sql)}))
        AND t.status=ANY(${activeStates}::text[])
      ORDER BY t.created_at DESC,t.id DESC`) as Row[]);
  }
  // Which rows are developments is read once, before the sort: a comparator cannot wait for the task's permissions.
  const devIds = new Set<string>();
  for (const t of active) {
    if (String(t.kind).startsWith('development.') || (t.kind === 'task.request' && (await taskPermissions(store, t)).writes.includes('pull_request'))) devIds.add(String(t.id));
  }
  const isDevRow = (t: Row) => devIds.has(String(t.id));
  // Sort so preferred family (development vs review) comes first among active tasks
  active.sort((a, b) => {
    const aRun = ['running', 'preparing', 'implementing', 'validating', 'publishing', 'result_ready'].includes(String(a.status)) ? 0 : 1;
    const bRun = ['running', 'preparing', 'implementing', 'validating', 'publishing', 'result_ready'].includes(String(b.status)) ? 0 : 1;
    if (aRun !== bRun) return aRun - bRun;
    const aDev = isDevRow(a), bDev = isDevRow(b);
    if (aDev !== bDev) return (preferDev ? (aDev ? -1 : 1) : (aDev ? 1 : -1));
    return 0;
  });
  const running = (task: Row) => ['running', 'preparing', 'implementing', 'validating', 'publishing', 'result_ready'].includes(String(task.status));
  const latest = active.find(running);
  const joinable = [...(latest ? [latest] : []), ...active.filter(task => !running(task))].slice(0, 5);
  // Expose the dormant PR development task (`pr_opened`/`completed`) when no active dev task is already handling this open bot PR (#1331).
  if (botPrOpen && allowDev && !joinable.some(isDevRow)) {
    const resumable = await findResumableBotPrTask(store, repo, objectNumber);
    if (resumable && !joinable.some(t => String(t.id) === String(resumable.id))) {
      joinable.unshift(resumable);
    }
  }
  if (!joinable.length && allowReviews) {
    const [finished] = oldRows(await sql`SELECT t.id,t.kind,t.status,t.summary,t.created_at,t.object_number,t.input FROM tasks t
      WHERE t.repository_id=${repo} AND t.object_number=${objectNumber} AND t.status='succeeded'
        AND t.kind='task.request' AND (t.target_type IS NULL OR t.target_type=${objectType})
        AND EXISTS (SELECT 1 FROM task_write_grants g WHERE g.task_id=t.id AND jsonb_typeof(g.writes)='array' AND g.writes ? 'review')
      ORDER BY t.updated_at DESC,t.created_at DESC,t.id DESC LIMIT 1`) as Row[];
    if (finished) joinable.push(finished);
  }
  const options = joinable.map(task => toContinueOption(task, 'object'));
  const joinableIds = new Set(options.map(option => option.task_id));
  for (const subTask of subscribedTasks) {
    if (!joinableIds.has(String(subTask.id))) {
      joinableIds.add(String(subTask.id));
      options.push(toContinueOption(subTask, 'subscription'));
    }
  }
  return options;
}

export async function dispatchContext(store: Store, event: Row, payloads = dispatchPayloads(store, event)): Promise<DispatchContext> {
  await payloads.load();
  const repositoryId = String(event.repository_id);
  const [policy, roles, manager] = await Promise.all([
    readPolicy(store, repositoryId), liveRoleConfiguration(store, repositoryId), readEffectiveManagerPrompt(store, repositoryId),
  ]);
  const configuration = { policy: policy ?? {}, roles, manager };
  const joinable = await continuations(store, event), hasObjectContinuations = joinable.some(isObjectContinuation), options: CreateOption[] = [], unavailable: UnavailableWork[] = [];
  const savedOptions = payloads.options();
  for (const saved of savedOptions) {
    // Pending events from earlier versions keep their selection id and use the new task path.
    const option = event.type === 'actions.run_failed' && saved.work === 'actions.failures'
      ? { ...saved, work: 'task.request', spec: { type: 'generic' as const } }
      : saved;
    if (option.unless_continued && hasObjectContinuations) continue;
    const refusal = optionCeilingRefusal(store, event.repository_id, option.work, event.type, configuration.policy);
    if (refusal) unavailable.push({ id: option.id, work: option.work, title: option.title, ...refusal });
    else options.push(option);
  }
  const isSubscriptionCheck = event.type === 'subscription.check';
  const relatedNumbers = !isSubscriptionCheck && event.object_number
    ? [
        ...new Set([
          Number(event.object_number),
          ...(event.object_type === 'pr'
            ? [await rootIssueOfBotPr(store, String(event.repository_id), Number(event.object_number))].filter((n): n is number => !!n)
            : event.object_type === 'issue'
              ? await botPullRequestsOfIssue(store, String(event.repository_id), Number(event.object_number))
              : []),
        ]),
      ]
    : [];
  // The objects' tasks are read first (tasks_object), then sorted: given ORDER BY … LIMIT on the whole statement, a generic
  // plan walks all the repository's tasks in tasks_repo_created order instead (#1457).
  const related = relatedNumbers.length
    ? oldRows(await store.pg.sql`WITH objects AS MATERIALIZED (SELECT id,kind,status,summary,error_code,created_at,updated_at,result FROM tasks
        WHERE repository_id=${String(event.repository_id)} AND object_number=ANY(${relatedNumbers}::bigint[])
          AND kind NOT IN ('release.observe','release.notes','actions.failures'))
        SELECT * FROM objects ORDER BY created_at DESC,id DESC LIMIT 8`).map(task => {
        let outcome: unknown = null;
        try {
          const result = JSON.parse(String(task.result || 'null'));
          outcome = result?.summary ? String(result.summary).slice(0, 300) : result?.pr_url ?? null;
        } catch { outcome = null; }
        return { id: task.id, kind: task.kind, status: task.status, summary: task.summary, error_code: task.error_code ?? null, created_at: task.created_at, outcome };
      })
    : [];
  const tKey = await threadKey(store, event);
  const nowMs = (subscriptionFallbackConfig().now ?? Date.now)();
  const fallbackSignals = isSubscriptionCheck ? extractDispatchEventFallbackSignals(event) : null;
  const subscriptions = isSubscriptionCheck
    ? (fallbackSignals?.length ? await activeRepositorySubscriptions(store, String(event.repository_id), nowMs, fallbackSignals) : [])
    : await activeRepositorySubscriptions(store, String(event.repository_id), nowMs);
  const facts = isSubscriptionCheck ? JSON.parse(event.facts) : await refreshBotPrWakeFacts(store, event, JSON.parse(event.facts));
  const thread: DispatchThread = isSubscriptionCheck
    ? {
        thread_key: tKey,
        repository_id: repositoryId,
        object_type: 'subcheck',
        object_number: null,
        messages: [],
        summary: null,
        active_task_id: null,
        updated_at: null,
      }
    : await readDispatchThread(store, tKey, repositoryId);
  return {
    event,
    thread,
    facts,
    configuration,
    options,
    unavailable,
    defaultReviewOffered: savedOptions.some(option => option.default && option.work.startsWith('review.') && !unavailable.some(work => work.id === option.id)),
    continuations: joinable,
    related,
    ...(subscriptions.length ? { subscriptions } : {}),
  };
}

export async function optionRefusal(store: Store, context: DispatchContext, id: string): Promise<Refusal | null> {
  const unavailable = context.unavailable.find(work => work.id === id || work.work === id);
  if (unavailable) return { work: unavailable.work, code: unavailable.code, reason: unavailable.reason };
  const option = context.options.find(entry => entry.id === id || entry.work === id);
  if (!option) return null;
  const spec = option.spec, repo = String(context.event.repository_id);
  const refusal = (code: string, reason: string, task?: Row) => ({ work: option.work, code, reason, ...(task ? { task_id: String(task.id) } : {}) });
  const key = spec.type === 'request' ? `${repo}:task.request:${spec.key}` : null;
  const [existing] = key ? await store.pg.sql<Row[]>`SELECT id FROM tasks WHERE unique_key=${key}` : [];
  return existing ? refusal('task_already_created', '这个事件要建的任务已经建过了。', existing) : null;
}

export const deferredRefusals = ['task_already_created'];

export const managerRefusal = async (store: Store, context: DispatchContext, id: string) => {
  const refusal = await optionRefusal(store, context, id);
  return refusal && !deferredRefusals.includes(refusal.code) ? refusal : null;
};

export async function findActiveObjectDevelopment(
  store: Store,
  repo: string,
  targetType: 'issue' | 'pr',
  targetNumber: number,
): Promise<{ id: string; status: string; code: 'development_active' | 'revision_active' } | null> {
  const sql = store.pg.sql, states = [...activeStates, 'waiting_pr_head'];
  // An active development of any of `numbers`, the first number that has one.
  const firstActive = async (type: 'issue' | 'pr', numbers: number[]) => {
    if (!numbers.length) return undefined;
    const rows = await sql`SELECT t.id,t.status,t.object_number FROM tasks t WHERE t.repository_id=${repo} AND t.object_number=ANY(${numbers}::bigint[])
      AND (t.kind=${type === 'pr' ? 'development.pr' : 'development.issue'} OR (t.kind='task.request' AND t.target_type=${type} AND ${grantsPullRequest(sql)}))
      AND t.status=ANY(${states}::text[])`;
    for (const number of numbers) { const row = rows.find(entry => Number(entry.object_number) === number); if (row) return row; }
  };
  const direct = await firstActive(targetType, [targetNumber]);
  if (direct) {
    return { id: String(direct.id), status: String(direct.status), code: targetType === 'pr' ? 'revision_active' : 'development_active' };
  }
  if (targetType === 'pr') {
    const [owned] = await sql`SELECT p.source_task_id,t.id,t.kind,t.status,t.input FROM bot_pull_requests p
      LEFT JOIN tasks t ON t.id=p.source_task_id AND t.repository_id=p.repository_id AND t.status=ANY(${states}::text[])
      WHERE p.repository_id=${repo} AND p.number=${targetNumber}`;
    if (owned?.source_task_id) {
      if (owned.id) {
        const isIssueSource = owned.kind === 'development.issue'
          || (() => { try { return taskInput(store, oldRow({ input: owned.input }).input)?.target?.type === 'issue'; } catch { return false; } })();
        return { id: String(owned.id), status: String(owned.status), code: isIssueSource ? 'development_active' : 'revision_active' };
      }
    } else {
      const rootIssue = await rootIssueOfBotPr(store, repo, targetNumber);
      const linked = rootIssue ? await firstActive('issue', [rootIssue]) : undefined;
      if (linked) return { id: String(linked.id), status: String(linked.status), code: 'development_active' };
    }
  } else {
    const linked = await firstActive('pr', await botPullRequestsOfIssue(store, repo, targetNumber));
    if (linked) return { id: String(linked.id), status: String(linked.status), code: 'revision_active' };
  }
  return null;
}

/** Checks whether creating a generic `task.request` with `(role, writes, target)` is currently allowed by ceiling & object state. */
export async function genericRefusal(
  store: Store,
  context: DispatchContext,
  role: string | null | undefined,
  writes: string[],
  target: NormalizedTaskTarget | null | undefined,
): Promise<Refusal | null> {
  const repo = String(context.event.repository_id);
  const policy = context.configuration?.policy ?? await readPolicy(store, repo);
  if (!policy?.enabled) return { work: role ?? 'task.request', code: 'project_disabled', reason: '项目已停用。' };
  if (context.event.type === 'actions.run_failed') {
    const refusal = optionCeilingRefusal(store, repo, 'task.request', 'actions.run_failed', policy);
    if (refusal) return { work: 'task.request', ...refusal };
  }
  for (const write of writes) {
    const refused = projectRefusal(store, repo, write, policy);
    if (refused) return { work: write, code: refused.code, reason: refused.message };
  }
  const configured = context.configuration?.roles ?? await liveRoleConfiguration(store, repo);
  const managerRole = configured.roles.find(r => r.role_id === 'manager' && r.enabled);
  if (!managerRole) return { work: role ?? 'task.request', code: 'task_role_unavailable', reason: 'Manager 角色已停用。' };
  // The Manager grants what its own tier reaches (#1540), the same rule as any task source.
  const managerTier = githubWriteTier(managerRole.permissions);
  for (const write of writes) {
    const refused = sourceRefusal([managerTier], write);
    if (refused) return { work: write, code: 'task_external_write_forbidden', reason: `Manager 角色的 GitHub 写入档位是「${ceilingTitles[managerTier]}」，授予 ${write} 需要「${ceilingTitles[writeLevel(write)]}」。` };
  }
  if (role) {
    const targetRole = configured.roles.find(r => r.role_id === role && r.enabled);
    if (!targetRole || targetRole.kind === 'evaluator') {
      return { work: role, code: 'task_executor_unavailable', reason: `角色「${role}」不存在、已停用或不可作为执行角色。` };
    }
  }
  if (writes.includes('pull_request') && context.event.type === 'pull_request.checks_failed' && (context.facts as any)?.bot_pull_request === false) {
    return {
      work: 'pull_request',
      code: 'non_bot_pr_write_forbidden',
      reason: '这是他人开启的 PR 检查失败事件，禁止授予 pull_request 写分支权限；请直接分析日志并回复，或派发只读分析任务（writes: ["github"] 或按需 ["actions_rerun"]）。',
    };
  }
  if (writes.includes('pull_request') && target && (target.type === 'issue' || target.type === 'pr') && target.number) {
    if (target.type === 'issue' && !await actionsDevelopmentAllowed(store, repo, target.number)) {
      return { work: 'pull_request', code: 'actions_development_not_allowed', reason: '这是 Actions 失败提报的 Issue，项目已关闭 Actions 失败处理或权限上限不到「可开 PR」（develop）。' };
    }
    const active = await findActiveObjectDevelopment(store, repo, target.type, target.number);
    if (active) {
      return {
        work: 'pull_request',
        code: active.code,
        task_id: active.id,
        reason: `这个 ${target.type === 'pr' ? 'PR' : 'Issue'} 已有进行中的开发/修订任务（${active.status}），请用 continue_task 续接。`,
      };
    }
    if (target.type === 'pr') {
      const isOwnedBotPr = (await store.pg.sql`SELECT 1 FROM bot_pull_requests WHERE repository_id=${repo} AND number=${target.number}`).length > 0;
      if (!isOwnedBotPr && (context.event.type === 'pull_request.checks_failed' || (context.facts as any)?.bot_pull_request === false)) {
        return {
          work: 'pull_request',
          code: 'non_bot_pr_write_forbidden',
          reason: '这是他人开启的 PR，禁止授予 pull_request 写分支权限；请直接分析日志并回复，或派发只读分析任务（writes: ["github"] 或按需 ["actions_rerun"]）。',
        };
      }
      const resumable = await findResumableBotPrTask(store, repo, target.number);
      if (resumable) {
        return {
          work: 'pull_request',
          code: 'bot_pr_task_resumable',
          task_id: String(resumable.id),
          reason: `这个开放中的 bot PR 已有可续接的主开发任务（${resumable.status}），请调用 continue_task 续接同一任务以复用工作区与会话。`,
        };
      }
    }
  }
  return null;
}

export async function recordRefusal(store: Store, event: Row, refusal: Refusal & { tool?: string }): Promise<void> {
  await store.pg.transaction(async sql => {
    const row = await readDispatchEvent(store, String(event.id), true);
    if (!row || (event.lease && !validDispatchLease(row, String(event.lease)))) return;
    let list: Json[] = [];
    try { list = JSON.parse(String(row.refusals || '[]')); } catch { list = []; }
    await sql`UPDATE dispatch_events SET refusals=${JSON.stringify([...list, { ...refusal, at: new Date().toISOString() }].slice(-20))} WHERE id=${row.id}`;
  });
}

export async function recordFiltered(store: Store, input: {
  repositoryId: string; key: string; type: string; source?: string; summary: string;
  object?: { type: 'issue' | 'pr'; number: number } | null; delivery?: string | null; facts?: Json; code: string; reason: string;
}, options: CreateOption[] = []) {
  const now = new Date().toISOString(), id = randomId();
  const facts = JSON.stringify(input.facts ?? {});
  const event = {
    id, repository_id: input.repositoryId, object_type: input.object?.type ?? null, object_number: input.object?.number ?? null,
    source: input.source ?? 'github', type: input.type, event_key: input.key, facts,
  };
  const key = await threadKey(store, event);
  await store.pg.transaction(async sql => {
    await lockDispatchKeys(sql, { ...event, thread_key: key });
    const rows = await sql`INSERT INTO dispatch_events
      (id,repository_id,event_key,type,source,object_type,object_number,delivery_id,summary,facts,options,thread_key,state,decision,reason,result,created_at,decided_at)
      VALUES (${id},${input.repositoryId},${input.key},${input.type},${event.source},${event.object_type},${event.object_number},
        ${input.delivery ?? null},${input.summary.slice(0, 300)},${facts},'[]',${key},'filtered','ignore',${input.reason.slice(0, 1000)},
        ${JSON.stringify({ filtered: input.code })},${now},${now})
      ON CONFLICT (event_key) DO NOTHING RETURNING id`;
    if (!rows.length) return;
    for (const option of options) {
      if (option.hook) await enqueueDispatchHandoff(store, `decision:${id}:declined:${option.id}`, {
        kind: 'declined', hook: option.hook, event, ref: option.ref ?? null, reason: input.code,
      });
    }
    if (options.some(option => option.hook)) await store.pg.afterCommit(() => resumeDispatchHandoffs(store, `decision:${id}:`));
  });
}

export const filteredRetentionMs = 30 * 86400000;
export async function pruneFiltered(store: Store, now = Date.now()): Promise<number> {
  return (await store.pg.sql`DELETE FROM dispatch_events WHERE state='filtered' AND created_at<${new Date(now - filteredRetentionMs).toISOString()}`).count;
}

export { dispatchLeaseMs };
export async function renewDispatchLease(store: Store, event: Row): Promise<boolean> {
  const rows = await store.pg.sql`UPDATE dispatch_events SET lease_until=extract(epoch from clock_timestamp())*1000+${dispatchLeaseMs}
    WHERE id=${event.id} AND lease=${event.lease} AND state='dispatching'
      AND lease_until>extract(epoch from clock_timestamp())*1000 RETURNING id`;
  return rows.length > 0;
}

export class InvalidDecision extends Error { constructor(readonly code: string, message: string) { super(message); } }

const allowedGenericWrites = new Set(['pull_request', 'review', 'github', 'actions_rerun']);

/** A null role is the Task Manager's team. Every pull_request development task runs via the Task Manager's team (#1331). */
function mapShorthandWork(shorthand: string): { role: string | null; writes: string[] } | null {
  if (shorthand === 'review' || shorthand === 'review.issue' || shorthand === 'review.pr') return { role: 'reviewer', writes: ['review'] };
  if (shorthand === 'reply' || shorthand === 'workflow.issue' || shorthand === 'workflow.pr') return { role: 'reviewer', writes: ['github'] };
  if (shorthand === 'development' || shorthand === 'development.issue' || shorthand === 'development.pr') return { role: null, writes: ['pull_request'] };
  if (shorthand === 'test') return { role: 'test', writes: [] };
  if (shorthand === 'report' || shorthand === 'task.request') return { role: 'reviewer', writes: [] };
  return null;
}

function defaultEventTarget(context: DispatchContext): NormalizedTaskTarget | null {
  const event = context.event;
  if (event.type === 'actions.run_failed') {
    const sha = (context.facts as any)?.run?.head_sha;
    return typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha) ? { type: 'commit', ref: sha } : null;
  }
  if (!event.object_type || !event.object_number) return null;
  const type = event.object_type === 'pr' ? 'pr' : 'issue';
  const head = (context.facts as any)?.object?.head ?? (context.facts as any)?.push?.after ?? null;
  return {
    type,
    number: Number(event.object_number),
    ...(type === 'pr' && typeof head === 'string' && /^[a-f0-9]{40}$/.test(head) ? { ref: head } : {}),
  };
}

/** Validates a Manager or rule decision; removes `dispatch_option_not_offered` lock-in in favor of generic task dispatch. */
export async function checkDecision(store: Store, context: DispatchContext, value: any): Promise<Decision> {
  const failDecision = (code: string, message: string): never => { throw new InvalidDecision(code, message); };
  if (!value || typeof value !== 'object') failDecision('dispatch_decision_invalid', 'The decision must be an object.');
  const decision = value.decision;
  const ids = Array.isArray(value.option_ids) ? value.option_ids.map(String) : [];
  if (!['create', 'continue', 'ignore'].includes(decision)) {
    failDecision('dispatch_decision_invalid', 'decision must be create, continue or ignore.');
  }
  if (decision !== 'ignore') {
    try { await assertTaskCaller(store, await eventTaskCaller(store, String(context.event.repository_id), String(context.event.id)), true); }
    catch (error) { if (error instanceof HttpError) throw new TaskError(error.code, 'waiting_configuration'); throw error; }
  }
  const reason = typeof value.reason === 'string' ? value.reason.trim() : '';
  if (!reason) failDecision('dispatch_reason_required', 'Give the reason for the decision.');
  if (new Set(ids).size !== ids.length) failDecision('dispatch_decision_invalid', 'option_ids repeat an option.');
  if (decision === 'ignore' && ids.length) failDecision('dispatch_decision_invalid', 'ignore takes no option_ids.');

  if (decision === 'continue') {
    const normalizedIds = ids.map((id: string) => (id.startsWith('continue:') ? id : 'continue:' + id));
    if (new Set(normalizedIds).size !== normalizedIds.length) {
      failDecision('dispatch_decision_invalid', 'option_ids repeat an option.');
    }
    const allowMultiSubscription = context.event.type === 'subscription.check';
    if (
      normalizedIds.length === 0
      || (!allowMultiSubscription && normalizedIds.length !== 1)
      || (allowMultiSubscription && normalizedIds.length > 10)
      || normalizedIds.some((id: string) => !context.continuations.some(option => option.id === id))
    ) {
      failDecision('dispatch_continuation_unavailable', 'continue needs an active or resumable task id from continuations.');
    }
    return { decision: 'continue', option_ids: normalizedIds, reason: reason.slice(0, 1000), model: typeof value.model === 'string' ? value.model : null };
  }

  if (decision === 'ignore') {
    return { decision: 'ignore', option_ids: [], reason: reason.slice(0, 1000), model: typeof value.model === 'string' ? value.model : null };
  }

  // Parse brief
  let brief: Decision['brief'] = null;
  if (value.brief !== undefined && value.brief !== null) {
    const goal = typeof value.brief?.goal === 'string' ? value.brief.goal.trim() : '', criteria = value.brief?.criteria ?? [];
    if (!goal) failDecision('dispatch_brief_invalid', 'brief belongs to create and needs a goal.');
    if (!Array.isArray(criteria) || criteria.some((c: unknown) => typeof c !== 'string' || !c.trim())) {
      failDecision('dispatch_brief_invalid', 'brief.criteria must be an array of nonempty strings; no criteria are discarded.');
    }
    brief = { goal, criteria: criteria.map((c: string) => c.trim()) };
  }

  const actionsEvent = context.event.type === 'actions.run_failed';

  // Domain event adapter options (`observe`, `notes`, `check`) keep their module hook binding
  const allEventOptions: (CreateOption | UnavailableWork)[] = [...context.options, ...context.unavailable];
  const domainMatches: CreateOption[] = [];
  for (const id of ids) {
    const found = context.options.find(o => (o.id === id || o.work === id) && (o.spec.type === 'event' || o.spec.type === 'request'));
    if (found) domainMatches.push(found);
  }
  if (domainMatches.length > 0 && domainMatches.length === ids.length) {
    let writes: string[] | null = null;
    if (value.writes !== undefined && value.writes !== null) {
      if (!Array.isArray(value.writes) || value.writes.some((w: unknown) => typeof w !== 'string')) {
        failDecision('dispatch_writes_invalid', 'writes must be an array of write ids.');
      }
      writes = value.writes.map((w: string) => (w === 'issue' ? 'github' : w));
    }
    return {
      decision: 'create',
      option_ids: domainMatches.map((o: CreateOption) => o.id),
      reason: reason.slice(0, 1000),
      brief,
      writes,
      model: typeof value.model === 'string' ? value.model : null,
    };
  }

  // When a single domain option exists, retain its hook binding for a create without explicit work.
  const singleDomain = !ids.length && context.options.length === 1 && (context.options[0]!.spec.type === 'event' || context.options[0]!.spec.type === 'request')
    ? context.options[0]
    : undefined;
  if (singleDomain && !context.event.object_number) {
    return {
      decision: 'create',
      option_ids: [singleDomain.id],
      role: typeof value.role === 'string' ? value.role : null,
      writes: Array.isArray(value.writes) ? value.writes.map(String) : null,
      reason: reason.slice(0, 1000),
      brief,
      model: typeof value.model === 'string' ? value.model : null,
    };
  }

  // Generic `task.request` creation: resolve role, writes, target
  let role: string | null = typeof value.role === 'string' && value.role.trim() ? value.role.trim() : null;
  let writes: string[] | null = null;
  if (value.writes !== undefined && value.writes !== null) {
    if (!Array.isArray(value.writes) || value.writes.some((w: unknown) => typeof w !== 'string')) {
      failDecision('dispatch_writes_invalid', 'writes must be an array of write ids.');
    }
    // Map legacy write aliases ('reply' -> 'review'/'github', 'labels' -> 'review', 'issue' -> 'github') cleanly
    const mapped = new Set<string>();
    for (const rawWrite of value.writes as string[]) {
      if (allowedGenericWrites.has(rawWrite)) mapped.add(rawWrite);
      else if (rawWrite === 'reply' || rawWrite === 'labels') mapped.add(ids.includes('reply') ? 'github' : 'review');
      else if (rawWrite === 'issue') mapped.add('github');
      else failDecision('dispatch_writes_not_allowed', `Unsupported task write "${rawWrite}". Use pull_request, review, github, or actions_rerun.`);
    }
    writes = [...mapped];
  }

  if (ids.length > 0) {
    // Support legacy `work` shorthand array (`['review']`, `['reply']`, `['development']`, or role names)
    const combinedWrites = new Set<string>(writes ?? []);
    // The first shorthand that names an executor decides it, the team (null) included; an explicit role always wins.
    let executorSet = role !== null;
    const assign = (value: string | null) => { if (!executorSet) { role = value; executorSet = true; } };
    for (const id of ids) {
      if (actionsEvent && (id === 'analysis' || id === 'actions.failures')) {
        assign('dev');
        continue;
      }
      // The offered option says what a shorthand means on this event: `development` is an Issue's development or the
      // revision of the bot's pull request.
      const matchingOption = allEventOptions.find((o: CreateOption | UnavailableWork) => o.id === id || o.work === id);
      const mapped = (matchingOption ? mapShorthandWork(matchingOption.work) : null)
        ?? mapShorthandWork(id === 'development' && context.event.object_type === 'pr' ? 'development.pr' : id)
        ?? (matchingOption ? mapShorthandWork(matchingOption.id) : null);
      if (mapped) {
        assign(mapped.role);
        if (writes === null) for (const w of mapped.writes) combinedWrites.add(w);
        continue;
      }
      const roleMatch = (await currentRoleConfiguration(store, String(context.event.repository_id))).roles.find(r => r.role_id === id && r.enabled && r.kind !== 'evaluator');
      if (roleMatch) {
        assign(roleMatch.role_id);
        continue;
      }
      failDecision('dispatch_decision_invalid', `Unknown work or role "${id}". Pass role (e.g. reviewer, dev, test) and writes.`);
    }
    writes = [...combinedWrites];
  } else {
    writes ??= role === 'reviewer' ? ['review'] : [];
  }

  // Every generic project task unifies onto Task Manager team mode (`role = null`). An optional worker role named by
  // a caller or legacy standing rule is validated and preserved solely as an advisory `suggested_role` hint.
  const config = await currentRoleConfiguration(store, String(context.event.repository_id));
  const controllerRole = config.controller.role;
  let suggestedRole: string | null = null;
  if (role !== null && role !== controllerRole) {
    const configRoles = config.roles;
    const found = configRoles.find(r => r.role_id === role);
    if (!found || found.kind === 'evaluator') {
      failDecision('dispatch_role_invalid', `Role "${role}" is not an available worker role in this project.`);
    }
    suggestedRole = role;
  }
  role = null;

  let target: NormalizedTaskTarget | null = null;
  if (value.target !== undefined && value.target !== null) {
    try { target = normalizeTaskTarget(value.target) ?? null; }
    catch { failDecision('dispatch_target_invalid', 'target must be {type:"issue"|"pr",number} or {type:"branch"|"commit",ref}.'); }
  } else {
    target = defaultEventTarget(context);
  }

  // Developing an Issue requires an explicit brief (goal + criteria)
  const isIssueDev = writes.includes('pull_request') && target?.type === 'issue';
  if (isIssueDev && !brief) {
    failDecision('dispatch_brief_required', 'Developing an Issue requires a brief with goal and acceptance criteria.');
  }

  return {
    decision: 'create',
    option_ids: actionsEvent ? [] : ids,
    role,
    ...(suggestedRole ? { suggested_role: suggestedRole } : {}),
    writes,
    target,
    reason: reason.slice(0, 1000),
    brief,
    model: typeof value.model === 'string' ? value.model : null,
    basis: value.basis ?? null,
    rule: value.rule ?? null,
  };
}

const log = (store: Store, taskId: string, value: Json) => insertTaskLog(store, { id: taskId }, JSON.stringify(value));
/** What a decision leaves to deliver once it committed (dispatch_handoffs). */
type DecisionAction = Exclude<DispatchHandoff, { kind: 'carry_updates' | 'bot_pr_requests' }>;

async function priorDispatchedTask(store: Store, event: Row, key: string, kind: string): Promise<Row | undefined> {
  const [task] = await store.pg.sql`SELECT t.id,t.input FROM tasks t JOIN task_origins o ON o.task_id=t.id
    WHERE t.unique_key=${key} AND t.repository_id=${event.repository_id} AND t.kind=${kind}
      AND o.source_kind='event' AND o.source_message=${event.id} AND o.project_id=t.repository_id FOR UPDATE OF t`;
  return task;
}

/** Creates a generic `task.request` task from a Manager event decision. */
async function createGenericDispatchedTask(store: Store, event: Row, checked: Decision, executor: string | null, rawOptions: CreateOption[], after: DecisionAction[]): Promise<string | null> {
  const repo = String(event.repository_id);
  const target = checked.target ?? undefined;
  const writes = checked.writes ?? [];
  const targetKey = target
    ? target.type === 'issue' || target.type === 'pr'
      ? `${target.type}:${target.number ?? ''}${target.ref ? `@${target.ref}` : ''}`
      : `${target.type}:${target.ref ?? ''}`
    : 'none';
  const uniqueSuffix = `${executor ?? 'team'}:${[...writes].sort().join(',')}:${targetKey}`;
  const key = `${repo}:dispatch:${event.event_key}:${uniqueSuffix}`;

  const isReview = writes.includes('review') && !writes.includes('pull_request');
  const isPrDev = writes.includes('pull_request');
  const facts = (() => { try { return JSON.parse(String(event.facts || '{}')); } catch { return {}; } })();
  const hasPayload = (o: CreateOption) => o.spec && typeof o.spec === 'object' && 'input' in o.spec && typeof (o.spec as any).input === 'object' && !!(o.spec as any).input;
  const objectOption = rawOptions.find(o => hasPayload(o) && (checked.option_ids.includes(o.id) || checked.option_ids.includes(o.work)))
    ?? rawOptions.find(o => hasPayload(o) && (isReview ? o.id === 'review' || o.work.startsWith('review.') : isPrDev ? o.id === 'development' || o.work.startsWith('development.') : true))
    ?? rawOptions.find(hasPayload);
  const webhookPayload = objectOption && 'input' in objectOption.spec && typeof (objectOption.spec as any).input === 'object' && (objectOption.spec as any).input
    ? ((objectOption.spec as any).input as Record<string, unknown>)
    : {};

  const objectNumber = target && (target.type === 'issue' || target.type === 'pr') ? target.number ?? null : (event.object_number != null ? Number(event.object_number) : null);
  const headSha = (target?.type === 'pr' || target?.type === 'commit') && target.ref && /^[a-f0-9]{40}$/.test(target.ref)
    ? target.ref
    : typeof facts?.object?.head === 'string' && /^[a-f0-9]{40}$/.test(facts.object.head)
      ? facts.object.head
      : null;
  const defaultGoal = isReview
    ? `Review ${target?.type === 'pr' ? `PR #${objectNumber}` : `Issue #${objectNumber}`}: ${String(facts?.object?.title || event.summary).slice(0, 300)}`
    : isPrDev
      ? `${target?.type === 'pr' ? `Revise bot PR #${objectNumber}` : `Implement Issue #${objectNumber}`}: ${String(facts?.object?.title || event.summary).slice(0, 300)}`
      : String(event.summary);
  const goal = checked.brief?.goal || defaultGoal;
  const criteria = checked.brief?.criteria?.length
    ? checked.brief.criteria
    : isReview
      ? ['Inspect the actual repository diff and discussion context, then publish a grounded review via post_review.']
      : isPrDev
        ? ['Implement the requested change, pass project verification, and deliver via push_bot_branch + github_write.']
        : ['Complete the requested analysis with verifiable repository evidence and deliver via submit_report.'];
  const endpoint = isPrDev ? 'reviewable_pull_request' : isReview ? 'review' : 'report';
  const contract = {
    goal,
    scope: [goal.slice(0, 2000)],
    criteria,
    endpoint,
    source: { type: 'dispatch', event_id: String(event.id), ...(objectNumber ? { object_number: objectNumber } : {}) },
    completeness: 'explicit' as const,
  };
  const manager = {
    event_id: event.id,
    reason: checked.reason,
    ...(checked.brief ? { brief: checked.brief } : {}),
    ...(writes.length ? { writes } : {}),
  };

  // Capture any bot PR revision requests from the event options so `bot_pr_requests` stays accurate (#1104)
  const devPrOption = rawOptions.find(o => o.id === 'development' || o.work === 'development.pr');
  const revisionRequests = isPrDev && target?.type === 'pr' && devPrOption?.spec && 'requests' in devPrOption.spec && Array.isArray((devPrOption.spec as any).requests)
    ? (devPrOption.spec as any).requests
    : undefined;

  const id = randomId(), now = new Date().toISOString();
  const savedInput = {
    ...webhookPayload,
    ...(event.type === 'actions.run_failed' ? {
      run_id: facts.run?.id,
      actions_failure: {
        attempt: facts.run?.attempt,
        head_sha: facts.run?.head_sha,
        ...(facts.run?.workflow ? { workflow: facts.run.workflow } : {}),
        ...(facts.run?.display_title ? { display_title: facts.run.display_title } : {}),
        ...(facts.run?.workflow_path ? { workflow_path: facts.run.workflow_path } : {}),
        ...(facts.run?.branch ? { branch: facts.run.branch } : {}),
      },
      context_files: { 'run.json': JSON.stringify({ run: facts.run, failed_jobs: facts.failed_jobs }, null, 2) },
    } : {}),
    generic: true,
    intent: isPrDev ? 'development' : isReview ? 'review' : 'report',
    delivery: null,
    request: goal,
    contract,
    manager,
    ...(target ? { target } : {}),
    ...(checked.suggested_role ? { suggested_role: checked.suggested_role } : {}),
    ...(executor ? { executor_role: executor } : {}),
    ...(revisionRequests?.length
      ? {
          revision: (webhookPayload as any)?.revision?.source === 'review'
            ? { ...(webhookPayload as any).revision, asked_by: (webhookPayload as any).revision.asked_by ?? revisionRequests }
            : { ...(webhookPayload as any)?.revision, source: (webhookPayload as any)?.revision?.source || 'request', requests: revisionRequests },
          revision_requests: revisionRequests,
        }
      : {}),
  };

  // Review cadence (push debounce, cooldown after a published review, hourly burst limit) delays a new review's first run.
  const reviewSchedule = isReview
    ? await scheduleNewReviewTask(store, repo, objectNumber, String(event.type || ''))
    : null;
  const savedInputWithPacing = reviewSchedule?.debounceStartedAt
    ? { ...savedInput, debounce_started_at: reviewSchedule.debounceStartedAt }
    : savedInput;
  const nextRunAt = reviewSchedule?.nextRunAt ?? 0;
  let taskId = id;
  const inserted = await insertTask(store, { id, repository_id: repo, kind: 'task.request', status: 'queued', summary: summarizeTaskTitle(goal, 160), unique_key: key,
    input: await storedInput(store, savedInputWithPacing, repo), object_number: objectNumber, head_sha: headSha, source_delivery_id: event.delivery_id ?? null,
    next_run_at: nextRunAt, created_at: now, updated_at: now },
  { ignoreConflict: true });
  if (inserted) {
    const records = new TaskRecords(store);
    await records.contract(id, contract as any);
    await updateTask(store, id, { input: await storedInput(store, { ...savedInputWithPacing, contract: (await records.get(id)).contract }, repo) });
    await setGrant(store, { id, repository_id: repo }, writes, 'role:manager', null);
    await captureTaskConfiguration(store, id);
    await log(store, id, { type: 'queued', repository_id: repo, detail: `排队中，等待仓库 ${repo} 的虚拟电脑空闲…` });
    if (reviewSchedule?.reason && reviewSchedule.nextRunAt > 0) {
      await log(store, id, {
        type: 'review_paced',
        reason: reviewSchedule.reason,
        delay_ms: reviewSchedule.delayMs,
        next_run_at: reviewSchedule.nextRunAt,
        recent_hour_publishes: reviewSchedule.recentHourPublishes,
        detail: reviewPacingDetail(reviewSchedule),
      });
    }
  } else {
    const prior = await priorDispatchedTask(store, event, key, 'task.request');
    if (!prior || taskInput(store, prior.input)?.intent !== savedInput.intent) return null;
    taskId = String(prior.id);
  }
  if (revisionRequests?.length && objectNumber) {
    await recordBotPrRequests(store, { repositoryId: repo, number: objectNumber, taskId, at: now, requests: revisionRequests, updateDate: false });
  }
  return taskId;
}

/** Creates one domain-adapter option's task (`release.observe`, `release.notes`, or scheduled `manager.check`). */
async function createOptionTask(store: Store, event: Row, option: CreateOption, decision: Decision): Promise<string | null> {
  const manager = {
    event_id: event.id,
    reason: decision.reason,
    ...(decision.brief ? { brief: decision.brief } : {}),
    ...(decision.writes ? { writes: decision.writes } : {}),
  };
  const spec = option.spec, repo = String(event.repository_id);
  if (spec.type === 'generic') return null;
  if (spec.type === 'event') {
    const kind = spec.taskKind ?? spec.kind, key = `${repo}:${spec.kind}:${spec.key}`;
    const task = await enqueueEventTask(store, repo, spec.kind, spec.key, spec.sha, { ...(spec.input as any), manager }, spec.summary,
      { ...(spec.taskKind ? { kind: spec.taskKind } : {}), ...(spec.writes !== undefined ? { writes: spec.writes } : {}) });
    const current = await readTask(store, String(task.id), true);
    if (!current || current.kind !== kind || current.repository_id !== repo || current.unique_key !== key) return null;
    const input = taskInput(store, current.input);
    if (input?.manager?.event_id === event.id) return String(current.id);
    // The schedule offers the active caretaking run's key intentionally, even though an earlier occurrence created it.
    if (spec.kind === CARETAKING_ADAPTER_ID && input?.event_adapter === spec.kind && eventTaskActive(current)
      && (await getActiveCaretakingRun(store, repo))?.task_id === current.id) return String(current.id);
    return (await priorDispatchedTask(store, event, key, kind))?.id ?? null;
  }
  if (spec.type !== 'request') return null;
  const key = `${repo}:task.request:${spec.key}`;
  const file_issues = spec.file_issues === true ? true : spec.file_issues === false ? false : undefined;
  const issueFlag = file_issues !== undefined ? { file_issues } : {};
  const goal = decision.brief?.goal || spec.request;
  const contract = {
    goal,
    scope: [spec.request.slice(0, 2000)],
    criteria: decision.brief?.criteria?.length ? decision.brief.criteria : scheduledCheckCriteria(file_issues),
    endpoint: 'report',
    source: { type: 'schedule', event_id: event.id, ...issueFlag },
    completeness: 'explicit',
  };
  const id = randomId(), now = new Date().toISOString();
  if (!await insertTask(store, { id, repository_id: repo, kind: 'task.request', status: 'queued', summary: summarizeTaskTitle(goal, 160), unique_key: key,
    input: await storedInput(store, { request: spec.request, contract, manager, ...issueFlag }, repo), created_at: now, updated_at: now }, { ignoreConflict: true })) {
    const existing = await priorDispatchedTask(store, event, key, 'task.request');
    return taskInput(store, existing?.input)?.contract?.source?.type === 'schedule' ? String(existing?.id) : null;
  }
  const records = new TaskRecords(store);
  await records.contract(id, contract as any);
  await updateTask(store, id, { input: await storedInput(store, { request: spec.request, contract: (await records.get(id)).contract, manager, ...issueFlag }, repo) });
  await captureTaskConfiguration(store, id);
  if (spec.principal) {
    await store.pg.sql`INSERT INTO task_authorizations (task_id, principal_id, tenant_id, project_id, capability)
      VALUES (${id}, ${spec.principal.principal_id}, ${spec.principal.tenant_id}, ${repo}, 'tasks.write')`;
  }
  return id;
}

async function join(store: Store, event: Row, taskId: string, decision: Decision, payloads: ReturnType<typeof dispatchPayloads>, after: DecisionAction[], target?: ContinueOption) {
  // Locked: its input is read, merged with the event and written back.
  const task = (await readTask(store, taskId, true))!;
  const isSubscriptionContinuation = target?.match === 'subscription';
  const merge = isSubscriptionContinuation ? null : payloads.merge();
  const isDormantDev = !isSubscriptionContinuation
    && task.kind === 'task.request'
    && ['pr_opened', 'completed'].includes(String(task.status))
    && (await taskPermissions(store, task)).writes.includes('pull_request');
  let recordedRequests: any[] = [];
  // Cross-object subscription wakeups only resolve event_subscriptions + log the wakeup; never overwrite the subscribed
  // task's own PR/Issue merge state, head SHA target, revision requests, or bot_pr_requests with another object's event (#1409).
  if (merge) {
    const wake = dispatchUpdateRef(store, String(event.id));
    const update = { ...wake, at: event.created_at ?? new Date().toISOString() };
    // The update row is written now, before the PostgreSQL half commits: the round started below reads it. Its event key
    // keeps it once, so the event applied again merges nothing twice.
    const inserted = await insertReviewUpdate(store, taskId, String(task.repository_id), merge.key, update);
    if (inserted.changes) {
      const input = taskInput(store, task.input);
      const isDevWithPr = task.kind === 'development.pr' || task.kind === 'development.issue' || (task.kind === 'task.request' && (input.target?.type === 'pr' || input.target?.type === 'issue' || Boolean(input.bot_pr) || Boolean(input.pr_number)) && (await taskPermissions(store, task)).writes.includes('pull_request'));
      const singleReq = isDevWithPr ? merge.data?.revision_request : null;
      const multiReqs = isDevWithPr && Array.isArray(merge.data?.revision_requests) ? merge.data.revision_requests : [];
      recordedRequests = [...(singleReq ? [singleReq] : []), ...multiReqs];
      if (!isDormantDev) {
        const known = (input.revision?.requests || []) as any[];
        const updatedKnown = known.map(k => {
          const editedMatch = recordedRequests.find(r => r && r.edited && k.type === r.type && String(k.id) === String(r.id));
          return editedMatch ? { ...k, ...editedMatch } : k;
        });
        const addedReqs = recordedRequests.filter(r => r && !known.some(k => k.type === r.type && String(k.id) === String(r.id)));
        const hasEditedReq = recordedRequests.some(r => r?.edited && known.some(k => k.type === r.type && String(k.id) === String(r.id)));
        const revision = addedReqs.length || hasEditedReq
          ? { revision: { ...(input.revision || {}), source: input.revision?.source || 'request', requests: [...updatedKnown, ...addedReqs] } }
          : {};
        const pushedHead = typeof merge.head === 'string' && /^[a-f0-9]{40}$/.test(merge.head) ? merge.head : null;
        const headMove = task.kind === 'task.request' && input.target?.type === 'pr' && pushedHead && pushedHead !== task.head_sha
          ? { move_to_sha: pushedHead, target: { ...input.target, ref: pushedHead } }
          : {};
        const conflictBase = (merge.data?.wake_type === 'pull_request.conflicted' || (merge.data?.wake_type === 'pull_request.patrol' && merge.data?.is_conflicted === true))
          && typeof merge.data?.base_sha === 'string' && /^[a-f0-9]{40}$/.test(merge.data.base_sha)
          ? { conflict_base_sha: merge.data.base_sha, ...(typeof merge.data.base_ref === 'string' ? { conflict_base_ref: merge.data.base_ref } : {}) }
          : {};
        const wakeEvents = merge.data?.wake_type
          ? { wake_events: [...(Array.isArray(input.wake_events) ? input.wake_events : []).slice(-19), wake] }
          : {};
        // A push to a review still waiting out its debounce moves its start later (up to the cap); a mention starts it now.
        const isQueuedReview = task.status === 'queued' && (await taskPermissions(store, task)).writes.includes('review');
        const isMentionEvent = event.type === 'issue.mention' || event.type === 'pull_request.mention' || merge.trigger?.reason === 'mention';
        const isPushEvent = event.type === 'pull_request.synchronize' || merge.trigger?.reason === 'pushed';
        const slid = isQueuedReview && isPushEvent && !isMentionEvent
          ? slideQueuedPushDebounce(Number(task.next_run_at || 0), input.debounce_started_at)
          : null;
        const nextInput = {
          ...input,
          ...revision,
          ...headMove,
          ...conflictBase,
          ...wakeEvents,
          ...(slid ? { debounce_started_at: slid.debounceStartedAt } : {}),
          merged_updates: [...(input.merged_updates || []), merge.trigger],
        };
        const nextRun = isQueuedReview && isMentionEvent && Number(task.next_run_at || 0) > 0 ? { next_run_at: 0 }
          : slid ? { next_run_at: slid.nextRunAt } : {};
        await updateTask(store, taskId, { input: await storedInput(store, nextInput, String(task.repository_id)), ...nextRun });
      }
    }
  }
  await resolveSubscriptionsByManager(store, taskId, event, decision.reason);
  await log(store, taskId, {
    type: 'dispatch',
    relation: 'continued',
    ...(isSubscriptionContinuation ? { match: 'subscription' } : {}),
    event_id: event.id,
    event_type: event.type,
    reason: decision.reason,
    detail: isSubscriptionContinuation
      ? `Manager 通过事件订阅将事件「${event.summary}」关联并唤醒这个任务：${decision.reason}`
      : `Manager 把事件「${event.summary}」续接到这个任务：${decision.reason}`,
  });
  if (isSubscriptionContinuation) return;
  if (task.status === 'succeeded') await continueFinishedReview(store, taskId);
  if (isDormantDev) await continueDevelopmentTask(store, taskId, event, merge, decision.reason);
  if (recordedRequests.length) {
    const [ownedPr] = await store.pg.sql`SELECT number FROM bot_pull_requests WHERE repository_id=${String(task.repository_id)} AND source_task_id=${taskId}
      ORDER BY number DESC LIMIT 1`;
    const prNumber = event.object_type === 'pr' && event.object_number ? Number(event.object_number) : Number(ownedPr?.number ?? task.object_number);
    await recordBotPrRequests(store, { repositoryId: String(task.repository_id), number: prNumber, taskId, at: new Date().toISOString(),
      requests: recordedRequests, updateDate: true });
  }
  const facts = JSON.parse(String(event.facts || '{}'));
  const isIssueDev = task.kind === 'development.issue' || (task.kind === 'task.request' && taskInput(store, task.input)?.target?.type === 'issue');
  if (isIssueDev && task.status === 'waiting_permission' && task.error_code === 'development_not_approved' && event.type === 'issue.labeled' && facts.development?.label
    && await updateTask(store, taskId, { status: 'queued', error_code: null, next_run_at: 0, retry_count: 0, wait_count: 0, retry_error_code: null, retry_cycle_started_at: null },
      sql => sql`status='waiting_permission'`)) {
    await log(store, taskId, { type: 'resumed', reason: 'development_label_added', event_id: event.id, detail: `开发标签重新加上（${String(facts.label ?? facts.development.label)}），Manager 续接，开发继续。` });
  }
  if (event.type === 'pull_request.patrol'
    && ['retry_wait', 'waiting_environment', 'waiting_configuration', 'waiting_permission'].includes(String(task.status))
    && await updateTask(store, taskId, { status: 'queued', error_code: null, next_run_at: 0, retry_count: 0, wait_count: 0, retry_error_code: null, retry_cycle_started_at: null,
      updated_at: new Date().toISOString() }, sql => sql`status IN ('retry_wait','waiting_environment','waiting_configuration','waiting_permission')`)) {
    await log(store, taskId, { type: 'resumed', reason: 'bot_pr_patrol', event_id: event.id, detail: `内部巡检确认环境或状态已变化，Manager 续接并恢复排队：${decision.reason}` });
  }
}

export async function applyDecision(store: Store, event: Row, decision: Decision, lease: string | null = null): Promise<{ created: string[]; continued: string[] }> {
  try {
    return await store.pg.transaction(async sql => {
      const row = await readDispatchEvent(store, String(event.id));
      if (!row) throw new InvalidDecision('dispatch_lease_lost', 'The event no longer exists.');
      await lockProjectConfigurationForRead(sql, String(row.repository_id));
      await lockDispatchKeys(sql, row);
      const current = await readDispatchEvent(store, String(event.id), true);
      if (current?.state === 'decided' && current.decision_lease === lease && current.result) {
        const { created, continued } = JSON.parse(current.result);
        if (Array.isArray(created) && Array.isArray(continued)) return { created, continued };
      }
      if (!current || (lease ? !validDispatchLease(current, lease) : current.state !== 'pending')) {
        throw new InvalidDecision('dispatch_lease_lost', 'The event was decided or claimed elsewhere.');
      }
      const payloads = dispatchPayloads(store, current);
      const context = await dispatchContext(store, current, payloads), checked = await checkDecision(store, context, decision);
      if (decision.seen && context.continuations.some(option => !decision.seen!.includes(option.id))) {
        throw new InvalidDecision('dispatch_context_changed', 'A task the event could join appeared after the decision.');
      }
      const options = payloads.options();
      const created: string[] = [], continued: string[] = [], declined: string[] = [], now = new Date().toISOString();
      const caller = checked.decision === 'ignore' ? null : await eventTaskCaller(store, String(current.repository_id), String(current.id));
      let continuedTarget: ContinueOption | null = null;
      const after: DecisionAction[] = [];
      const refusals: Refusal[] = current.refusals ? JSON.parse(current.refusals) : [];
      const refuse = (refusal: Refusal) => { refusals.push({ ...refusal, at: now } as Refusal); };
      const linked = async (task: string, relation: 'created' | 'continued') => {
        const links = await sql`INSERT INTO task_events (task_id,event_id,relation,created_at) VALUES (${task},${current.id},${relation},${now})
          ON CONFLICT (task_id,event_id) DO NOTHING RETURNING event_id`;
        return links.length > 0;
      };

      if (checked.decision === 'create') {
        const domainOptions = checked.option_ids
          .map(id => options.find(entry => entry.id === id && (entry.spec.type === 'event' || entry.spec.type === 'request')))
          .filter((entry): entry is CreateOption => !!entry);

        if (domainOptions.length > 0 && domainOptions.length === checked.option_ids.length) {
          for (const option of domainOptions) {
            const refused = await managerRefusal(store, context, option.id);
            if (refused) { refuse(refused); declined.push(option.id); continue; }
            const task = await createManagedTask(store, caller!, null, () => createOptionTask(store, current, option, checked));
            if (!task) { declined.push(option.id); continue; }
            created.push(task);
            if (await linked(task, 'created')) await log(store, task, { type: 'dispatch', relation: 'created', event_id: current.id, event_type: current.type, reason: checked.reason, detail: `Manager 因事件「${current.summary}」新建这个任务：${checked.reason}` });
            if (option.hook) after.push({ kind: 'created', hook: option.hook, taskId: task, ref: option.ref ?? null, event: current });
          }
        } else {
          // Generic `task.request` creation (#1122)
          const writes = checked.writes ?? [];
          const refused = await genericRefusal(store, context, checked.role, writes, checked.target);
          if (refused) {
            refuse(refused);
            declined.push(checked.role ?? 'task.request');
          } else {
            const isIssueDev = writes.includes('pull_request') && checked.target?.type === 'issue' && !!checked.target.number;
            const basis = isIssueDev ? decision.basis ?? await ownIssue(store, String(current.repository_id), Number(checked.target!.number)) : null;
            if (isIssueDev && !basis) {
              refuse({ work: 'pull_request', code: 'development_basis_required', reason: '开发这个 Issue 需要依据（开发标签、维护者的要求或 Manager 提示词里的规则），这次决定没有给出。' });
              declined.push('pull_request');
            } else {
              const task = await createManagedTask(store, caller!, checked.role ?? null, executor =>
                createGenericDispatchedTask(store, current, checked, executor, options, after)
              );
              if (task) {
                if (basis) await recordBasis(store, task, basis);
                created.push(task);
                if (await linked(task, 'created')) await log(store, task, { type: 'dispatch', relation: 'created', event_id: current.id, event_type: current.type, role: checked.role ?? null, writes, reason: checked.reason, detail: `Manager 因事件「${current.summary}」新建任务（${checked.role ?? 'team'}）：${checked.reason}` });
              } else {
                declined.push(checked.option_ids[0] ?? checked.role ?? 'task.request');
              }
            }
          }
        }
      }

      if (checked.decision === 'continue') {
        for (const optionId of checked.option_ids) {
          const target = context.continuations.find(option => option.id === optionId)!;
          continuedTarget = target;
          await assertManagedTask(store, caller!, target.task_id, true);
          await join(store, current, target.task_id, checked, payloads, after, target);
          continued.push(target.task_id);
          await linked(target.task_id, 'continued');
        }
      }

      for (const option of options) {
        if (option.hook && (!checked.option_ids.includes(option.id) || declined.includes(option.id))) {
          const reason = checked.decision === 'ignore' ? checked.reason : declined.includes(option.id) ? 'option_refused' : checked.reason;
          after.push({ kind: 'declined', hook: option.hook, event: current, reason, ref: option.ref ?? null });
        }
      }

      const isSubscriptionCheck = current.type === 'subscription.check';
      const fallbackCfg = subscriptionFallbackConfig();
      const subcheckEvaluated = isSubscriptionCheck && decision.subcheck_evaluated === true;
      const subcheckNowMs = (fallbackCfg.now ?? Date.now)();
      const evaluatedSubIds = subcheckEvaluated
        ? [...new Set((decision.evaluated_subscription_ids ?? (context.subscriptions ?? []).map(s => s.subscription_id)).filter(Boolean))]
        : [];
      if (subcheckEvaluated && evaluatedSubIds.length > 0) {
        await sql`UPDATE event_subscriptions
          SET fallback_eval_count = fallback_eval_count + 1
          WHERE id = ANY(${evaluatedSubIds}::text[])`;
      }
      if (subcheckEvaluated && fallbackCfg.cooldownMs > 0) {
        // Enforce minimum per-repo cooldown on any pending batch queued while this evaluation was in flight.
        await sql`UPDATE dispatch_events
          SET next_run_at = GREATEST(next_run_at, ${subcheckNowMs + fallbackCfg.cooldownMs})
          WHERE thread_key = ${current.thread_key}
            AND type = 'subscription.check'
            AND state = 'pending'`;
      }

      const rule = decision.rule ?? checked.rule ?? null, onObject = !isSubscriptionCheck && continuedTarget?.match !== 'subscription';
      const result = {
        created,
        continued,
        declined,
        manager_revision: decision.configuration_seen?.manager ?? context.configuration?.manager.revision ?? 0,
        role_config_revision: decision.configuration_seen?.roles ?? context.configuration?.roles.revision ?? 0,
        ...(checked.role ? { role: checked.role } : {}),
        ...(checked.writes ? { writes: checked.writes } : {}),
        ...(subcheckEvaluated ? { subcheck_evaluated: true, subcheck_evaluated_at: subcheckNowMs, evaluated_subscriptions: evaluatedSubIds.length } : {}),
      };
      // subscription.check is isolated from PR/Issue object threads and dispatch_threads (#300): never write
      // throwaway subcheck threads, never pollute real PR 14-turn memory, and never enqueue bot_pr_outcome.
      if (!isSubscriptionCheck) {
        await appendDispatchThread(store, current, { ...checked, rule }, created, continued, now, onObject);
      }
      if (onObject && current.object_type === 'pr') after.push({ kind: 'bot_pr_outcome', event: {
        id: current.id, repository_id: current.repository_id, object_type: current.object_type, object_number: current.object_number,
        type: current.type, facts: current.facts,
      }, decision: { ...checked, rule }, created, continued, at: now });
      for (const [index, action] of after.entries()) await enqueueDispatchHandoff(store, `decision:${current.id}:${String(index).padStart(3, '0')}`, action);

      const fence = lease
        ? sql`state='dispatching' AND lease=${lease} AND lease_until>extract(epoch from clock_timestamp())*1000`
        : sql`state='pending'`;
      const decidedAt = subcheckEvaluated ? new Date(subcheckNowMs).toISOString() : now;
      const finalized = await sql`UPDATE dispatch_events SET state='decided',decision=${checked.decision},reason=${checked.reason},
        brief=${checked.brief ? JSON.stringify(checked.brief) : null},result=${JSON.stringify(result)},
        model=${checked.model ?? decision.model ?? null},rule=${decision.rule ? JSON.stringify(decision.rule) : null},
        refusals=${refusals.length ? JSON.stringify(refusals.slice(-20)) : null},
        decision_lease=${lease},lease=NULL,lease_owner=NULL,lease_until=NULL,error=NULL,decided_at=${decidedAt}
        WHERE id=${current.id} AND ${fence} RETURNING id`;
      if (!finalized.length) throw new InvalidDecision('dispatch_lease_lost', 'The lease expired while applying the decision.');
      if (after.length) await store.pg.afterCommit(() => resumeDispatchHandoffs(store, `decision:${current.id}:`));
      return { created, continued };
    });
  } catch (error) {
    if (error instanceof HttpError) throw new TaskError(error.code, 'waiting_configuration');
    throw error;
  }
}

export async function queueSubscriptionFallbackEvent(
  store: Store,
  repositoryId: string,
  event: string,
  payload: Json,
  deliveryRecordId: string,
  now?: number,
): Promise<number> {
  const policy = await readPolicy(store, repositoryId);
  if (!policy?.enabled) return 0;
  const cfg = subscriptionFallbackConfig();
  const nowMs = now ?? (cfg.now ?? Date.now)();
  const resolvedJobMeta = event === 'workflow_job'
    ? await resolveWorkflowJobMetadata(store, repositoryId, payload)
    : undefined;
  const extracted = extractWebhookSubscriptionFacts(event, payload, resolvedJobMeta);
  const signal = factsToFallbackSignal(extracted);
  const batchItem = buildSubscriptionFallbackBatchItem(extracted, deliveryRecordId, payload, nowMs);
  const subcheckThreadKey = subscriptionCheckThreadKey(repositoryId);

  const outcome = await store.pg.transaction(async sql => {
    await lockDispatchKeys(sql, { thread_key: subcheckThreadKey, repository_id: repositoryId, object_type: null, object_number: null });
    const eligible = await activeRepositorySubscriptions(store, repositoryId, nowMs, [signal]);
    if (!eligible.length) return { queued: 0 as const, id: null as string | null, nextRunAt: 0 };

    const [existing] = await sql<Row[]>`SELECT id, facts, next_run_at, delivery_id
      FROM dispatch_events
      WHERE thread_key=${subcheckThreadKey} AND type='subscription.check' AND state='pending'
      ORDER BY seq DESC LIMIT 1 FOR UPDATE`;
    if (existing) {
      let existingFacts: Record<string, any> = {};
      try { existingFacts = JSON.parse(String(existing.facts || '{}')); } catch { existingFacts = {}; }
      const existingBatch = Array.isArray(existingFacts.batch) ? existingFacts.batch : [];
      if (
        existing.delivery_id === deliveryRecordId
        || existingBatch.some((entry: any) => entry?.delivery_id === deliveryRecordId)
      ) {
        return { queued: 0 as const, id: null as string | null, nextRunAt: Number(existing.next_run_at || 0) };
      }
      const mergedFacts = mergeSubscriptionFallbackBatch(existingFacts, batchItem, cfg.maxBatchSize, nowMs);
      const mergedSummary = formatSubscriptionFallbackSummary(mergedFacts);
      await sql`UPDATE dispatch_events
        SET summary=${mergedSummary}, facts=${JSON.stringify(mergedFacts)}
        WHERE id=${existing.id} AND state='pending'`;
      return { queued: 1 as const, id: null as string | null, nextRunAt: Number(existing.next_run_at || 0) };
    }

    // Read the latest actually-evaluated subscription.check on this repository's subcheck thread to enforce cooldown.
    let lastEvaluatedAt = 0;
    if (cfg.cooldownMs > 0) {
      const recentDecided = await sql<Row[]>`SELECT decided_at, model, result FROM dispatch_events
        WHERE thread_key=${subcheckThreadKey} AND state='decided'
        ORDER BY created_at DESC, seq DESC LIMIT 5`;
      for (const row of recentDecided) {
        let parsedResult: Record<string, any> | null = null;
        try { parsedResult = row.result ? JSON.parse(String(row.result)) : null; } catch { parsedResult = null; }
        const evaluated = parsedResult?.subcheck_evaluated === true || (parsedResult?.subcheck_evaluated !== false && row.model != null);
        if (!evaluated) continue;
        const explicitMs = Number(parsedResult?.subcheck_evaluated_at ?? 0);
        const decidedMs = row.decided_at ? Date.parse(String(row.decided_at)) : NaN;
        const ts = Number.isFinite(explicitMs) && explicitMs > 0 ? explicitMs : (Number.isFinite(decidedMs) ? decidedMs : 0);
        if (ts > lastEvaluatedAt) lastEvaluatedAt = ts;
        break;
      }
    }

    const debounceAt = cfg.debounceMs > 0 ? nowMs + cfg.debounceMs : 0;
    const cooldownAt = cfg.cooldownMs > 0 && lastEvaluatedAt > 0 ? lastEvaluatedAt + cfg.cooldownMs : 0;
    const targetAt = Math.max(debounceAt, cooldownAt);
    const nextRunAt = targetAt > nowMs ? targetAt : 0;

    const initialFacts = createSubscriptionFallbackFacts(batchItem, nowMs);
    const summary = formatSubscriptionFallbackSummary(initialFacts);
    const id = randomId();
    const createdAt = new Date(nowMs).toISOString();
    const eventKey = `subscription.check:${deliveryRecordId}`;
    const [inserted] = await sql`INSERT INTO dispatch_events
      (id,repository_id,event_key,type,source,object_type,object_number,delivery_id,summary,facts,options,merge,thread_key,next_run_at,created_at)
      VALUES (${id},${repositoryId},${eventKey},'subscription.check','github',NULL,NULL,${deliveryRecordId},
        ${summary},${JSON.stringify(initialFacts)},'[]',NULL,${subcheckThreadKey},${nextRunAt},${createdAt})
      ON CONFLICT (event_key) DO NOTHING RETURNING id`;
    if (!inserted) return { queued: 0 as const, id: null as string | null, nextRunAt: 0 };
    await store.notifications.notify('dispatch');
    return { queued: 1 as const, id, nextRunAt };
  });

  if (outcome.id) {
    if (immediate && outcome.nextRunAt === 0) return stored(store, outcome.id);
    queueMicrotask(() => wake?.());
  }
  return outcome.queued;
}

export async function taskDispatch(store: Store, taskId: string) {
  const rows = await store.pg.sql
    `SELECT e.id,e.type,e.summary,e.decision,e.reason,e.brief,e.decided_at,e.created_at,e.thread_key,te.relation
     FROM task_events te JOIN dispatch_events e ON e.id=te.event_id
     WHERE te.task_id=${taskId} ORDER BY e.seq`;
  return rows.map(row => ({
    event_id: row.id,
    type: row.type,
    summary: row.summary,
    relation: row.relation,
    decision: row.decision,
    reason: row.reason,
    brief: row.brief ? JSON.parse(row.brief) : null,
    thread_key: row.thread_key ?? null,
    created_at: row.created_at,
    decided_at: row.decided_at,
  }));
}

export async function pruneDispatchFailures(store: Store, repositoryId: string, before: string, limit = 500) {
  const rows = await store.pg.sql`DELETE FROM dispatch_failures f USING (
    SELECT f.event_id,f.attempt FROM dispatch_failures f JOIN dispatch_events e ON e.id=f.event_id
    WHERE e.repository_id=${repositoryId} AND f.created_at<${before} ORDER BY f.created_at LIMIT ${limit}
  ) old WHERE f.event_id=old.event_id AND f.attempt=old.attempt RETURNING f.event_id,f.attempt`;
  return rows.length;
}

export async function pruneDispatchThreads(store: Store, repositoryId: string, before: string, limit = 500) {
  const states = [...activeStates, 'waiting_pr_head'];
  const rows = await store.pg.sql`DELETE FROM dispatch_threads WHERE updated_at<${before} AND thread_key IN (
    SELECT dt.thread_key FROM dispatch_threads dt WHERE dt.repository_id=${repositoryId} AND dt.updated_at<${before}
      AND NOT EXISTS (SELECT 1 FROM dispatch_events e WHERE e.thread_key=dt.thread_key AND e.state IN ('pending','dispatching'))
      AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id=dt.active_task_id AND t.status=ANY(${states}))
      AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.repository_id=dt.repository_id AND t.object_number=dt.object_number AND t.status=ANY(${states}))
    ORDER BY dt.updated_at LIMIT ${limit}
  ) RETURNING thread_key`;
  return rows.length;
}
