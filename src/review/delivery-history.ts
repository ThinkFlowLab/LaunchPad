import type { Store, Row } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { developmentLabel } from '../rules/service.js';
import { GitHub } from '../github/client.js';
import { Redactor } from '../agent/common.js';
import { readRepository } from '../tasks/repo/reads.js';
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
  delivery_label_event_facts: string | null;
  delivery_any_label_event_id: string | null;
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
      ce.id AS delivery_creation_event_id,ce.type AS delivery_creation_event_type,le.label_event_id AS delivery_label_event_id,le.label_event_facts AS delivery_label_event_facts,anyle.any_label_event_id AS delivery_any_label_event_id,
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
      SELECT de2.id AS label_event_id,de2.facts AS label_event_facts FROM dispatch_events de2
      WHERE de2.repository_id=t.repository_id AND de2.object_type='issue'
        AND de2.object_number=t.object_number AND de2.type='issue.labeled' AND de2.state <> 'filtered'
        AND (ce.seq IS NULL OR de2.seq <= ce.seq)
        AND (
          coalesce(CASE WHEN pg_input_is_valid(b.detail,'jsonb') THEN b.detail::jsonb->>'label' END, '') = ''
          OR lower(coalesce(
            CASE WHEN pg_input_is_valid(de2.facts,'jsonb') THEN coalesce(de2.facts::jsonb->>'label',de2.facts::jsonb->'trigger'->>'label',de2.facts::jsonb->>'added_label') END,
            ''
          )) = lower(coalesce(
            CASE WHEN pg_input_is_valid(b.detail,'jsonb') THEN b.detail::jsonb->>'label' END,
            ''
          ))
        )
      ORDER BY de2.seq DESC LIMIT 1
    ) le ON true
    LEFT JOIN LATERAL (
      SELECT de3.id AS any_label_event_id FROM dispatch_events de3
      WHERE de3.repository_id=t.repository_id AND de3.object_type='issue'
        AND de3.object_number=t.object_number AND de3.type='issue.labeled'
        AND (ce.seq IS NULL OR de3.seq <= ce.seq)
      ORDER BY de3.seq DESC LIMIT 1
    ) anyle ON true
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
    delivery_label_event_facts: row.delivery_label_event_facts == null ? null : String(row.delivery_label_event_facts),
    delivery_any_label_event_id: row.delivery_any_label_event_id == null ? null : String(row.delivery_any_label_event_id),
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
const sameLabel = (a: unknown, b: unknown) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();

function canonicalBasisDetail(value: string | null): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

function eventFacts(value: string | null): Record<string, unknown> {
  return canonicalBasisDetail(value);
}

function humanLabelAction(row: EnrichedDeliveryRow, configuredLabel: string | null): string | null {
  const detail = canonicalBasisDetail(row.delivery_basis_detail);
  const expectedLabel = configuredLabel || String(detail.label ?? '').trim();
  if (!expectedLabel || (detail.label != null && !sameLabel(detail.label, expectedLabel))) return null;
  if (!row.delivery_label_event_id) {
    // No issue.labeled event exists at all (legacy/pruned event): keep the old detail-based reuse-safe identity, but
    // never when some other label event was observed for this task (unrelated/bot labels must not reset the budget).
    if (row.delivery_any_label_event_id) return null;
    return `label:${String(detail.label ?? expectedLabel)}:${String(detail.labeled_by ?? '')}`;
  }
  const facts = eventFacts(row.delivery_label_event_facts);
  const trigger = facts.trigger && typeof facts.trigger === 'object' && !Array.isArray(facts.trigger)
    ? facts.trigger as Record<string, unknown> : {};
  const actorType = [
    facts.actor_type, facts.user_type, facts.sender_type, trigger.actor_type, trigger.sender_type,
    (facts.sender as Record<string, unknown> | undefined)?.type,
    (facts.actor && typeof facts.actor === 'object' ? (facts.actor as Record<string, unknown>).type : undefined),
    (trigger.actor && typeof trigger.actor === 'object' ? (trigger.actor as Record<string, unknown>).type : undefined),
  ].find(value => typeof value === 'string' && value.trim());
  if (actorType && String(actorType).trim().toLowerCase() !== 'user') return null;
  const development = facts.development && typeof facts.development === 'object' && !Array.isArray(facts.development)
    ? facts.development as Record<string, unknown> : {};
  const actor = [
    facts.actor, trigger.actor, facts.sender && typeof facts.sender === 'object' ? (facts.sender as Record<string, unknown>).login : undefined,
    facts.actor && typeof facts.actor === 'object' ? (facts.actor as Record<string, unknown>).login : undefined,
    facts.labeled_by, development.labeled_by,
  ].find(value => typeof value === 'string' && value.trim());
  if (!actor) return null;
  const actorLogin = String(actor).trim();
  if (/\[bot\]$/i.test(actorLogin) || actorLogin.toLowerCase() === 'github-actions') return null;
  const eventLabel = facts.label ?? trigger.label ?? facts.added_label;
  if (!sameLabel(eventLabel, expectedLabel)) return null;
  return `label-event:${String(row.delivery_label_event_id)}`;
}

