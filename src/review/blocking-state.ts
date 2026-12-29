import { publicText, registeredRedactor } from '../core/redaction.js';
import { HEX40 } from '../github/git-push.js';
import { APPROVAL_GATE_CHECK_NAME } from '../approval/gate/types.js';
import type { Row, Store } from '../storage/database.js';
import { taskInput } from '../storage/payloads.js';
import { CODE_REVIEW_CHECK_NAME } from './check-names.js';
import { ownedBotPr } from './repo.js';

const MAX_PENDING_BLOCKERS = 8;
const MAX_TITLE_CHARS = 160;
const MAX_PATH_CHARS = 200;

export interface BotReviewPendingBlocker {
  title: string;
  severity: string | null;
  needs_human: boolean;
  path?: string;
}

export interface BotReviewBlockingState {
  blocking: true;
  head_sha: string;
  has_changes_requested: boolean;
  has_blocking_check_run: boolean;
  pending_blockers: BotReviewPendingBlocker[];
  pending_blockers_total?: number;
}

export interface BotReviewPassedState {
  passed: true;
  head_sha: string;
  via: 'review' | 'waiver' | 'check_run';
  has_passing_check_run: boolean;
}

export interface SameHeadBotReviewStatus {
  blocking: BotReviewBlockingState | null;
  passed: BotReviewPassedState | null;
}

interface ParsedDeliverySnapshot {
  taskId: string;
  historyId: number;
  atMs: number;
  blocking: boolean;
  hasChangesRequested: boolean;
  hasBlockingCheckRun: boolean;
  checkRunSucceeded: boolean;
  pendingBlockers: Array<BotReviewPendingBlocker & { commentId?: number | null; findingRef?: string | null }>;
}

const PR_BLOCKING_REFRESH_EVENT_TYPES = new Set([
  'pull_request.updated',
  'pull_request.mention',
  'pull_request.labeled',
]);

function parseJsonObject(raw: unknown): Record<string, any> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, any>;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, any> : null;
  } catch {
    return null;
  }
}

function parseJsonArray<T = unknown>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as T[] : [];
  } catch {
    return [];
  }
}

