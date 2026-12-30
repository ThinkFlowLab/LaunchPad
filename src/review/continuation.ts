import { type Store, type Row } from '../storage/database.js';
import { insertTaskLog, storedInput, taskInput } from '../storage/payloads.js';
import { dispatchUpdateDataPg, readReviewUpdates } from '../storage/dispatch-payloads.js';
import { captureTaskConfiguration } from '../tasks/configuration.js';
import { traceEvent } from '../tasks/trace.js';
import { publicationDecision } from '../tasks/publication.js';
import { enqueueDispatchHandoff } from '../dispatch/handoffs.js';
import { resumeDispatchHandoffs } from '../dispatch/store.js';
import { deleteDevelopmentCandidate } from '../storage/task-payload-blobs.js';
import { expr, updateTask } from '../tasks/repo/tasks.js';
import { oldRow } from '../tasks/repo/shape.js';
import { filterKnownHeadUpdates, isHeadSyncReason, reviewUpdateCursor, reviewUpdateLog, roundUpdatesAfter } from './sessions.js';
import { reviewPacingDetail, scheduleReviewContinuation } from './pacing.js';

/**
 * #770: a review that has published keeps the Issue or pull request. An update the Manager continues it with (or one that
 * joined while it was publishing) starts the next round of the same task: a new run with its Pi session (#1040), notes and
 * published summary comment, on the object's current state. Rounds are numbered in the task input (`round`, 1 when absent).
 */

const clip = (value: unknown, limit: number) => { const text = String(value ?? ''); return text.length > limit ? text.slice(0, limit) + '…' : text; };
// The update as its trigger: the event fields, without the GitHub objects and the time it joined (`at`) the row also carries.
const triggerOf = (data: any) => { const { object: _object, comment: _comment, review: _review, at: _at, ...trigger } = data || {}; return trigger; };

const updateDedupKey = (data: any): string => {
  const trigger = triggerOf(data);
  if (trigger?.source?.type && trigger?.source?.id != null) {
    return `source:${trigger.source.type}:${trigger.source.id}:${trigger.edited ? `edited:${String(trigger.previous?.body ?? '')}` : 'created'}`;
  }
  if (isHeadSyncReason(trigger?.reason) && trigger?.after) {
    return `head:${trigger.reason}:${trigger.after}`;
  }
  return `raw:${JSON.stringify(trigger)}`;
};

/**
 * The updates that give a review a next round: those after what it covers (its update cursor once it has published, which
 * is what its result covered), except a push to a head the review already read.
 */
export async function continuationUpdates(store: Store, task: Row, through?: number): Promise<{ id: number; data: any }[]> {
  return roundUpdatesAfter(store, task, through ?? await reviewUpdateCursor(store, String(task.id)));
}

/** What the next round is told about the previous one when its session does not hold it. */
export function previousResult(task: Row, round: number) {
  let result: any = null; try { result = JSON.parse(task.result || 'null'); } catch { result = null; }
  const outputs = Array.isArray(result?.outputs) ? result.outputs : [];
  const inlineCommentByFinding = new Map<string, number>();
  for (const output of outputs) {
    for (const comment of Array.isArray(output?.inline_comments) ? output.inline_comments : []) {
      const cid = Number(comment?.id);
      if (comment?.finding_id && Number.isSafeInteger(cid) && cid > 0) {
        inlineCommentByFinding.set(String(comment.finding_id), cid);
      }
    }
  }
  const verdict = typeof (result?.verdict ?? result?.review_delivery?.verdict) === 'string' && String(result?.verdict ?? result?.review_delivery?.verdict).trim()
    ? String(result?.verdict ?? result?.review_delivery?.verdict).trim()
    : null;
  return { round, reviewed_sha: result?.reviewed_sha ?? task.head_sha ?? null, finished_at: task.updated_at ?? null,
    ...(verdict ? { verdict } : {}),
    ...(typeof result?.blocking === 'boolean' ? { blocking: result.blocking } : {}),
    summary: clip(result?.summary, 4000),
    findings: (Array.isArray(result?.findings) ? result.findings : []).slice(0, 40).map((f: any) => {
      const explicitCid = Number(f?.comment_id);
      const commentId = Number.isSafeInteger(explicitCid) && explicitCid > 0
        ? explicitCid
        : (f?.id != null ? inlineCommentByFinding.get(String(f.id)) ?? null : null);
      return {
        ...(f?.id ? { id: String(f.id) } : {}),
        ...(typeof f?.title === 'string' && f.title.trim() ? { title: clip(f.title.trim(), 160) } : {}),
        ...(typeof f?.severity === 'string' && f.severity.trim() ? { severity: f.severity.trim() } : {}),
        ...(typeof f?.rule_id === 'string' && f.rule_id.trim() ? { rule_id: f.rule_id.trim() } : {}),
        body: clip(f?.body, 600),
        format: f?.format ?? null,
        ...(f?.path ? { path: f.path, line: f.line ?? null } : {}),
        ...(f?.actionable !== undefined ? { actionable: f.actionable } : {}),
        ...(commentId != null ? { comment_id: commentId } : {}),
      };
    }),
    published: outputs.map((o: any) => o?.html_url).filter(Boolean).slice(0, 10) };
}

