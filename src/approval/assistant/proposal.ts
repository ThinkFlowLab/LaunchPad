import type { Queryable } from '../../db/database.js';
import type { Store } from '../../storage/database.js';
import { fail, HttpError, randomId, type Json } from '../../core/security.js';
import { lockProjectConfiguration } from '../../projects/repo/configuration.js';
import { defaultApprovalPolicy, type ApprovalPolicyDocument, type ApprovalRiskType } from '../types.js';
import { parseApprovalPolicy } from '../policy.js';
import { MAX_CHANGE_NOTE_CHARS, readApprovalPolicy, saveApprovalPolicyWithin } from '../storage.js';
import { createProjectClassifier, GateClassifierUnavailable, type GateClassifierCall } from '../gate/model.js';
import { buildClassifierMessages } from '../gate/classifier.js';
import { createPolicyDrafter, DRAFT_TIMEOUT_MS, draftRiskTypes, instructionText } from './draft.js';
import { REPLAY_LIMIT_MS, ReplayPullRequestsUnread, replayPolicyChange, type ReplayBudget, type ReplayClassify, type ReplayPullRequest, type ReplayReport } from './replay.js';

/**
 * Change proposals of the approval policy (#46).
 *
 * A proposal is drafted from an administrator's natural-language instruction and replayed on the repository's recent
 * pull requests before anyone sees it. It changes nothing by itself. An account that may save the repository's approval
 * policy applies it, and the application goes through the validation of a saved policy inside the same transaction
 * that marks the proposal applied. Every state but `drafting` and `pending` is final.
 */

/** Proposed defaults, pending Owner sign-off: how long a proposal waits for a decision before it expires. */
export const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;
/** A `drafting` row older than the draft and replay limits together was interrupted, by a restart for example. */
export const PROPOSAL_OPEN_LIMIT_MS = DRAFT_TIMEOUT_MS + REPLAY_LIMIT_MS;
const MAX_LISTED_PROPOSALS = 20;

export type ProposalState = 'drafting' | 'pending' | 'applied' | 'rejected' | 'expired' | 'failed';
/** Where the instruction came from. This slice offers the console only: its API, or the assistant in a console conversation. */
export type ProposalSource = 'console_api' | 'console_assistant';
export type ProposalFailureCategory =
  | 'draft_timeout'
  | 'draft_unavailable'
  | 'draft_invalid'
  | 'replay_incomplete'
  | 'replay_no_sample'
  | 'stale_base_revision'
  | 'apply_refused'
  | 'interrupted';

export interface RiskTypeFieldChange {
  before: unknown;
  after: unknown;
}

export interface RiskTypeChange {
  id: string;
  /** The fields that differ, with their value before and after. */
  fields: Record<string, RiskTypeFieldChange>;
}

/** What a candidate changes to the risk types of the policy it was drafted against. */
export interface PolicyRiskTypeDiff {
  added: string[];
  removed: string[];
  changed: RiskTypeChange[];
  unchanged: number;
}

export interface PolicyChangeProposal {
  id: string;
  repository_id: string;
  proposal_number: number;
  base_revision: number;
  candidate_risk_types: ApprovalRiskType[];
  instruction_text: string;
  diff: PolicyRiskTypeDiff | null;
  replay_report: ReplayReport | null;
  state: ProposalState;
  source: ProposalSource;
  requested_by: string;
  decided_by: string | null;
  applied_revision: number | null;
  failure_category: ProposalFailureCategory | null;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
}

const RISK_TYPE_FIELDS = [
  'id', 'name', 'description', 'positive_examples', 'negative_examples', 'required_approvals', 'self_approval_counts',
  'ai_approval_allowed', 'required_signals', 'auto_enqueue_when_green', 'high_risk_sla_hours',
] as const;
const PROPOSAL_COLUMNS = [
  'repository_id', 'proposal_number', 'id', 'base_revision', 'candidate_risk_types', 'instruction_text', 'diff',
  'replay_report', 'state', 'source', 'requested_by', 'decided_by', 'applied_revision', 'failure_category', 'created_at',
  'expires_at', 'decided_at',
] as const;
const columns = (sql: Queryable) => sql([...PROPOSAL_COLUMNS]);

