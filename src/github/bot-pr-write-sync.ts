import { resolveBotPrBranchCleanupConfig } from '../review/bot-pr-branch-cleanup.js';
import { botBranchOwner, cancelClosedReviewWork, lockReviewDispatch, ownedBotPr, registerBotPr, saveBotBranch, saveReviewObject } from '../review/repo.js';
import { syncBotPullRequestState } from '../review/bot-pr-wake.js';
import type { Store, Row } from '../storage/database.js';
import type { WriteActor } from './write.js';
import { insertTaskLog } from '../storage/payloads.js';

/** Synchronizes the projection and any cancelled work after a successful GitHub REST write. */
export async function syncBotPullRequestAfterWrite(store: Store, repository: Row, actor: WriteActor, method: string, path: string, value: any): Promise<void> {
  if (!value || typeof value !== 'object') return;
  const repositoryId = String(repository.id);
  const merged = method === 'PUT' && value.merged === true ? /^\/pulls\/(\d+)\/merge$/.exec(path) : null;
  const prNumber = Number(merged?.[1] ?? value.number);
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) return;
  const nowMs = resolveBotPrBranchCleanupConfig().now(), now = new Date(nowMs).toISOString();
  const observed = merged ? { number: prNumber, state: 'closed', merged: true, merged_at: now, closed_at: now } : value;
  const closed = String(observed.state ?? '').toLowerCase() === 'closed';
  const creating = method === 'POST' && path === '/pulls';
  if (!merged && !creating && !(method === 'PATCH' && /^\/(pulls|issues)\/\d+$/.test(path))) return;

  await store.pg.transaction(async sql => {
    await lockReviewDispatch(sql, repositoryId, 'pr', prNumber);
    if (creating) {
      const headBranch = typeof value.head?.ref === 'string' ? value.head.ref.trim() : '';
      const headRepoId = String(value.head?.repo?.id ?? repositoryId);
      if (!headBranch || headRepoId !== repositoryId) return;
      const branchOwner = await botBranchOwner(store, repositoryId, headBranch);
      if (!branchOwner && !headBranch.startsWith('bot/')) return;
      const sourceTaskId = String(actor.task_id || branchOwner || '');
      const authorId = String(value.user?.id ?? (await sql`SELECT actor_id FROM github_actors WHERE account_id=${String(repository.account_id)}`)[0]?.actor_id ?? '');
      await registerBotPr(store, { repository_id: repositoryId, number: prNumber, pr_id: String(value.id ?? prNumber),
        author_id: authorId, head_repository_id: headRepoId, branch: headBranch, sha: String(value.head?.sha ?? ''), source_task_id: sourceTaskId });
      if (sourceTaskId) await saveBotBranch(store, repositoryId, headBranch, sourceTaskId);
    }

    const owned = await ownedBotPr(store, repositoryId, prNumber);
    if (!owned || !await syncBotPullRequestState(store, repositoryId, observed, now)) return;
    if (!closed) return;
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
  });
}
