import type { Row, Store } from '../storage/database.js';
import { historyData } from '../storage/payloads.js';
import { roundHistoryFloor } from '../roles/nomination.js';
import { traceEvent } from './trace.js';
import { oldRows } from './repo/shape.js';
import type { Verdict } from './service.js';

const HEX40 = /^[a-f0-9]{40}$/i;

export interface LastPushState {
  branch: string;
  head_sha: string;
  remote_sha: string;
  tree_sha: string;
  base_branch: string;
  base_sha: string | null;
  commits_pushed: number;
  forced: boolean;
  already_up_to_date?: boolean;
  workflow_files: string[];
  test_command: string | null;
  validation: any;
  existing_pr_number: number | null;
  existing_pr_url: string | null;
  commit_ancestry_verified: boolean;
  pushed_files: Array<{ path: string; mode: string; sha: string; size: number }> | null;
  qa_verdict: Verdict | null;
  qa_candidate_id: string | null;
  qa_policy_hash: string | null;
  qa_contract_revision?: number | null;
}

export interface WrittenPrState {
  number: number;
  html_url: string;
  branch: string;
  sha: string;
  method?: string;
  path?: string;
  title?: string;
  state?: string;
  draft?: boolean;
}

export interface PrSettlementSkipInfo {
  reason: string;
  detail: string;
  branch?: string | null;
  pushed_head_sha?: string | null;
  pushed_remote_sha?: string | null;
  workspace_head_sha?: string | null;
  pr_number?: number | null;
  pr_url?: string | null;
  pr_state?: string | null;
  pr_head_sha?: string | null;
}

export interface RecordedWrittenPr extends WrittenPrState {
  history_id: number;
  created_at: string;
}

export interface RecordedLastPush extends LastPushState {
  history_id: number;
  created_at: string;
}

export interface StepWriteOptions {
  round?: number;
  runId?: string | null;
  actor?: string;
}

/** Step history types surfaced across read_task_history, traceSource, read_managed_task, and TaskRecords.facts(). */
export const TASK_STEP_HISTORY_TYPES = [
  'branch_pushed',
  'pr_written',
  'event_subscribed',
  'event_woken',
  'event_subscription_woken',
  'event_subscription_timed_out',
  'event_subscription_cancelled',
  'pr_settlement_skipped',
  'delivery',
  'task_continued',
] as const;

/** Milestone types summarized chronologically in TaskRecords.facts().recent_steps. */
const FACT_STEP_TYPES = [
  'branch_pushed',
  'pr_written',
  'event_subscribed',
  'event_woken',
  'event_subscription_woken',
  'event_subscription_timed_out',
  'event_subscription_cancelled',
  'pr_settlement_skipped',
  'delivery',
  'task_continued',
  'checkpoint',
  'role_result',
  'delivery_nominated',
  'manager_direct_delivery',
  'flat_role_direct_delivery',
  'acceptance_evaluated',
] as const;

const clip = (value: unknown, limit: number): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > limit ? trimmed.slice(0, limit) + '…' : trimmed;
};

const normSha = (value: unknown): string | null =>
  typeof value === 'string' && HEX40.test(value.trim()) ? value.trim().toLowerCase() : null;

const posInt = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
};

