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