type ProposalRow = Record<string, unknown>;

/** The difference between the risk types of the base policy and the drafted ones. */
export function diffRiskTypes(base: readonly ApprovalRiskType[], candidate: readonly ApprovalRiskType[]): PolicyRiskTypeDiff {
  const before = new Map(base.map(type => [type.id, type]));
  const after = new Set(candidate.map(type => type.id));
  const diff: PolicyRiskTypeDiff = { added: [], removed: [], changed: [], unchanged: 0 };
  for (const id of before.keys()) if (!after.has(id)) diff.removed.push(id);
  for (const type of candidate) {
    const previous = before.get(type.id);
    if (!previous) {
      diff.added.push(type.id);
      continue;
    }
    const fields: Record<string, RiskTypeFieldChange> = {};
    for (const field of RISK_TYPE_FIELDS) {
      if (JSON.stringify(previous[field]) !== JSON.stringify(type[field])) fields[field] = { before: previous[field], after: type[field] };
    }
    if (Object.keys(fields).length) diff.changed.push({ id: type.id, fields });
    else diff.unchanged += 1;
  }
  return diff;
}

function parsed<T>(raw: unknown, empty: T): T {
  if (raw === null || raw === undefined) return empty;
  return (typeof raw === 'string' ? JSON.parse(raw) : raw) as T;
}

function iso(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function decode(row: ProposalRow): PolicyChangeProposal {
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    proposal_number: Number(row.proposal_number),
    base_revision: Number(row.base_revision),
    candidate_risk_types: parsed<ApprovalRiskType[]>(row.candidate_risk_types, []),
    instruction_text: String(row.instruction_text),
    diff: row.diff == null ? null : parsed<PolicyRiskTypeDiff>(row.diff, { added: [], removed: [], changed: [], unchanged: 0 }),
    replay_report: row.replay_report == null ? null : parsed<ReplayReport>(row.replay_report, {} as ReplayReport),
    state: row.state as ProposalState,
    source: row.source as ProposalSource,
    requested_by: String(row.requested_by),
    decided_by: row.decided_by == null ? null : String(row.decided_by),
    applied_revision: row.applied_revision == null ? null : Number(row.applied_revision),
    failure_category: row.failure_category == null ? null : (String(row.failure_category) as ProposalFailureCategory),
    created_at: iso(row.created_at) ?? '',
    expires_at: iso(row.expires_at) ?? '',
    decided_at: iso(row.decided_at),
  };
}

function notFound(): never {
  return fail(404, 'approval_policy_proposal_not_found');
}

/**
 * Marks the proposals of a repository whose time ran out. An expiry nobody acted on writes no audit: the row's
 * `expired` state and `decided_at` are the record.
 */
async function expirePendingWithin(sql: Queryable, repositoryId: string, now: () => number): Promise<void> {
  await sql`UPDATE approval_policy_change_proposals
    SET state='expired', decided_at=now(), updated_at=now()
    WHERE repository_id=${repositoryId} AND state='pending' AND expires_at <= ${new Date(now()).toISOString()}::timestamptz`;
}

/** Expires before a proposal is read or listed, outside any transaction. */
async function expirePending(store: Store, repositoryId: string, now: () => number): Promise<void> {
  await expirePendingWithin(store.pg.sql, repositoryId, now);
}

