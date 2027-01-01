import { extractLinkedIssueNumbers } from './pr-overlap.js';

export type DeliveryStatus = 'complete' | 'partial';
export interface DeliveryDeclaration { status: DeliveryStatus; declared: boolean; remaining_items: string[]; blocked_by: string[] }

/**
 * Same-repository dependency references from a partial delivery's `blocked_by` (#288 Phase 2).
 * Accepts `#123`, `123` and `PR #123` (also `pull request #123`); cross-repo references (`owner/repo#123`,
 * Issue/PR URLs) and malformed entries are ignored in v1. Returns unique positive numbers in input order.
 */
export function parseSameRepoDependencyRefs(values: unknown): number[] {
  const list = typeof values === 'string' ? [values] : Array.isArray(values) ? values : [];
  const out: number[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const raw = item.trim();
    if (!raw || raw.includes('/')) continue;
    const match = /^(?:#([1-9]\d*)|(?:PR|pr|pull request|Pull request)\s*#?([1-9]\d*)|([1-9]\d*))$/.exec(raw);
    const number = Number(match?.[1] ?? match?.[2] ?? match?.[3] ?? NaN);
    if (Number.isSafeInteger(number) && number > 0 && !out.includes(number)) out.push(number);
  }
  return out;
}

const stringList = (value: unknown): string[] => Array.isArray(value)
  ? value.filter((item): item is string => typeof item === 'string' && !!item.trim()).map(item => item.trim())
  : [];

/** Reads the completed milestone's structured delivery declaration; anything missing or invalid is incomplete (fail-safe). */
export function deliveryDeclaration(milestones: unknown): DeliveryDeclaration {
  let parsed: any = milestones;
  if (typeof milestones === 'string') { try { parsed = JSON.parse(milestones); } catch { parsed = {}; } }
  const completed = parsed && typeof parsed === 'object' ? parsed.completed : null;
  const raw = completed && typeof completed === 'object' ? completed.delivery_status : undefined;
  const declared = raw === 'complete' || raw === 'partial';
  return {
    status: raw === 'complete' ? 'complete' : 'partial',
    declared,
    remaining_items: stringList(completed?.remaining_items),
    blocked_by: stringList(completed?.blocked_by),
  };
}

/** Reuses the closing-keyword parser that the Overview projection already trusts (code blocks and cross-repo refs excluded). */
export function hasClosingKeywordForIssue(body: unknown, repoFullName: string | null | undefined, issueNumber: number, prNumber?: number | null): boolean {
  if (typeof body !== 'string' || !body.trim()) return false;
  return extractLinkedIssueNumbers(body, repoFullName, prNumber ?? null).includes(issueNumber);
}

const clippedText = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text ? text.slice(0, max) : null;
};
const positiveInt = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
const nonNegativeInt = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};
const clippedList = (value: unknown, itemMax = 400, maxItems = 20): string[] => {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  let total = 0;
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const text = item.trim().slice(0, itemMax);
    if (!text) continue;
    // Bound both item count and total characters so the stage prompt/context stays compact.
    if (out.length >= maxItems || total + text.length > 6000) break;
    out.push(text);
    total += text.length;
  }
  return out;
};

export interface DeliveryContinuationPr {
  number: number;
  url: string | null;
  state: string | null;
  merged?: boolean;
  delivery_status: 'complete' | 'partial' | null;
  declared: boolean;
  remaining_items: string[];
  blocked_by: string[];
  task_id?: string;
  stage?: number;
}

export interface DeliveryContinuationContext {
  issue_number: number;
  trigger: string;
  stage: number;
  previous_pr: DeliveryContinuationPr | null;
  previous_prs: DeliveryContinuationPr[];
  remaining_items: string[];
  blocked_by: string[];
  completed_changes: string[];
  partial_count: number | null;
  max_partial_prs: number | null;
  dependency_number?: number;
  dependency_url?: string;
}

function continuationPr(value: unknown): DeliveryContinuationPr | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const number = positiveInt(raw.number);
  if (!number) return null;
  const status = raw.delivery_status === 'complete' || raw.delivery_status === 'partial' ? raw.delivery_status : null;
  return {
    number,
    url: clippedText(raw.url, 500),
    state: clippedText(raw.state, 20),
    ...(typeof raw.merged === 'boolean' ? { merged: raw.merged } : {}),
    delivery_status: status,
    declared: raw.declared === true,
    remaining_items: clippedList(raw.remaining_items),
    blocked_by: clippedList(raw.blocked_by, 100, 10),
    ...(clippedText(raw.task_id, 100) ? { task_id: clippedText(raw.task_id, 100)! } : {}),
    ...(positiveInt(raw.stage) ? { stage: positiveInt(raw.stage)! } : {}),
  };
}

/**
 * Bounded, allow-listed view of a stage continuation's metadata for `../context/continuation.json` and the stage
 * task prompt (#288 Phase 2). The raw task input stays out of the prompt so arbitrary payload fields are never echoed.
 */
export function deliveryContinuationInfo(raw: unknown): DeliveryContinuationContext | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const issueNumber = positiveInt(value.issue_number);
  if (!issueNumber) return null;
  const previousList = Array.isArray(value.previous_prs)
    ? value.previous_prs.map(continuationPr).filter((pr): pr is DeliveryContinuationPr => pr !== null).slice(-20)
    : [];
  const previousPr = continuationPr(value.previous_pr);
  const dependencyNumber = positiveInt(value.dependency_number);
  const dependencyUrl = clippedText(value.dependency_url, 500);
  return {
    issue_number: issueNumber,
    trigger: clippedText(value.trigger, 60) ?? 'unknown',
    stage: positiveInt(value.stage) ?? Math.max(1, previousList.length) + 1,
    previous_pr: previousPr,
    previous_prs: previousList,
    remaining_items: clippedList(value.remaining_items),
    blocked_by: clippedList(value.blocked_by, 100, 10),
    completed_changes: clippedList(value.completed_changes, 400, 20),
    partial_count: nonNegativeInt(value.partial_count),
    max_partial_prs: positiveInt(value.max_partial_prs),
    ...(dependencyNumber ? { dependency_number: dependencyNumber } : {}),
    ...(dependencyUrl ? { dependency_url: dependencyUrl } : {}),
  };
}