/**
 * What a later round's agent reads about the round it continues: the published result is in its reopened session
 * (resumed), or summarized in previous_result when the session does not hold it (its files are gone, or a role that never
 * took part in it reads the round); on a pull request, how to see what changed since the head it reviewed.
 */
export function continuationContext(input: any, head: string, pr: boolean, resumed: boolean) {
  const previous = input.previous_result || {}, before = /^[a-f0-9]{40}$/.test(String(previous.reviewed_sha || '')) ? String(previous.reviewed_sha) : null;
  const moved = pr && before && before !== head;
  return { round: Number(input.round), previous_round: { reviewed_sha: before, published: previous.published || [] }, ...(resumed ? {} : { previous_result: previous }),
    ...(moved ? { changed_since: { from: before, to: head, log: `git log --oneline ${before}..${head}`, diff: `git diff ${before} ${head}` } } : {}),
    instruction: `This task already published its review${resumed ? ' (earlier in this conversation)' : ', summarized in previous_result'}`
      + ` and continues as round ${Number(input.round)} with the updates that came since (trigger and merged_updates). Continue from the new situation: answer the updates, check what you published`
      + `${moved ? ' against the new head (changed_since shows what changed)' : ' against the current state'}, drop what no longer applies, and finish with the complete revised result.`
      + (pr
        ? ' Prioritize verifying and closing each blocker raised in the prior round first, and do not re-litigate or nitpick untouched older code or evidence across rounds; raise new blocking findings only for defects or regressions introduced by new commits or newly exposed by freshly submitted evidence (if a genuinely missed high-severity must-fix defect on unchanged code is found, briefly acknowledge/apologize for the oversight and surface every remaining missed blocker at once instead of drip-feeding).'
          + ' Treat a later same-head APPROVED review (even empty) from the same verified maintainer or matching Code Owner (per trusted_participants.json) as superseding their own earlier COMMENTED remarks on that head (including assistant-signed *-bot comments)—never use their earlier comment to override their later approval absent an objective high-severity defect.'
          + ' Never copy issues already raised by other reviewers (maintainers, Code Owners, or colleague *-bot assistants) into new format: "inline" comments—reserve inline comments strictly for code defects LaunchPad discovered independently; do not duplicate blockers when a peer already submitted REQUEST_CHANGES or only raised medium/low suggestions (mention neutrally in summary), and only for an unblocked peer COMMENTED review with a verified unfixed/unwaived high-severity hard defect hold launchpad/code-review via verdict: "veto" (or at most one consolidated format: "discussion" actionable: true item) while crediting the source reviewer and linking their review in summary.'
          + (moved
            ? ' If the new commits in changed_since only merge or rebase the base branch (e.g., merge/rebase main) or resolve merge conflicts, focus on the conflict-resolution files, interactions with replayed changes, affected call sites, and any open prior blockers—do not re-scan unaffected older files or re-run full test suites for unchanged modules.'
            : ' When this head already passed cleanly with unchanged code (especially after maintainer approval or once downstream gates start), never flip it back to blocking over other reviewers\' ordinary comments, missing edge-case unit tests (medium), or deferrable optimizations—flip only for a genuinely missed, unwaived high-severity hard defect (security, data loss/corruption, deterministic crash, or core breakage), keeping lesser follow-ups non-blocking (actionable: false).')
          + ' Rely on official CI for standard gates: whenever repository-wide test, lint, typecheck, build, or E2E suites (e.g., full npm test, npm run check, pytest, go test ./...) are already covered by official CI on this head—whether CI is still running or has already passed—do NOT run those full suites locally; let CI run them and only run relevant targeted test files or narrow reproduction checks when needed (verifying this round\'s specific changes, reproducing suspected defects, checking missing negative/counterexample cases, or running tests CI does not cover or failed). Batch independent read-only tool calls (file reads, searches, git inspection, and GitHub read queries) in parallel in a single turn instead of serial one-by-one round trips.'
        : '')
      + ' Publishing it edits your earlier summary comment; when an earlier open bot inline comment (see bot_inline_comments / review_comments.json) still applies, pass its numeric comment_id to keep that thread untouched instead of reposting a duplicate comment, and list closed ones in resolved_comments.' };
}