/**
 * A human action identity that starts a new consecutive partial-PR streak. A development.continuation task never
 * resets the streak, even if its basis reuses the still-present label or old maintainer comment. The same label
 * event, maintainer comment, or human request identity (task creation) is the same action, so reused bases do not
 * reset either.
 */
function humanActionResetKey(row: EnrichedDeliveryRow, configuredLabel: string | null): string | null {
  if (row.delivery_continuation_task || row.delivery_creation_event_type === 'development.continuation') return null;
  const kind = row.delivery_basis_kind ? String(row.delivery_basis_kind) : null;
  if (!kind || !humanBasisKinds.has(kind)) return null;
  const detail = canonicalBasisDetail(row.delivery_basis_detail);
  if (kind === 'label') return humanLabelAction(row, configuredLabel);
  if (kind === 'maintainer_request') {
    const commentId = detail.comment_id == null ? '' : String(detail.comment_id).trim();
    return commentId ? `maintainer_request:${commentId}` : `maintainer_request:${JSON.stringify(detail)}`;
  }
  const requestId = [detail.request_id, detail.request_task_id, detail.action_id, detail.event_id, detail.task_id]
    .map(value => value == null ? '' : String(value).trim()).find(Boolean) || String(row.task_id || '');
  if (kind === 'requester') return `requester:${String(detail.principal ?? '')}:${requestId}`;
  return `group_grant:${String(detail.group ?? '')}:${String(detail.grantor ?? '')}:${requestId}`;
}

