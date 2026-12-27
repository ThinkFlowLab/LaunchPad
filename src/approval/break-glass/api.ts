import { repository, type Actor } from '../../app/auth.js';
import { Redactor } from '../../agent/common.js';
import { fail, fields, type Json } from '../../core/security.js';
import { GitHub, revokeInstallationToken } from '../../github/client.js';
import { requireProjectConfigWrite } from '../../projects/service.js';
import type { Store } from '../../storage/database.js';
import { readRepository } from '../../tasks/repo/reads.js';
import {
  BREAK_GLASS_LIMITS,
  breakGlassWindowStatus,
  closeBreakGlassReview,
  endBreakGlassWindow,
  listBreakGlassHeads,
  listBreakGlassWindows,
  openBreakGlassWindow,
  readBreakGlassWindow,
  type BreakGlassWindow,
} from '../gate/break-glass.js';
import { fetchGatePullRequest } from '../gate/collect.js';
import { evaluateApprovalGate, type EvaluateApprovalGateResult } from '../gate/service.js';
import { GATE_TRIGGER_SOURCES, type GateTriggerSource } from '../gate/types.js';
import { readApprovalPolicy } from '../storage.js';

/**
 * The console API of the approval gate's break-glass windows (#46): open a window for one pull request, end one early,
 * list a repository's windows and close the review each window gets. Every route asks for the permission that saves
 * the repository's approval policy. No console page uses these routes yet.
 */

/**
 * Whether the account that opens a window may be the pull request's author. Proposed default, pending Owner
 * sign-off. When it is, the platform floor is the only approval the pull request still needs: the window records it
 * (`opener_is_pr_author`) and its review lists it on its own. With this set to false, the opening has to come from
 * another account that may save the policy.
 */
export const BREAK_GLASS_OPENER_MAY_BE_AUTHOR = true;

/** How many windows one listing returns. */
const MAX_WINDOWS = 50;
const MAX_END_NOTE_CHARS = 500;
const MAX_REVIEW_CHARS = 2000;
const MINUTE_MS = 60_000;

export interface BreakGlassApiOptions {
  /** Injected by tests; otherwise the wall clock decides whether a window is open. */
  now?: () => number;
  /** Injected by tests; otherwise a client is opened to read the pull request. */
  github?: GitHub;
  /** Injected by tests; otherwise each evaluation opens its own installation client. */
  evaluate?: typeof evaluateApprovalGate;
  githubUrl?: string;
}

function invalidInput(field: string): never {
  return fail(400, 'break_glass_invalid_input', field);
}

/** The request body as a record; only the named fields may be in it. */
function body(input: Json, allowed: string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalidInput('body');
  const record = input as Record<string, unknown>;
  fields(record, allowed);
  return record;
}

function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return invalidInput(field);
  return value;
}

function text(record: Record<string, unknown>, field: string, maxChars: number): string {
  const value = record[field];
  if (typeof value !== 'string') return invalidInput(field);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxChars || trimmed.includes('\0')) return invalidInput(field);
  return trimmed;
}

function windowView(window: BreakGlassWindow, nowIso: string) {
  return {
    window_number: window.window_number,
    pr_number: window.pr_number,
    head_sha: window.head_sha,
    author_login: window.author_login || null,
    status: breakGlassWindowStatus(window, nowIso),
    opened_by: window.opened_by,
    opener_login: window.opener_login || null,
    opener_is_pr_author: window.opener_is_pr_author,
    // Returned to the account that may save the policy. It never reaches a check run or a comment.
    reason: window.reason,
    started_at: window.started_at,
    expires_at: window.expires_at,
    ended_at: window.ended_at,
    end_reason: window.end_reason,
    end_note: window.end_note,
    review: {
      closed: window.review_closed_at !== null,
      resolution: window.review_resolution,
      closed_at: window.review_closed_at,
      closed_by: window.review_closed_by,
    },
  };
}

function evaluationSummary(result: EvaluateApprovalGateResult) {
  if ('skipped' in result) return { ok: true, skipped: result.skipped };
  if (!result.ok) return { ok: false, error_category: result.error_category };
  return {
    ok: true,
    outcome: result.record.outcome,
    allows_merge: !result.evaluation.block_merge,
    required_approvals: result.record.required_approvals,
    missing_approvals: result.record.missing_approvals,
  };
}

/**
 * Evaluates the pull request's current head once more, so that its check follows the window at once. The evaluation
 * never throws. It keeps the trigger of the pull request's latest evaluation: the column admits the webhook events
 * only, and a pull request that was never evaluated is evaluated as a review change would.
 */