/** What round N+1 of a continuous bot PR development task is told about its previous delivery when its session is rebuilt. */
export function previousDelivery(task: Row, round: number, prNumber?: number | null) {
  let result: any = null;
  try { result = JSON.parse(task.result || 'null'); } catch { result = null; }
  return {
    round,
    status: String(task.status || ''),
    pr_number: Number.isSafeInteger(Number(result?.pr_number)) && Number(result.pr_number) > 0
      ? Number(result.pr_number)
      : (prNumber ?? null),
    pr_url: typeof result?.pr_url === 'string' ? result.pr_url : null,
    branch: typeof result?.branch === 'string' ? result.branch : null,
    sha: typeof result?.sha === 'string' ? result.sha : (task.head_sha ?? null),
    finished_at: task.updated_at ?? null,
    summary: clip(result?.summary, 4000),
  };
}

/**
 * Continuation guidance for round 2+ of a continuous bot PR development task: preserves the same PR and worktree while
 * aligning to the live remote head and incorporating new review comments, check failures, conflicts, or patrol triggers.
 */
export function developmentContinuationContext(input: any, head: string, resumed: boolean) {
  const previous = input.previous_delivery || {};
  const before = /^[a-f0-9]{40}$/.test(String(previous.sha || '')) ? String(previous.sha) : null;
  const moved = Boolean(before && before !== head);
  const prevRound = Number(previous.round) || Math.max(1, Number(input.round || 2) - 1);
  const prNum = previous.pr_number ?? input.pr_number ?? input.bot_pr?.number ?? null;
  return {
    round: Number(input.round || 2),
    mode: 'pull_request_development',
    previous_round: {
      round: prevRound,
      status: previous.status ?? null,
      pr_number: prNum,
      pr_url: previous.pr_url ?? input.bot_pr?.html_url ?? null,
      branch: previous.branch ?? input.bot_pr?.head?.ref ?? null,
      sha: before,
    },
    ...(resumed ? {} : { previous_delivery: previous }),
    ...(moved ? { changed_since: { from: before, to: head, log: `git log --oneline ${before}..${head}`, diff: `git diff ${before} ${head}` } } : {}),
    instruction:
      `This continuous pull request development task already completed round ${prevRound}${prNum ? ` on PR #${prNum}` : ''}`
      + `${resumed ? ' (earlier in this conversation)' : ', summarized in previous_delivery'}`
      + ` and continues as round ${Number(input.round || 2)} with the new events (trigger, merged_updates, wake_events, revision_requests, or conflict_resolution).`
      + `${moved ? ' The remote PR head moved since the previous round (see changed_since); inspect those commits so human changes are preserved.' : ''}`
      + ' Reuse the aligned task workspace and live PR facts in ../context/, address the new feedback/failures/conflicts without regressing earlier work, and deliver by committing cleanly, calling push_bot_branch, updating the bot PR body via github_write PATCH /pulls/{n} whenever progress brings meaningful changes (preserving any existing Closes #<N> / Fixes #<N> / Refs #<N> Issue-linking line, and using comments for stage updates and replies), and finishing with submit_report — or submit_report directly when no code edit is needed (such as a pure comment/reply or actions rerun). Never cite unpushed local commit SHAs.',
  };
}

/**
 * Wakes a dormant continuous bot PR development task (`pr_opened` or `completed`) into its next round (`round = done + 1`).
 * Preserves `workspace_id`, `generation`, `role_instances` session/harness state, `task_history`, and `model_requests`,
 * refreshes `task_execution_configs`, clears per-round candidate/acceptance slots, and enforces unified Task Manager
 * orchestration (`executor_role = NULL`).
 */
