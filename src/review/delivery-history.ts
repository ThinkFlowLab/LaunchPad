import type { Store, Row } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { deliveryDeclaration, parseSameRepoDependencyRefs } from './delivery-state.js';

/** A pull request opened by one development task of an Issue (#288 Phase 2). */
export interface IssueDeliveryPr {
  number: number;
  url: string | null;
  state: 'open' | 'merged' | 'closed';
  merged: boolean;
  draft: boolean;
  delivery_status: 'complete' | 'partial';
  declared: boolean;
  remaining_items: string[];
  blocked_by: string[];
  changes: string[];
  task_id: string;
  stage: number;
  closing_keyword: 'closes' | 'missing' | 'refs' | null;
  created_at: string;
  updated_at: string;
}

interface DeliveryRow extends Row {
  delivery_pr_number: number;
  delivery_state: 'open' | 'merged' | 'closed';
  delivery_merged: boolean;
  delivery_draft: boolean;
  delivery_url: string | null;
  delivery_basis_kind: string | null;
  delivery_basis_detail: string | null;
  delivery_creation_event_id: string | null;
  delivery_creation_event_type: string | null;
  delivery_label_event_id: string | null;
  delivery_continuation_task: boolean;
}

const DEFAULT_MAX_PARTIAL_PRS = 3;
export const maxPartialPrsBounds = [1, 10] as const;

export function maxPartialPrsValue(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= maxPartialPrsBounds[0] && n <= maxPartialPrsBounds[1] ? n : null;
}

export function configuredMaxPartialPrs(policy: Row | null | undefined): number {
  const value = maxPartialPrsValue(policy?.max_partial_prs);
  return value ?? DEFAULT_MAX_PARTIAL_PRS;
}

function parseJson(value: unknown): any {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value) return {};
  try { return JSON.parse(value); } catch { return {}; }
}

function normalizePrState(row: Row): 'open' | 'merged' | 'closed' {
  if (Number(row.pr_merged ?? 0) === 1 || String(row.link_state ?? '').toLowerCase() === 'merged') return 'merged';
  const state = String(row.pr_state ?? '').toLowerCase();
  if (state === 'closed' || String(row.link_state ?? '').toLowerCase() === 'closed') return 'closed';
  return 'open';
}

type EnrichedDeliveryRow = DeliveryRow & { delivery_declaration: ReturnType<typeof deliveryDeclaration>; delivery_changes: string[] };

async function issueDeliveryRows(store: Store, repositoryId: string, issueNumber: number): Promise<EnrichedDeliveryRow[]> {
  const sql = store.pg.sql;
  if (!Number.isSafeInteger(issueNumber) || issueNumber < 1) return [];
  const rows = await sql<Row[]>`SELECT p.task_id,p.repository_id,p.number,p.seq,p.milestones,p.created_at,p.updated_at,
      p.handoff_pr,p.closing_keyword_pr,p.closing_keyword_ok,
      b.kind AS delivery_basis_kind,b.detail AS delivery_basis_detail,
      ce.id AS delivery_creation_event_id,ce.type AS delivery_creation_event_type,le.label_event_id AS delivery_label_event_id,
      (CASE
        WHEN jsonb_typeof(t.input)='object' THEN t.input -> 'delivery_continuation' IS NOT NULL
        WHEN jsonb_typeof(t.input)='string' THEN strpos(t.input #>> '{}', '"delivery_continuation"') > 0
        ELSE false
      END) AS delivery_continuation_task,
      pr.number AS delivery_pr_number,s.state AS pr_state,s.merged AS pr_merged,s.draft AS pr_draft,
      s.html_url AS pr_html_url,l.state AS link_state,l.url AS link_url,r.full_name
    FROM issue_development_progress p
    JOIN tasks t ON t.id=p.task_id AND t.repository_id=p.repository_id
    LEFT JOIN task_development_basis b ON b.task_id=t.id
    LEFT JOIN LATERAL (
      SELECT de.id AS id,de.type AS type,de.seq AS seq FROM task_events te JOIN dispatch_events de ON de.id=te.event_id
      WHERE te.task_id=t.id AND te.relation='created'
      ORDER BY de.seq LIMIT 1
    ) ce ON true
    LEFT JOIN LATERAL (
      SELECT de2.id AS label_event_id FROM dispatch_events de2
      WHERE ce.seq IS NOT NULL AND de2.repository_id=t.repository_id AND de2.object_type='issue'
        AND de2.object_number=t.object_number AND de2.type='issue.labeled' AND de2.seq <= ce.seq
      ORDER BY de2.seq DESC LIMIT 1
    ) le ON true
    JOIN repositories r ON r.id=p.repository_id
    LEFT JOIN LATERAL (
      SELECT bpr.number FROM bot_pull_requests bpr
      WHERE bpr.repository_id=p.repository_id AND bpr.source_task_id=p.task_id
      ORDER BY bpr.number DESC LIMIT 1
    ) bpr ON true
    LEFT JOIN LATERAL (
      SELECT COALESCE(bpr.number, p.handoff_pr,
        CASE WHEN t.result->>'pr_number' ~ '^[1-9][0-9]*$' THEN (t.result->>'pr_number')::bigint END) AS number
    ) pr ON true
    LEFT JOIN bot_pr_states s ON s.repository_id=p.repository_id AND s.number=pr.number
    LEFT JOIN LATERAL (
      SELECT state,url FROM pull_request_links lk
      WHERE lk.repository_id=p.repository_id AND lk.pr_number=pr.number
      ORDER BY lk.last_seen_at DESC LIMIT 1
    ) l ON true
    WHERE p.repository_id=${repositoryId} AND p.number=${issueNumber}
    ORDER BY p.created_at,p.seq`;
  return rows.filter(row => row.delivery_pr_number != null && Number(row.delivery_pr_number) > 0).map(enrichDeliveryRow);
}