async function evaluateAfterWindowChange(
  store: Store,
  repositoryId: string,
  prNumber: number,
  now: (() => number) | undefined,
  options: BreakGlassApiOptions,
): Promise<Json> {
  const rows = await store.pg.sql`SELECT trigger_source FROM approval_gate_evaluations
    WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} ORDER BY evaluated_at DESC LIMIT 1`.catch(() => []);
  const stored = String((rows[0] as { trigger_source?: unknown } | undefined)?.trigger_source ?? '');
  const trigger = (GATE_TRIGGER_SOURCES as readonly string[]).includes(stored) ? (stored as GateTriggerSource) : 'review_changed';
  const result = await (options.evaluate ?? evaluateApprovalGate)({
    store,
    repositoryId,
    prNumber,
    trigger,
    ...(options.github ? { github: options.github } : {}),
    ...(options.githubUrl ? { githubUrl: options.githubUrl } : {}),
    ...(now ? { now } : {}),
  });
  return evaluationSummary(result);
}

/** Reads the pull request. The client is closed again whether or not the read succeeds. */
async function withPullRequest<T>(store: Store, repositoryId: string, prNumber: number, options: BreakGlassApiOptions, read: (pullRequest: NonNullable<Awaited<ReturnType<typeof fetchGatePullRequest>>>) => Promise<T>): Promise<T> {
  if (options.github) {
    const pullRequest = await fetchGatePullRequest(options.github, prNumber).catch(() => null);
    if (!pullRequest) return fail(502, 'break_glass_github_unavailable');
    return await read(pullRequest);
  }
  const githubUrl = options.githubUrl || 'https://api.github.com';
  const row = await readRepository(store, repositoryId);
  if (!row) return fail(404, 'repository_not_found');
  const client = new GitHub(store, row, new Redactor(), async () => {}, githubUrl);
  client.purpose = 'approval_gate';
  try {
    await client.connect(false, { metadata: 'read', pull_requests: 'read' }, { pull_requests: 'read' }, false);
  } catch {
    if (client.token) await revokeInstallationToken(githubUrl, client.token).catch(() => false);
    return fail(502, 'break_glass_github_unavailable');
  }
  const release = async () => {
    if (client.token) await revokeInstallationToken(githubUrl, client.token).catch(() => false);
  };
  try {
    let pullRequest: Awaited<ReturnType<typeof fetchGatePullRequest>>;
    try {
      pullRequest = await fetchGatePullRequest(client, prNumber);
    } catch {
      return fail(502, 'break_glass_github_unavailable');
    }
    if (!pullRequest) return fail(404, 'break_glass_pull_request_not_found');
    return await read(pullRequest);
  } finally {
    await release();
  }
}

async function openWindow(store: Store, user: Actor, repositoryId: string, input: Json, nowIso: string, options: BreakGlassApiOptions): Promise<Json> {
  const record = body(input, ['pr_number', 'reason', 'duration_minutes']);
  const prNumber = positiveInteger(record.pr_number, 'pr_number');
  const reason = text(record, 'reason', BREAK_GLASS_LIMITS.maxReasonChars);
  const duration = record.duration_minutes === undefined ? BREAK_GLASS_LIMITS.defaultMinutes : record.duration_minutes;
  if (typeof duration !== 'number' || !Number.isSafeInteger(duration) || duration < BREAK_GLASS_LIMITS.minMinutes || duration > BREAK_GLASS_LIMITS.maxMinutes) {
    return invalidInput('duration_minutes');
  }
  // Only an enforced policy holds a merge back, so only under one is there anything a window could lift.
  const policy = await readApprovalPolicy(store, repositoryId);
  if (policy.source !== 'stored' || policy.policy.mode !== 'enforced') return fail(409, 'break_glass_policy_not_enforced');
  const window = await withPullRequest(store, repositoryId, prNumber, options, async pullRequest => {
    if (pullRequest.state !== 'open' || pullRequest.merged) return fail(409, 'break_glass_pull_request_closed');
    const openerLogin = user.github?.login ?? '';
    const openerIsPrAuthor = !!openerLogin && !!pullRequest.author_login && openerLogin.toLowerCase() === pullRequest.author_login.toLowerCase();
    // The one judgment of whether the opener may be the author; see BREAK_GLASS_OPENER_MAY_BE_AUTHOR.
    if (openerIsPrAuthor && !BREAK_GLASS_OPENER_MAY_BE_AUTHOR) return fail(409, 'break_glass_opener_is_author');
    const opened = await openBreakGlassWindow(store.pg.sql, {
      repositoryId,
      prNumber,
      headSha: pullRequest.head_sha,
      authorLogin: pullRequest.author_login ?? '',
      openedBy: user.id,
      openerLogin,
      openerIsPrAuthor,
      reason,
      startedAt: nowIso,
      expiresAt: new Date(Date.parse(nowIso) + duration * MINUTE_MS).toISOString(),
    });
    // A window cannot be extended, and a second one waits until the first is over.
    return opened === 'open_window_exists' ? fail(409, 'break_glass_window_open') : opened;
  });
  store.audit(user.id, 'repository.break_glass.opened', `${repositoryId}#${prNumber}/${window.window_number}`, repositoryId);
  const evaluation = await evaluateAfterWindowChange(store, repositoryId, prNumber, options.now, options);
  return { repository_id: repositoryId, ...windowView(window, nowIso), evaluation };
}