export async function continueDevelopmentTask(
  store: Store,
  taskId: string,
  event?: Row,
  merge?: any,
  reason?: string,
  requirePendingUpdates = false,
): Promise<boolean> {
  // The task's rows and the round's rows (development candidates, the worktree binding) change in PostgreSQL; the
  // development-round handoff resumes the worktree after that commit.
  return store.pg.transaction(async sql => {
    const [locked] = await sql`SELECT t.* FROM tasks t
       WHERE t.id=${taskId} AND t.kind='task.request' AND t.status IN ('pr_opened','completed')
         AND NOT EXISTS (SELECT 1 FROM task_claims c WHERE c.task_id=t.id)
         AND EXISTS (SELECT 1 FROM task_write_grants g WHERE g.task_id=t.id AND g.writes @> '["pull_request"]')
       FOR UPDATE OF t`;
    if (!locked) return false;
    const task = oldRow(locked);

    const input = (() => { try { return taskInput(store, task.input); } catch { return {}; } })();
    const done = Number(input.round || 1);
    const round = done + 1;
    const now = new Date().toISOString();
    const configuration = (await sql`SELECT revision FROM task_execution_configs WHERE task_id=${taskId}`)[0]?.revision ?? input.configuration_revision ?? 1;
    const roundStartedHistoryId = Number((await sql`SELECT coalesce(max(id),0) AS m FROM task_history WHERE task_id=${taskId}`)[0]?.m ?? 0);
    const roundMinAttempt = Number(task.attempt || 1) + 1;

    const [ownedPr] = await sql`SELECT number,branch,sha FROM bot_pull_requests WHERE repository_id=${String(task.repository_id)} AND source_task_id=${taskId}
      ORDER BY number DESC LIMIT 1`;
    const prNumber =
      event?.object_type === 'pr' && Number(event.object_number) > 0
        ? Number(event.object_number)
        : ownedPr
          ? Number(ownedPr.number)
          : Number(input.pr_number || input.bot_pr?.number || (input.target?.type === 'pr' ? input.target.number : 0)) || null;

    const cursor = Number(task.review_update_cursor || 0);
    const rawUpdateRows = await readReviewUpdates(store, taskId, cursor);
    if (requirePendingUpdates && !rawUpdateRows.length) return false;
    const updates = await Promise.all(rawUpdateRows.map(async row => ({
      id: row.id, data: await dispatchUpdateDataPg(store, row.data, () => ({})),
    })));
    const maxCursor = updates.length ? Math.max(...updates.map(u => u.id)) : cursor;

    const latestData = updates.at(-1)?.data ?? merge?.data ?? null;
    const effectiveReason = reason
      ?? (typeof latestData?.continuation_reason === 'string' && latestData.continuation_reason.trim() ? latestData.continuation_reason.trim() : undefined);
    const trigger = merge?.trigger
      ?? (latestData ? triggerOf(latestData) : undefined)
      ?? (event ? { event: String(event.type || 'dispatch'), reason: String(event.type || 'continued'), summary: String(event.summary || '') } : undefined);
    const comment = latestData?.comment ?? merge?.data?.comment ?? undefined;
    const mergedUpdates = updates.length
      ? updates.map(u => triggerOf(u.data))
      : trigger
        ? [trigger]
        : [];
    const wakeEvents = [
      ...updates.map(u => u.data).filter(d => d && typeof d === 'object' && d.wake_type),
      ...(merge?.data?.wake_type && !updates.some(u => u.data?.wake_type === merge.data.wake_type && u.data?.pr_number === merge.data.pr_number) ? [merge.data] : []),
    ];

    const collectedRequests: any[] = [];
    const seenReq = new Set<string>();
    const addReq = (r: any) => {
      if (!r || typeof r !== 'object' || !r.type || r.id == null) return;
      const k = `${r.type}:${r.id}`;
      if (seenReq.has(k)) return;
      seenReq.add(k);
      collectedRequests.push(r);
    };
    for (const u of updates) {
      addReq(u.data?.revision_request);
      if (Array.isArray(u.data?.revision_requests)) for (const r of u.data.revision_requests) addReq(r);
    }
    addReq(merge?.data?.revision_request);
    if (Array.isArray(merge?.data?.revision_requests)) for (const r of merge.data.revision_requests) addReq(r);

    let conflictBaseSha: string | null = null;
    let conflictBaseRef: string | null = null;
    const checkConflict = (d: any) => {
      if (!d || typeof d !== 'object') return;
      const isConflict = d.wake_type === 'pull_request.conflicted' || (d.wake_type === 'pull_request.patrol' && d.is_conflicted === true);
      if (isConflict && typeof d.base_sha === 'string' && /^[a-f0-9]{40}$/i.test(d.base_sha)) {
        conflictBaseSha = d.base_sha.toLowerCase();
        if (typeof d.base_ref === 'string' && d.base_ref.trim()) conflictBaseRef = d.base_ref.trim();
      }
    };
    for (const u of updates) checkConflict(u.data);
    checkConflict(merge?.data);

    const reviewFromMerge = latestData?.review_findings
      ? { ...(latestData.review || {}), findings: latestData.review_findings }
      : merge?.data?.review_findings
        ? { ...(merge.data.review || {}), findings: merge.data.review_findings }
        : undefined;

    const latestHead = [
      merge?.head,
      latestData?.head_sha,
      latestData?.after,
    ].find(v => typeof v === 'string' && /^[a-f0-9]{40}$/i.test(v)) ?? null;

    const {
      comment: _comment,
      trigger: _trigger,
      merged_updates: _merged,
      wake_event: _wakeEvent,
      wake_events: _wakeEvents,
      conflict_base_sha: _conflictBaseSha,
      conflict_base_ref: _conflictBaseRef,
      move_to_sha: _moveToSha,
      delivery: _delivery,
      executor_role: _executorRole,
      revision_requests: _revisionRequests,
      revision: _revision,
      previous_result: _previousResult,
      previous_delivery: _previousDelivery,
      wait_for_review: _waitForReview,
      recovery: _recovery,
      integration: _integration,
      continuation_reason: _continuationReason,
      ...kept
    } = input;

    const revisionSource = collectedRequests.length
      ? 'request'
      : reviewFromMerge
        ? 'review'
        : wakeEvents.length
          ? String(wakeEvents.at(-1)?.wake_type || 'wake').replace(/^pull_request\./, '')
          : 'continued';
    const next = {
      ...kept,
      generic: true,
      delivery: null,
      round,
      round_started_history_id: roundStartedHistoryId,
      round_min_attempt: roundMinAttempt,
      ...(prNumber ? { pr_number: prNumber } : {}),
      previous_delivery: previousDelivery(task, done, prNumber),
      ...(trigger ? { trigger } : {}),
      ...(comment ? { comment } : {}),
      ...(mergedUpdates.length ? { merged_updates: mergedUpdates } : {}),
      ...(wakeEvents.length ? { wake_events: wakeEvents, wake_event: wakeEvents.at(-1) } : {}),
      ...(collectedRequests.length ? { revision: { source: 'request', requests: collectedRequests }, revision_requests: collectedRequests } : { revision: { source: revisionSource } }),
      ...(reviewFromMerge ? { review: reviewFromMerge } : {}),
      ...(conflictBaseSha ? { conflict_base_sha: conflictBaseSha, ...(conflictBaseRef ? { conflict_base_ref: conflictBaseRef } : {}) } : {}),
      ...(effectiveReason ? { continuation_reason: effectiveReason } : {}),
      configuration_revision: Number(configuration) + 1,
      round_update_cursor: maxCursor,
    };

    // Preserve workspace_id and generation so runRequest can advance the existing worktree in place (#1331).
    const changed = await updateTask(store, taskId, {
      status: 'queued', phase: 'prepare', input: await storedInput(store, next, String(task.repository_id)),
      head_sha: expr(sql => sql`coalesce(${latestHead}::text,head_sha)`),
      result: null, model_started: 0, publication_started: 0,
      review_update_cursor: expr(sql => sql`greatest(review_update_cursor,${maxCursor}::bigint)`),
      error_code: null, retry_count: 0, wait_count: 0, retry_error_code: null, retry_cycle_started_at: null,
      claim_token: null, next_run_at: 0, attempt: expr(sql => sql`attempt+1`), updated_at: now,
    }, sql => sql`status IN ('pr_opened','completed')`);
    if (!changed) return false;

    // Reset per-round candidate/acceptance slots while keeping task_history, model_requests, and role_instances sessions.
    await sql`UPDATE task_records SET candidate=NULL,acceptance=NULL,pending=NULL,rounds=0 WHERE task_id=${taskId}`;
    await sql`UPDATE task_origins SET executor_role=NULL WHERE task_id=${taskId}
      AND NOT (source_kind='role' AND coalesce(CASE WHEN pg_input_is_valid(permissions,'jsonb') THEN permissions::jsonb->>'delegation' END,'')<>'allow')`;
    await sql`DELETE FROM task_execution_configs WHERE task_id=${taskId}`;
    await captureTaskConfiguration(store, taskId);

    await deleteDevelopmentCandidate(store, taskId);
    if (task.workspace_id) {
      const attempt = Number(task.attempt) + 1, key = `round:${taskId}:${attempt}:development`;
      await enqueueDispatchHandoff(store, key, { kind: 'development_round', taskId, attempt,
        repositoryId: String(task.repository_id), workspaceId: String(task.workspace_id) });
      await store.pg.afterCommit(() => resumeDispatchHandoffs(store, key));
    }

    const reasons = [...new Set([
      ...(event?.type ? [String(event.type)] : []),
      ...updates.map(u => String(u.data?.wake_type || u.data?.reason || 'update')),
    ])];
    const logged = (value: unknown) => insertTaskLog(store, task, JSON.stringify(value), now);
    await logged({
      type: 'continued',
      round,
      mode: 'development',
      pr_number: prNumber,
      updates: updates.length,
      reasons,
      detail: `bot PR${prNumber ? ` #${prNumber}` : ''} 第 ${done} 轮已结束，现作为同一任务的第 ${round} 轮继续（保留工作区与角色会话，统一由 Task Manager 编排）。`,
    });
    for (const update of updates) await logged(reviewUpdateLog(update.data));
    await traceEvent(
      store,
      taskId,
      'task_continued',
      {
        round,
        mode: 'development',
        pr_number: prNumber,
        event_id: event?.id ?? null,
        event_type: event?.type ?? null,
        updates: updates.map(u => u.id),
        reasons,
        preserved_workspace_id: task.workspace_id ?? null,
      },
      null,
      'framework',
    );
    return true;
  });
}