function enrichDeliveryRow(row: Row): EnrichedDeliveryRow {
  const number = Number(row.delivery_pr_number);
  const html = String(row.pr_html_url || row.link_url || '').trim();
  const fullName = String(row.full_name || '').trim();
  const url = /^https?:\/\//.test(html)
    ? html
    : (/^[\w.-]+\/[\w.-]+$/.test(fullName) ? `https://github.com/${fullName}/pull/${number}` : null);
  const milestones = parseJson(row.milestones);
  const declaration = deliveryDeclaration(milestones);
  const completed = milestones && typeof milestones === 'object' ? milestones.completed : null;
  const state = normalizePrState(row);
  return {
    ...row,
    delivery_pr_number: number,
    delivery_state: state,
    delivery_merged: state === 'merged',
    delivery_draft: Number(row.pr_draft ?? 0) === 1,
    delivery_url: url,
    delivery_basis_kind: row.delivery_basis_kind == null ? null : String(row.delivery_basis_kind),
    delivery_basis_detail: row.delivery_basis_detail == null ? null : String(row.delivery_basis_detail),
    delivery_creation_event_id: row.delivery_creation_event_id == null ? null : String(row.delivery_creation_event_id),
    delivery_creation_event_type: row.delivery_creation_event_type == null ? null : String(row.delivery_creation_event_type),
    delivery_label_event_id: row.delivery_label_event_id == null ? null : String(row.delivery_label_event_id),
    delivery_continuation_task: Number(row.delivery_continuation_task ?? 0) === 1,
    delivery_declaration: declaration,
    delivery_changes: Array.isArray(completed?.changes) ? completed.changes.filter((x: unknown) => typeof x === 'string') : [],
  } as EnrichedDeliveryRow;
}