function budgetStateFromRows(rows: EnrichedDeliveryRow[], policy: Row | null | undefined, configuredLabel: string | null = null): PartialBudgetState {
  let start = 0;
  const seenHumanActions = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const key = humanActionResetKey(rows[i]!, configuredLabel);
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
  const configuredLabel = await developmentLabel(store, repositoryId).catch(() => '');
  return budgetStateFromRows(rows, effectivePolicy, configuredLabel || null);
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
      ce.id AS delivery_creation_event_id,ce.type AS delivery_creation_event_type,le.label_event_id AS delivery_label_event_id,le.label_event_facts AS delivery_label_event_facts,anyle.any_label_event_id AS delivery_any_label_event_id,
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
      SELECT de2.id AS label_event_id,de2.facts AS label_event_facts FROM dispatch_events de2
      WHERE de2.repository_id=t.repository_id AND de2.object_type='issue'
        AND de2.object_number=t.object_number AND de2.type='issue.labeled' AND de2.state <> 'filtered'
        AND (ce.seq IS NULL OR de2.seq <= ce.seq)
        AND (
          coalesce(CASE WHEN pg_input_is_valid(b.detail,'jsonb') THEN b.detail::jsonb->>'label' END, '') = ''
          OR lower(coalesce(
            CASE WHEN pg_input_is_valid(de2.facts,'jsonb') THEN coalesce(de2.facts::jsonb->>'label',de2.facts::jsonb->'trigger'->>'label',de2.facts::jsonb->>'added_label') END,
            ''
          )) = lower(coalesce(
            CASE WHEN pg_input_is_valid(b.detail,'jsonb') THEN b.detail::jsonb->>'label' END,
            ''
          ))
        )
      ORDER BY de2.seq DESC LIMIT 1
    ) le ON true
    LEFT JOIN LATERAL (
      SELECT de3.id AS any_label_event_id FROM dispatch_events de3
      WHERE de3.repository_id=t.repository_id AND de3.object_type='issue'
        AND de3.object_number=t.object_number AND de3.type='issue.labeled'
        AND (ce.seq IS NULL OR de3.seq <= ce.seq)
      ORDER BY de3.seq DESC LIMIT 1
    ) anyle ON true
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
  const labelMap = new Map<string, string | null>();
  for (const repositoryId of new Set(unique.map(k => k.repositoryId))) {
    if (!policyMap.has(repositoryId)) policyMap.set(repositoryId, (await readPolicy(store, repositoryId))!);
    labelMap.set(repositoryId, (await developmentLabel(store, repositoryId).catch(() => '')) || null);
  }
  for (const key of unique) {
    const id = `${key.repositoryId}:${key.issueNumber}`;
    out.set(id, budgetStateFromRows(grouped.get(id) ?? [], policyMap.get(key.repositoryId), labelMap.get(key.repositoryId) ?? null));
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
export async function recordIssueObservation(store: Store, repositoryId: string, issue: any, observedAt?: string | Date | null): Promise<boolean> {
  const number = Number(issue?.number);
  if (!Number.isSafeInteger(number) || number < 1) return false;
  const rawState = String(issue?.state ?? '').toLowerCase();
  if (rawState !== 'open' && rawState !== 'closed') return false;
  const stateReason = rawState === 'closed' && typeof issue?.state_reason === 'string' && issue.state_reason.trim()
    ? issue.state_reason.trim().toLowerCase().slice(0, 64)
    : null;
  const htmlUrl = typeof issue?.html_url === 'string' && /^https?:\/\//.test(issue.html_url) ? issue.html_url.slice(0, 500) : null;
  const observedDate = observedAt != null && Number.isFinite(Date.parse(String(observedAt))) ? new Date(String(observedAt)) : null;
  await store.pg.sql`INSERT INTO issue_observations(repository_id,number,state,state_reason,html_url,observed_at)
    VALUES(${repositoryId},${number},${rawState},${stateReason},${htmlUrl},coalesce(${observedDate}::timestamptz,now()))
    ON CONFLICT (repository_id,number) DO UPDATE SET
      state=CASE WHEN excluded.observed_at>=issue_observations.observed_at THEN excluded.state ELSE issue_observations.state END,
      state_reason=CASE WHEN excluded.observed_at>=issue_observations.observed_at
        THEN (CASE WHEN excluded.state='closed' THEN coalesce(excluded.state_reason,issue_observations.state_reason) ELSE NULL END)
        ELSE issue_observations.state_reason END,
      html_url=CASE WHEN excluded.observed_at>=issue_observations.observed_at
        THEN coalesce(excluded.html_url,issue_observations.html_url) ELSE issue_observations.html_url END,
      observed_at=greatest(issue_observations.observed_at,excluded.observed_at)`;
  return true;
}

export interface DeliveryDependencyResolution {
  number: number;
  resolved: boolean;
  state: 'merged' | 'closed' | 'open' | 'closed_unmerged' | 'issue_closed' | 'issue_closed_incomplete' | 'unknown';
}

export interface DeliveryDependencyReadOptions {
  /** Explicit GitHub API base URL (local mock or configured GitHub Enterprise endpoint). */
  githubUrl?: string;
  /** An already configured GitHub client, used by controlled read fallback. */
  github?: GitHub;
}

function normalizedIssueReason(value: unknown): string | null {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return text ? text.slice(0, 64) : null;
}

function issueResolutionFromObservation(number: number, state: string, reason: string | null): DeliveryDependencyResolution {
  if (state === 'open') return { number, resolved: false, state: 'open' };
  if (state === 'closed') {
    return reason === 'completed'
      ? { number, resolved: true, state: 'issue_closed' }
      : { number, resolved: false, state: 'issue_closed_incomplete' };
  }
  return { number, resolved: false, state: 'unknown' };
}

interface HistoricalIssueObservation {
  state: 'open' | 'closed';
  state_reason: string | null;
  html_url: string | null;
  observed_at: string | null;
}

async function historicalIssueFromDeliveries(store: Store, repositoryId: string, number: number): Promise<HistoricalIssueObservation | null> {
  try {
    const rows = await store.pg.sql<Row[]>`SELECT payload,received_at,payload_ref,payload_removed_at,body_complete FROM deliveries
      WHERE repository_id=${repositoryId} AND event='issues' AND body_complete=1 AND payload_removed_at IS NULL AND payload_ref IS NULL
      ORDER BY received_at DESC,seq DESC LIMIT 250`;
    for (const row of rows) {
      const raw = row.payload;
      const text = typeof raw === 'string'
        ? raw
        : raw && typeof raw === 'object' && 'length' in raw
          ? Buffer.from(raw as Uint8Array).toString('utf8')
          : '';
      if (!text) continue;
      let payload: any;
      try { payload = JSON.parse(text); } catch { continue; }
      const issue = payload?.issue;
      if (!issue || issue.pull_request || Number(issue.number) !== number) continue;
      const state = String(issue.state ?? '').trim().toLowerCase();
      if (state !== 'open' && state !== 'closed') continue;
      const reason = state === 'closed' ? normalizedIssueReason(issue.state_reason) : null;
      const htmlUrl = typeof issue.html_url === 'string' && /^https?:\/\//.test(issue.html_url) ? issue.html_url.slice(0, 500) : null;
      return { state, state_reason: reason, html_url: htmlUrl, observed_at: row.received_at ? String(row.received_at) : null };
    }
  } catch { /* historical fallback is best effort */ }
  return null;
}

function lifecycleIssueObservation(event: Row | undefined): HistoricalIssueObservation | null {
  if (!event) return null;
  const eventType = String(event.event_type ?? '').trim().toLowerCase();
  let meta: any = {};
  try { meta = typeof event.meta === 'string' ? JSON.parse(event.meta) : event.meta; } catch { meta = {}; }
  const rawReason = normalizedIssueReason(meta?.state_reason ?? meta?.close_reason ?? meta?.reason);
  const reason = rawReason && rawReason !== 'closed' && rawReason !== 'close' ? rawReason : null;
  const observed_at = event.occurred_at ? String(event.occurred_at) : null;
  if (eventType === 'opened' || eventType === 'reopened') return { state: 'open', state_reason: null, html_url: null, observed_at };
  if (eventType === 'closed') return { state: 'closed', state_reason: reason, html_url: null, observed_at };
  return null;
}

async function connectDependencyGitHub(store: Store, repositoryId: string, options: DeliveryDependencyReadOptions): Promise<GitHub | null> {
  if (options.github) return options.github;
  if (!options.githubUrl) return null;
  const repo = await readRepository(store, repositoryId);
  if (!repo) return null;
  const github = new GitHub(store, repo, new Redactor(), async () => {}, options.githubUrl);
  await github.connect(false, undefined, { issues: 'read', pull_requests: 'read' }, false);
  return github;
}

async function readGitHubIssue(store: Store, repositoryId: string, number: number, options: DeliveryDependencyReadOptions): Promise<DeliveryDependencyResolution | null> {
  if (!options.github && !options.githubUrl) return null;
  try {
    const github = await connectDependencyGitHub(store, repositoryId, options);
    if (!github) return null;
    const issue = await github.request('GET', github.path(`/issues/${number}`), undefined, true).catch(() => null);
    if (!issue || issue.pull_request) return null;
    const state = String(issue.state ?? '').trim().toLowerCase();
    if (state !== 'open' && state !== 'closed') return null;
    const reason = state === 'closed' ? normalizedIssueReason(issue.state_reason) : null;
    await recordIssueObservation(store, repositoryId, { ...issue, number }).catch(() => false);
    return issueResolutionFromObservation(number, state, reason);
  } catch { return null; }
}

async function readGitHubPullRequest(store: Store, repositoryId: string, number: number, options: DeliveryDependencyReadOptions): Promise<DeliveryDependencyResolution | null> {
  if (!options.github && !options.githubUrl) return null;
  try {
    const github = await connectDependencyGitHub(store, repositoryId, options);
    if (!github) return null;
    const pr = await github.request('GET', github.path(`/pulls/${number}`), undefined, true).catch(() => null);
    if (!pr) return null;
    const merged = pr.merged === true || (typeof pr.merged_at === 'string' && Number.isFinite(Date.parse(pr.merged_at)));
    const rawState = String(pr.state ?? '').trim().toLowerCase();
    const state = merged ? 'merged' : rawState === 'closed' ? 'closed' : rawState === 'open' ? 'open' : null;
    if (!state) return null;
    await recordPullRequestObservation(store, repositoryId, { ...pr, number }).catch(() => false);
    if (state === 'merged') return { number, resolved: true, state: 'merged' };
    if (state === 'closed') return { number, resolved: false, state: 'closed_unmerged' };
    return { number, resolved: false, state: 'open' };
  } catch { return null; }
}

/** Whether a recorded same-repo blocked_by reference is satisfied (merged PR or completed-closed Issue; closed-unmerged PR is not). */
export async function resolveDeliveryDependency(
  store: Store,
  repositoryId: string,
  number: number,
  hints: Map<number, 'merged' | 'closed_unmerged' | 'issue_closed'> = new Map(),
  options: DeliveryDependencyReadOptions = {},
): Promise<DeliveryDependencyResolution> {
  const hint = hints.get(number);
  if (hint === 'merged') return { number, resolved: true, state: 'merged' };
  if (hint === 'issue_closed') return { number, resolved: true, state: 'issue_closed' };
  if (hint === 'closed_unmerged') return { number, resolved: false, state: 'closed_unmerged' };
  const sql = store.pg.sql;
  const [[botPr], [prObservation], [prMetric], [prBoard]] = await Promise.all([
    sql`SELECT state,merged FROM bot_pr_states WHERE repository_id=${repositoryId} AND number=${number}`,
    sql`SELECT state FROM pull_request_observations WHERE repository_id=${repositoryId} AND number=${number}`,
    sql`SELECT state,merged_at FROM pr_lifecycle_metrics WHERE repository_id=${repositoryId} AND pr_number=${number}`,
    sql`SELECT github_state FROM board_objects WHERE repository_id=${repositoryId} AND object_type='pr' AND object_number=${number}`,
  ]);
  const prObservedState = prObservation ? String(prObservation.state ?? '').toLowerCase() : null;
  const botPrState = botPr ? String(botPr.state ?? '').toLowerCase() : null;
  const metricState = prMetric
    ? (prMetric.merged_at != null || String(prMetric.state ?? '').toLowerCase() === 'merged'
      ? 'merged' : String(prMetric.state ?? '').toLowerCase())
    : null;
  // board_objects stores GitHub's PR state only: a merged PR is also 'closed', so a closed board row never proves
  // closed_unmerged; unknown pre-existing PRs are resolved through the controlled GitHub read fallback instead.
  const prBoardState = prBoard ? String(prBoard.github_state ?? '').toLowerCase() : null;
  if (Number(botPr?.merged ?? 0) === 1 || prObservedState === 'merged' || metricState === 'merged' || prBoardState === 'merged') {
    return { number, resolved: true, state: 'merged' };
  }
  const [link] = await sql`SELECT state FROM pull_request_links WHERE repository_id=${repositoryId} AND pr_number=${number}
    ORDER BY CASE state WHEN 'merged' THEN 0 WHEN 'open' THEN 1 ELSE 2 END, last_seen_at DESC LIMIT 1`;
  if (String(link?.state) === 'merged') return { number, resolved: true, state: 'merged' };
  if (botPrState === 'closed' || prObservedState === 'closed' || metricState === 'closed' || String(link?.state) === 'closed') {
    return { number, resolved: false, state: 'closed_unmerged' };
  }
  if (botPr || prObservation || prMetric || link || prBoardState === 'open') return { number, resolved: false, state: 'open' };

  const [[issueObservation], [issueBoard], [issueMetric], [issueLifecycle]] = await Promise.all([
    sql`SELECT state,state_reason,observed_at FROM issue_observations WHERE repository_id=${repositoryId} AND number=${number}`,
    sql`SELECT github_state,coalesce(state_at,last_seen) AS observed_at FROM board_objects
      WHERE repository_id=${repositoryId} AND object_type='issue' AND object_number=${number}`,
    sql`SELECT state,coalesce(closed_at,updated_at) AS observed_at FROM issue_lifecycle_metrics
      WHERE repository_id=${repositoryId} AND issue_number=${number}`,
    sql`SELECT event_type,meta,occurred_at FROM issue_lifecycle_events
      WHERE repository_id=${repositoryId} AND issue_number=${number} AND event_type IN ('opened','closed','reopened')
      ORDER BY occurred_at DESC,seq DESC LIMIT 1`,
  ]);

  type IssueCandidate = { state: 'open' | 'closed'; reason: string | null; at: number; source: string };
  const ranked: { current: IssueCandidate | null } = { current: null };
  const consider = (
    stateRaw: unknown,
    reason: string | null,
    observedAt: unknown,
    source: string,
    allowEqualStateOverride = true,
  ) => {
    const state = String(stateRaw ?? '').trim().toLowerCase();
    if (state !== 'open' && state !== 'closed') return;
    const at = observedAt != null ? Date.parse(String(observedAt)) : NaN;
    const current = ranked.current;
    if (!current) {
      ranked.current = { state, reason, at, source };
      return;
    }
    if (Number.isFinite(at) && (!Number.isFinite(current.at) || at > current.at)) {
      const nextReason = state === current.state ? (reason ?? current.reason) : reason;
      ranked.current = { state, reason: nextReason, at, source };
      return;
    }
    if (Number.isFinite(at) && Number.isFinite(current.at) && at === current.at) {
      if (state === 'closed' && current.state === 'closed') {
        if (reason && !current.reason) current.reason = reason;
        return;
      }
      if (allowEqualStateOverride && state !== current.state) {
        ranked.current = { state, reason, at, source };
      }
    }
  };

  consider(issueObservation?.state, normalizedIssueReason(issueObservation?.state_reason), issueObservation?.observed_at, 'issue_observation');
  consider(issueMetric?.state, null, issueMetric?.observed_at, 'issue_lifecycle_metrics');
  consider(issueBoard?.github_state, null, issueBoard?.observed_at, 'board_objects');
  const lifecycle = lifecycleIssueObservation(issueLifecycle);
  if (lifecycle) consider(lifecycle.state, lifecycle.state_reason, lifecycle.observed_at, 'issue_lifecycle_events');

  // Reconcile against historical delivery payloads too: when an older inline open payload was superseded by a newer
  // closed board/lifecycle state (or an observation is missing), the close reason may still be found in deliveries.
  const beforeHistorical = ranked.current;
  if (!beforeHistorical || beforeHistorical.state === 'open' || !beforeHistorical.reason) {
    const historicalDelivery = await historicalIssueFromDeliveries(store, repositoryId, number);
    if (historicalDelivery) {
      consider(historicalDelivery.state, historicalDelivery.state_reason, historicalDelivery.observed_at, 'historical_delivery', false);
    }
  }

  const effective = ranked.current;
  if (effective) {
    const observationState = issueObservation ? String(issueObservation.state ?? '').trim().toLowerCase() : null;
    const observationReason = normalizedIssueReason(issueObservation?.state_reason);
    if (!issueObservation || observationState !== effective.state
      || (effective.state === 'closed' && effective.reason && observationReason !== effective.reason)) {
      await recordIssueObservation(store, repositoryId, {
        number, state: effective.state, state_reason: effective.state === 'closed' ? effective.reason : null,
      }, Number.isFinite(effective.at) ? new Date(effective.at) : null).catch(() => false);
    }
  }
  if (effective?.state === 'open') {
    if (options.github || options.githubUrl) {
      const githubRead = await readGitHubIssue(store, repositoryId, number, options);
      if (githubRead) return githubRead;
    }
    return { number, resolved: false, state: 'open' };
  }
  if (effective?.state === 'closed') {
    if (effective.reason) return issueResolutionFromObservation(number, 'closed', effective.reason);
    const githubRead = await readGitHubIssue(store, repositoryId, number, options);
    if (githubRead) return githubRead;
    return { number, resolved: false, state: 'issue_closed_incomplete' };
  }

  // No local PR/Issue projection: controlled read fallback if configured.
  if (options.github || options.githubUrl) {
    const prRead = await readGitHubPullRequest(store, repositoryId, number, options);
    if (prRead) return prRead;
    const issueRead = await readGitHubIssue(store, repositoryId, number, options);
    if (issueRead) return issueRead;
  }
  return { number, resolved: false, state: 'unknown' };
}

export async function unresolvedDeliveryDependencies(
  store: Store,
  repositoryId: string,
  refs: string[],
  hints: Map<number, 'merged' | 'closed_unmerged' | 'issue_closed'> = new Map(),
  options: DeliveryDependencyReadOptions = {},
): Promise<{ refs: number[]; pending: DeliveryDependencyResolution[] }> {
  const refsOut = parseSameRepoDependencyRefs(refs);
  const pending: DeliveryDependencyResolution[] = [];
  for (const number of refsOut) {
    const resolution = await resolveDeliveryDependency(store, repositoryId, number, hints, options);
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