/**
 * Wakes a dormant continuous bot PR development task (`pr_opened` or `completed`) whose continuation update joined
 * while the previous round's finishing run still held `task_claims` (mirroring `continueFinishedReview`).
 */
export async function resumeDormantDevelopmentTask(store: Store, taskId: string): Promise<boolean> {
  const [candidate] = await store.pg.sql`SELECT t.id FROM tasks t
    WHERE t.id=${taskId} AND t.kind='task.request' AND t.status IN ('pr_opened','completed')
      AND NOT EXISTS (SELECT 1 FROM task_claims c WHERE c.task_id=t.id)
      AND EXISTS (SELECT 1 FROM task_write_grants g WHERE g.task_id=t.id AND g.writes @> '["pull_request"]')
      AND EXISTS (SELECT 1 FROM review_updates u WHERE u.task_id=t.id AND u.id>t.review_update_cursor)
      AND NOT EXISTS (
        SELECT 1 FROM bot_pull_requests p
        LEFT JOIN bot_pr_states s ON s.repository_id=p.repository_id AND s.number=p.number
        LEFT JOIN review_objects o ON o.repository_id=p.repository_id AND o.kind='review.pr' AND o.object_number=p.number
        WHERE p.repository_id=t.repository_id
          AND (p.source_task_id=t.id OR (t.target_type='pr' AND p.number=t.object_number))
          AND ((s.state IS NOT NULL AND lower(s.state)<>'open') OR o.closed_at IS NOT NULL)
      )`;
  if (!candidate) return false;
  const [latestEvent] = await store.pg.sql<Row[]>`SELECT e.* FROM task_events te
    JOIN dispatch_events e ON e.id=te.event_id
    WHERE te.task_id=${taskId} AND te.relation='continued'
    ORDER BY e.seq DESC LIMIT 1`;
  const reason = latestEvent?.reason ? String(latestEvent.reason) : undefined;
  return continueDevelopmentTask(store, taskId, latestEvent, undefined, reason, true);
}