function deliveriesFromRows(rows: EnrichedDeliveryRow[]): IssueDeliveryPr[] {
  return rows.map((row, index) => {
    const number = Number(row.delivery_pr_number), declaration = row.delivery_declaration;
    const closingKeyword = declaration.status === 'complete'
      ? (row.closing_keyword_pr != null && Number(row.closing_keyword_pr) === number
        ? (Number(row.closing_keyword_ok) === 1 ? 'closes' as const : 'missing' as const)
        : null)
      : (declaration.declared ? 'refs' as const : null);
    return {
      number,
      url: row.delivery_url,
      state: row.delivery_state,
      merged: row.delivery_merged,
      draft: row.delivery_draft,
      delivery_status: declaration.status,
      declared: declaration.declared,
      remaining_items: declaration.remaining_items,
      blocked_by: declaration.blocked_by,
      changes: row.delivery_changes,
      task_id: String(row.task_id),
      stage: index + 1,
      closing_keyword: closingKeyword,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  });
}

/** All pull requests a development of this Issue opened, oldest first, with their current delivery and merge state. */
export async function listIssueDeliveries(store: Store, repositoryId: string, issueNumber: number): Promise<IssueDeliveryPr[]> {
  return deliveriesFromRows(await issueDeliveryRows(store, repositoryId, issueNumber));
}

/** A complete delivery that names the closing Issue and is still open (current-stage closing pull request). */
export function deliveryHasClosingComplete(pr: IssueDeliveryPr): boolean {
  return pr.declared && pr.delivery_status === 'complete' && pr.closing_keyword === 'closes'
    && pr.state === 'open';
}

export function hasClosingCompleteDelivery(deliveries: IssueDeliveryPr[]): boolean {
  let lastPartial = -1;
  for (let i = 0; i < deliveries.length; i++) {
    if (deliveries[i]!.declared && deliveries[i]!.delivery_status === 'partial') lastPartial = i;
  }
  return deliveries.some((pr, index) => index > lastPartial && deliveryHasClosingComplete(pr));
}

export interface PartialBudgetState {
  count: number;
  budget: number;
  exceeded: boolean;
  deliveries: IssueDeliveryPr[];
  rows: EnrichedDeliveryRow[];
}

const humanBasisKinds = new Set(['label', 'maintainer_request', 'requester', 'group_grant']);

function canonicalBasisDetail(value: string | null): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

/**
 * A human action identity that starts a new consecutive partial-PR streak. A development.continuation task never
 * resets the streak, even if its basis reuses the still-present label or old maintainer comment. The same label
 * (without a new issue.labeled event) or the same comment id is the same action, so reused bases do not reset either.
 */
function humanActionResetKey(row: EnrichedDeliveryRow): string | null {
  if (row.delivery_continuation_task || row.delivery_creation_event_type === 'development.continuation') return null;
  const kind = row.delivery_basis_kind ? String(row.delivery_basis_kind) : null;
  if (!kind || !humanBasisKinds.has(kind)) return null;
  const detail = canonicalBasisDetail(row.delivery_basis_detail);
  if (kind === 'label') {
    if (row.delivery_label_event_id) return `label-event:${String(row.delivery_label_event_id)}`;
    return `label:${String(detail.label ?? '')}:${String(detail.labeled_by ?? '')}`;
  }
  if (kind === 'maintainer_request') {
    const commentId = detail.comment_id == null ? '' : String(detail.comment_id).trim();
    return commentId ? `maintainer_request:${commentId}` : `maintainer_request:${JSON.stringify(detail)}`;
  }
  if (kind === 'requester') return `requester:${String(detail.principal ?? '')}`;
  return `group_grant:${String(detail.group ?? '')}:${String(detail.grantor ?? '')}`;
}

function budgetStateFromRows(rows: EnrichedDeliveryRow[], policy: Row | null | undefined): PartialBudgetState {
  let start = 0;
  const seenHumanActions = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const key = humanActionResetKey(rows[i]!);
    if (!key || seenHumanActions.has(key)) continue;
    seenHumanActions.add(key);
    start = i;
  }
  let count = 0;
  for (let i = start; i < rows.length; i++) {
    const declaration = rows[i]!.delivery_declaration;
    if (declaration.declared && declaration.status === 'partial' && rows[i]!.delivery_pr_number != null) count++;
  }
  const budget = configuredMaxPartialPrs(policy);
  return { count, budget, exceeded: count >= budget, deliveries: deliveriesFromRows(rows), rows };
}

/**
 * Consecutive partial pull requests since the latest human-started development task for the Issue (#288 Phase 2).
 * A person's label / maintainer request / grant / request starts a fresh streak; automatic project-rule work and
 * bot-filed Issues continue it. Budget is policies.max_partial_prs (default 3).
 */