/** Opens a proposal: a `drafting` row that reserves the repository's one open slot while the candidate is drafted. */
async function openDraft(store: Store, input: {
  repositoryId: string; requestedBy: string; instruction: string; source: ProposalSource; baseRevision: number; now: () => number;
}): Promise<PolicyChangeProposal> {
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, input.repositoryId);
    // A draft older than drafting and replaying can take together was interrupted; it failed.
    await sql`UPDATE approval_policy_change_proposals
      SET state='failed', failure_category='interrupted', decided_at=now(), updated_at=now()
      WHERE repository_id=${input.repositoryId} AND state='drafting'
        AND created_at + make_interval(secs => ${PROPOSAL_OPEN_LIMIT_MS / 1000}) < now()`;
    // A pending proposal whose day ran out no longer holds the repository's one open slot, read or not (#485).
    await expirePendingWithin(sql, input.repositoryId, input.now);
    const createdAt = new Date(input.now()).toISOString();
    const expiresAt = new Date(input.now() + PROPOSAL_TTL_MS).toISOString();
    const rows = (await sql`
      WITH next AS (
        SELECT COALESCE(MAX(proposal_number), 0) + 1 AS proposal_number FROM approval_policy_change_proposals
        WHERE repository_id = ${input.repositoryId}
      ), opened AS (
        INSERT INTO approval_policy_change_proposals(
          repository_id, proposal_number, id, base_revision, instruction_text, state, source, requested_by, created_at, expires_at)
        SELECT ${input.repositoryId}, next.proposal_number, ${randomId()}, ${input.baseRevision}, ${input.instruction},
          'drafting', ${input.source}, ${input.requestedBy}, ${createdAt}::timestamptz, ${expiresAt}::timestamptz
        FROM next
        WHERE NOT EXISTS (
          SELECT 1 FROM approval_policy_change_proposals p
          WHERE p.repository_id = ${input.repositoryId} AND p.state IN ('drafting', 'pending')
        )
        RETURNING ${columns(sql)}
      )
      SELECT * FROM opened`) as ProposalRow[];
    if (rows[0]) return decode(rows[0]);
    const [open] = (await sql`SELECT id, state FROM approval_policy_change_proposals
      WHERE repository_id=${input.repositoryId} AND state IN ('drafting', 'pending') LIMIT 1`) as ProposalRow[];
    return fail(409, 'approval_policy_proposal_open', undefined, open
      ? { proposal_id: String(open.id), state: String(open.state) }
      : undefined);
  });
}

type DraftOutcome =
  | { state: 'pending'; risk_types: ApprovalRiskType[]; diff: PolicyRiskTypeDiff; replay: ReplayReport }
  | { state: 'failed'; category: ProposalFailureCategory };

/** Ends a draft: `pending` with what was drafted and replayed, or `failed` with the reason. Nothing else changes. */
async function settleDraft(store: Store, input: { repositoryId: string; id: string; now: () => number; outcome: DraftOutcome }): Promise<PolicyChangeProposal> {
  const sql = store.pg.sql;
  const expiresAt = new Date(input.now() + PROPOSAL_TTL_MS).toISOString();
  const rows = (input.outcome.state === 'pending'
    ? await sql`UPDATE approval_policy_change_proposals
        SET candidate_risk_types=${JSON.stringify(input.outcome.risk_types)}::text::jsonb,
          diff=${JSON.stringify(input.outcome.diff)}::text::jsonb,
          replay_report=${JSON.stringify(input.outcome.replay)}::text::jsonb,
          state='pending', failure_category=NULL, expires_at=${expiresAt}::timestamptz, updated_at=now()
        WHERE repository_id=${input.repositoryId} AND id=${input.id} AND state='drafting'
        RETURNING ${columns(sql)}`
    : await sql`UPDATE approval_policy_change_proposals
        SET state='failed', failure_category=${input.outcome.category}, decided_at=now(), updated_at=now()
        WHERE repository_id=${input.repositoryId} AND id=${input.id} AND state='drafting'
        RETURNING ${columns(sql)}`) as ProposalRow[];
  const row = rows[0];
  return row ? decode(row) : notFound();
}

export async function readProposal(store: Store, repositoryId: string, id: string, now: () => number = () => Date.now()): Promise<PolicyChangeProposal | undefined> {
  const sql = store.pg.sql;
  await expirePending(store, repositoryId, now);
  const [row] = (await sql`SELECT ${columns(sql)} FROM approval_policy_change_proposals
    WHERE repository_id=${repositoryId} AND id=${id}`) as ProposalRow[];
  return row ? decode(row) : undefined;
}