/** Startup recovery for dormant bot PR development tasks with pending continuation updates (mirrors `resumeFinishedReviews`). */
export async function resumeDormantDevelopments(store: Store, pageSize = 500) {
  let after = '';
  while (true) {
    const rows = await store.pg.sql`SELECT t.id FROM tasks t WHERE t.id>${after} AND t.status IN ('pr_opened','completed') AND t.kind='task.request'
      AND NOT EXISTS (SELECT 1 FROM task_claims c WHERE c.task_id=t.id)
      AND EXISTS (SELECT 1 FROM review_updates u WHERE u.task_id=t.id AND u.id>t.review_update_cursor)
      AND EXISTS (SELECT 1 FROM task_write_grants g WHERE g.task_id=t.id AND g.writes @> '["pull_request"]')
      ORDER BY t.id LIMIT ${pageSize}`;
    for (const row of rows) await resumeDormantDevelopmentTask(store, String(row.id));
    if (rows.length < pageSize) return;
    after = String(rows.at(-1)!.id);
  }
}

/**
 * Starts the next round of a finished review (or, when explicitly resumed by an open non-draft continuation event,
 * a review cancelled by `object_closed_or_draft`) that has updates to take; false when it has none, is not eligible, or
 * is still held by the run that just finished it (that run's engine calls this again once it has let go). The round runs on
 * the project's current configuration, as a new task would, and is fenced like a retry: a new attempt, a new claim.
 */