export async function partialDeliveryBudgetState(
  store: Store,
  repositoryId: string,
  issueNumber: number,
  policy?: Row,
): Promise<PartialBudgetState> {
  const effectivePolicy = policy ?? await readPolicy(store, repositoryId);
  const rows = await issueDeliveryRows(store, repositoryId, issueNumber);
  return budgetStateFromRows(rows, effectivePolicy);
}

/**
 * Batch form of listIssueDeliveries + partialDeliveryBudgetState for board/projection reads: one query for all
 * requested Issues plus at most one policy read per repository, avoiding per-object N+1 queries.
 */
export async function partialDeliveryBudgetStates(
  store: Store,
  keys: { repositoryId: string; issueNumber: number }[],
  policies?: Map<string, Row>,
): Promise<Map<string, PartialBudgetState>> {
  const out = new Map<string, PartialBudgetState>();
  const seen = new Set<string>();
  const unique: { repositoryId: string; issueNumber: number }[] = [];
  for (const key of keys) {
    if (!Number.isSafeInteger(key.issueNumber) || key.issueNumber < 1) continue;
    const id = `${key.repositoryId}:${key.issueNumber}`;
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(key);
  }
  if (!unique.length) return out;
  const sql = store.pg.sql;
  const rows = (await sql<Row[]>`SELECT p.task_id,p.repository_id,p.number,p.seq,p.milestones,p.created_at,p.updated_at,
      p.handoff_pr,p.closing_keyword_pr,p.closing_keyword_ok,
      b.kind AS delivery_basis_kind,b.detail AS delivery_basis_detail,
      ce.id AS delivery_creation_event_id,ce.type AS delivery_creation_event_type,le.label_event_id AS delivery_label_event_id,
      (CASE
        WHEN jsonb_typeof(t.input)='object' THEN t.input -> 'delivery_continuation' IS NOT NULL
        WHEN jsonb_typeof(t.input)='string' THEN strpos(t.input #>> '{}', '"delivery_continuation"') > 0
        ELSE false
      END) AS delivery_continuation_task,
      pr.number AS delivery_pr_number,s.state AS pr_state,s.merged AS pr_merged,s.draft AS pr_draft,
      s.html_url AS pr_html_url,l.state AS link_state,l.url AS link_url,r.full_name
    FROM unnest(${unique.map(k => k.repositoryId)}::text[], ${unique.map(k => k.issueNumber)}::bigint[]) AS k(r,n)
    JOIN issue_development_progress p ON p.repository_id=k.r AND p.number=k.n
    JOIN tasks t ON t.id=p.task_id AND t.repository_id=p.repository_id
    LEFT JOIN task_development_basis b ON b.task_id=t.id
    LEFT JOIN LATERAL (
      SELECT de.id AS id,de.type AS type,de.seq AS seq FROM task_events te JOIN dispatch_events de ON de.id=te.event_id
      WHERE te.task_id=t.id AND te.relation='created'
      ORDER BY de.seq LIMIT 1
    ) ce ON true
    LEFT JOIN LATERAL (
      SELECT de2.id AS label_event_id FROM dispatch_events de2
      WHERE ce.seq IS NOT NULL AND de2.repository_id=t.repository_id AND de2.object_type='issue'
        AND de2.object_number=t.object_number AND de2.type='issue.labeled' AND de2.seq <= ce.seq
      ORDER BY de2.seq DESC LIMIT 1
    ) le ON true
    JOIN repositories r ON r.id=p.repository_id
    LEFT JOIN LATERAL (
      SELECT bpr.number FROM bot_pull_requests bpr
      WHERE bpr.repository_id=p.repository_id AND bpr.source_task_id=p.task_id
      ORDER BY bpr.number DESC LIMIT 1
    ) bpr ON true
    LEFT JOIN LATERAL (
      SELECT COALESCE(bpr.number, p.handoff_pr,
        CASE WHEN t.result->>'pr_number' ~ '^[1-9][0-9]*$' THEN (t.result->>'pr_number')::bigint END) AS number
    ) pr ON true
    LEFT JOIN bot_pr_states s ON s.repository_id=p.repository_id AND s.number=pr.number
    LEFT JOIN LATERAL (
      SELECT state,url FROM pull_request_links lk
      WHERE lk.repository_id=p.repository_id AND lk.pr_number=pr.number
      ORDER BY lk.last_seen_at DESC LIMIT 1
    ) l ON true
    WHERE t.id IS NOT NULL
    ORDER BY p.repository_id,p.number,p.created_at,p.seq`) as Row[];
  const grouped = new Map<string, EnrichedDeliveryRow[]>();
  for (const raw of rows) {
    if (raw.delivery_pr_number == null || Number(raw.delivery_pr_number) < 1) continue;
    const row = enrichDeliveryRow(raw);
    const key = `${row.repository_id}:${Number(row.number)}`;
    const list = grouped.get(key) ?? [];
    list.push(row);
    grouped.set(key, list);
  }
  const policyMap = new Map(policies ?? []);
  for (const repositoryId of new Set(unique.map(k => k.repositoryId))) {
    if (!policyMap.has(repositoryId)) policyMap.set(repositoryId, (await readPolicy(store, repositoryId))!);
  }
  for (const key of unique) {
    const id = `${key.repositoryId}:${key.issueNumber}`;
    out.set(id, budgetStateFromRows(grouped.get(id) ?? [], policyMap.get(key.repositoryId)));
  }
  return out;
}