async function parseHistoryRow(store: Store, row: Row): Promise<Record<string, any> | null> {
  try {
    const raw = await historyData(store, row);
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function compactQaVerdict(verdict: Verdict | null | undefined): Verdict | null {
  if (!verdict || typeof verdict !== 'object' || typeof verdict.outcome !== 'string') return null;
  const reason = typeof verdict.reason === 'string' ? verdict.reason.slice(0, 2000) : '';
  return {
    ...(typeof verdict.pass === 'boolean' ? { pass: verdict.pass } : {}),
    ...(Array.isArray(verdict.issues) ? { issues: verdict.issues.slice(0, 20).map(s => String(s).slice(0, 500)) } : {}),
    outcome: verdict.outcome,
    reason,
    gaps: Array.isArray(verdict.gaps) ? verdict.gaps.slice(0, 20).map(s => String(s).slice(0, 500)) : [],
    residuals: Array.isArray(verdict.residuals) ? verdict.residuals.slice(0, 10) : [],
    core_complete: Boolean(verdict.core_complete),
    required_evidence_complete: Boolean(verdict.required_evidence_complete),
    acceptable_risk: Boolean(verdict.acceptable_risk),
  };
}

function compactValidation(validation: any): any {
  if (!validation || typeof validation !== 'object' || Array.isArray(validation)) return null;
  return {
    ...(validation.command !== undefined ? { command: typeof validation.command === 'string' ? validation.command.slice(0, 500) : null } : {}),
    ...(typeof validation.source === 'string' ? { source: validation.source.slice(0, 80) } : {}),
    ...(typeof validation.skipped === 'boolean' ? { skipped: validation.skipped } : {}),
    ...(typeof validation.passed === 'boolean' ? { passed: validation.passed } : {}),
  };
}

/** Persists a compact `branch_pushed` step in `task_history` (omitting large file listings to respect #1403 size hygiene). */
export async function recordBranchPushed(
  store: Store,
  taskId: string,
  push: LastPushState,
  options: StepWriteOptions = {},
): Promise<string> {
  const payload = {
    branch: push.branch,
    head_sha: push.head_sha,
    remote_sha: push.remote_sha,
    tree_sha: push.tree_sha,
    base_branch: push.base_branch,
    base_sha: push.base_sha ?? null,
    commits_pushed: Number(push.commits_pushed || 0),
    forced: Boolean(push.forced),
    ...(push.already_up_to_date ? { already_up_to_date: true } : {}),
    workflow_files: Array.isArray(push.workflow_files) ? push.workflow_files.slice(0, 100).map(String) : [],
    test_command: typeof push.test_command === 'string' && push.test_command.trim() ? push.test_command.trim().slice(0, 500) : null,
    validation: compactValidation(push.validation),
    existing_pr_number: posInt(push.existing_pr_number),
    existing_pr_url: typeof push.existing_pr_url === 'string' && push.existing_pr_url ? push.existing_pr_url.slice(0, 500) : null,
    commit_ancestry_verified: Boolean(push.commit_ancestry_verified),
    qa_verdict: compactQaVerdict(push.qa_verdict),
    qa_candidate_id: typeof push.qa_candidate_id === 'string' && push.qa_candidate_id ? push.qa_candidate_id : null,
    qa_policy_hash: typeof push.qa_policy_hash === 'string' && push.qa_policy_hash ? push.qa_policy_hash : null,
    ...(Number.isSafeInteger(push.qa_contract_revision) && Number(push.qa_contract_revision) >= 1
      ? { qa_contract_revision: Number(push.qa_contract_revision) }
      : {}),
    ...(Number.isSafeInteger(options.round) && Number(options.round) >= 1 ? { round: Number(options.round) } : {}),
  };
  return traceEvent(store, taskId, 'branch_pushed', payload, options.runId ?? null, options.actor ?? 'framework');
}

/** Persists a compact `pr_written` step in `task_history` whenever `github_write` creates or updates a PR. */
export async function recordPrWritten(
  store: Store,
  taskId: string,
  pr: WrittenPrState,
  options: StepWriteOptions = {},
): Promise<string> {
  const payload = {
    method: pr.method ?? 'POST',
    path: pr.path ?? '/pulls',
    number: pr.number,
    html_url: pr.html_url,
    branch: pr.branch ?? '',
    sha: pr.sha ?? '',
    ...(typeof pr.title === 'string' && pr.title ? { title: pr.title.slice(0, 400) } : {}),
    ...(typeof pr.state === 'string' && pr.state ? { state: pr.state } : {}),
    ...(typeof pr.draft === 'boolean' ? { draft: pr.draft } : {}),
    ...(Number.isSafeInteger(options.round) && Number(options.round) >= 1 ? { round: Number(options.round) } : {}),
  };
  return traceEvent(store, taskId, 'pr_written', payload, options.runId ?? null, options.actor ?? 'framework');
}

/** Persists an explicit `pr_settlement_skipped` step in `task_history` when autonomous PR settlement declines. */
export async function recordPrSettlementSkipped(
  store: Store,
  taskId: string,
  info: PrSettlementSkipInfo,
  options: StepWriteOptions = {},
): Promise<string> {
  const payload = {
    reason: info.reason,
    detail: clip(info.detail, 1000) ?? info.reason,
    branch: info.branch ?? null,
    pushed_head_sha: info.pushed_head_sha ?? null,
    pushed_remote_sha: info.pushed_remote_sha ?? null,
    workspace_head_sha: info.workspace_head_sha ?? null,
    pr_number: posInt(info.pr_number),
    pr_url: typeof info.pr_url === 'string' && info.pr_url ? info.pr_url.slice(0, 500) : null,
    pr_state: typeof info.pr_state === 'string' && info.pr_state ? info.pr_state : null,
    pr_head_sha: normSha(info.pr_head_sha),
    ...(Number.isSafeInteger(options.round) && Number(options.round) >= 1 ? { round: Number(options.round) } : {}),
  };
  return traceEvent(store, taskId, 'pr_settlement_skipped', payload, options.runId ?? null, options.actor ?? 'framework');
}

function hydrateBranchPushed(data: Record<string, any>, prev: RecordedLastPush | null, row: Row): RecordedLastPush | null {
  const branch = typeof data.branch === 'string' ? data.branch.trim() : '';
  const headSha = normSha(data.head_sha);
  const remoteSha = normSha(data.remote_sha);
  const treeSha = normSha(data.tree_sha);
  const baseBranch = typeof data.base_branch === 'string' ? data.base_branch.trim() : '';
  if (!branch || !headSha || !remoteSha || !treeSha || !baseBranch) return null;
  const sameAsPrev = Boolean(prev && prev.head_sha === headSha && prev.tree_sha === treeSha);
  const qaVerdict = data.qa_verdict && typeof data.qa_verdict === 'object' && typeof data.qa_verdict.outcome === 'string'
    ? (data.qa_verdict as Verdict)
    : (sameAsPrev ? prev!.qa_verdict : null);
  const qaCandidateId = typeof data.qa_candidate_id === 'string' && data.qa_candidate_id
    ? data.qa_candidate_id
    : (sameAsPrev ? prev!.qa_candidate_id : null);
  const qaPolicyHash = typeof data.qa_policy_hash === 'string' && data.qa_policy_hash
    ? data.qa_policy_hash
    : (sameAsPrev ? prev!.qa_policy_hash : null);
  const qaContractRevision = posInt(data.qa_contract_revision) ?? (sameAsPrev ? (prev!.qa_contract_revision ?? null) : null);
  const workflowFiles = Array.isArray(data.workflow_files) && data.workflow_files.length
    ? data.workflow_files.map(String)
    : (sameAsPrev && data.already_up_to_date ? prev!.workflow_files : []);
  return {
    history_id: Number(row.id),
    created_at: String(row.created_at),
    branch,
    head_sha: headSha,
    remote_sha: remoteSha,
    tree_sha: treeSha,
    base_branch: baseBranch,
    base_sha: normSha(data.base_sha),
    commits_pushed: Number(data.commits_pushed || 0),
    forced: Boolean(data.forced),
    ...(data.already_up_to_date ? { already_up_to_date: true } : {}),
    workflow_files: workflowFiles,
    test_command: typeof data.test_command === 'string' && data.test_command ? data.test_command : (sameAsPrev && data.already_up_to_date ? prev!.test_command : null),
    validation: data.validation ?? (sameAsPrev && data.already_up_to_date ? prev!.validation : null),
    existing_pr_number: posInt(data.existing_pr_number),
    existing_pr_url: typeof data.existing_pr_url === 'string' && data.existing_pr_url ? data.existing_pr_url : null,
    commit_ancestry_verified: Boolean(data.commit_ancestry_verified) || (sameAsPrev && Boolean(prev!.commit_ancestry_verified)),
    pushed_files: null,
    qa_verdict: qaVerdict,
    qa_candidate_id: qaCandidateId,
    qa_policy_hash: qaPolicyHash,
    qa_contract_revision: qaContractRevision,
  };
}

function hydratePrWritten(data: Record<string, any>, row: Row): RecordedWrittenPr | null {
  const prNumber = posInt(data.number);
  if (!prNumber) return null;
  const htmlUrl = typeof data.html_url === 'string' ? data.html_url : '';
  return {
    history_id: Number(row.id),
    created_at: String(row.created_at),
    number: prNumber,
    html_url: htmlUrl,
    branch: typeof data.branch === 'string' ? data.branch.trim() : '',
    sha: normSha(data.sha) ?? (typeof data.sha === 'string' ? data.sha : ''),
    ...(typeof data.method === 'string' ? { method: data.method } : {}),
    ...(typeof data.path === 'string' ? { path: data.path } : {}),
    ...(typeof data.title === 'string' ? { title: data.title } : {}),
    ...(typeof data.state === 'string' ? { state: data.state } : {}),
    ...(typeof data.draft === 'boolean' ? { draft: data.draft } : {}),
  };
}

/**
 * Rehydrates the current round's durable push and PR write state from `task_history` (`id > roundFloor`).
 * Uses the existing `task_history_task(task_id, id)` index without creating new indexes or tables.
 */
export async function loadRoundPushSession(
  store: Store,
  taskId: string,
  roundFloor: number,
  repositoryId?: string,
): Promise<{ lastPush: RecordedLastPush | null; writtenPr: RecordedWrittenPr | null; writtenPrs: RecordedWrittenPr[] }> {
  const rows = oldRows(await store.pg.sql`SELECT id,type,data,created_at
     FROM task_history
     WHERE task_id=${taskId} AND id>${roundFloor} AND type IN ('branch_pushed','pr_written')
     ORDER BY id ASC`);
  let lastPush: RecordedLastPush | null = null;
  const writtenPrs: RecordedWrittenPr[] = [];
  for (const row of rows) {
    const data = await parseHistoryRow(store, row);
    if (!data) continue;
    if (row.type === 'branch_pushed') {
      const next = hydrateBranchPushed(data, lastPush, row);
      if (next) lastPush = next;
    } else if (row.type === 'pr_written') {
      const pr = hydratePrWritten(data, row);
      if (pr) writtenPrs.push(pr);
    }
  }
  const writtenPr = await selectMatchingWrittenPr(writtenPrs, null, lastPush, store, repositoryId, taskId) as RecordedWrittenPr | null;
  return { lastPush, writtenPr, writtenPrs };
}

/**
 * Selects the most relevant `pr_written` entry for autonomous PR settlement.
 * When a pushed branch is known, prefers the latest `pr_written` matching that branch (or its `existing_pr_number`
 * or an owned `bot_pull_requests` row for that branch) so an unrelated `PATCH /pulls/99` never shadows the task's own PR.
 */
export async function selectMatchingWrittenPr(
  writtenPrs: ReadonlyArray<WrittenPrState>,
  inMemoryWrittenPr: WrittenPrState | null,
  lastPush: LastPushState | null,
  store?: Store,
  repositoryId?: string,
  taskId?: string,
): Promise<WrittenPrState | null> {
  const candidates: WrittenPrState[] = [...writtenPrs];
  if (
    inMemoryWrittenPr &&
    !candidates.some(
      c =>
        c.number === inMemoryWrittenPr.number &&
        c.branch === inMemoryWrittenPr.branch &&
        c.sha === inMemoryWrittenPr.sha &&
        c.state === inMemoryWrittenPr.state &&
        c.method === inMemoryWrittenPr.method,
    )
  ) {
    candidates.push(inMemoryWrittenPr);
  }
  if (!candidates.length) return null;
  // The bot PRs among the candidates, with their branch and source task, in one read.
  const needsOwned = Boolean(store && repositoryId && (lastPush ? candidates.some(item => !item.branch) : taskId));
  const owned = new Map<number, Row>(needsOwned ? (await store!.pg.sql<Row[]>`SELECT number,branch,source_task_id FROM bot_pull_requests
    WHERE repository_id=${repositoryId!} AND number=ANY(${[...new Set(candidates.map(item => item.number))]}::bigint[])`)
    .map(row => [Number(row.number), row]) : []);
  if (lastPush) {
    for (let i = candidates.length - 1; i >= 0; i--) {
      const item = candidates[i]!;
      if (item.branch && item.branch === lastPush.branch) return item;
      if (!item.branch && lastPush.existing_pr_number && item.number === lastPush.existing_pr_number) return item;
      const branch = !item.branch ? owned.get(item.number)?.branch : undefined;
      if (branch && String(branch) === lastPush.branch) return item;
    }
    return null;
  }
  if (needsOwned) {
    for (let i = candidates.length - 1; i >= 0; i--) {
      const item = candidates[i]!;
      if (owned.get(item.number)?.source_task_id === taskId) return item;
    }
  }
  return candidates.at(-1) ?? null;
}

function summarizeStep(row: Row, data: Record<string, any>): Record<string, unknown> {
  const base = { ref: 'task_history:' + row.id, type: String(row.type), at: String(row.created_at) };
  switch (row.type) {
    case 'branch_pushed':
      return {
        ...base,
        branch: data.branch ?? null,
        head_sha: normSha(data.head_sha),
        remote_sha: normSha(data.remote_sha),
        commits_pushed: Number(data.commits_pushed || 0),
        forced: Boolean(data.forced),
        ...(data.already_up_to_date ? { already_up_to_date: true } : {}),
        existing_pr_number: posInt(data.existing_pr_number),
        qa_passed: Boolean(data.qa_verdict && ['pass', 'pass_with_issues'].includes(String(data.qa_verdict.outcome))),
      };
    case 'pr_written':
      return {
        ...base,
        method: data.method ?? null,
        path: data.path ?? null,
        number: posInt(data.number),
        html_url: typeof data.html_url === 'string' ? data.html_url : null,
        branch: data.branch || null,
        sha: normSha(data.sha),
        ...(typeof data.state === 'string' ? { state: data.state } : {}),
        ...(typeof data.draft === 'boolean' ? { draft: data.draft } : {}),
      };
    case 'event_subscribed':
      return {
        ...base,
        subscription_id: data.subscription_id ?? null,
        events: Array.isArray(data.events) ? data.events.slice(0, 10) : [],
        note: clip(data.note, 200),
        timeout_at: data.timeout_at ?? null,
        release_slot: data.release_slot !== false,
      };
    case 'event_woken':
    case 'event_subscription_woken':
    case 'event_subscription_timed_out':
      return {
        ...base,
        subscription_id: data.subscription_id ?? null,
        wake_reason: data.wake_reason ?? (row.type === 'event_subscription_timed_out' ? 'timeout' : null),
        event: data.event ?? null,
        action: data.action ?? null,
        summary: clip(data.summary, 240),
      };
    case 'event_subscription_cancelled':
      return {
        ...base,
        subscription_id: data.subscription_id ?? null,
        reason: clip(data.reason, 200),
        actor: data.actor ?? null,
      };
    case 'pr_settlement_skipped':
      return {
        ...base,
        reason: data.reason ?? null,
        detail: clip(data.detail, 240),
        branch: data.branch ?? null,
        pr_number: posInt(data.pr_number),
        pr_state: data.pr_state ?? null,
      };
    case 'delivery':
      return {
        ...base,
        delivery: data.delivery ?? null,
        pr_number: posInt(data.pr_number),
        pr_url: typeof data.pr_url === 'string' ? data.pr_url : null,
        branch: data.branch ?? null,
        sha: normSha(data.sha),
        ...(typeof data.status === 'string' ? { status: data.status } : {}),
      };
    case 'task_continued':
      return {
        ...base,
        round: posInt(data.round),
        mode: data.mode ?? null,
        pr_number: posInt(data.pr_number),
        reasons: Array.isArray(data.reasons) ? data.reasons.slice(0, 6) : [],
      };
    case 'checkpoint':
      return {
        ...base,
        completed_count: Array.isArray(data.completed) ? data.completed.length : 0,
        next_action: clip(data.next_action, 200),
      };
    case 'role_result':
      return {
        ...base,
        role: data.role ?? null,
        delivery: data.result?.delivery ?? null,
        summary: clip(data.result?.summary, 200),
      };
    case 'delivery_nominated':
    case 'manager_direct_delivery':
    case 'flat_role_direct_delivery':
      return {
        ...base,
        tool: data.tool ?? null,
        delivery: data.delivery ?? null,
        ...(data.role ? { role: data.role } : {}),
        ...(data.nominated_role ? { nominated_role: data.nominated_role } : {}),
      };
    case 'acceptance_evaluated':
      return {
        ...base,
        candidate_id: data.candidate_id ?? null,
        outcome: data.verdict?.outcome ?? data.outcome ?? null,
        method: data.method ?? null,
      };
    default:
      return base;
  }
}

/**
 * Bounded, chronological step summary + current-round `last_push` and `written_pr` facts for `TaskRecords.facts()`.
 * Excludes large payloads (diffs, file trees, raw transcripts) so every step can inspect task history directly.
 */
export async function taskStepFacts(store: Store, taskId: string, repositoryId?: string): Promise<{
  last_push: Record<string, unknown> | null;
  written_pr: Record<string, unknown> | null;
  recent_steps: Record<string, unknown>[];
}> {
  const floor = await roundHistoryFloor(store, taskId);
  const { lastPush, writtenPr } = await loadRoundPushSession(store, taskId, floor, repositoryId);
  const stepRows = oldRows(await store.pg.sql`SELECT id,type,data,created_at
       FROM task_history
       WHERE task_id=${taskId} AND type=ANY(${[...FACT_STEP_TYPES]})
       ORDER BY id DESC LIMIT 15`).reverse();

  const recent_steps: Record<string, unknown>[] = [];
  for (const row of stepRows) {
    const data = await parseHistoryRow(store, row);
    if (!data) continue;
    recent_steps.push(summarizeStep(row, data));
  }

  return {
    last_push: lastPush
      ? {
          ref: 'task_history:' + lastPush.history_id,
          branch: lastPush.branch,
          head_sha: lastPush.head_sha,
          remote_sha: lastPush.remote_sha,
          tree_sha: lastPush.tree_sha,
          base_branch: lastPush.base_branch,
          base_sha: lastPush.base_sha,
          commits_pushed: lastPush.commits_pushed,
          forced: lastPush.forced,
          ...(lastPush.already_up_to_date ? { already_up_to_date: true } : {}),
          existing_pr_number: lastPush.existing_pr_number,
          existing_pr_url: lastPush.existing_pr_url,
          commit_ancestry_verified: lastPush.commit_ancestry_verified,
          qa_passed: Boolean(lastPush.qa_verdict && ['pass', 'pass_with_issues'].includes(lastPush.qa_verdict.outcome)),
          created_at: lastPush.created_at,
        }
      : null,
    written_pr: writtenPr
      ? {
          ref: 'task_history:' + writtenPr.history_id,
          method: writtenPr.method ?? null,
          path: writtenPr.path ?? null,
          number: writtenPr.number,
          html_url: writtenPr.html_url,
          branch: writtenPr.branch,
          sha: writtenPr.sha,
          ...(writtenPr.title ? { title: writtenPr.title.slice(0, 200) } : {}),
          ...(writtenPr.state ? { state: writtenPr.state } : {}),
          ...(typeof writtenPr.draft === 'boolean' ? { draft: writtenPr.draft } : {}),
          created_at: writtenPr.created_at,
        }
      : null,
    recent_steps,
  };
}