export async function continueFinishedReview(
  store: Store,
  taskId: string,
  options: { includeDraftCancelled?: boolean; fallbackUpdate?: any } = {},
): Promise<boolean> {
  return store.pg.transaction(async sql => {
    const includeDraftCancelled = options.includeDraftCancelled === true;
    const [held] = await sql`SELECT t.* FROM tasks t WHERE t.id=${taskId} AND t.kind='task.request'
      AND EXISTS (SELECT 1 FROM task_write_grants g WHERE g.task_id=t.id AND g.writes @> '["review"]')
      AND (t.status='succeeded' ${includeDraftCancelled ? sql`OR (t.status='cancelled' AND t.error_code='object_closed_or_draft')` : sql``})
      AND NOT EXISTS (SELECT 1 FROM task_claims c WHERE c.task_id=t.id) FOR UPDATE OF t`;
    if (!held) return false;
    const task = oldRow(held), isDraftCancelled = task.status === 'cancelled', cursor = Number(task.review_update_cursor || 0);
    const input = taskInput(store, task.input);
    const priorPublished = isDraftCancelled && input.previous_result && typeof input.previous_result === 'object'
      ? input.previous_result
      : null;
    const priorReviewedSha = typeof priorPublished?.reviewed_sha === 'string' && /^[a-f0-9]{40}$/.test(priorPublished.reviewed_sha)
      ? priorPublished.reviewed_sha
      : null;

    const rawRoundCursor = input.round_update_cursor;
    const roundCursor = isDraftCancelled
      ? (rawRoundCursor === undefined || rawRoundCursor === null
          ? 0
          : (Number.isSafeInteger(Number(rawRoundCursor)) && Number(rawRoundCursor) >= 0 ? Number(rawRoundCursor) : cursor))
      : cursor;
    const readAfter = isDraftCancelled ? Math.min(cursor, roundCursor) : cursor;
    const rows = await readReviewUpdates(store, taskId, readAfter);
    const through = rows.length ? Math.max(cursor, rows.at(-1)!.id) : cursor;
    const newObserved = rows.length
      ? await Promise.all(rows.map(async row => ({ id: row.id, data: await dispatchUpdateDataPg(store, row.data) })))
      : [];
    if (isDraftCancelled && options.fallbackUpdate) {
      const fallbackKey = updateDedupKey(options.fallbackUpdate);
      if (!newObserved.some(u => updateDedupKey(u.data) === fallbackKey)) {
        newObserved.push({ id: cursor, data: options.fallbackUpdate });
      }
    }
    const carriedFromInput: { id: number; data: any }[] = [];
    if (isDraftCancelled) {
      const newKeys = new Set(newObserved.map(u => updateDedupKey(u.data)));
      const seenCarried = new Set<string>();
      const addCarried = (data: any) => {
        if (!data || typeof data !== 'object') return;
        if (isHeadSyncReason(data.reason)) return;
        const key = updateDedupKey(data);
        if (newKeys.has(key) || seenCarried.has(key)) return;
        seenCarried.add(key);
        carriedFromInput.push({ id: readAfter, data });
      };
      if (Array.isArray(input.merged_updates)) {
        for (const merged of input.merged_updates) addCarried(merged);
      }
      if (input.trigger && typeof input.trigger === 'object') {
        addCarried({ ...input.trigger, ...(input.comment ? { comment: input.comment } : {}) });
      }
    }
    const observed = isDraftCancelled ? [...carriedFromInput, ...newObserved] : newObserved;
    if (!observed.length) return false;

    const updates = isDraftCancelled
      ? observed.filter(update => !isHeadSyncReason(update.data?.reason) || !priorReviewedSha || String(update.data?.after) !== priorReviewedSha)
      : filterKnownHeadUpdates(store, task, observed);
    // Pushes/ready_for_review of heads the review already published count as observed, including any at the end of the batch.
    if (!updates.length) {
      if (through > cursor) await updateTask(store, taskId, { review_update_cursor: through });
      return false;
    }
    const done = isDraftCancelled
      ? (priorPublished ? Number(priorPublished.round || Math.max(1, Number(input.round || 2) - 1)) : 0)
      : Number(input.round || 1);
    const round = done + 1, now = new Date().toISOString();
    const configuration = (await sql`SELECT revision FROM task_execution_configs WHERE task_id=${taskId}`)[0]?.revision ?? input.configuration_revision ?? 1;
    const roundStartedHistoryId = Number((await sql`SELECT coalesce(max(id),0) AS m FROM task_history WHERE task_id=${taskId}`)[0]?.m ?? 0);
    // The round is shaped like a review the updates would have created: the latest update a person made is its trigger (the
    // summary comment answers that person; a push/ready_for_review asks nobody's question) and the others are merged into it.
    // What the earlier round answered is in its reopened Pi session, or in previous_result.
    const askedIndex = updates.map(update => !isHeadSyncReason(update.data?.reason)).lastIndexOf(true), asked = askedIndex < 0 ? null : updates[askedIndex]!.data;
    const latestPushSha = [...updates].reverse().map(update => update.data?.after).find(sha => typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha)) ?? null;
    const schedule = await scheduleReviewContinuation(store, task, updates);
    const {
      comment: _comment,
      trigger: _trigger,
      merged_updates: _merged,
      wait_for_review: _wait,
      delivery: _delivery,
      executor_role: _executorRole,
      debounce_started_at: _debounce,
      previous_result: _previousResult,
      heads: _heads,
      ...kept
    } = input;
    const preservedHeads = Array.isArray(input.heads)
      ? (isDraftCancelled
          ? (priorReviewedSha ? input.heads.map(String).filter(h => h !== String(task.head_sha) || h === priorReviewedSha) : [])
          : input.heads)
      : undefined;
    const nextPreviousResult = isDraftCancelled ? priorPublished : previousResult(task, done);
    const next = {
      ...kept,
      ...(kept.generic ? { delivery: null } : {}),
      ...(kept.target && latestPushSha ? { target: { ...kept.target, ref: latestPushSha }, move_to_sha: latestPushSha } : {}),
      ...(preservedHeads !== undefined ? { heads: preservedHeads } : {}),
      round,
      round_started_history_id: roundStartedHistoryId,
      ...(nextPreviousResult ? { previous_result: nextPreviousResult } : {}),
      ...(asked ? { trigger: triggerOf(asked) } : {}),
      ...(asked?.comment ? { comment: asked.comment } : {}),
      merged_updates: updates.filter((_, index) => index !== askedIndex).map(update => triggerOf(update.data)),
      ...(schedule.debounceStartedAt ? { debounce_started_at: schedule.debounceStartedAt } : {}),
      configuration_revision: Number(configuration) + 1,
      round_update_cursor: through,
    };
    // The round has taken these updates (they are its trigger and merged_updates): its turns are given only what joins later,
    // and a result of this round covers at least these (src/review/sessions.ts).
    const changed = await updateTask(store, taskId, { status: 'queued', phase: 'prepare', input: await storedInput(store, next, String(task.repository_id)),
      head_sha: expr(sql => sql`coalesce(${latestPushSha}::text,head_sha)`), workspace_id: null, generation: null, result: null, model_started: 0, publication_started: 0,
      review_update_cursor: next.round_update_cursor, error_code: null, retry_count: 0, wait_count: 0, retry_error_code: null, retry_cycle_started_at: null, claim_token: null,
      next_run_at: schedule.nextRunAt, attempt: expr(sql => sql`attempt+1`), updated_at: now },
      sql => includeDraftCancelled ? sql`(status='succeeded' OR (status='cancelled' AND error_code='object_closed_or_draft'))` : sql`status='succeeded'`);
    if (!changed) return false;
    // As when a person adopts the current configuration: the previous round's delivery stays in the task history, the new
    // round submits and is accepted on its own under the configuration captured now. A role instance's Pi session is kept
    // (#1040): its next run reopens it with this round's update, under the current rules and in the current checkout. Other
    // backends start their sessions again.
    await sql`UPDATE task_records SET candidate=NULL,acceptance=NULL,pending=NULL,rounds=0 WHERE task_id=${taskId}`;
    const attempt = Number(task.attempt) + 1, key = `round:${taskId}:${attempt}:review`;
    await enqueueDispatchHandoff(store, key, { kind: 'review_round', taskId, attempt });
    await store.pg.afterCommit(() => resumeDispatchHandoffs(store, key));
    await sql`DELETE FROM task_execution_configs WHERE task_id=${taskId}`;
    await captureTaskConfiguration(store, taskId);
    const reasons = [...new Set(updates.map(update => String(update.data?.reason || 'update')))];
    const logged = (value: unknown) => insertTaskLog(store, task, JSON.stringify(value), now);
    await logged({ type: 'continued', round, updates: updates.length, reasons,
      detail: isDraftCancelled
        ? (priorPublished
            ? `PR 从草稿恢复待检视，续接此前因草稿取消的检视任务为第 ${round} 轮（基于已发布的第 ${done} 轮，保留 Pi 会话与增量 diff）。`
            : `PR 从草稿恢复待检视，在原检视任务上继续第 ${round} 轮检视（保留既有会话与任务记录）。`)
        : `检视第 ${done} 轮已发布，之后收到 ${updates.length} 条更新；任务作为第 ${round} 轮继续，重新打开上一轮的 Pi 会话（会话文件已不在时带上一轮结果的摘要），改写同一条总结评论。` });
    if (schedule.reason && schedule.nextRunAt > 0) {
      await logged({
        type: 'review_paced',
        reason: schedule.reason,
        delay_ms: schedule.delayMs,
        next_run_at: schedule.nextRunAt,
        recent_hour_publishes: schedule.recentHourPublishes,
        detail: reviewPacingDetail(schedule),
      });
    }
    for (const update of updates) await logged(reviewUpdateLog(update.data));
    const continued = await traceEvent(store, taskId, 'task_continued', { round, updates: updates.map(update => update.id), reasons }, null, 'framework');
    await publicationDecision(store, task, 'next_round', { reason: isDraftCancelled ? 'draft_cancelled_review_resumed' : 'published_result_has_uncovered_updates', round, covered_through: Number(task.review_update_cursor || 0),
      pending_updates: updates.length, pending_update_ids: updates.map(update => update.id), carried_updates: updates.length, reasons, caused_by: [continued] });
    return true;
  });
}

// Resume by task id, so a burst of updates on one PR cannot hide another finished review.
export async function resumeFinishedReviews(store: Store, pageSize = 500) {
  let after = '';
  while (true) {
    const rows = await store.pg.sql`SELECT t.id FROM tasks t WHERE t.id>${after} AND t.status='succeeded' AND t.kind='task.request'
      AND EXISTS (SELECT 1 FROM review_updates u WHERE u.task_id=t.id AND u.id>t.review_update_cursor)
      AND EXISTS (SELECT 1 FROM task_write_grants g WHERE g.task_id=t.id AND g.writes @> '["review"]')
      ORDER BY t.id LIMIT ${pageSize}`;
    for (const row of rows) await continueFinishedReview(store, String(row.id));
    if (rows.length < pageSize) return;
    after = String(rows.at(-1)!.id);
  }
}