/** Persist a same-repo pull request's open/merged/closed observation for dependency resolution. */
export async function recordPullRequestObservation(store: Store, repositoryId: string, pr: any): Promise<boolean> {
  const number = Number(pr?.number);
  if (!Number.isSafeInteger(number) || number < 1) return false;
  const merged = pr?.merged === true || (typeof pr?.merged_at === 'string' && Number.isFinite(Date.parse(pr.merged_at)));
  const rawState = String(pr?.state ?? '').toLowerCase();
  const state = merged ? 'merged' : rawState === 'closed' ? 'closed' : rawState === 'open' ? 'open' : null;
  if (!state) return false;
  const htmlUrl = typeof pr?.html_url === 'string' && /^https?:\/\//.test(pr.html_url) ? pr.html_url.slice(0, 500) : null;
  await store.pg.sql`INSERT INTO pull_request_observations(repository_id,number,state,html_url,observed_at)
    VALUES(${repositoryId},${number},${state},${htmlUrl},now())
    ON CONFLICT (repository_id,number) DO UPDATE SET
      state=CASE WHEN pull_request_observations.state='merged' THEN 'merged' ELSE excluded.state END,
      html_url=coalesce(excluded.html_url,pull_request_observations.html_url),
      observed_at=excluded.observed_at`;
  return true;
}

/** Persist a same-repo Issue's open/closed observation and close reason (completed vs not_planned). */
export async function recordIssueObservation(store: Store, repositoryId: string, issue: any): Promise<boolean> {
  const number = Number(issue?.number);
  if (!Number.isSafeInteger(number) || number < 1) return false;
  const rawState = String(issue?.state ?? '').toLowerCase();
  if (rawState !== 'open' && rawState !== 'closed') return false;
  const stateReason = rawState === 'closed' && typeof issue?.state_reason === 'string' && issue.state_reason.trim()
    ? issue.state_reason.trim().toLowerCase().slice(0, 64)
    : null;
  const htmlUrl = typeof issue?.html_url === 'string' && /^https?:\/\//.test(issue.html_url) ? issue.html_url.slice(0, 500) : null;
  await store.pg.sql`INSERT INTO issue_observations(repository_id,number,state,state_reason,html_url,observed_at)
    VALUES(${repositoryId},${number},${rawState},${stateReason},${htmlUrl},now())
    ON CONFLICT (repository_id,number) DO UPDATE SET
      state=excluded.state,
      state_reason=CASE WHEN excluded.state='closed' THEN coalesce(excluded.state_reason,issue_observations.state_reason) ELSE NULL END,
      html_url=coalesce(excluded.html_url,issue_observations.html_url),
      observed_at=excluded.observed_at`;
  return true;
}

export interface DeliveryDependencyResolution {
  number: number;
  resolved: boolean;
  state: 'merged' | 'closed' | 'open' | 'closed_unmerged' | 'issue_closed' | 'issue_closed_incomplete' | 'unknown';
}

