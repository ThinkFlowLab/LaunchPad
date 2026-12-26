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
import { enqueueForwards } from '../external/forward.js';
import { actionsWebhook } from '../actions/storage.js';
import { scheduleGuardWebhook } from '../actions/schedule-guard-storage.js';
import { recordCheckWebhook } from '../tasks/external-links.js';
import { recordPullRequestLinks } from '../board/pull-request-links.js';
import { collectPrMetricsWebhook } from '../pr-metrics/collector.js';
import { approvalGateWebhook } from '../approval/gate/trigger.js';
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
  const delivery = await readDelivery(store.pg.sql, item.delivery_record_id);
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
  const repoId = item.repository_id || '';
  // The project, while the delivery's account still owns it; read again before each later step, which may follow a move.
  const project = async () => {
    const row = repoId ? await readRepository(store, repoId) : undefined;
    return row?.account_id === item.account_id ? row : undefined;
  };
  const owner = await project();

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

  // Kept in PostgreSQL, the visibility the event reports commits before this delivery's transaction.
  const wasPrivate = await boardVisibility(store, item.account_id, item.event, payload);
  const nowMs = Math.max(options.now?.() ?? Date.now(), Number(item.updated_at || 0));
  // A processor's claim may have been taken over (its lease expired) while it worked; a direct caller holds none.
  const unclaimed = (current: Row | undefined) => !current || (options.lease !== undefined && (current.state !== 'processing' || current.lease !== options.lease));
  const inboxState = async (sql: Queryable, lock = false) => (await (lock
    ? sql`SELECT state, lease FROM webhook_inbox WHERE delivery_record_id=${item.delivery_record_id} FOR UPDATE`
    : sql`SELECT state, lease FROM webhook_inbox WHERE delivery_record_id=${item.delivery_record_id}`))[0] as Row | undefined;
  if (unclaimed(await inboxState(store.pg.sql))) return notProcessed;
  // The tasks the delivery wakes or creates live in PostgreSQL and commit before the delivery's own transaction. A retry
  // after a failure in between finds them again by their unique and event keys.
  const taskOwner = didPreflight ? await project() : owner;
  const tasks: Json = {};
  let scheduleGuardWake = false;
  let normalized: NormalizedWebhookContext | null = null;
  if (taskOwner) {
    const ownerId = String(taskOwner.id), policy = await readPolicy(store, ownerId);
    // The schedule guard's and the workflow runs' records are keyed by run and cycle: a retry writes none twice.
    scheduleGuardWake = (await scheduleGuardWebhook(store, ownerId, item.event, payload, nowMs)).wake;
    await recordWorkflowRunMetadata(store, ownerId, item.event, payload, nowMs);
    await collectPrMetricsWebhook(store, ownerId, item.event, payload, item.delivery_id, nowMs);
    // The advisory approval gate starts background evaluations and returns at once; it never fails this delivery.
    await approvalGateWebhook(store, ownerId, item.event, payload, { githubUrl: options.githubUrl });

    // Single-pass webhook normalization & DB enrichment before fanning out to downstream consumers.
    normalized = await buildNormalizedWebhookContext(store, {
      repositoryId: ownerId,
      repositoryFullName: String(taskOwner.full_name ?? (payload.repository as Json | undefined)?.full_name ?? ownerId),
      event: item.event,
      payload,
      deliveryId: item.delivery_id,
      deliveryRecordId: item.delivery_record_id,
      nowMs,
      enrich: Boolean(policy?.enabled),
    });

    const subNow = options.now ? nowMs : undefined;
    const subscriptionMatch = policy?.enabled
      ? await matchWebhookSubscriptions(store, ownerId, item.event, payload, item.delivery_record_id, subNow, { normalized })
      : { matched: [], tasksWoken: [], scriptMatched: [], diagnosticsRecorded: 0 };
    if (subscriptionMatch.matched.length) {
      Object.assign(tasks, {
        subscriptions_matched: subscriptionMatch.matched.length,
        tasks_woken: subscriptionMatch.tasksWoken.length,
      });
    }
    tasks.tasks_created = await queueWebhook(store, ownerId, item.event, payload, item.delivery_record_id, currentPullRequest,
      { botWakePreflight, githubUrl: options.githubUrl, now: nowMs });
    const eventTriggerMatch = policy?.enabled
      ? await evaluateWebhookEventTriggers(store, ownerId, item.event, payload, item.delivery_record_id, {
          now: nowMs,
          normalized,
          githubUrl: options.githubUrl,
          boards: options.boards,
        })
      : { matched: 0, createdTaskIds: [], skipped: [], settled: false, settledRuleId: null };
    if (eventTriggerMatch.matched > 0) {
      tasks.tasks_created = Number(tasks.tasks_created || 0) + eventTriggerMatch.createdTaskIds.length;
      Object.assign(tasks, {
        event_triggers_matched: eventTriggerMatch.matched,
        event_trigger_tasks_created: eventTriggerMatch.createdTaskIds.length,
      });
    }
    // Single-match deduplication (#422 Option A): if a higher-priority unified automation rule on `workflow_run`
    // already settled this completed run, do not fan out a duplicate `actions.run_failed` failure scan attempt.
    const workflowRunSettledByRule = item.event === 'workflow_run'
      && String((payload as any)?.action || '').toLowerCase() === 'completed'
      && Boolean(eventTriggerMatch.settled);
    if (!workflowRunSettledByRule) {
      await actionsWebhook(store, ownerId, item.event, payload);
    }
    if (policy?.enabled) {
      await ingestWebhookChannelEvent(store, ownerId, item.event, payload, item.delivery_id, {
        now: nowMs,
        githubUrl: options.githubUrl,
        normalized,
      });
      const delegateMatch = await evaluatePersonalDelegatesForWebhook(store, taskOwner, item.event, payload, item.delivery_id, {
        githubUrl: options.githubUrl,
        now: nowMs,
        normalized,
        onCancelRun: runId => options.personalDelegates?.cancelRun(runId),
        onEnqueued: () => options.personalDelegates?.wake(),
      });
      if (delegateMatch.queuedRunIds.length || delegateMatch.cancelledRunIds.length) {
        Object.assign(tasks, {
          personal_delegates_queued: delegateMatch.queuedRunIds.length,
          ...(delegateMatch.cancelledRunIds.length ? { personal_delegates_cancelled: delegateMatch.cancelledRunIds.length } : {}),
        });
      }
    }
  }
  if (unclaimed(await inboxState(store.pg.sql))) return notProcessed;
  // The public board's queue and the commit checks are written before the delivery's own transaction: a later attempt of
  // a delivery whose transaction below failed queues and upserts them again harmlessly.
  const freshOwner = await project();
  const boardNormalized = normalized ?? createNormalizedWebhookContextFromPayload({
    repositoryId: repoId || String((payload.repository as Json | undefined)?.id ?? ''),
    repositoryFullName: String(freshOwner?.full_name ?? (payload.repository as Json | undefined)?.full_name ?? repoId),
    event: item.event,
    payload,
    deliveryId: item.delivery_id,
    deliveryRecordId: item.delivery_record_id,
    nowMs,
  });
  await boardWebhook(store, item.account_id, item.event, payload, {}, wasPrivate);
  await boardExtensionWebhook(store, item.account_id, item.event, payload, { now: nowMs, normalized: boardNormalized });
  if (freshOwner) await recordCheckWebhook(store, String(freshOwner.id), item.event, payload);
  if (freshOwner) await recordPullRequestLinks(store, String(freshOwner.id), payload, nowMs);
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
      if (['issues', 'pull_request'].includes(item.event)) {
        await sql`DELETE FROM external_events WHERE received_at<=${new Date(nowMs - 86_400_000)}`;
        // Cross-endpoint redeliveries must not restart the first delivery's 24-hour window.
        await sql`INSERT INTO external_events (source_id, repository_id, delivery_id, received_at)
          SELECT d.id, d.repository_id, d.delivery_id, d.received_at FROM deliveries d WHERE d.id=${item.delivery_record_id}
            AND NOT EXISTS (SELECT 1 FROM deliveries first WHERE first.repository_id=d.repository_id AND first.delivery_id=d.delivery_id
              AND first.status='accepted' AND first.seq<d.seq)
          ON CONFLICT DO NOTHING`;
      }
      const policy = await readPolicy(store, ownerId);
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
      Object.assign(response, { forwards_created: policy?.enabled ? await enqueueForwards(store, ownerId, item.event, payload, item.delivery_record_id) : 0 });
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
    await sql`UPDATE deliveries SET response=${JSON.stringify(response)} WHERE id=${item.delivery_record_id}`;
    await sql`UPDATE webhook_inbox SET state='completed', attempts=attempts+1, next_attempt_at=0, last_error=NULL, lease=NULL, lease_until=0,
      updated_at=${nowMs} WHERE delivery_record_id=${item.delivery_record_id}`;
    return { processed: true, response, branchCleanup, scheduleGuardWake };
  });
}
