import type { Store } from '../storage/database.js';
import type { Json } from '../core/security.js';
import type { GitHub } from '../github/client.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { recordEvent, type CreateOption } from '../dispatch/store.js';
import { deliveryDeclaration } from './delivery-state.js';
import {
  escalatePartialDeliveryBudget,
  hasClosingCompleteDelivery,
  issueHasActiveDevelopment,
  issueIsClosed,
  issuesBlockedBy,
  latestPartialDeclaration,
  listIssueDeliveries,
  recordIssueObservation,
  recordPullRequestObservation,
  partialDeliveryBudgetState,
  unresolvedDeliveryDependencies,
  type IssueDeliveryPr,
} from './delivery-history.js';

export type ContinuationTrigger = 'partial_pr_opened' | 'partial_pr_merged' | 'dependency_merged' | 'dependency_issue_closed';
export type DependencyHint = 'merged' | 'closed_unmerged' | 'issue_closed';

export interface DeliveryContinuationOptions {
  githubUrl?: string;
  github?: GitHub;
}

export interface ContinuationContext extends DeliveryContinuationOptions {
  repositoryId: string;
  issueNumber: number;
  trigger: ContinuationTrigger;
  previousPr?: IssueDeliveryPr | null;
  dependencyNumber?: number | null;
  dependencyUrl?: string | null;
  hints?: Map<number, DependencyHint>;
}

export interface ContinuationResult {
  emitted: boolean;
  escalated: boolean;
  eventKey: string | null;
}

async function issueObjectFacts(store: Store, repositoryId: string, issueNumber: number): Promise<Json> {
  const [row] = await store.pg.sql`SELECT o.title,r.full_name FROM board_objects o JOIN repositories r ON r.id=o.repository_id
    WHERE o.repository_id=${repositoryId} AND o.object_type='issue' AND o.object_number=${issueNumber}`;
  const fullName = String(row?.full_name ?? '').trim();
  return {
    number: issueNumber,
    ...(row?.title ? { title: String(row.title).slice(0, 300) } : {}),
    ...(/^[\w.-]+\/[\w.-]+$/.test(fullName) ? { url: `https://github.com/${fullName}/issues/${issueNumber}` } : {}),
  };
}

function continuationEventKey(repositoryId: string, issueNumber: number, trigger: ContinuationTrigger,
  previousPr: IssueDeliveryPr | null, dependencyNumber: number | null): string {
  if (trigger === 'dependency_merged' && dependencyNumber != null) {
    return `${repositoryId}:development.continuation:issue${issueNumber}:dependency-merged:${dependencyNumber}`;
  }
  if (trigger === 'dependency_issue_closed' && dependencyNumber != null) {
    return `${repositoryId}:development.continuation:issue${issueNumber}:dependency-closed:${dependencyNumber}`;
  }
  return `${repositoryId}:development.continuation:issue${issueNumber}:${trigger}:${previousPr?.number ?? 'none'}`;
}

/**
 * Emits one dependency-aware continuation event for an open Issue (#288 Phase 2), with deterministic event_key
 * deduplication and all boundary checks: closed Issue, active development, unresolved same-repo blocked_by, and the
 * consecutive partial-PR budget (escalating to bot-needs-human instead of emitting when exceeded).
 */