/** Whether a recorded same-repo blocked_by reference is satisfied (merged PR or closed Issue; closed-unmerged PR is not). */
export async function resolveDeliveryDependency(
  store: Store,
  repositoryId: string,
  number: number,
  hints: Map<number, 'merged' | 'closed_unmerged' | 'issue_closed'> = new Map(),
): Promise<DeliveryDependencyResolution> {
  const hint = hints.get(number);
  if (hint === 'merged') return { number, resolved: true, state: 'merged' };
  if (hint === 'issue_closed') return { number, resolved: true, state: 'issue_closed' };
  if (hint === 'closed_unmerged') return { number, resolved: false, state: 'closed_unmerged' };
  const sql = store.pg.sql;
  const [[botPr], [prObservation]] = await Promise.all([
    sql`SELECT state,merged FROM bot_pr_states WHERE repository_id=${repositoryId} AND number=${number}`,
    sql`SELECT state FROM pull_request_observations WHERE repository_id=${repositoryId} AND number=${number}`,
  ]);
  const prObservedState = prObservation ? String(prObservation.state ?? '').toLowerCase() : null;
  const botPrState = botPr ? String(botPr.state ?? '').toLowerCase() : null;
  if (Number(botPr?.merged ?? 0) === 1 || prObservedState === 'merged') return { number, resolved: true, state: 'merged' };
  const [link] = await sql`SELECT state FROM pull_request_links WHERE repository_id=${repositoryId} AND pr_number=${number}
    ORDER BY CASE state WHEN 'merged' THEN 0 WHEN 'open' THEN 1 ELSE 2 END, last_seen_at DESC LIMIT 1`;
  if (String(link?.state) === 'merged') return { number, resolved: true, state: 'merged' };
  if (botPrState === 'closed' || prObservedState === 'closed' || String(link?.state) === 'closed') {
    return { number, resolved: false, state: 'closed_unmerged' };
  }
  if (botPr || prObservation || link) return { number, resolved: false, state: 'open' };
  const [issueObservation] = await sql`SELECT state,state_reason FROM issue_observations WHERE repository_id=${repositoryId} AND number=${number}`;
  if (issueObservation) {
    if (String(issueObservation.state ?? '').toLowerCase() === 'closed') {
      if (String(issueObservation.state_reason ?? '').toLowerCase() === 'completed') return { number, resolved: true, state: 'issue_closed' };
      return { number, resolved: false, state: 'issue_closed_incomplete' };
    }
    return { number, resolved: false, state: 'open' };
  }
  const [issue] = await sql`SELECT github_state FROM board_objects
    WHERE repository_id=${repositoryId} AND object_type='issue' AND object_number=${number}`;
  if (issue) {
    // A bare closed Issue on the board has no close reason; only completed observations satisfy a dependency.
    if (String(issue.github_state ?? '').toLowerCase() === 'closed') return { number, resolved: false, state: 'issue_closed_incomplete' };
    return { number, resolved: false, state: 'open' };
  }
  return { number, resolved: false, state: 'unknown' };
}

export async function unresolvedDeliveryDependencies(
  store: Store,
  repositoryId: string,
  refs: string[],
  hints: Map<number, 'merged' | 'closed_unmerged' | 'issue_closed'> = new Map(),
): Promise<{ refs: number[]; pending: DeliveryDependencyResolution[] }> {
  const refsOut = parseSameRepoDependencyRefs(refs);
  const pending: DeliveryDependencyResolution[] = [];
  for (const number of refsOut) {
    const resolution = await resolveDeliveryDependency(store, repositoryId, number, hints);
    if (!resolution.resolved) pending.push(resolution);
  }
  return { refs: refsOut, pending };
}

export async function issueIsClosed(store: Store, repositoryId: string, issueNumber: number): Promise<boolean> {
  const sql = store.pg.sql;
  const [closed] = await sql`SELECT
    EXISTS (SELECT 1 FROM board_objects WHERE repository_id=${repositoryId} AND object_type='issue' AND object_number=${issueNumber} AND lower(coalesce(github_state,''))='closed') AS board_closed,
    EXISTS (SELECT 1 FROM review_objects WHERE repository_id=${repositoryId} AND kind='review.issue' AND object_number=${issueNumber} AND closed_at IS NOT NULL) AS review_closed`;
  return Boolean(closed?.board_closed || closed?.review_closed);
}

