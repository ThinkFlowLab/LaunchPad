import { boardVisibility, boardWebhook } from '../public-board/state.js';
import type { PublicBoards } from '../public-board/service.js';
import { boardExtensionWebhook } from '../public-board/extension-triggers.js';
import { evaluateWebhookEventTriggers } from '../triggers/engine.js';
import { recordWorkflowRunMetadata } from '../triggers/storage.js';
import { ingestWebhookChannelEvent } from '../channels/event-ingest.js';
import type { Row, Store } from '../storage/database.js';
import type { Json } from '../core/security.js';
import { Redactor } from '../agent/common.js';
import { pullRequestNeeded, queueWebhook } from '../review/queue.js';
import { botWakePreflightPlan, collectBotWakePreflight, type BotWakePreflight } from '../review/bot-pr-wake.js';
import { GitHub, revokeInstallationToken } from '../github/client.js';
import { actionsWebhook } from '../actions/storage.js';
import { scheduleGuardWebhook } from '../actions/schedule-guard-storage.js';
import { recordCheckWebhook } from '../tasks/external-links.js';
import { recordPullRequestLinks } from '../board/pull-request-links.js';
import { recordMergeQueueWebhook } from '../board/merge-queue-state.js';
import { schedulePrProgressCardRefreshForWebhook } from '../review/progress-refresh.js';
import { collectPrMetricsWebhook } from '../pr-metrics/collector.js';
import { approvalGateWebhook } from '../approval/gate/trigger.js';
import { platformMergeQueueWebhook } from '../merge-queue/worker.js';
import { covers, projectCeiling } from '../projects/ceiling.js';
import { matchWebhookSubscriptions } from '../tasks/event-subscriptions.js';
import { readDeliveryBody } from '../storage/webhook-bodies.js';
import { readDelivery } from '../storage/repo/event-intake.js';
import type { Queryable } from '../db/database.js';
import { readAccount, readRepository } from '../tasks/repo/reads.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { evaluatePersonalDelegatesForWebhook } from '../personal-delegates/matcher.js';
import {
  buildNormalizedWebhookContext,
  createNormalizedWebhookContextFromPayload,
  recordCiFeedEventFromWebhook,
  type NormalizedWebhookContext,
} from '../events/webhook-intake.js';
import type { WebhookInboxRow } from './webhook-processor.js';

export interface BranchCleanupTarget {
  repositoryId: string;
  prNumber: number;
}

export interface WebhookProcessResult {
  processed: boolean;
  response: Json | null;
  branchCleanup: BranchCleanupTarget | null;
  scheduleGuardWake?: boolean;
}

/**
 * Awaits every concurrent task to settle before rethrowing the first rejection so a failing consumer
 * never releases the delivery lane, `activeItems`, or `workingForProject()` while sibling consumers
 * are still running in the background.
 */
