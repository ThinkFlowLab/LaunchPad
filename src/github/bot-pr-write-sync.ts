import { resolveBotPrBranchCleanupConfig } from '../review/bot-pr-branch-cleanup.js';
import { botBranchOwner, botPrState, cancelClosedReviewWork, lockReviewDispatch, ownedBotPr, registerBotPr, saveBotBranch, saveReviewObject } from '../review/repo.js';
import { syncBotPullRequestState } from '../review/bot-pr-wake.js';
import type { BotPrCheckRunCandidate } from '../review/check-run.js';
import { HEX40 } from './git-push.js';
import type { Store, Row } from '../storage/database.js';
import type { WriteActor } from './write.js';
import { insertTaskLog } from '../storage/payloads.js';

export interface BotPrWriteSyncResult {
  prNumber: number;
  checkCandidate: BotPrCheckRunCandidate | null;
  deferredReason?: 'draft_pr' | null;
}

const latestValidIso = (...values: unknown[]): string | null => {
  let bestMs = -Infinity;
  let bestIso: string | null = null;
  for (const raw of values) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      bestIso = raw;
    }
  }
  return bestIso;
};

/** Synchronizes the projection and any cancelled work after a successful GitHub REST write. */
export async function syncBotPullRequestAfterWrite(
  store: Store,
  repository: Row,
  actor: WriteActor,
  method: string,
  path: string,
  value: any,
  requestBody?: unknown,
): Promise<BotPrWriteSyncResult | null> {
  if (!value || typeof value !== 'object') return null;
  const repositoryId = String(repository.id);
  const merged = method === 'PUT' && value.merged === true ? /^\/pulls\/(\d+)\/merge$/.exec(path) : null;
  const prNumber = Number(merged?.[1] ?? value.number);
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) return null;
  const nowMs = resolveBotPrBranchCleanupConfig().now(), now = new Date(nowMs).toISOString();
  const observed = merged ? { number: prNumber, state: 'closed', merged: true, merged_at: now, closed_at: now } : value;
  const closed = String(observed.state ?? '').toLowerCase() === 'closed';
  const creating = method === 'POST' && path === '/pulls';
  const patchingPr = method === 'PATCH' && /^\/pulls\/\d+$/.test(path);
  if (!merged && !creating && !(method === 'PATCH' && /^\/(pulls|issues)\/\d+$/.test(path))) return null;

  return store.pg.transaction(async sql => {
    await lockReviewDispatch(sql, repositoryId, 'pr', prNumber);
    if (creating) {
      const headBranch = typeof value.head?.ref === 'string' ? value.head.ref.trim() : '';
      const headRepoId = String(value.head?.repo?.id ?? repositoryId);
      if (!headBranch || headRepoId !== repositoryId) return null;
      const branchOwner = await botBranchOwner(store, repositoryId, headBranch);
      if (!branchOwner && !headBranch.startsWith('bot/')) return null;
      const sourceTaskId = String(actor.task_id || branchOwner || '');
      const authorId = String(value.user?.id ?? (await sql`SELECT actor_id FROM github_actors WHERE account_id=${String(repository.account_id)}`)[0]?.actor_id ?? '');
      await registerBotPr(store, { repository_id: repositoryId, number: prNumber, pr_id: String(value.id ?? prNumber),
        author_id: authorId, head_repository_id: headRepoId, branch: headBranch, sha: String(value.head?.sha ?? ''), source_task_id: sourceTaskId });
      if (sourceTaskId) await saveBotBranch(store, repositoryId, headBranch, sourceTaskId);
    }

    const owned = await ownedBotPr(store, repositoryId, prNumber);
    if (!owned) return null;
    const prevState = patchingPr ? await botPrState(store, repositoryId, prNumber) : undefined;
    if (!await syncBotPullRequestState(store, repositoryId, observed, now)) return null;
    if (!closed) {
      const isOpen = String(observed.state ?? 'open').toLowerCase() === 'open';
      const isDraft = observed.draft === true;
      const headRepoOk = String(owned.head_repository_id) === repositoryId
        && (value.head?.repo?.id == null || String(value.head.repo.id) === repositoryId);
      const headRef = typeof value.head?.ref === 'string' ? value.head.ref.trim() : '';
      const headBranchOk = !headRef || headRef === String(owned.branch);
      const headSha = typeof value.head?.sha === 'string' ? value.head.sha.trim().toLowerCase() : '';
      if (creating && isOpen) {
        if (isDraft) return { prNumber, checkCandidate: null, deferredReason: 'draft_pr' };
        if (headRepoOk && headBranchOk && HEX40.test(headSha)) {
          return {
            prNumber,
            checkCandidate: {
              prNumber,
              branch: String(owned.branch),
              headSha,
              minCompletedAt: latestValidIso(value.created_at),
              trigger: 'pr_opened',
            },
          };
        }
      } else if (patchingPr && isOpen && !isDraft) {
        const wasDraft = Boolean(prevState && Number(prevState.draft) === 1);
        const explicitUnDraft = Boolean(
          requestBody && typeof requestBody === 'object' && !Array.isArray(requestBody)
          && (requestBody as Record<string, unknown>).draft === false,
        );
        if ((wasDraft || explicitUnDraft) && headRepoOk && headBranchOk && HEX40.test(headSha)) {
          return {
            prNumber,
            checkCandidate: {
              prNumber,
              branch: String(owned.branch),
              headSha,
              minCompletedAt: latestValidIso(value.created_at),
              trigger: 'pr_ready_for_review',
            },
          };
        }
      }
      return null;
    }
    const observedAt = Date.parse(String(observed.updated_at ?? now));
    await saveReviewObject(store, repositoryId, 'review.pr', prNumber, true, Number.isFinite(observedAt) ? observedAt : nowMs);
    const ids = await cancelClosedReviewWork(store, {
      repository: repositoryId, type: 'pr', number: prNumber, sourceTaskId: String(owned.source_task_id ?? ''),
      exceptTask: actor.kind === 'task' && actor.task_id ? String(actor.task_id) : undefined,
      exceptEvent: actor.event_id ? String(actor.event_id) : undefined, errorCode: 'bot_pr_closed',
      reason: `bot PR #${prNumber} 已关闭，待分派事件已自动取消。`,
    });
    for (const taskId of ids) {
      await insertTaskLog(store, { id: taskId, repository_id: repositoryId }, JSON.stringify({
        type: 'cancelled', error_code: 'bot_pr_closed', pr_number: prNumber, actor_kind: actor.kind,
        ...(actor.event_id ? { event_id: actor.event_id } : {}),
        detail: `bot PR #${prNumber} 已通过 github_write 关闭，关联残留任务已自动取消。`,
      }), now);
    }
    return null;
  });
}