async function endWindow(store: Store, user: Actor, repositoryId: string, windowNumber: number, input: Json, nowIso: string, options: BreakGlassApiOptions): Promise<Json> {
  const record = body(input, ['note']);
  const note = text(record, 'note', MAX_END_NOTE_CHARS);
  const window = await endBreakGlassWindow(store.pg.sql, { repositoryId, windowNumber, endedBy: user.id, note, nowIso });
  if (!window) {
    const existing = await readBreakGlassWindow(store.pg.sql, repositoryId, windowNumber);
    return existing ? fail(409, 'break_glass_window_not_open') : fail(404, 'break_glass_window_not_found');
  }
  store.audit(user.id, 'repository.break_glass.ended', `${repositoryId}#${window.pr_number}/${windowNumber}`, repositoryId);
  const evaluation = await evaluateAfterWindowChange(store, repositoryId, window.pr_number, options.now, options);
  return { repository_id: repositoryId, ...windowView(window, nowIso), evaluation };
}

async function closeReview(store: Store, user: Actor, repositoryId: string, windowNumber: number, input: Json, nowIso: string): Promise<Json> {
  const record = body(input, ['resolution']);
  const resolution = text(record, 'resolution', MAX_REVIEW_CHARS);
  const window = await closeBreakGlassReview(store.pg.sql, { repositoryId, windowNumber, resolution, closedBy: user.id, nowIso });
  if (!window) {
    const existing = await readBreakGlassWindow(store.pg.sql, repositoryId, windowNumber);
    return existing && breakGlassWindowStatus(existing, nowIso) === 'open' ? fail(409, 'break_glass_window_still_open') : fail(404, 'break_glass_window_not_found');
  }
  store.audit(user.id, 'repository.break_glass.review_closed', `${repositoryId}#${window.pr_number}/${windowNumber}`, repositoryId);
  return { repository_id: repositoryId, ...windowView(window, nowIso) };
}

/**
 * `POST /api/repositories/{id}/break-glass` opens a window (`pr_number`, `reason`, `duration_minutes`),
 * `GET` lists the repository's windows (`?pr_number=` narrows them) and `GET .../{n}` reads one with the heads it let
 * through. `POST .../{n}/end` ends a window early (`note`) and `POST .../{n}/review` closes its review (`resolution`).
 */
export async function approvalBreakGlassApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
  options: BreakGlassApiOptions = {},
): Promise<Json | undefined> {
  const match = /^\/api\/repositories\/([^/]+)\/break-glass(?:\/([1-9]\d*)(?:\/(end|review))?)?$/.exec(url.pathname);
  if (!match) return undefined;
  const repositoryId = match[1]!;
  const windowNumber = match[2] ? Number(match[2]) : null;
  const action = match[3] ?? null;
  repository(store, user, repositoryId);
  requireProjectConfigWrite(user, repositoryId);
  const nowIso = new Date(options.now?.() ?? Date.now()).toISOString();

  if (method === 'POST' && windowNumber === null) return await openWindow(store, user, repositoryId, input, nowIso, options);
  if (method === 'GET' && windowNumber === null) {
    const asked = url.searchParams.get('pr_number');
    if (asked !== null && !/^[1-9]\d*$/.test(asked)) return invalidInput('pr_number');
    const windows = await listBreakGlassWindows(store.pg.sql, repositoryId, asked === null ? null : Number(asked), MAX_WINDOWS);
    return { repository_id: repositoryId, windows: windows.map(window => windowView(window, nowIso)) };
  }
  // Every other route names a window.
  if (windowNumber === null) return fail(405, 'method_not_allowed');
  if (method === 'GET' && match[3] === undefined) {
    const window = await readBreakGlassWindow(store.pg.sql, repositoryId, windowNumber);
    if (!window) return fail(404, 'break_glass_window_not_found');
    const heads = await listBreakGlassHeads(store.pg.sql, repositoryId, windowNumber);
    return { repository_id: repositoryId, ...windowView(window, nowIso), heads };
  }
  if (method === 'POST' && action === 'end') return await endWindow(store, user, repositoryId, windowNumber, input, nowIso, options);
  if (method === 'POST' && action === 'review') return await closeReview(store, user, repositoryId, windowNumber, input, nowIso);
  return fail(405, 'method_not_allowed');
}