export async function emitContinuation(store: Store, context: ContinuationContext): Promise<ContinuationResult> {
  const { repositoryId, issueNumber, trigger } = context;
  if (!Number.isSafeInteger(issueNumber) || issueNumber < 1) return { emitted: false, escalated: false, eventKey: null };
  if (await issueIsClosed(store, repositoryId, issueNumber)) return { emitted: false, escalated: false, eventKey: null };
  const policy = await readPolicy(store, repositoryId);
  if (!policy?.enabled) return { emitted: false, escalated: false, eventKey: null };
  if (await issueHasActiveDevelopment(store.pg.sql, repositoryId, issueNumber)) {
    return { emitted: false, escalated: false, eventKey: null };
  }
  const budget = await partialDeliveryBudgetState(store, repositoryId, issueNumber, policy);
  const deliveries = budget.deliveries;
  if (hasClosingCompleteDelivery(deliveries)) return { emitted: false, escalated: false, eventKey: null };
  const previousPr = context.previousPr
    ?? (context.dependencyNumber != null ? null : deliveries.at(-1) ?? null)
    ?? deliveries.at(-1)
    ?? null;
  const declaration = await latestPartialDeclaration(store, repositoryId, issueNumber);
  const blockedBy = declaration?.blocked_by ?? previousPr?.blocked_by ?? [];
  const dependencies = await unresolvedDeliveryDependencies(store, repositoryId, blockedBy, context.hints ?? new Map(), {
    githubUrl: context.githubUrl,
    github: context.github,
  });
  const eventKey = continuationEventKey(repositoryId, issueNumber, trigger, previousPr, context.dependencyNumber ?? null);
  if (trigger === 'partial_pr_opened' && budget.exceeded) {
    const taskId = await escalatePartialDeliveryBudget(store, repositoryId, issueNumber);
    if (!taskId) return { emitted: false, escalated: false, eventKey: null };
    return { emitted: false, escalated: true, eventKey };
  }
  if (dependencies.pending.length > 0) return { emitted: false, escalated: false, eventKey };
  if (budget.exceeded) {
    // A later dependency merge after escalation must not restart automatic splitting; keep the human handoff visible.
    const taskId = await escalatePartialDeliveryBudget(store, repositoryId, issueNumber);
    if (!taskId) return { emitted: false, escalated: false, eventKey: null };
    return { emitted: false, escalated: true, eventKey };
  }
  const stage = Math.max(1, deliveries.length) + 1;
  const previousJson = previousPr ? {
    number: previousPr.number,
    url: previousPr.url,
    state: previousPr.state,
    delivery_status: previousPr.delivery_status,
    remaining_items: previousPr.remaining_items,
    blocked_by: previousPr.blocked_by,
  } : null;
  const continuationInput = {
    issue_number: issueNumber,
    trigger,
    stage,
    previous_pr: previousJson,
    previous_prs: deliveries.map(pr => ({
      number: pr.number,
      url: pr.url,
      state: pr.state,
      merged: pr.merged,
      delivery_status: pr.delivery_status,
      declared: pr.declared,
      remaining_items: pr.remaining_items,
      blocked_by: pr.blocked_by,
      task_id: pr.task_id,
      stage: pr.stage,
    })),
    remaining_items: declaration?.remaining_items ?? previousPr?.remaining_items ?? [],
    blocked_by: declaration?.blocked_by ?? previousPr?.blocked_by ?? [],
    completed_changes: deliveries.flatMap(pr => pr.changes).slice(-20),
    partial_count: budget.count,
    max_partial_prs: budget.budget,
    ...(context.dependencyNumber != null ? { dependency_number: context.dependencyNumber } : {}),
    ...(context.dependencyUrl ? { dependency_url: context.dependencyUrl } : {}),
  };
  const object = await issueObjectFacts(store, repositoryId, issueNumber);
  const triggerText = trigger === 'partial_pr_opened'
    ? `部分 PR #${previousPr?.number ?? '?'} 已开出`
    : trigger === 'partial_pr_merged'
      ? `部分 PR #${previousPr?.number ?? '?'} 已合入`
      : trigger === 'dependency_merged'
        ? `前置依赖 #${context.dependencyNumber} 已合入`
        : `前置依赖 Issue #${context.dependencyNumber} 已关闭完成`;
  const option: CreateOption = {
    id: 'development',
    work: 'development.issue',
    title: `继续开发 Issue #${issueNumber}（第 ${stage} 阶段）`,
    default: false,
    spec: {
      type: 'generic',
      number: issueNumber,
      head: null,
      input: { delivery_continuation: continuationInput },
      delivery: null,
    },
  };
  const created = await recordEvent(store, {
    repositoryId,
    key: eventKey,
    type: 'development.continuation',
    source: 'control_plane',
    summary: `${triggerText}：继续 Issue #${issueNumber} 的剩余开发（${budget.count}/${budget.budget}）`,
    facts: {
      object,
      continuation: {
        ...continuationInput,
        trigger,
        stage,
        previous_pr: previousJson,
        partial_count: budget.count,
        max_partial_prs: budget.budget,
      },
    },
    object: { type: 'issue', number: issueNumber },
    delivery: null,
    options: [option],
  });
  return { emitted: created > 0, escalated: false, eventKey };
}

/**
 * After an Issue progress settlement succeeds: if the settled task produced an open partial delivery PR, wake the
 * Issue Manager (or escalate at the partial budget). Deduplicated by deterministic event key across settlement retries.
 */
export async function afterPartialDeliverySettled(store: Store, taskId: string, options: DeliveryContinuationOptions = {}): Promise<ContinuationResult> {
  const [row] = await store.pg.sql`SELECT repository_id,number,milestones,budget_escalated FROM issue_development_progress WHERE task_id=${taskId}`;
  if (!row) return { emitted: false, escalated: false, eventKey: null };
  if (Number(row.budget_escalated) === 1) return { emitted: false, escalated: false, eventKey: null };
  const declaration = deliveryDeclarationFrom(row.milestones);
  if (!declaration.declared || declaration.status !== 'partial') return { emitted: false, escalated: false, eventKey: null };
  const repositoryId = String(row.repository_id), issueNumber = Number(row.number);
  const deliveries = await listIssueDeliveries(store, repositoryId, issueNumber);
  const delivery = deliveries.find(entry => entry.task_id === String(taskId))
    ?? deliveries.find(entry => entry.remaining_items.length > 0 || entry.delivery_status === 'partial');
  if (!delivery || delivery.state !== 'open') return { emitted: false, escalated: false, eventKey: null };
  return emitContinuation(store, {
    repositoryId,
    issueNumber,
    trigger: 'partial_pr_opened',
    previousPr: delivery,
    ...options,
  });
}