/** A repository's proposals, newest first. */
export async function listProposals(store: Store, repositoryId: string, now: () => number = () => Date.now()): Promise<PolicyChangeProposal[]> {
  const sql = store.pg.sql;
  await expirePending(store, repositoryId, now);
  const rows = (await sql`SELECT ${columns(sql)} FROM approval_policy_change_proposals
    WHERE repository_id=${repositoryId} ORDER BY proposal_number DESC LIMIT ${MAX_LISTED_PROPOSALS}`) as ProposalRow[];
  return rows.map(decode);
}

export interface ProposalGeneration {
  store: Store;
  repositoryId: string;
  /** The account that asked, as the audit and the revision record it. */
  actorId: string;
  instruction: unknown;
  source: ProposalSource;
  /** The pull requests the replay may draw on. The caller reads them from the delivery metrics and GitHub within
   * `budget`, whose deadline the replay's classification shares. */
  pulls: (budget: ReplayBudget) => Promise<ReplayPullRequest[]>;
  now?: () => number;
  /** The project's model with the draft's limits; a test passes a fake. */
  draft?: GateClassifierCall;
  /** The project's classifier; a test passes a fake. */
  classify?: ReplayClassify;
}

/**
 * Drafts a candidate from `instruction`, replays it against the current policy and leaves the proposal `pending`, or
 * `failed` with the reason. Nothing of the policy is written. A failure answers 422 `approval_policy_proposal_failed`
 * with the proposal, the reason and the rules the candidate broke.
 */
export async function generateProposal(input: ProposalGeneration): Promise<PolicyChangeProposal> {
  const now = input.now ?? (() => Date.now());
  const instruction = instructionText(input.instruction);
  let draft: GateClassifierCall;
  let classify: ReplayClassify;
  try {
    draft = input.draft ?? await createPolicyDrafter(input.store, input.repositoryId);
    // The gate's own messages for one classification, under the policy being replayed.
    const classifier = input.classify ? undefined : await createProjectClassifier(input.store, input.repositoryId);
    classify = input.classify ?? ((policy, change) => classifier!(buildClassifierMessages(policy, change)));
  } catch (error) {
    if (error instanceof GateClassifierUnavailable) {
      return fail(422, 'approval_policy_proposal_failed', undefined, { failure_category: 'draft_unavailable', errors: ['the project has no model configured'] });
    }
    throw error;
  }
  const base = await readApprovalPolicy(input.store, input.repositoryId);
  const opened = await openDraft(input.store, {
    repositoryId: input.repositoryId,
    requestedBy: input.actorId,
    instruction,
    source: input.source,
    baseRevision: base.active_revision,
    now,
  });
  const failDraft = async (category: ProposalFailureCategory, errors: string[]): Promise<never> => {
    await settleDraft(input.store, { repositoryId: input.repositoryId, id: opened.id, now, outcome: { state: 'failed', category } });
    return fail(422, 'approval_policy_proposal_failed', undefined, {
      proposal_id: opened.id,
      proposal_number: opened.proposal_number,
      failure_category: category,
      errors,
    } as unknown as Json);
  };

  const drafted = await draftRiskTypes(draft, base.policy, instruction);
  if (!drafted.ok) return failDraft(drafted.category, drafted.errors);
  const candidate: ApprovalPolicyDocument = { ...base.policy, risk_types: drafted.risk_types };
  // Reading the pull requests and classifying them share the replay's one time limit.
  const deadline = now() + REPLAY_LIMIT_MS;
  let pulls: ReplayPullRequest[];
  try {
    pulls = await input.pulls({ deadline, now });
  } catch (error) {
    return failDraft('replay_incomplete', [error instanceof ReplayPullRequestsUnread && error.reason === 'timeout'
      ? 'the replay did not finish in time' : 'the pull requests to replay could not be read']);
  }
  // Nothing to replay is no evidence, so the proposal is not left to be applied.
  if (!pulls.length) return failDraft('replay_no_sample', ['there is no merged pull request to replay']);
  const replay = await replayPolicyChange({ current: base.policy, candidate, pulls, classify, now, limitMs: deadline - now() });
  if (!replay.complete) return failDraft('replay_incomplete', ['the replay did not finish in time']);
  return settleDraft(input.store, {
    repositoryId: input.repositoryId,
    id: opened.id,
    now,
    outcome: { state: 'pending', risk_types: drafted.risk_types, diff: diffRiskTypes(base.policy.risk_types, drafted.risk_types), replay },
  });
}