/** Records a deterministic failure/refusal style escalation on the Issue's latest progress row so settlement adds bot-needs-human. */
export async function escalatePartialDeliveryBudget(store: Store, repositoryId: string, issueNumber: number): Promise<string | null> {
  const sql = store.pg.sql;
  const [latest] = await sql<Row[]>`SELECT p.task_id,p.budget_escalated FROM issue_development_progress p
    WHERE p.repository_id=${repositoryId} AND p.number=${issueNumber}
      AND (p.handoff_pr IS NOT NULL OR p.task_id IN (SELECT b.source_task_id FROM bot_pull_requests b WHERE b.repository_id=${repositoryId}))
    ORDER BY p.created_at DESC,p.seq DESC LIMIT 1 FOR UPDATE`;
  if (!latest) return null;
  if (Number(latest.budget_escalated) === 1) return String(latest.task_id);
  await sql`UPDATE issue_development_progress
    SET budget_escalated=1,pending=1,final=0,next_at=0,settled_status=NULL,updated_at=${new Date().toISOString()}
    WHERE task_id=${String(latest.task_id)}`;
  return String(latest.task_id);
}

/** Addresses recorded by any delivery of this repository whose blocked_by names `dependencyNumber`. */
export async function issuesBlockedBy(store: Store, repositoryId: string, dependencyNumber: number): Promise<number[]> {
  const rows = await store.pg.sql<Row[]>`SELECT DISTINCT p.number,p.milestones FROM issue_development_progress p
    WHERE p.repository_id=${repositoryId} AND p.milestones LIKE '%blocked_by%'
    ORDER BY p.number`;
  const out: number[] = [];
  for (const row of rows) {
    const declaration = deliveryDeclaration(parseJson(row.milestones));
    if (parseSameRepoDependencyRefs(declaration.blocked_by).includes(dependencyNumber)) out.push(Number(row.number));
  }
  return out;
}

/** Latest partial declaration for an Issue (remaining items, blockers, changes) for continuation facts. */
export async function latestPartialDeclaration(store: Store, repositoryId: string, issueNumber: number): Promise<{
  remaining_items: string[]; blocked_by: string[]; changes: string[]; pr_number: number | null;
} | null> {
  const rows = await issueDeliveryRows(store, repositoryId, issueNumber);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]! as DeliveryRow & { delivery_declaration?: ReturnType<typeof deliveryDeclaration>; delivery_changes?: string[] };
    const declaration = row.delivery_declaration ?? deliveryDeclaration(parseJson(row.milestones));
    if (declaration.declared && declaration.status === 'partial') {
      const completed = parseJson(row.milestones).completed;
      return {
        remaining_items: declaration.remaining_items,
        blocked_by: declaration.blocked_by,
        changes: Array.isArray(completed?.changes) ? completed.changes.filter((x: unknown) => typeof x === 'string') : [],
        pr_number: row.delivery_pr_number == null ? null : Number(row.delivery_pr_number),
      };
    }
  }
  return null;
}

/** Used by settlement to know whether an Issue's active development count / latest state needs a dependency wait. */
export async function issueHasActiveDevelopment(sql: Queryable, repositoryId: string, issueNumber: number): Promise<boolean> {
  const [row] = await sql`SELECT 1 FROM tasks t
    WHERE t.repository_id=${repositoryId} AND t.object_number=${issueNumber}
      AND (t.kind='development.issue' OR t.kind='task.development'
        OR (t.kind='task.request' AND (t.target_type='issue' OR t.target_type IS NULL)
          AND EXISTS (SELECT 1 FROM task_write_grants g WHERE g.task_id=t.id AND jsonb_typeof(g.writes)='array' AND g.writes ? 'pull_request')))
      AND t.status=ANY(${['queued','retry_wait','waiting_coordination','waiting_event','waiting_configuration','waiting_environment','waiting_permission','waiting_publication','waiting_pr_head','running','preparing','implementing','validating','publishing','result_ready']}::text[])
    LIMIT 1`;
  return !!row;
}