function deliveryDeclarationFrom(milestones: unknown) {
  return deliveryDeclaration(milestones);
}

async function issueNumberForMergedPartialPr(store: Store, repositoryId: string, prNumber: number): Promise<number[]> {
  const rows = await store.pg.sql`SELECT DISTINCT p.number,p.milestones FROM issue_development_progress p
    WHERE p.repository_id=${repositoryId}
      AND (p.handoff_pr=${prNumber}
        OR EXISTS (SELECT 1 FROM bot_pull_requests b WHERE b.repository_id=p.repository_id AND b.number=${prNumber} AND b.source_task_id=p.task_id)
        OR EXISTS (SELECT 1 FROM tasks t WHERE t.id=p.task_id AND t.result->>'pr_number' ~ '^[0-9]+$' AND (t.result->>'pr_number')::bigint=${prNumber}))
    ORDER BY p.number`;
  return rows.filter(row => {
    const declaration = deliveryDeclarationFrom(row.milestones);
    return declaration.declared && declaration.status === 'partial';
  }).map(row => Number(row.number));
}

/**
 * Handles merged pull request webhooks for #288 Phase 2:
 *  - a merged partial bot PR wakes its Issue to continue the remaining work;
 *  - a merged same-repo PR wakes open Issues whose recorded blocked_by names it when all dependencies are resolved.
 * A PR closed without merge never wakes; the caller passes only `merged === true` events.
 */
export async function handleMergedPullRequestContinuation(store: Store, repositoryId: string, payload: any, options: DeliveryContinuationOptions = {}): Promise<number> {
  const pr = payload?.pull_request;
  const prNumber = Number(pr?.number);
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) return 0;
  const merged = pr?.merged === true || (typeof pr?.merged_at === 'string' && Number.isFinite(Date.parse(pr.merged_at)));
  const observedPr = pr && typeof pr === 'object' && !pr.state ? { ...pr, state: 'closed' } : pr;
  await recordPullRequestObservation(store, repositoryId, observedPr).catch(error => {
    console.warn(`[delivery-continuation] PR observation failed: ${(error as Error)?.message}`);
  });
  if (!merged) return 0;
  const hints = new Map<number, DependencyHint>([[prNumber, 'merged']]);
  const dependencyUrl = typeof pr?.html_url === 'string' && /^https?:\/\//.test(pr.html_url) ? pr.html_url : null;
  let created = 0;
  const handledIssues = new Set<number>();
  for (const issueNumber of await issueNumberForMergedPartialPr(store, repositoryId, prNumber)) {
    const deliveries = await listIssueDeliveries(store, repositoryId, issueNumber);
    const previousPr = deliveries.find(entry => entry.number === prNumber) ?? deliveries.at(-1) ?? null;
    const result = await emitContinuation(store, {
      repositoryId, issueNumber, trigger: 'partial_pr_merged', previousPr, hints, ...options,
    });
    if (result.emitted) created++;
    handledIssues.add(issueNumber);
  }
  for (const issueNumber of await issuesBlockedBy(store, repositoryId, prNumber)) {
    if (handledIssues.has(issueNumber)) continue;
    const result = await emitContinuation(store, {
      repositoryId, issueNumber, trigger: 'dependency_merged', dependencyNumber: prNumber,
      dependencyUrl, hints, ...options,
    });
    if (result.emitted) created++;
    if (result.escalated) handledIssues.add(issueNumber);
  }
  return created;
}

/** Handles an Issue closed as completed: wakes open Issues whose recorded blocked_by names it when dependencies resolve. */
export async function handleClosedIssueContinuation(store: Store, repositoryId: string, payload: any, options: DeliveryContinuationOptions = {}): Promise<number> {
  const issue = payload?.issue;
  const issueNumber = Number(issue?.number);
  if (!Number.isSafeInteger(issueNumber) || issueNumber < 1 || issue?.pull_request) return 0;
  await recordIssueObservation(store, repositoryId, issue).catch(error => {
    console.warn(`[delivery-continuation] Issue observation failed: ${(error as Error)?.message}`);
  });
  const reason = String(issue?.state_reason ?? '').toLowerCase();
  if (String(issue?.state ?? '').toLowerCase() !== 'closed') return 0;
  if (reason && reason !== 'completed') return 0;
  if (!reason) return 0;
  const hints = new Map<number, DependencyHint>([[issueNumber, 'issue_closed']]);
  let created = 0;
  for (const blockedIssue of await issuesBlockedBy(store, repositoryId, issueNumber)) {
    const result = await emitContinuation(store, {
      repositoryId, issueNumber: blockedIssue, trigger: 'dependency_issue_closed', dependencyNumber: issueNumber,
      dependencyUrl: typeof issue?.html_url === 'string' && /^https?:\/\//.test(issue.html_url) ? issue.html_url : null,
      hints, ...options,
    });
    if (result.emitted) created++;
  }
  return created;
}