type ApplyOutcome = { proposal: PolicyChangeProposal } | { refusal: string; state?: string; proposal_number?: number };

/**
 * Applies a pending proposal for `actorId`: the candidate risk types in place of the base revision's, saved through the
 * validation of every saved policy, in one transaction with the mark `applied`. Refused, and marked `failed`, once the
 * active revision moved on since the draft or the candidate no longer meets the rules.
 */
export async function applyProposal(store: Store, input: {
  repositoryId: string; id: string; actorId: string; now?: () => number;
}): Promise<PolicyChangeProposal> {
  const now = input.now ?? (() => Date.now());
  const outcome = await store.pg.transaction(async (sql): Promise<ApplyOutcome> => {
    await lockProjectConfiguration(sql, input.repositoryId);
    const [row] = (await sql`SELECT ${columns(sql)} FROM approval_policy_change_proposals
      WHERE repository_id=${input.repositoryId} AND id=${input.id} FOR UPDATE`) as ProposalRow[];
    if (!row) return notFound();
    const proposal = decode(row);
    const failProposal = async (category: ProposalFailureCategory): Promise<ApplyOutcome> => {
      await sql`UPDATE approval_policy_change_proposals
        SET state='failed', failure_category=${category}, decided_at=now(), updated_at=now()
        WHERE repository_id=${input.repositoryId} AND id=${input.id}`;
      return { refusal: category, proposal_number: proposal.proposal_number };
    };
    if (proposal.state === 'pending' && proposal.expires_at <= new Date(now()).toISOString()) {
      await sql`UPDATE approval_policy_change_proposals
        SET state='expired', decided_at=now(), updated_at=now()
        WHERE repository_id=${input.repositoryId} AND id=${input.id}`;
      return { refusal: 'expired', proposal_number: proposal.proposal_number };
    }
    if (proposal.state !== 'pending') return { refusal: 'not_pending', state: proposal.state };
    const [head] = (await sql`SELECT active_revision FROM approval_policy_heads WHERE repository_id=${input.repositoryId}`) as ProposalRow[];
    if (Number(head?.active_revision ?? 0) !== proposal.base_revision) return failProposal('stale_base_revision');
    const [base] = (await sql`SELECT document::text AS document FROM approval_policy_revisions
      WHERE repository_id=${input.repositoryId} AND revision=${proposal.base_revision}`) as ProposalRow[];
    const document: ApprovalPolicyDocument = {
      ...(base ? parseApprovalPolicy(JSON.parse(String(base.document))) : defaultApprovalPolicy()),
      risk_types: proposal.candidate_risk_types,
    };
    const note = `proposal #${proposal.proposal_number}: ${proposal.instruction_text}`.slice(0, MAX_CHANGE_NOTE_CHARS);
    try {
      const saved = await saveApprovalPolicyWithin(store, sql, input.repositoryId, document, input.actorId, note);
      const [applied] = (await sql`UPDATE approval_policy_change_proposals
        SET state='applied', applied_revision=${saved.revision}, decided_by=${input.actorId}, decided_at=now(), updated_at=now()
        WHERE repository_id=${input.repositoryId} AND id=${input.id}
        RETURNING ${columns(sql)}`) as ProposalRow[];
      return { proposal: decode(applied!) };
    } catch (error) {
      if (error instanceof HttpError && error.code === 'approval_policy_invalid') return failProposal('apply_refused');
      throw error;
    }
  });
  if ('proposal' in outcome) return outcome.proposal;
  const detail = {
    refusal: outcome.refusal, proposal_id: input.id,
    ...(outcome.state ? { state: outcome.state } : {}),
    ...(outcome.proposal_number !== undefined ? { proposal_number: outcome.proposal_number } : {}),
  } as unknown as Json;
  if (outcome.refusal === 'not_pending') return fail(409, 'approval_policy_proposal_not_pending', undefined, detail);
  if (outcome.refusal === 'expired') return fail(409, 'approval_policy_proposal_expired', undefined, detail);
  return fail(409, `approval_policy_proposal_${outcome.refusal}`, undefined, detail);
}

