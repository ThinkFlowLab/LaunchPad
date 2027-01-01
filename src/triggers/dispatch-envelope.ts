import type { Json } from '../core/security.js';
import type { Store } from '../storage/database.js';
import {
  buildCanonicalEventEnvelope,
  type CanonicalEventEnvelope,
  type PlatformEventType,
} from '../events/index.js';
import { matchesBranchPattern, matchesWorkflowPattern } from '../public-board/extension-triggers.js';
import type { EventTriggerFilters } from './types.js';

export const DISPATCH_TO_CANONICAL_EVENT: Readonly<Record<string, PlatformEventType>> = {
  'issue.opened': 'issue.opened',
  'issue.updated': 'issue.edited',
  'issue.mention': 'issue.commented',
  'issue.labeled': 'issue.labeled',
  'issue.linked_pull_request': 'pull_request.opened',
  'pull_request.opened': 'pull_request.opened',
  'pull_request.synchronize': 'pull_request.synchronize',
  'pull_request.updated': 'pull_request.edited',
  'pull_request.mention': 'issue_comment.created',
  'pull_request.labeled': 'pull_request.labeled',
  'pull_request.checks_failed': 'check_run.completed',
  'pull_request.conflicted': 'pull_request.synchronize',
  'pull_request.patrol': 'pull_request.synchronize',
  'review.published': 'review.published',
  'development.stopped': 'task.completed',
  'development.continuation': 'task.completed',
  'release.manual': 'release.published',
  'actions.run_failed': 'workflow_run.completed',
  'schedule.due': 'task.completed',
};

export function buildDispatchRuleEnvelope(
  store: Store,
  input: {
    projectId: string;
    repository: string;
    eventType: string;
    dispatchEventId: string;
    facts: Record<string, unknown>;
    occurredAtMs: number;
  },
): CanonicalEventEnvelope {
  const canonicalType: PlatformEventType = DISPATCH_TO_CANONICAL_EVENT[input.eventType] ?? 'task.completed';
  const f = input.facts as Record<string, any>;
  const obj = f.object && typeof f.object === 'object' ? f.object : {};
  const run = f.run && typeof f.run === 'object' ? f.run : {};
  const trigger = f.trigger && typeof f.trigger === 'object' ? f.trigger : {};
  const labels = Array.isArray(obj.labels) ? obj.labels.map(String) : [];
  const addedLabel = typeof f.label === 'string' ? f.label : typeof trigger.label === 'string' ? trigger.label : null;
  const actor = typeof f.actor === 'string'
    ? f.actor
    : typeof trigger.actor === 'string'
      ? trigger.actor
      : typeof obj.author === 'string'
        ? obj.author
        : null;

  const data: Json = {
    repository: input.repository,
    dispatch_event_type: input.eventType,
    ...(obj.number != null ? { number: Number(obj.number) } : {}),
    ...(input.eventType.startsWith('issue.') && obj.number != null ? { issue_number: Number(obj.number) } : {}),
    ...(input.eventType.startsWith('pull_request.') && obj.number != null ? { pr_number: Number(obj.number) } : {}),
    ...(typeof obj.title === 'string' ? { title: obj.title } : {}),
    ...(typeof obj.state === 'string' ? { state: obj.state } : {}),
    ...(typeof obj.author === 'string' ? { author: obj.author } : {}),
    ...(typeof obj.body_excerpt === 'string' ? { body_excerpt: obj.body_excerpt } : {}),
    ...(typeof obj.base === 'string' ? { base_branch: obj.base, branch: obj.base } : {}),
    ...(typeof obj.head === 'string' ? { head_sha: obj.head } : {}),
    ...(typeof obj.url === 'string' ? { html_url: obj.url } : {}),
    labels,
    ...(addedLabel ? { label: addedLabel, added_label: addedLabel } : {}),
    ...(typeof trigger.reason === 'string' ? { trigger_reason: trigger.reason } : {}),
    ...(trigger.edited === true ? { edited: true } : {}),
    ...(run.id != null ? { run_id: Number(run.id) } : {}),
    ...(run.attempt != null ? { run_attempt: Number(run.attempt) } : {}),
    ...(typeof run.workflow === 'string' ? { workflow: run.workflow, workflow_name: run.workflow } : {}),
    ...(typeof run.workflow_path === 'string' ? { workflow_path: run.workflow_path } : {}),
    ...(typeof run.branch === 'string' ? { branch: run.branch } : {}),
    ...(typeof run.head_sha === 'string' ? { head_sha: run.head_sha } : {}),
    ...(typeof run.url === 'string' ? { html_url: run.url } : {}),
    ...(actor ? { actor } : {}),
  };

  return buildCanonicalEventEnvelope({
    event_type: canonicalType,
    occurred_at: input.occurredAtMs,
    project_id: input.projectId,
    repository: input.repository,
    actor,
    dedup_key: `dispatch:${input.dispatchEventId}`,
    data,
    raw: f as Json,
    store,
  });
}

function normalizedLabelsFromFacts(facts: Record<string, any>): string[] {
  const out = new Set<string>();
  const objLabels = facts?.object?.labels;
  if (Array.isArray(objLabels)) {
    for (const item of objLabels) {
      const name = typeof item === 'string' ? item : item?.name;
      if (typeof name === 'string' && name.trim()) out.add(name.trim().toLowerCase());
    }
  }
  const directLabel = facts?.label ?? facts?.trigger?.label;
  if (typeof directLabel === 'string' && directLabel.trim()) {
    out.add(directLabel.trim().toLowerCase());
  }
  return [...out];
}

export function matchesDispatchRuleFilters(
  filters: EventTriggerFilters | undefined,
  _eventType: string,
  facts: Record<string, any>,
): boolean {
  if (!filters || typeof filters !== 'object') return true;
  const labels = normalizedLabelsFromFacts(facts);
  if (Array.isArray(filters.labels_any) && filters.labels_any.length > 0) {
    if (!filters.labels_any.some(label => labels.includes(label.toLowerCase()))) return false;
  }
  if (Array.isArray(filters.labels_none) && filters.labels_none.length > 0) {
    if (filters.labels_none.some(label => labels.includes(label.toLowerCase()))) return false;
  }
  if (filters.workflow) {
    const wfName = String(facts?.run?.workflow ?? facts?.workflow ?? '');
    const wfPath = String(facts?.run?.workflow_path ?? facts?.workflow_path ?? '');
    if (!matchesWorkflowPattern(wfName, wfPath, filters.workflow)) return false;
  }
  if (filters.branch) {
    const branch = String(facts?.run?.branch ?? facts?.object?.base ?? facts?.branch ?? '');
    if (!branch || !matchesBranchPattern(branch, filters.branch)) return false;
  }
  if (filters.actor) {
    const actor = String(facts?.actor ?? facts?.trigger?.actor ?? facts?.object?.author ?? '').toLowerCase();
    if (!actor || !matchesBranchPattern(actor, filters.actor.toLowerCase())) return false;
  }
  return true;
}