async function settleAll<T extends readonly unknown[]>(
  promises: { [K in keyof T]: Promise<T[K]> },
): Promise<T> {
  const settled = await Promise.allSettled(promises);
  for (const entry of settled) {
    if (entry.status === 'rejected') {
      throw entry.reason;
    }
  }
  return settled.map(entry => (entry as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

/**
 * Process one accepted delivery. Read the payload and perform GitHub preflight outside the completion transaction.
 * Downstream writes can commit independently, so retries reuse their event keys. The final transaction checks the
 * lease again under a row lock before committing the response and marking the inbox row complete.
 */
export async function processWebhookDelivery(
  store: Store,
  item: WebhookInboxRow,
  options: {
    githubUrl?: string;
    boards?: PublicBoards;
    now?: () => number;
    lease?: string | null;
    personalDelegates?: { wake(): void; cancelRun(runId: string): void };
  } = {},
): Promise<WebhookProcessResult> {
  const notProcessed = { processed: false, response: null, branchCleanup: null };
  const repoId = item.repository_id || '';
  // The project, while the delivery's account still owns it; read again before each later step, which may follow a move.
  const project = async () => {
    const row = repoId ? await readRepository(store, repoId) : undefined;
    return row?.account_id === item.account_id ? row : undefined;
  };
  const [delivery, owner] = await settleAll([
    readDelivery(store.pg.sql, item.delivery_record_id),
    project(),
  ] as const);
  if (!delivery) {
    await store.pg.sql`DELETE FROM webhook_inbox WHERE delivery_record_id=${item.delivery_record_id}`;
    return notProcessed;
  }
  const bytes = await readDeliveryBody(store, delivery);
  const parsed = JSON.parse(bytes.toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError('delivery payload must be a JSON object');
  }
  const payload = parsed as Json;

  let currentPullRequest: Json | undefined;
  let botWakePreflight: BotWakePreflight | undefined;
  let didPreflight = false;
  if (owner) {
    // A PR conversation comment (a mention or an update, created or edited) is reviewed at the PR's current head, which the comment does not carry.
    if (await pullRequestNeeded(store, repoId, item.event, payload)) {
      didPreflight = true;
      const github = new GitHub(store, owner, new Redactor(), async () => {}, options.githubUrl);
      await github.connect(false, { pull_requests: 'read' }, undefined, false);
      try {
        currentPullRequest = await github.object('review.pr', Number((payload.issue as Json).number));
      } finally {
        if (github.token && (await readAccount(store, String(owner.account_id)))?.type === 'github_app') {
          await revokeInstallationToken(options.githubUrl || 'https://api.github.com', github.token).catch(() => false);
        }
      }
    }
    const wakePlan = await botWakePreflightPlan(store, repoId, item.event, payload);
    if (wakePlan) {
      didPreflight = true;
      botWakePreflight = await collectBotWakePreflight(store, owner, wakePlan, options.githubUrl, item.delivery_id);
    }
  }

  const nowMs = Math.max(options.now?.() ?? Date.now(), Number(item.updated_at || 0));
  // A processor's claim may have been taken over (its lease expired) while it worked; a direct caller holds none.
  const unclaimed = (current: Row | undefined) => !current || (options.lease !== undefined && (current.state !== 'processing' || current.lease !== options.lease));
  const inboxState = async (sql: Queryable, lock = false) => (await (lock
    ? sql`SELECT state, lease FROM webhook_inbox WHERE delivery_record_id=${item.delivery_record_id} FOR UPDATE`
    : sql`SELECT state, lease FROM webhook_inbox WHERE delivery_record_id=${item.delivery_record_id}`))[0] as Row | undefined;

  // Kept in PostgreSQL, the visibility the event reports commits before this delivery's transaction.
  // Run independent pre-fanout reads (visibility sync, lease probe, project/policy reload) concurrently.
  const [wasPrivate, initialInbox, taskOwner, initialPolicy] = await settleAll([
    boardVisibility(store, item.account_id, item.event, payload),
    inboxState(store.pg.sql),
    didPreflight ? project() : Promise.resolve(owner),
    !didPreflight && owner ? readPolicy(store, String(owner.id)) : Promise.resolve(undefined),
  ] as const);
  if (unclaimed(initialInbox)) return notProcessed;
  // The tasks the delivery wakes or creates live in PostgreSQL and commit before the delivery's own transaction. A retry
  // after a failure in between finds them again by their unique and event keys.
  const tasks: Json = {};
  let scheduleGuardWake = false;
  let normalized: NormalizedWebhookContext | null = null;
  let taskPolicy: Row | undefined;
  if (taskOwner) {
    const ownerId = String(taskOwner.id);
    const policy = !didPreflight && owner && String(owner.id) === ownerId
      ? initialPolicy
      : await readPolicy(store, ownerId);
    taskPolicy = policy;
    const isCiEvent = item.event === 'check_run'
      || item.event === 'workflow_job'
      || item.event === 'check_suite'
      || item.event === 'workflow_run';
    const wfTriggerEvent = item.event === 'workflow_run'
      ? String((payload.workflow_run as Json | undefined)?.event ?? '').trim().toLowerCase()
      : '';
    // Only scheduled/dispatched workflow_run deliveries can backfill schedule_guard dispatches read by normalization.
    const scheduleGuardFeedsNormalized = item.event === 'workflow_run'
      && (wfTriggerEvent === 'schedule' || wfTriggerEvent === 'workflow_dispatch');

    const buildNormalized = () => buildNormalizedWebhookContext(store, {
      repositoryId: ownerId,
      repositoryFullName: String(taskOwner.full_name ?? (payload.repository as Json | undefined)?.full_name ?? ownerId),
      event: item.event,
      payload,
      deliveryId: item.delivery_id,
      deliveryRecordId: item.delivery_record_id,
      nowMs,
      enrich: Boolean(policy?.enabled),
    });

    // The advisory approval gate starts background evaluations and returns at once; it never fails this delivery.
    const approvalPromise = approvalGateWebhook(store, ownerId, item.event, payload, { githubUrl: options.githubUrl });
    if (scheduleGuardFeedsNormalized) {
      const [guardAndNorm] = await settleAll([
        (async () => {
          const guardRes = await scheduleGuardWebhook(store, ownerId, item.event, payload, nowMs, { policy });
          const ctx = await buildNormalized();
          return { wake: guardRes.wake, ctx };
        })(),
        recordWorkflowRunMetadata(store, ownerId, item.event, payload, nowMs),
        collectPrMetricsWebhook(store, ownerId, item.event, payload, item.delivery_id, nowMs),
        approvalPromise,
      ] as const);
      scheduleGuardWake = guardAndNorm.wake;
      normalized = guardAndNorm.ctx;
    } else {
      const [guardRes, , , , ctx] = await settleAll([
        scheduleGuardWebhook(store, ownerId, item.event, payload, nowMs, { policy }),
        recordWorkflowRunMetadata(store, ownerId, item.event, payload, nowMs),
        collectPrMetricsWebhook(store, ownerId, item.event, payload, item.delivery_id, nowMs),
        approvalPromise,
        buildNormalized(),
      ] as const);
      scheduleGuardWake = guardRes.wake;
      normalized = ctx;
    }

    const subNow = options.now ? nowMs : undefined;
    const runSubscriptions = () => policy?.enabled
      ? matchWebhookSubscriptions(store, ownerId, item.event, payload, item.delivery_record_id, subNow, { normalized })
      : Promise.resolve({ matched: [], tasksWoken: [], scriptMatched: [], diagnosticsRecorded: 0 });
    const runQueue = () => queueWebhook(store, ownerId, item.event, payload, item.delivery_record_id, currentPullRequest,
      { botWakePreflight, githubUrl: options.githubUrl, now: nowMs, policy });
    const runTriggersAndActions = async () => {
      const eventTriggerMatch = policy?.enabled
        ? await evaluateWebhookEventTriggers(store, ownerId, item.event, payload, item.delivery_record_id, {
            now: nowMs,
            normalized,
            githubUrl: options.githubUrl,
            boards: options.boards,
          })
        : { matched: 0, createdTaskIds: [], skipped: [], settled: false, settledRuleId: null };
      // Single-match deduplication (#422 Option A): if a higher-priority unified automation rule on `workflow_run`
      // already settled this completed run, do not fan out a duplicate `actions.run_failed` failure scan attempt.
      const workflowRunSettledByRule = item.event === 'workflow_run'
        && String((payload as any)?.action || '').toLowerCase() === 'completed'
        && Boolean(eventTriggerMatch.settled);
      if (!workflowRunSettledByRule) {
        await actionsWebhook(store, ownerId, item.event, payload, { policy });
      }
      return eventTriggerMatch;
    };
    const runChannelIngest = () => policy?.enabled
      ? ingestWebhookChannelEvent(store, ownerId, item.event, payload, item.delivery_id, {
          now: nowMs,
          githubUrl: options.githubUrl,
          normalized,
        })
      : Promise.resolve(null);
    const runPersonalDelegates = () => policy?.enabled
      ? evaluatePersonalDelegatesForWebhook(store, taskOwner, item.event, payload, item.delivery_id, {
          githubUrl: options.githubUrl,
          now: nowMs,
          normalized,
          onCancelRun: runId => options.personalDelegates?.cancelRun(runId),
          onEnqueued: () => options.personalDelegates?.wake(),
        })
      : Promise.resolve({ matched: 0, queuedRunIds: [] as string[], cancelledRunIds: [] as string[], skipped: [] });

    let subscriptionMatch: Awaited<ReturnType<typeof runSubscriptions>>;
    let queueCreated: number;
    let eventTriggerMatch: Awaited<ReturnType<typeof runTriggersAndActions>>;
    let delegateMatch: Awaited<ReturnType<typeof runPersonalDelegates>>;

    if (isCiEvent) {
      // High-frequency CI consumers read/write disjoint tables; fan them out in parallel to cut per-delivery latency.
      // settleAll ensures every started consumer settles before rethrowing so retries never overlap an in-flight branch.
      [subscriptionMatch, queueCreated, eventTriggerMatch, , delegateMatch] = await settleAll([
        runSubscriptions(),
        runQueue(),
        runTriggersAndActions(),
        runChannelIngest(),
        runPersonalDelegates(),
      ] as const);
    } else {
      subscriptionMatch = await runSubscriptions();
      queueCreated = await runQueue();
      eventTriggerMatch = await runTriggersAndActions();
      await runChannelIngest();
      delegateMatch = await runPersonalDelegates();
    }

    if (subscriptionMatch.matched.length) {
      Object.assign(tasks, {
        subscriptions_matched: subscriptionMatch.matched.length,
        tasks_woken: subscriptionMatch.tasksWoken.length,
      });
    }
    tasks.tasks_created = queueCreated;
    if (eventTriggerMatch.matched > 0) {
      tasks.tasks_created = Number(tasks.tasks_created || 0) + eventTriggerMatch.createdTaskIds.length;
      Object.assign(tasks, {
        event_triggers_matched: eventTriggerMatch.matched,
        event_trigger_tasks_created: eventTriggerMatch.createdTaskIds.length,
      });
    }
    if (delegateMatch.queuedRunIds.length || delegateMatch.cancelledRunIds.length) {
      Object.assign(tasks, {
        personal_delegates_queued: delegateMatch.queuedRunIds.length,
        ...(delegateMatch.cancelledRunIds.length ? { personal_delegates_cancelled: delegateMatch.cancelledRunIds.length } : {}),
      });
    }
  }
  const [midInbox, freshOwner] = await settleAll([
    inboxState(store.pg.sql),
    project(),
  ] as const);
  if (unclaimed(midInbox)) return notProcessed;
  // The public board's queue and the commit checks are written before the delivery's own transaction: a later attempt of
  // a delivery whose transaction below failed queues and upserts them again harmlessly.
  const boardNormalized = normalized ?? createNormalizedWebhookContextFromPayload({
    repositoryId: repoId || String((payload.repository as Json | undefined)?.id ?? ''),
    repositoryFullName: String(freshOwner?.full_name ?? (payload.repository as Json | undefined)?.full_name ?? repoId),
    event: item.event,
    payload,
    deliveryId: item.delivery_id,
    deliveryRecordId: item.delivery_record_id,
    nowMs,
  });
  await settleAll([
    boardWebhook(store, item.account_id, item.event, payload, {}, wasPrivate),
    boardExtensionWebhook(store, item.account_id, item.event, payload, { now: nowMs, normalized: boardNormalized }),
    freshOwner ? recordCheckWebhook(store, String(freshOwner.id), item.event, payload) : Promise.resolve(),
    freshOwner ? recordPullRequestLinks(store, String(freshOwner.id), payload, nowMs) : Promise.resolve(),
    freshOwner ? recordMergeQueueWebhook(store, String(freshOwner.id), item.event, payload, nowMs) : Promise.resolve(),
  ] as const);
  if (freshOwner) {
    await platformMergeQueueWebhook(store, String(freshOwner.id), item.event, payload);
    await schedulePrProgressCardRefreshForWebhook(store, String(freshOwner.id), item.event, payload as Record<string, any>, { now: nowMs }).catch(() => 0);
  }
  return store.pg.transaction(async sql => {
    if (unclaimed(await inboxState(sql, true))) return notProcessed;
    const response: Json = {
      ok: true,
      record_id: item.delivery_record_id,
      duplicate: false,
      accepted: true,
      queued: false,
      tasks_created: 0,
    };
    let branchCleanup: BranchCleanupTarget | null = null;
    if (freshOwner) {
      const ownerId = String(freshOwner.id);
      const ciCtx = normalized && normalized.repositoryId === ownerId
        ? normalized
        : createNormalizedWebhookContextFromPayload({
            repositoryId: ownerId,
            repositoryFullName: String(freshOwner.full_name ?? (payload.repository as Json | undefined)?.full_name ?? ownerId),
            event: item.event,
            payload,
            deliveryId: item.delivery_id,
            deliveryRecordId: item.delivery_record_id,
            nowMs,
          });
      await recordCiFeedEventFromWebhook(sql, store, ciCtx);
      const policy = !didPreflight && taskOwner && String(taskOwner.id) === ownerId
        ? taskPolicy
        : await readPolicy(store, ownerId);
      const pr = payload.pull_request as Json | undefined;
      // A disabled project archives everything, whatever its review switch says; the deliveries page says which one held it back.
      Object.assign(response, {
        review_outcome: pr?.draft === true
          ? 'draft'
          : policy && !policy.enabled
            ? 'project_disabled'
            : !covers(projectCeiling(store, ownerId, policy), 'comment')
              ? 'review_disabled'
              : 'not_trigger',
      });
      Object.assign(response, tasks);
      if (item.event === 'pull_request' && item.action === 'closed') {
        const closedPr = payload.pull_request as any;
        const prNumber = Number(closedPr?.number);
        const isMerged = closedPr?.merged === true
          || (typeof closedPr?.merged_at === 'string' && Number.isFinite(Date.parse(closedPr.merged_at)));
        if (isMerged && Number.isSafeInteger(prNumber) && prNumber >= 1) {
          const [st] = await sql`SELECT state,merged,branch_cleanup_status FROM bot_pr_states WHERE repository_id=${ownerId} AND number=${prNumber}`;
          if (st && String(st.state || '').toLowerCase() === 'closed' && Number(st.merged) === 1 && st.branch_cleanup_status === 'pending') {
            branchCleanup = { repositoryId: ownerId, prNumber };
          }
        }
      }
    }
    await sql`
      WITH updated_delivery AS (
        UPDATE deliveries SET response=${JSON.stringify(response)} WHERE id=${item.delivery_record_id}
      )
      UPDATE webhook_inbox
         SET state='completed', attempts=attempts+1, next_attempt_at=0, last_error=NULL, lease=NULL, lease_until=0,
             updated_at=${nowMs}
       WHERE delivery_record_id=${item.delivery_record_id}`;
    return { processed: true, response, branchCleanup, scheduleGuardWake };
  });
}