function parseTimestampMs(raw: unknown): number {
  if (raw instanceof Date) return raw.getTime();
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

function normalizeSha(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  return HEX40.test(clean) ? clean : null;
}

function normalizeSeverity(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  return clean ? clean.slice(0, 40) : null;
}

function cleanLine(raw: unknown, limit: number, redact: (text: string) => string): string {
  const stripped = String(raw ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\r\n/g, '\n');
  const firstNonEmpty = stripped.split('\n').map(line => line.trim()).find(Boolean) ?? '';
  const compact = redact(firstNonEmpty.replace(/\s+/g, ' ').trim());
  if (!compact) return '';
  return compact.length > limit ? compact.slice(0, limit - 1).trimEnd() + '…' : compact;
}

function cleanPath(raw: unknown, redact: (text: string) => string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = redact(raw.replace(/[\r\n]+/g, ' ').trim());
  if (!clean) return undefined;
  return clean.length > MAX_PATH_CHARS ? clean.slice(0, MAX_PATH_CHARS) : clean;
}

function dedupeKeyForBlocker(item: { title: string; path?: string }): string {
  return `${item.title.toLowerCase().replace(/\s+/g, ' ').trim()}|${(item.path ?? '').toLowerCase()}`;
}

function isBlockingCheckConclusion(conclusion: unknown): boolean {
  const clean = typeof conclusion === 'string' ? conclusion.trim().toLowerCase() : '';
  return clean === 'action_required' || clean === 'failure';
}

function isReviewCheckName(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  const clean = name.trim();
  return clean.startsWith('launchpad/') && clean !== APPROVAL_GATE_CHECK_NAME;
}

function extractDeliverySnapshot(
  store: Store,
  task: Row,
  data: Record<string, any> | null,
  historyId: number,
  atMs: number,
  targetHeadSha: string,
  redact: (text: string) => string,
): ParsedDeliverySnapshot | null {
  if (!data || data.ok === false) return null;
  const hasReviewPayload = Boolean(
    (data.review_delivery && typeof data.review_delivery === 'object')
    || typeof data.blocking === 'boolean'
    || typeof data.reviewed_sha === 'string'
    || typeof data.verdict === 'string'
    || typeof data.review_event === 'string'
    || Array.isArray(data.findings)
    || (data.check_run && typeof data.check_run === 'object'),
  );
  if (!hasReviewPayload) return null;
  const deliveryObj = data.review_delivery && typeof data.review_delivery === 'object'
    ? data.review_delivery as Record<string, any>
    : data;

  const targetType = deliveryObj?.target?.type ?? data?.target?.type ?? null;
  if (targetType && targetType !== 'pr') return null;

  const reviewedSha = normalizeSha(data.reviewed_sha ?? deliveryObj.reviewed_sha ?? (task.status === 'succeeded' ? task.head_sha : null));
  if (reviewedSha !== targetHeadSha) return null;

  const findings = Array.isArray(deliveryObj.findings)
    ? deliveryObj.findings
    : Array.isArray(data.findings)
      ? data.findings
      : [];
  const verdict = typeof (deliveryObj.verdict ?? data.verdict) === 'string'
    ? String(deliveryObj.verdict ?? data.verdict).trim().toLowerCase()
    : null;
  const reviewEvent = typeof data.review_event === 'string'
    ? data.review_event.trim().toUpperCase()
    : null;
  const outputs = Array.isArray(data.outputs) ? data.outputs : [];
  const hasChangesRequestedOutput = outputs.some(
    (output: any) => output && typeof output === 'object' && String(output.state || '').trim().toUpperCase() === 'CHANGES_REQUESTED',
  );
  const inlineCommentIdsByFinding = new Map<string, number>();
  for (const output of outputs) {
    for (const comment of Array.isArray(output?.inline_comments) ? output.inline_comments : []) {
      const cid = Number(comment?.id);
      if (comment?.finding_id && Number.isSafeInteger(cid) && cid > 0) {
        inlineCommentIdsByFinding.set(String(comment.finding_id), cid);
      }
    }
  }

  let parsedTaskInput: Record<string, any> | null = null;
  try {
    parsedTaskInput = taskInput(store, task.input);
  } catch {
    parsedTaskInput = null;
  }
  const sameHeadScan = normalizeSha(task.head_sha) === targetHeadSha && parsedTaskInput?.review_scan && typeof parsedTaskInput.review_scan === 'object'
    ? parsedTaskInput.review_scan
    : null;
  const scanFindings = Array.isArray(sameHeadScan?.findings) ? sameHeadScan.findings : [];
  const scanIssues = Boolean(sameHeadScan && (sameHeadScan.status === 'issues' || scanFindings.length > 0));

  const actionableFindings = findings.filter((f: any) => f && typeof f === 'object' && f.actionable === true);
  const explicitBlocking = typeof data.blocking === 'boolean' ? data.blocking : null;
  const blocking = explicitBlocking !== null
    ? explicitBlocking
    : Boolean(verdict === 'veto' || actionableFindings.length > 0 || scanIssues || reviewEvent === 'REQUEST_CHANGES' || hasChangesRequestedOutput);

  const checkRunConclusion = typeof data.check_run?.conclusion === 'string'
    ? data.check_run.conclusion.trim().toLowerCase()
    : null;
  const checkRunSkipped = Boolean(data.check_run?.skipped);
  const checkRunSucceeded = checkRunConclusion === 'success' && !checkRunSkipped;
  const hasBlockingCheckRun = checkRunConclusion !== null
    ? (!checkRunSkipped && isBlockingCheckConclusion(checkRunConclusion))
    : blocking;
  const hasChangesRequested = reviewEvent === 'REQUEST_CHANGES' || hasChangesRequestedOutput;

  const pendingBlockers: ParsedDeliverySnapshot['pendingBlockers'] = [];
  if (blocking) {
    for (const finding of actionableFindings) {
      const explicitCid = Number(finding.comment_id);
      const commentId = Number.isSafeInteger(explicitCid) && explicitCid > 0
        ? explicitCid
        : (finding.id != null ? inlineCommentIdsByFinding.get(String(finding.id)) ?? null : null);
      const findingRef = commentId != null
        ? `comment:${commentId}`
        : (finding.id != null && String(finding.id).trim() ? `finding:${String(finding.id).trim()}` : null);
      const title = cleanLine(finding.title, MAX_TITLE_CHARS, redact)
        || cleanLine(finding.body, MAX_TITLE_CHARS, redact)
        || cleanLine(finding.human_action, MAX_TITLE_CHARS, redact)
        || 'Blocking review finding';
      const path = cleanPath(finding.path, redact);
      const needsHuman = finding.requires_human_decision === true
        || (typeof finding.human_action === 'string' && finding.human_action.trim().length > 0);
      pendingBlockers.push({
        title,
        severity: normalizeSeverity(finding.severity),
        needs_human: needsHuman,
        ...(path ? { path } : {}),
        commentId,
        findingRef,
      });
    }
    if (pendingBlockers.length === 0 && scanIssues) {
      for (const hit of scanFindings.slice(0, MAX_PENDING_BLOCKERS)) {
        const path = cleanPath(hit?.path, redact);
        const title = cleanLine(`${String(hit?.rule ?? 'review_scan')} ${String(hit?.path ?? '')}`.trim(), MAX_TITLE_CHARS, redact)
          || 'Deterministic pre-scan blocker';
        pendingBlockers.push({
          title,
          severity: 'high',
          needs_human: false,
          ...(path ? { path } : {}),
        });
      }
    }
    if (pendingBlockers.length === 0) {
      const humanQuestion = cleanLine(deliveryObj.human_decision?.question ?? data.human_decision?.question, MAX_TITLE_CHARS, redact);
      const summaryLine = cleanLine(deliveryObj.summary ?? data.summary, MAX_TITLE_CHARS, redact);
      if (humanQuestion) {
        pendingBlockers.push({ title: humanQuestion, severity: 'high', needs_human: true });
      } else if (summaryLine) {
        pendingBlockers.push({ title: summaryLine, severity: 'high', needs_human: false });
      }
    }
  }

  return {
    taskId: String(task.id),
    historyId,
    atMs,
    blocking,
    hasChangesRequested,
    hasBlockingCheckRun,
    checkRunSucceeded,
    pendingBlockers,
  };
}

/**
 * Queries strictly local PostgreSQL state (zero remote GitHub API calls) for a human PR's current `head_sha`
 * Bot review status: either an active unwaived blocking state (`blocking`), a cleanly passed / human-waived
 * state (`passed`), or neither (`{ blocking: null, passed: null }` when unreviewed or excluded).
 *
 * Returns `{ blocking: null, passed: null }` whenever:
 * - the PR is owned by this bot, or
 * - the `head_sha` has not yet been reviewed/passed/waived on this exact commit.
 */
export async function querySameHeadBotReviewStatus(
  store: Store,
  repositoryId: string,
  prNumber: number,
  headSha: string,
  options?: { isBotPr?: boolean },
): Promise<SameHeadBotReviewStatus> {
  const normalizedSha = normalizeSha(headSha);
  if (!repositoryId || !Number.isSafeInteger(prNumber) || prNumber < 1 || !normalizedSha) {
    return { blocking: null, passed: null };
  }
  if (options?.isBotPr === true) return { blocking: null, passed: null };
  if (options?.isBotPr === undefined && await ownedBotPr(store, repositoryId, prNumber)) {
    return { blocking: null, passed: null };
  }

  const redactor = registeredRedactor(store);
  const redact = (text: string) => publicText(text, redactor);
  const sql = store.pg.sql;

  const [waiverRows, findingRows, taskRows, checkRows] = await Promise.all([
    sql`
      SELECT id, review_id, dismissed_review_ids, created_at
      FROM pr_review_human_waivers
      WHERE repository_id = ${repositoryId}
        AND pr_number = ${prNumber}
        AND head_sha = ${normalizedSha}
      ORDER BY created_at DESC, id DESC
      LIMIT 5
    `.catch((error: any) => (error?.code === '42P01' ? [] : Promise.reject(error))),
    sql`
      SELECT id, task_id, head_sha, comment_id, finding_ref, severity, path, title, body_excerpt, created_at
      FROM pr_ai_review_findings
      WHERE repository_id = ${repositoryId}
        AND pr_number = ${prNumber}
        AND lower(head_sha) = ${normalizedSha}
        AND actionable = 1
        AND resolved_at IS NULL
        AND dismissed_at IS NULL
      ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END,
               created_at ASC, id ASC
      LIMIT 30
    `.catch((error: any) => (error?.code === '42P01' ? [] : Promise.reject(error))),
    sql`
      WITH pr_tasks AS MATERIALIZED (
        SELECT t.id, t.kind, t.status, t.head_sha, t.target_type, t.input, t.result, t.updated_at, t.created_at
        FROM tasks t
        WHERE t.repository_id = ${repositoryId}
          AND t.object_number = ${prNumber}
      )
      SELECT p.id, p.kind, p.status, p.head_sha, p.target_type, p.input, p.result, p.updated_at, p.created_at
      FROM pr_tasks p
      WHERE p.kind = 'review.pr'
         OR (
           p.kind = 'task.request'
           AND (p.target_type = 'pr' OR p.target_type IS NULL)
           AND EXISTS (
             SELECT 1 FROM task_write_grants g
             WHERE g.task_id = p.id
               AND jsonb_typeof(g.writes) = 'array'
               AND g.writes ? 'review'
           )
         )
      ORDER BY p.updated_at DESC, p.created_at DESC, p.id DESC
      LIMIT 5
    `,
    sql`
      SELECT check_key, name, status, conclusion, updated_at
      FROM commit_checks
      WHERE repository_id = ${repositoryId}
        AND head_sha = ${normalizedSha}
      ORDER BY updated_at DESC
    `.catch((error: any) => (error?.code === '42P01' ? [] : Promise.reject(error))),
  ]);

  let latestWaiverMs: number | null = null;
  const waivedReviewIds = new Set<number>();
  for (const row of waiverRows) {
    const ms = parseTimestampMs(row.created_at);
    if (Number.isFinite(ms) && (latestWaiverMs === null || ms > latestWaiverMs)) latestWaiverMs = ms;
    const rid = Number(row.review_id);
    if (Number.isSafeInteger(rid) && rid > 0) waivedReviewIds.add(rid);
    for (const extra of parseJsonArray<number>(row.dismissed_review_ids)) {
      const extraId = Number(extra);
      if (Number.isSafeInteger(extraId) && extraId > 0) waivedReviewIds.add(extraId);
    }
  }

  const candidateTasks: Row[] = [];
  for (const row of taskRows as Row[]) {
    if (row.target_type === 'issue') continue;
    if (row.kind === 'task.request' && !row.target_type) {
      try {
        if (taskInput(store, row.input)?.target?.type === 'issue') continue;
      } catch { /* ignore malformed input */ }
    }
    candidateTasks.push(row);
  }

  const taskById = new Map<string, Row>(candidateTasks.map(task => [String(task.id), task]));
  const taskIds = [...taskById.keys()];
  const [deliveryHistoryRows, reviewEffectRows] = taskIds.length > 0
    ? await Promise.all([
        sql`
          SELECT id, task_id, data, created_at
          FROM task_history
          WHERE task_id = ANY(${taskIds}::text[])
            AND type = 'delivery'
          ORDER BY id DESC
          LIMIT 10
        `,
        sql`
          SELECT id, task_id, request, response
          FROM github_effects
          WHERE task_id = ANY(${taskIds}::text[])
            AND kind = 'review'
            AND state = 'sent'
        `,
      ])
    : [[], []];

  const deliveries: ParsedDeliverySnapshot[] = [];
  const tasksWithDeliveryHistory = new Set<string>();
  for (const row of deliveryHistoryRows) {
    const task = taskById.get(String(row.task_id));
    if (!task) continue;
    const parsed = parseJsonObject(row.data);
    const snap = extractDeliverySnapshot(
      store,
      task,
      parsed,
      Number(row.id) || 0,
      parseTimestampMs(row.created_at),
      normalizedSha,
      redact,
    );
    if (snap) {
      tasksWithDeliveryHistory.add(String(task.id));
      deliveries.push(snap);
    }
  }

  // Fallback for minimal fixtures or tasks that stored `tasks.result` (or `previous_result` while a round runs)
  // without a matching `task_history(type='delivery')` row for this head.
  for (const task of candidateTasks) {
    const tid = String(task.id);
    const resultObj = parseJsonObject(task.result);
    if (resultObj) {
      const resultMs = parseTimestampMs(task.updated_at ?? task.created_at);
      const snap = extractDeliverySnapshot(store, task, resultObj, 0, resultMs, normalizedSha, redact);
      if (snap) {
        const hasHistoryForTask = tasksWithDeliveryHistory.has(tid);
        const newestHistoryMs = hasHistoryForTask
          ? Math.max(...deliveries.filter(d => d.taskId === tid).map(d => (Number.isFinite(d.atMs) ? d.atMs : -Infinity)))
          : -Infinity;
        if (!hasHistoryForTask || (Number.isFinite(resultMs) && resultMs > newestHistoryMs)) {
          deliveries.push(snap);
        }
      }
    } else if (!tasksWithDeliveryHistory.has(tid)) {
      try {
        const parsedInput = taskInput(store, task.input);
        const prev = parsedInput?.previous_result && typeof parsedInput.previous_result === 'object'
          ? parsedInput.previous_result as Record<string, any>
          : null;
        if (prev) {
          const prevMs = parseTimestampMs(prev.finished_at ?? task.updated_at ?? task.created_at);
          const snap = extractDeliverySnapshot(store, task, prev, 0, prevMs, normalizedSha, redact);
          if (snap) deliveries.push(snap);
        }
      } catch { /* ignore */ }
    }
  }

  deliveries.sort((a, b) => {
    const aTime = Number.isFinite(a.atMs) ? a.atMs : -Infinity;
    const bTime = Number.isFinite(b.atMs) ? b.atMs : -Infinity;
    if (aTime !== bTime) return bTime - aTime;
    return b.historyId - a.historyId;
  });
  const latestDelivery = deliveries[0] ?? null;

  const isAfterCutoff = (ms: number, cutoff: number | null): boolean => {
    if (cutoff === null) return true;
    return Number.isFinite(ms) && ms > cutoff;
  };

  // Review check runs recorded in `commit_checks` on this exact head (explicitly excluding `launchpad/approval-gate`).
  const reviewChecks = (checkRows as Row[]).filter(row => isReviewCheckName(row.name));
  const blockingChecks = reviewChecks.filter(
    row => String(row.status || '').toLowerCase() === 'completed' && isBlockingCheckConclusion(row.conclusion),
  );
  const passingCodeReviewCheck = reviewChecks.find(
    row => String(row.name || '').trim() === CODE_REVIEW_CHECK_NAME
      && String(row.status || '').toLowerCase() === 'completed'
      && String(row.conclusion || '').toLowerCase() === 'success',
  );
  const passingCheckMs = passingCodeReviewCheck ? parseTimestampMs(passingCodeReviewCheck.updated_at) : NaN;

  // Sent `REQUEST_CHANGES` review effects targeting this exact head.
  const requestChangesEffects: Array<{ taskId: string; reviewId: number | null; taskMs: number }> = [];
  for (const row of reviewEffectRows) {
    const req = parseJsonObject(row.request);
    if (!req) continue;
    const reqEvent = String(req.event ?? '').trim().toUpperCase();
    const reqSha = normalizeSha(req.commit_id);
    if (reqEvent !== 'REQUEST_CHANGES' || reqSha !== normalizedSha) continue;
    const resp = parseJsonObject(row.response);
    const rid = Number(resp?.id);
    const reviewId = Number.isSafeInteger(rid) && rid > 0 ? rid : null;
    if (reviewId !== null && waivedReviewIds.has(reviewId)) continue;
    const task = taskById.get(String(row.task_id));
    const taskMs = parseTimestampMs(task?.updated_at ?? task?.created_at);
    requestChangesEffects.push({ taskId: String(row.task_id), reviewId, taskMs });
  }

  // Cutoff timestamp after which a signal must have occurred to still be active:
  // - Any human dismissal waiver on this head clears everything at or before `latestWaiverMs`.
  // - A clean (non-blocking) latest delivery on this head clears everything at or before `latestDelivery.atMs`.
  let clearedThroughMs: number | null = latestWaiverMs;
  if (latestDelivery && !latestDelivery.blocking && Number.isFinite(latestDelivery.atMs)) {
    clearedThroughMs = clearedThroughMs === null ? latestDelivery.atMs : Math.max(clearedThroughMs, latestDelivery.atMs);
  }

  const latestDeliveryActiveBlocking = Boolean(
    latestDelivery
    && latestDelivery.blocking
    && isAfterCutoff(latestDelivery.atMs, latestWaiverMs),
  );

  const activeFindings = (findingRows as Row[]).filter(row => {
    const ms = parseTimestampMs(row.created_at);
    return isAfterCutoff(ms, clearedThroughMs);
  });

  const activeBlockingChecks = blockingChecks.filter(row => {
    const ms = parseTimestampMs(row.updated_at);
    return isAfterCutoff(ms, clearedThroughMs);
  });

  const latestDeliveryByTask = new Map<string, ParsedDeliverySnapshot>();
  for (const snap of deliveries) {
    if (!latestDeliveryByTask.has(snap.taskId)) latestDeliveryByTask.set(snap.taskId, snap);
  }

  const activeRequestChangesEffects = requestChangesEffects.filter(effect => {
    if (!isAfterCutoff(effect.taskMs, clearedThroughMs)) return false;
    if (latestDelivery && !latestDelivery.blocking) return false;
    const taskDelivery = latestDeliveryByTask.get(effect.taskId);
    if (taskDelivery && (!taskDelivery.blocking || !isAfterCutoff(taskDelivery.atMs, latestWaiverMs))) {
      return false;
    }
    if (Number.isFinite(passingCheckMs) && (!Number.isFinite(effect.taskMs) || passingCheckMs >= effect.taskMs)) {
      return false;
    }
    return true;
  });

  if (!latestDeliveryActiveBlocking && activeFindings.length === 0 && activeBlockingChecks.length === 0 && activeRequestChangesEffects.length === 0) {
    const latestDeliveryPassed = Boolean(
      latestDelivery
      && !latestDelivery.blocking
      && (latestWaiverMs === null || !Number.isFinite(latestDelivery.atMs) || latestDelivery.atMs >= latestWaiverMs),
    );
    if (latestDeliveryPassed) {
      return {
        blocking: null,
        passed: {
          passed: true,
          head_sha: normalizedSha,
          via: 'review',
          has_passing_check_run: Boolean(latestDelivery?.checkRunSucceeded || passingCodeReviewCheck),
        },
      };
    }
    if (latestWaiverMs !== null) {
      return {
        blocking: null,
        passed: {
          passed: true,
          head_sha: normalizedSha,
          via: 'waiver',
          has_passing_check_run: Boolean(passingCodeReviewCheck),
        },
      };
    }
    if (passingCodeReviewCheck) {
      return {
        blocking: null,
        passed: {
          passed: true,
          head_sha: normalizedSha,
          via: 'check_run',
          has_passing_check_run: true,
        },
      };
    }
    return { blocking: null, passed: null };
  }

  // Build concise, deduplicated `pending_blockers` list while preserving `needs_human` metadata from delivery findings.
  const allBlockers: BotReviewPendingBlocker[] = [];
  const seenCommentIds = new Set<number>();
  const seenRefs = new Set<string>();
  const seenKeys = new Set<string>();

  const deliveryNeedsHumanByComment = new Map<number, boolean>();
  const deliveryNeedsHumanByRef = new Map<string, boolean>();
  const deliveryNeedsHumanByKey = new Map<string, boolean>();
  if (latestDeliveryActiveBlocking && latestDelivery) {
    for (const item of latestDelivery.pendingBlockers) {
      if (item.commentId != null) deliveryNeedsHumanByComment.set(item.commentId, item.needs_human);
      if (item.findingRef) deliveryNeedsHumanByRef.set(item.findingRef, item.needs_human);
      deliveryNeedsHumanByKey.set(dedupeKeyForBlocker(item), item.needs_human);
    }
  }

  const pushBlocker = (
    item: BotReviewPendingBlocker,
    meta?: { commentId?: number | null; findingRef?: string | null },
  ) => {
    const key = dedupeKeyForBlocker(item);
    if (meta?.commentId != null && seenCommentIds.has(meta.commentId)) return;
    if (meta?.findingRef && seenRefs.has(meta.findingRef)) return;
    if (seenKeys.has(key)) return;
    if (meta?.commentId != null) seenCommentIds.add(meta.commentId);
    if (meta?.findingRef) seenRefs.add(meta.findingRef);
    seenKeys.add(key);
    allBlockers.push(item);
  };

  if (latestDeliveryActiveBlocking && latestDelivery) {
    for (const item of latestDelivery.pendingBlockers) {
      pushBlocker(
        {
          title: item.title,
          severity: item.severity,
          needs_human: item.needs_human,
          ...(item.path ? { path: item.path } : {}),
        },
        { commentId: item.commentId, findingRef: item.findingRef },
      );
    }
  }

  for (const row of activeFindings) {
    const cid = Number(row.comment_id);
    const commentId = Number.isSafeInteger(cid) && cid > 0 ? cid : null;
    const findingRef = typeof row.finding_ref === 'string' && row.finding_ref.trim() ? row.finding_ref.trim() : null;
    const title = cleanLine(row.title, MAX_TITLE_CHARS, redact)
      || cleanLine(row.body_excerpt, MAX_TITLE_CHARS, redact)
      || 'Blocking review finding';
    const path = cleanPath(row.path, redact);
    const key = dedupeKeyForBlocker({ title, path });
    const needsHuman = (commentId != null ? deliveryNeedsHumanByComment.get(commentId) : undefined)
      ?? (findingRef ? deliveryNeedsHumanByRef.get(findingRef) : undefined)
      ?? deliveryNeedsHumanByKey.get(key)
      ?? false;
    pushBlocker(
      {
        title,
        severity: normalizeSeverity(row.severity),
        needs_human: needsHuman,
        ...(path ? { path } : {}),
      },
      { commentId, findingRef },
    );
  }

  const hasChangesRequested = Boolean(
    (latestDeliveryActiveBlocking && latestDelivery?.hasChangesRequested)
    || activeRequestChangesEffects.length > 0,
  );
  const checkClearedAfterDelivery = Boolean(
    latestDeliveryActiveBlocking
    && latestDelivery
    && Number.isFinite(passingCheckMs)
    && Number.isFinite(latestDelivery.atMs)
    && passingCheckMs > latestDelivery.atMs,
  );
  const hasBlockingCheckRun = Boolean(
    activeBlockingChecks.length > 0
    || (latestDeliveryActiveBlocking && latestDelivery?.hasBlockingCheckRun && !checkClearedAfterDelivery),
  );

  return {
    blocking: {
      blocking: true,
      head_sha: normalizedSha,
      has_changes_requested: hasChangesRequested,
      has_blocking_check_run: hasBlockingCheckRun,
      pending_blockers: allBlockers.slice(0, MAX_PENDING_BLOCKERS),
      ...(allBlockers.length > MAX_PENDING_BLOCKERS ? { pending_blockers_total: allBlockers.length } : {}),
    },
    passed: null,
  };
}

/**
 * Backward-compatible helper returning only the active same-head blocking state (`null` when not blocking).
 */
export async function querySameHeadBotReviewBlocking(
  store: Store,
  repositoryId: string,
  prNumber: number,
  headSha: string,
  options?: { isBotPr?: boolean },
): Promise<BotReviewBlockingState | null> {
  return (await querySameHeadBotReviewStatus(store, repositoryId, prNumber, headSha, options)).blocking;
}

/**
 * Refreshes `facts.bot_review_blocking` and `facts.bot_review_passed` right when `dispatchContext` runs so
 * serialized PR events always see up-to-date same-head review status (dropping stale blocking/passed fields
 * if a prior review round, native human dismissal, or new commit changed the head's status).
 */
export async function refreshPrBlockingFacts(
  store: Store,
  event: Row,
  facts: Record<string, any>,
): Promise<Record<string, any>> {
  if (event.object_type !== 'pr' || !PR_BLOCKING_REFRESH_EVENT_TYPES.has(String(event.type || ''))) {
    return facts;
  }
  if (facts?.bot_pull_request === true) return facts;
  const prNumber = Number(event.object_number ?? facts?.object?.number ?? 0);
  const headSha = normalizeSha(
    facts?.object?.head ?? facts?.bot_review_blocking?.head_sha ?? facts?.bot_review_passed?.head_sha,
  );
  if (!Number.isSafeInteger(prNumber) || prNumber < 1 || !headSha) return facts;

  const status = await querySameHeadBotReviewStatus(
    store,
    String(event.repository_id),
    prNumber,
    headSha,
    facts?.bot_pull_request === false ? { isBotPr: false } : undefined,
  );
  const { bot_review_blocking: _staleBlocking, bot_review_passed: _stalePassed, ...rest } = facts;
  if (status.blocking) {
    return { ...rest, bot_review_blocking: status.blocking };
  }
  if (status.passed) {
    return { ...rest, bot_review_passed: status.passed };
  }
  if ('bot_review_blocking' in facts || 'bot_review_passed' in facts) {
    return rest;
  }
  return facts;
}

/** True when a dispatch event represents an empty-body `pull_request_review: submitted` with state `approved`. */
export function isEmptyApprovedPullRequestReview(event: { type?: unknown }, facts: Record<string, any> | null | undefined): boolean {
  if (String(event.type || '') !== 'pull_request.updated' || !facts || typeof facts !== 'object') return false;
  if (facts.trigger?.reason !== 'review_submitted') return false;
  const state = String(facts.review?.state ?? facts.trigger?.state ?? '').trim().toLowerCase();
  if (state !== 'approved') return false;
  const body = String(facts.review?.body ?? facts.trigger?.body ?? '').trim();
  return body.length === 0;
}
