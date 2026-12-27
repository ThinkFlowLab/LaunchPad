import type { StickyApprovalDecision } from '../stickiness.js';
import type { GitHub } from '../../github/client.js';
import { STICKY_REASON_LABEL } from './render.js';

/**
 * The comment that announces on a pull request that approvals stopped to count after a push. It is posted once per
 * head, only for an `enforced` policy, and only when an approval that would have counted stopped to count: a shadow
 * policy only reports in its check. Reviewers are named without `@`, so the comment informs without paging anyone.
 */

export const STICKY_COMMENT_MARKER = '<!-- launchpad: approval-stickiness -->';

export interface StickyAnnouncementInput {
  headSha: string;
  decisions: readonly StickyApprovalDecision[];
}

/** The invalidated approvals of the head that a comment names, at most ten, in the order the evaluation lists them. */
export const announcedInvalidations = (decisions: readonly StickyApprovalDecision[]): StickyApprovalDecision[] =>
  decisions.filter(decision => decision.outcome === 'invalidated' && decision.reason).slice(0, 10);

export function buildInvalidationComment(input: StickyAnnouncementInput): string | null {
  const dropped = announcedInvalidations(input.decisions);
  if (!dropped.length) return null;
  return [
    STICKY_COMMENT_MARKER,
    '**审批检查**：下面的批准不再计入当前提交的审批要求。',
    '',
    `- 当前提交：\`${input.headSha.slice(0, 12)}\``,
    `- 不再计入的批准：${dropped.map(decision => `${decision.login || decision.reviewer}（${STICKY_REASON_LABEL[decision.reason!]}）`).join('、')}`,
    '- 下一步：请在当前提交上重新批准；新的批准会随下一次 PR 事件重新评估。',
  ].join('\n');
}

/**
 * Posts the comment once per head. Whether it was posted is kept with the head's decisions (`comment_posted`), so a
 * later evaluation of the same head stays silent. A failure to post is logged and never fails the evaluation.
 */
export async function announceInvalidation(input: {
  github: GitHub;
  log: (line: Record<string, unknown>) => void;
  repositoryId: string;
  prNumber: number;
  headSha: string;
  decisions: readonly StickyApprovalDecision[];
  /** True when an earlier evaluation of this head already posted the comment. */
  posted: boolean;
  markPosted: () => Promise<void>;
}): Promise<void> {
  if (input.posted) return;
  const body = buildInvalidationComment({ headSha: input.headSha, decisions: input.decisions });
  if (!body) return;
  try {
    await input.github.request('POST', input.github.path(`/issues/${input.prNumber}/comments`), { body });
    await input.markPosted();
    input.log({ type: 'approval_gate_invalidations_announced', repository_id: input.repositoryId, pr_number: input.prNumber, head_sha: input.headSha });
  } catch {
    input.log({ type: 'approval_gate_announcement_failed', repository_id: input.repositoryId, pr_number: input.prNumber, head_sha: input.headSha });
  }
}