/** Refuses a pending proposal without changing the policy. */
export async function rejectProposal(store: Store, input: {
  repositoryId: string; id: string; actorId: string; now?: () => number;
}): Promise<PolicyChangeProposal> {
  const sql = store.pg.sql;
  await expirePending(store, input.repositoryId, input.now ?? (() => Date.now()));
  const rows = (await sql`UPDATE approval_policy_change_proposals
    SET state='rejected', decided_by=${input.actorId}, decided_at=now(), updated_at=now()
    WHERE repository_id=${input.repositoryId} AND id=${input.id} AND state='pending'
    RETURNING ${columns(sql)}`) as ProposalRow[];
  if (rows[0]) return decode(rows[0]);
  const [current] = (await sql`SELECT ${columns(sql)} FROM approval_policy_change_proposals
    WHERE repository_id=${input.repositoryId} AND id=${input.id}`) as ProposalRow[];
  if (!current) return notFound();
  return fail(409, 'approval_policy_proposal_not_pending', undefined, { proposal_id: input.id, state: String(current.state) });
}

/** The proposal a refusal names, when it names one. */
const refusedProposal = (error: unknown): { proposal_number?: number; refusal?: string } | undefined =>
  error instanceof HttpError ? (error.detail ?? undefined) as { proposal_number?: number; refusal?: string } | undefined : undefined;

/**
 * Generates a proposal for `actorId` and records the outcome against them: `created` once it is `pending`, `failed`
 * when drafting or replaying went wrong after the proposal was opened. Nothing of the policy is written.
 */
export async function proposePolicyChange(store: Store, input: ProposalGeneration): Promise<PolicyChangeProposal> {
  try {
    const proposal = await generateProposal(input);
    store.audit(input.actorId, 'repository.approval_policy.proposal.created', `${input.repositoryId}#${proposal.proposal_number}`, input.repositoryId);
    return proposal;
  } catch (error) {
    const refused = refusedProposal(error);
    if (refused?.proposal_number !== undefined) {
      store.audit(input.actorId, 'repository.approval_policy.proposal.failed', `${input.repositoryId}#${refused.proposal_number}`, input.repositoryId);
    }
    throw error;
  }
}

/**
 * Applies a pending proposal for `actorId` and records it against them: the application, or the refusal when the
 * proposal failed or turned out to be out of time.
 */
export async function applyPolicyProposal(store: Store, input: {
  repositoryId: string; id: string; actorId: string; now?: () => number;
}): Promise<PolicyChangeProposal> {
  try {
    const proposal = await applyProposal(store, input);
    store.audit(input.actorId, 'repository.approval_policy.proposal.applied', `${input.repositoryId}#${proposal.proposal_number}->${proposal.applied_revision}`, input.repositoryId);
    // The revision an application appends is a saved revision like any other.
    store.audit(input.actorId, 'repository.approval_policy.updated', `${input.repositoryId}#${proposal.applied_revision}`, input.repositoryId);
    return proposal;
  } catch (error) {
    const refused = refusedProposal(error);
    if (refused?.proposal_number !== undefined) {
      const outcome = refused.refusal === 'expired' ? 'expired' : 'failed';
      store.audit(input.actorId, `repository.approval_policy.proposal.${outcome}`, `${input.repositoryId}#${refused.proposal_number}`, input.repositoryId);
    }
    throw error;
  }
}

/** Rejects a pending proposal for `actorId`, without changing the policy, and records the decision against them. */
export async function rejectPolicyProposal(store: Store, input: {
  repositoryId: string; id: string; actorId: string; now?: () => number;
}): Promise<PolicyChangeProposal> {
  const proposal = await rejectProposal(store, input);
  store.audit(input.actorId, 'repository.approval_policy.proposal.rejected', `${input.repositoryId}#${proposal.proposal_number}`, input.repositoryId);
  return proposal;
}
