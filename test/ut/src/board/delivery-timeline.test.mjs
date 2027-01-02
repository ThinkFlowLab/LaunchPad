import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyCommitChecks,
} from '../../../../dist/board/projection-reads.js';
import {
  resolveRequiredChecksForBranch,
} from '../../../../dist/board/required-checks.js';
import {
  classifyTaskDeliveryStage,
  derivePrMainline,
  deriveIssueMainline,
  standalonePrAsMainline,
  groupHistoryByStage,
} from '../../../../dist/board/delivery-timeline.js';

function makeRawCheck(check_key, name, status, conclusion, details_url = null, updated_at = '2026-12-10T10:00:00.000Z') {
  return { check_key, name, status, conclusion, details_url, updated_at };
}

test('classifyCommitChecks natively distinguishes status:/check:, separates skipped/neutral, and surfaces missing required checks (DigitalMate scenario)', () => {
  const raw = [
    makeRawCheck('status:Gate / L1', 'Gate / L1', 'completed', 'success', 'https://ci.example/l1'),
    makeRawCheck('status:Gate / L2', 'Gate / L2', 'completed', 'failure', 'https://ci.example/l2'),
    makeRawCheck('check:lint-python', 'lint-python', 'completed', 'success'),
    makeRawCheck('check:docs-check', 'docs-check', 'completed', 'skipped'),
    makeRawCheck('check:optional-bench', 'optional-bench', 'completed', 'neutral'),
    makeRawCheck('check:integration-arm', 'integration-arm', 'in_progress', null),
  ];

  const requiredConfig = {
    base_branch: 'main',
    configured: true,
    source: 'manual',
    items: [
      { repository_id: '101', base_branch: 'main', check_key: 'status:Gate / L1', display_name: 'Gate / L1', source: 'manual', updated_by: 'admin', updated_at: '2026-12-10T09:00:00.000Z' },
      { repository_id: '101', base_branch: 'main', check_key: 'status:Gate / L2', display_name: 'Gate / L2', source: 'manual', updated_by: 'admin', updated_at: '2026-12-10T09:00:00.000Z' },
      { repository_id: '101', base_branch: 'main', check_key: 'status:Gate / Merge', display_name: 'Gate / Merge', source: 'manual', updated_by: 'admin', updated_at: '2026-12-10T09:00:00.000Z' },
    ],
  };

  const gate = classifyCommitChecks(raw, requiredConfig);
  assert.equal(gate.configured, true);
  assert.equal(gate.config_source, 'manual');
  assert.equal(gate.required.total, 3);
  assert.equal(gate.required.passed, 1);
  assert.equal(gate.required.failed, 1);
  assert.equal(gate.required.missing, 1);
  assert.equal(gate.required.skipped, 0);
  assert.deepEqual(
    gate.required.items.map(i => [i.name, i.kind, i.outcome]),
    [
      ['Gate / L2', 'status', 'failed'],
      ['Gate / Merge', 'status', 'missing'],
      ['Gate / L1', 'status', 'passed'],
    ],
  );
  // Other checks: 1 passed, 1 running, 2 skipped (skipped + neutral NEVER inflated into passed!)
  assert.equal(gate.other.total, 4);
  assert.equal(gate.other.passed, 1);
  assert.equal(gate.other.running, 1);
  assert.equal(gate.other.skipped, 2);
  assert.equal(gate.all_passed, 2);
  assert.equal(gate.all_skipped, 2);

  // Unconfigured fallback: never claims required passed
  const unconf = classifyCommitChecks(raw, { base_branch: 'main', configured: false, source: 'unconfigured', items: [] });
  assert.equal(unconf.configured, false);
  assert.equal(unconf.config_source, 'unconfigured');
  assert.equal(unconf.required.total, 0);
  assert.equal(unconf.other.total, 6);
  assert.equal(unconf.all_failed, 1);
  assert.equal(unconf.all_skipped, 2);
});

test('derivePrMainline respects shadow vs enforced approval policy and never misreports shadow as a hard blocker', () => {
  const headSha = 'a'.repeat(40);
  const gate = classifyCommitChecks(
    [makeRawCheck('status:Gate / Merge', 'Gate / Merge', 'completed', 'success')],
    {
      base_branch: 'main',
      configured: true,
      source: 'manual',
      items: [{ repository_id: '101', base_branch: 'main', check_key: 'status:Gate / Merge', display_name: 'Gate / Merge', source: 'manual', updated_by: 'admin', updated_at: '2026-12-10T09:00:00.000Z' }],
    },
  );
  const basePr = {
    number: 9125,
    title: 'feat(sync): incremental batcher',
    url: 'https://github.com/org/repo/pull/9125',
    github_state: 'open',
    draft: false,
    merged: false,
    is_bot_pr: true,
    head_sha: headSha,
    status: 'ready_for_human_review',
    review: { task_id: 't-rev-1', status: 'succeeded', conclusion: 'ready_for_development', head_sha: headSha, current_head_sha: headSha, stale: false, updated_at: '2026-12-10T10:00:00.000Z' },
    last_activity: '2026-12-10T10:05:00.000Z',
  };
  const pendingEval = {
    mode: 'shadow',
    outcome: 'pending',
    required_approvals: 2,
    qualifying_approvals: 1,
    missing_approvals: 1,
    evaluated_at: '2026-12-10T10:02:00.000Z',
  };

  // Shadow mode + GitHub already approved -> Review stage is DONE, not blocked!
  const shadowApproved = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: basePr,
    gate,
    mergeQueue: null,
    activePolicyMode: 'shadow',
    approvalEvaluation: pendingEval,
    humanReview: { formal_non_author_approved: true, human_approvals_count: 1, changes_requested: false, sync_known: true, updated_at: '2026-12-10T10:04:00.000Z' },
  });
  assert.equal(shadowApproved.review.human.policy_enforced, false);
  assert.equal(shadowApproved.review.human.approval_policy_mode, 'shadow');
  assert.equal(shadowApproved.review.human.state, 'done');
  assert.equal(shadowApproved.stages[3].state, 'done');
  assert.match(shadowApproved.review.human.detail, /影子模式仅供参考/);

  // Shadow mode + unsynced GitHub reviews -> honest unknown label
  const shadowUnknown = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: basePr,
    gate,
    mergeQueue: null,
    activePolicyMode: 'shadow',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: false, human_approvals_count: 0, changes_requested: false, sync_known: false, updated_at: null },
  });
  assert.equal(shadowUnknown.review.human.state, 'unknown');
  assert.equal(shadowUnknown.review.human.label, '未知 / 未同步');

  // Enforced mode + pending evaluation -> waiting for missing approvals
  const enforcedWaiting = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: basePr,
    gate,
    mergeQueue: null,
    activePolicyMode: 'enforced',
    approvalEvaluation: { ...pendingEval, mode: 'enforced' },
    humanReview: { formal_non_author_approved: true, human_approvals_count: 1, changes_requested: false, sync_known: true, updated_at: '2026-12-10T10:04:00.000Z' },
  });
  assert.equal(enforcedWaiting.review.human.policy_enforced, true);
  assert.equal(enforcedWaiting.review.human.state, 'waiting');
  assert.match(enforcedWaiting.review.human.label, /缺 1 人/);
  assert.equal(enforcedWaiting.bucket, 'needs_human');

  // Changes requested always blocks review stage
  const changesReq = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: basePr,
    gate,
    mergeQueue: null,
    activePolicyMode: 'shadow',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: false, human_approvals_count: 0, changes_requested: true, sync_known: true, updated_at: '2026-12-10T10:04:00.000Z' },
  });
  assert.equal(changesReq.review.human.state, 'blocked');
  assert.equal(changesReq.stages[3].state, 'blocked');
  assert.equal(changesReq.bucket, 'needs_human');
});

test('derivePrMainline projects merge queue states (queued / verifying / removed) and stale review conclusions accurately', () => {
  const headSha = 'b'.repeat(40);
  const oldSha = 'a'.repeat(40);
  const gate = classifyCommitChecks(
    [makeRawCheck('check:unit', 'unit', 'completed', 'success')],
    {
      base_branch: 'main',
      configured: true,
      source: 'github_ruleset',
      items: [{ repository_id: '101', base_branch: 'main', check_key: 'unit', display_name: 'unit', source: 'github_ruleset', updated_by: 'github_sync', updated_at: '2026-12-10T09:00:00.000Z' }],
    },
  );
  const prRow = {
    number: 611,
    title: 'fix(board): terminal PR states',
    url: 'https://github.com/org/repo/pull/611',
    github_state: 'open',
    draft: false,
    merged: false,
    is_bot_pr: false,
    head_sha: headSha,
    status: 'reviewed',
    review: {
      task_id: 't-rev-old',
      status: 'succeeded',
      conclusion: 'human_decision_required',
      human_action: '旧提交上要求确认',
      head_sha: oldSha,
      current_head_sha: headSha,
      stale: true,
      stale_reason: 'head_moved',
      updated_at: '2026-12-10T08:00:00.000Z',
    },
    last_activity: '2026-12-10T10:00:00.000Z',
  };

  const queued = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow,
    gate,
    mergeQueue: {
      repository_id: '101',
      pr_number: 611,
      source: 'launchpad',
      base_branch: 'main',
      state: 'verifying',
      position: 1,
      locked_head_sha: headSha,
      reason: null,
      updated_at: '2026-12-10T10:05:00.000Z',
    },
    activePolicyMode: 'none',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: true, human_approvals_count: 1, changes_requested: false, sync_known: true, updated_at: '2026-12-10T10:01:00.000Z' },
  });
  assert.equal(queued.review.ai.stale, true);
  assert.notEqual(queued.review.ai.state, 'blocked', 'stale AI review never hijacks active merge queue state');
  assert.equal(queued.stages[4].state, 'active');
  assert.match(queued.stages[4].label, /验证中/);
  assert.equal(queued.bucket, 'waiting_ci_or_queue');

  const removed = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow,
    gate,
    mergeQueue: {
      repository_id: '101',
      pr_number: 611,
      source: 'github_native',
      base_branch: 'main',
      state: 'removed',
      position: null,
      locked_head_sha: headSha,
      reason: 'invalid_merge_commit',
      updated_at: '2026-12-10T10:06:00.000Z',
    },
    activePolicyMode: 'none',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: true, human_approvals_count: 1, changes_requested: false, sync_known: true, updated_at: '2026-12-10T10:01:00.000Z' },
  });
  assert.equal(removed.stages[4].state, 'blocked');
  assert.equal(removed.bucket, 'needs_human');
  assert.match(removed.headline.blocked_on, /变基结果与三方合并存在差异/);

  const standalone = standalonePrAsMainline('101', 'org/repo', removed, []);
  assert.equal(standalone.object_type, 'pr');
  assert.equal(standalone.detail_url, '#/projects/101/delivery/pr/611');
  assert.equal(standalone.pull_requests.length, 1);
});

test('deriveIssueMainline keeps partial-delivery Issue out of done even after first partial PR merges (DigitalMate #9124 -> #9125)', () => {
  const mergedPartialPr = derivePrMainline({
    repositoryId: '101',
    fullName: 'openJiuwen-ai/DigitalMate',
    prRow: {
      number: 9125,
      title: 'feat: step 1 partial batcher',
      url: 'https://github.com/openJiuwen-ai/DigitalMate/pull/9125',
      github_state: 'closed',
      draft: false,
      merged: true,
      merged_at: '2026-12-10T11:00:00.000Z',
      is_bot_pr: true,
      status: 'merged',
      last_activity: '2026-12-10T11:00:00.000Z',
    },
    gate: classifyCommitChecks([], { base_branch: 'main', configured: false, source: 'unconfigured', items: [] }),
    mergeQueue: null,
    activePolicyMode: 'shadow',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: true, human_approvals_count: 1, changes_requested: false, sync_known: true, updated_at: '2026-12-10T10:50:00.000Z' },
    linkedBy: 'bot_source_issue',
  });

  const partialIssue = deriveIssueMainline({
    repositoryId: '101',
    fullName: 'openJiuwen-ai/DigitalMate',
    issueRow: {
      number: 9124,
      title: 'Support incremental batcher across 2 stages',
      url: 'https://github.com/openJiuwen-ai/DigitalMate/issues/9124',
      github_state: 'open',
      status: 'developing',
      last_activity: '2026-12-10T11:00:00.000Z',
    },
    linkedPrs: [mergedPartialPr],
    deliveryDeclaration: {
      status: 'partial',
      declared: true,
      remaining_items: ['补齐阶段二重试回退', '补充压测'],
      blocked_by: [],
    },
    closingKeywordOk: false,
  });

  assert.notEqual(partialIssue.bucket, 'done', 'partial delivery Issue must NEVER be marked done');
  assert.equal(partialIssue.bucket, 'needs_human');
  assert.equal(partialIssue.stages[4].state, 'waiting');
  assert.match(partialIssue.stages[4].label, /部分 PR 已合入/);
  assert.match(partialIssue.headline.blocked_on, /补齐阶段二重试回退/);

  // Complete PR missing closing keyword -> needs_human with explicit Closes #N reminder
  const openPr = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: {
      number: 206,
      title: 'fix cache',
      url: 'https://github.com/org/repo/pull/206',
      github_state: 'open',
      draft: false,
      merged: false,
      is_bot_pr: true,
      status: 'ready_for_human_review',
      last_activity: '2026-12-10T11:05:00.000Z',
    },
    gate: classifyCommitChecks([makeRawCheck('check:unit', 'unit', 'completed', 'success')], {
      base_branch: 'main',
      configured: true,
      source: 'manual',
      items: [{ repository_id: '101', base_branch: 'main', check_key: 'check:unit', display_name: 'unit', source: 'manual', updated_by: 'admin', updated_at: '2026-12-10T09:00:00.000Z' }],
    }),
    mergeQueue: null,
    activePolicyMode: 'none',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: true, human_approvals_count: 1, changes_requested: false, sync_known: true, updated_at: '2026-12-10T11:04:00.000Z' },
    linkedBy: 'bot_source_issue',
  });
  const missingKw = deriveIssueMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    issueRow: { number: 108, title: 'Fix cache', url: 'https://github.com/org/repo/issues/108', github_state: 'open', status: 'pr_opened', last_activity: '2026-12-10T11:05:00.000Z' },
    linkedPrs: [openPr],
    deliveryDeclaration: { status: 'complete', declared: true, remaining_items: [], blocked_by: [] },
    closingKeywordOk: false,
  });
  assert.equal(missingKw.bucket, 'needs_human');
  assert.match(missingKw.headline.blocked_on, /Closes #108/);
});

test('derivePrMainline and deriveIssueMainline handle ready_for_development, stale queue removals, superseded task failures, bot-only approvals, conflict+missing-keyword consistency, merged missing-keyword, terminal matching review, and non-default branch required checks', () => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);

  // 1. Open Issue with ready_for_development (even if legacy status is `skipped`) stays visible (NEVER `done`),
  //    while genuine `no_code_change` stays `done`.
  const readyIssue = deriveIssueMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    issueRow: {
      number: 501,
      title: 'Approved feature ready to implement',
      url: 'https://github.com/org/repo/issues/501',
      github_state: 'open',
      status: 'skipped',
      reason: '项目权限上限为「只读检视」，未开启自动开发',
      next_step: '如需自动开发，请调高权限上限或手动启动',
      review: { task_id: 't-rev-501', status: 'completed', conclusion: 'ready_for_development', recommendation: '方案已确认，可以进入开发', updated_at: '2026-12-10T09:00:00Z' },
      last_activity: '2026-12-10T09:00:00Z',
    },
    linkedPrs: [],
  });
  assert.equal(readyIssue.bucket, 'needs_human', 'open ready_for_development Issue must NOT be hidden as done');
  assert.equal(readyIssue.stages[0].state, 'done');
  assert.equal(readyIssue.stages[0].label, '可开发');
  assert.equal(readyIssue.stages[1].state, 'waiting');
  assert.equal(readyIssue.stages[1].label, '待启动开发');
  assert.equal(readyIssue.headline.waiting_on.actor, 'human');

  const noCodeChangeIssue = deriveIssueMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    issueRow: {
      number: 502,
      title: 'Docs question only',
      url: 'https://github.com/org/repo/issues/502',
      github_state: 'open',
      status: 'skipped',
      reason: '检视结论为无需修改代码',
      review: { task_id: 't-rev-502', status: 'completed', conclusion: 'no_code_change', recommendation: '无需改代码', updated_at: '2026-12-10T09:00:00Z' },
      last_activity: '2026-12-10T09:00:00Z',
    },
    linkedPrs: [],
  });
  assert.equal(noCodeChangeIssue.bucket, 'done');
  assert.equal(noCodeChangeIssue.stages[0].state, 'skipped');

  // 2. Stale queue removal on old head_sha does NOT block a newly pushed head_sha whose CI is running.
  const runningGate = classifyCommitChecks([makeRawCheck('check:unit', 'unit', 'in_progress', null)], {
    base_branch: 'main',
    configured: true,
    source: 'github_ruleset',
    items: [{ repository_id: '101', base_branch: 'main', check_key: 'unit', display_name: 'unit', source: 'github_ruleset', updated_by: 'sync', updated_at: '2026-12-10T08:00:00Z' }],
  });
  const afterNewPush = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: { number: 620, title: 'Fix CI after dequeue', url: 'https://github.com/org/repo/pull/620', github_state: 'open', draft: false, merged: false, is_bot_pr: false, head_sha: shaB, status: 'pending', last_activity: '2026-12-10T10:10:00Z' },
    gate: runningGate,
    mergeQueue: { repository_id: '101', pr_number: 620, source: 'github_native', base_branch: 'main', state: 'removed', position: null, locked_head_sha: shaA, temp_branch: null, reason: 'CI_FAILURE', updated_at: '2026-12-10T09:50:00Z' },
    activePolicyMode: 'none',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: true, human_approvals_count: 1, changes_requested: false, sync_known: true, updated_at: '2026-12-10T09:40:00Z' },
  });
  assert.equal(afterNewPush.bucket, 'waiting_ci_or_queue', 'stale dequeue on old head must not hijack new push running CI');
  assert.notEqual(afterNewPush.stages[4].state, 'blocked');

  // 3. Superseded follow-up task failure (01:00) superseded by newer passing review (03:00) is NOT reported as a blocker.
  const passGate = classifyCommitChecks([makeRawCheck('check:unit', 'unit', 'completed', 'success')], {
    base_branch: 'main',
    configured: true,
    source: 'github_ruleset',
    items: [{ repository_id: '101', base_branch: 'main', check_key: 'unit', display_name: 'unit', source: 'github_ruleset', updated_by: 'sync', updated_at: '2026-12-10T08:00:00Z' }],
  });
  const supersededFail = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: {
      number: 621,
      title: 'Recovered PR',
      url: 'https://github.com/org/repo/pull/621',
      github_state: 'open',
      draft: false,
      merged: false,
      is_bot_pr: false,
      head_sha: shaB,
      status: 'reviewed',
      reason: 'LGTM',
      development: { task_id: 't-dev-old', status: 'failed', updated_at: '2026-12-10T01:00:00Z' },
      review: { task_id: 't-rev-new', status: 'succeeded', conclusion: 'ready_for_development', recommendation: 'LGTM', head_sha: shaB, current_head_sha: shaB, stale: false, updated_at: '2026-12-10T03:00:00Z' },
      last_activity: '2026-12-10T03:00:00Z',
    },
    gate: passGate,
    mergeQueue: null,
    activePolicyMode: 'none',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: false, human_approvals_count: 0, changes_requested: false, sync_known: true, updated_at: '2026-12-10T03:00:00Z' },
  });
  assert.equal(supersededFail.stages[1].state, 'done');
  assert.doesNotMatch(supersededFail.headline.now, /受阻/);
  assert.equal(supersededFail.headline.blocked_on, null);

  // 4. Bot-only approval (formal_non_author_approved=true, human_approvals_count=0) NEVER shows as human approval!
  const botOnlyApproved = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: { number: 622, title: 'Bot-approved only', url: 'https://github.com/org/repo/pull/622', github_state: 'open', draft: false, merged: false, is_bot_pr: false, head_sha: shaB, status: 'reviewed', last_activity: '2026-12-10T10:00:00Z' },
    gate: passGate,
    mergeQueue: null,
    activePolicyMode: 'shadow',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: true, human_approvals_count: 0, changes_requested: false, sync_known: true, updated_at: '2026-12-10T10:00:00Z' },
  });
  assert.equal(botOnlyApproved.review.human.state, 'waiting');
  assert.doesNotMatch(botOnlyApproved.review.human.label, /已获人工批准/);
  assert.match(botOnlyApproved.review.human.detail, /机器人批准/);

  // 5. Conflict + missing closing keyword keeps all 3 headline fields coherent (conflict governs; keyword stays secondary).
  const conflictedPr = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: { number: 623, title: 'Conflicted PR', url: 'https://github.com/org/repo/pull/623', github_state: 'open', draft: false, merged: false, is_bot_pr: true, has_conflict: true, mergeable_state: 'dirty', status: 'ready_for_human_review', last_activity: '2026-12-10T10:00:00Z' },
    gate: passGate,
    mergeQueue: null,
    activePolicyMode: 'none',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: false, human_approvals_count: 0, changes_requested: false, sync_known: false, updated_at: null },
    linkedBy: 'bot_source_issue',
  });
  const conflictIssue = deriveIssueMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    issueRow: { number: 503, title: 'Fix conflict', url: 'https://github.com/org/repo/issues/503', github_state: 'open', status: 'pr_opened', last_activity: '2026-12-10T10:00:00Z' },
    linkedPrs: [conflictedPr],
    deliveryDeclaration: { status: 'complete', declared: true, remaining_items: [], blocked_by: [] },
    closingKeywordOk: false,
  });
  assert.match(conflictIssue.headline.now, /合并冲突/);
  assert.match(conflictIssue.headline.waiting_on.label, /冲突/, 'waiting_on must match conflict headline instead of contradicting it');
  assert.match(conflictIssue.stages[4].detail, /Closes #503/);

  // 6. Complete PR already merged while Issue stays open without Closes #N -> needs_human (NOT done!).
  const mergedWithoutClosesPr = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: {
      number: 624,
      title: 'Merged without closes',
      url: 'https://github.com/org/repo/pull/624',
      github_state: 'closed',
      draft: false,
      merged: true,
      merged_at: '2026-12-10T11:00:00Z',
      is_bot_pr: true,
      head_sha: shaB,
      status: 'merged',
      review: { task_id: 't-r624', status: 'succeeded', conclusion: 'ready_for_development', head_sha: shaB, current_head_sha: shaB, stale: true, stale_reason: 'pr_closed', updated_at: '2026-12-10T10:50:00Z' },
      last_activity: '2026-12-10T11:00:00Z',
    },
    gate: passGate,
    mergeQueue: null,
    activePolicyMode: 'none',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: true, human_approvals_count: 1, changes_requested: false, sync_known: true, updated_at: '2026-12-10T10:55:00Z' },
    linkedBy: 'bot_source_issue',
  });
  // Review matched final merged head_sha -> stage.stale must be false (no false 「旧版本结论」 on stage pill)!
  assert.equal(mergedWithoutClosesPr.stages[3].stale, false);
  assert.equal(mergedWithoutClosesPr.review.ai.label, '合入前结论');
  assert.doesNotMatch(mergedWithoutClosesPr.stages[4].detail || '', /2026-12-10T/, 'stage detail should not embed raw ISO timestamps');

  const openAfterMergedNoCloses = deriveIssueMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    issueRow: { number: 504, title: 'Still open after PR merged', url: 'https://github.com/org/repo/issues/504', github_state: 'open', status: 'pr_opened', last_activity: '2026-12-10T11:00:00Z' },
    linkedPrs: [mergedWithoutClosesPr],
    deliveryDeclaration: { status: 'complete', declared: true, remaining_items: [], blocked_by: [] },
    closingKeywordOk: false,
  });
  assert.equal(openAfterMergedNoCloses.bucket, 'needs_human');
  assert.equal(openAfterMergedNoCloses.stages[4].state, 'blocked');
  assert.match(openAfterMergedNoCloses.headline.blocked_on, /Closes #504/);

  // 7. Non-default branch `release/1.0` does NOT inherit `main`'s required checks.
  const byBranch = new Map([['main', [{ repository_id: '101', base_branch: 'main', check_key: 'status:Gate / Merge', display_name: 'Gate / Merge', source: 'manual', updated_by: 'admin', updated_at: '2026-12-10T09:00:00Z' }]]]);
  const releaseResolved = resolveRequiredChecksForBranch(byBranch, 'release/1.0', 'main');
  assert.equal(releaseResolved.configured, false);
  assert.equal(releaseResolved.source, 'unconfigured');
  assert.equal(releaseResolved.base_branch, 'release/1.0');
  assert.deepEqual(releaseResolved.items, []);

  // 8. Human-authored PRs without current AI review get accurate headlines across unapproved, approved, and enforced-satisfied states.
  const humanPrNoAiUnapproved = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: { number: 630, title: 'Human PR no AI yet', url: 'https://github.com/org/repo/pull/630', github_state: 'open', draft: false, merged: false, is_bot_pr: false, head_sha: shaB, status: 'pending', last_activity: '2026-12-10T10:00:00Z' },
    gate: passGate,
    mergeQueue: null,
    activePolicyMode: 'none',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: false, human_approvals_count: 0, changes_requested: false, sync_known: true, updated_at: '2026-12-10T10:00:00Z' },
  });
  assert.equal(humanPrNoAiUnapproved.bucket, 'needs_human');
  assert.doesNotMatch(humanPrNoAiUnapproved.headline.now, /AI 已检视/, 'must not claim AI reviewed when AI review has not completed');
  assert.equal(humanPrNoAiUnapproved.headline.now, '待人工检视与批准');

  const humanPrNoAiApproved = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: { number: 631, title: 'Human PR approved without AI', url: 'https://github.com/org/repo/pull/631', github_state: 'open', draft: false, merged: false, is_bot_pr: false, head_sha: shaB, status: 'pending', last_activity: '2026-12-10T10:00:00Z' },
    gate: passGate,
    mergeQueue: null,
    activePolicyMode: 'none',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: true, human_approvals_count: 1, changes_requested: false, sync_known: true, updated_at: '2026-12-10T10:00:00Z' },
  });
  assert.equal(humanPrNoAiApproved.bucket, 'needs_human');
  assert.equal(humanPrNoAiApproved.headline.now, '已获批准，待合入或入队');
  assert.equal(humanPrNoAiApproved.headline.waiting_on.label, '等你合入');

  const humanPrNoAiEnforcedSatisfied = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: { number: 632, title: 'Human PR enforced satisfied without AI', url: 'https://github.com/org/repo/pull/632', github_state: 'open', draft: false, merged: false, is_bot_pr: false, head_sha: shaB, status: 'pending', last_activity: '2026-12-10T10:00:00Z' },
    gate: passGate,
    mergeQueue: null,
    activePolicyMode: 'enforced',
    approvalEvaluation: { mode: 'enforced', outcome: 'satisfied', required_approvals: 1, qualifying_approvals: 1, missing_approvals: 0, evaluated_at: '2026-12-10T10:01:00Z' },
    humanReview: { formal_non_author_approved: true, human_approvals_count: 1, changes_requested: false, sync_known: true, updated_at: '2026-12-10T10:00:00Z' },
  });
  assert.equal(humanPrNoAiEnforcedSatisfied.bucket, 'needs_human');
  assert.equal(humanPrNoAiEnforcedSatisfied.headline.now, '已获批准，待合入或入队');
  assert.equal(humanPrNoAiEnforcedSatisfied.headline.waiting_on.label, '等你合入');

  // 9. Open Issue with closed-unmerged bot PR + dev cancelled (`bot_pr_closed`) stays in `needs_human` (NEVER `done`),
  //    and non-auto-stop cancelled dev (`repository_policy_disabled`) shows stage 1 「已启动开发」 + stage 2 「开发受阻」.
  const closedBotPr = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: { number: 633, title: 'Closed bot PR', url: 'https://github.com/org/repo/pull/633', github_state: 'closed', draft: false, merged: false, closed_at: '2026-12-10T11:00:00Z', is_bot_pr: true, status: 'closed_unmerged', last_activity: '2026-12-10T11:00:00Z' },
    gate: passGate,
    mergeQueue: null,
    activePolicyMode: 'none',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: false, human_approvals_count: 0, changes_requested: false, sync_known: true, updated_at: '2026-12-10T11:00:00Z' },
    linkedBy: 'bot_source_issue',
  });
  const issueAfterClosedBotPr = deriveIssueMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    issueRow: {
      number: 505,
      title: 'Issue whose bot PR was closed unmerged',
      url: 'https://github.com/org/repo/issues/505',
      github_state: 'open',
      status: 'skipped',
      reason: '关联 bot PR 已关闭，开发已自动取消',
      development: { task_id: 't-dev-505', status: 'cancelled', error_code: 'bot_pr_closed', updated_at: '2026-12-10T11:00:00Z' },
      last_activity: '2026-12-10T11:00:00Z',
    },
    linkedPrs: [closedBotPr],
  });
  assert.equal(issueAfterClosedBotPr.bucket, 'needs_human', 'open Issue with closed-unmerged bot PR must stay needs_human');
  assert.match(issueAfterClosedBotPr.headline.now, /已关闭未合入/);

  const issuePolicyCancelled = deriveIssueMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    issueRow: {
      number: 506,
      title: 'Issue cancelled due to policy disabled',
      url: 'https://github.com/org/repo/issues/506',
      github_state: 'open',
      status: 'blocked',
      reason: '开发受阻（repository_policy_disabled）',
      development: { task_id: 't-dev-506', status: 'cancelled', error_code: 'repository_policy_disabled', updated_at: '2026-12-10T11:00:00Z' },
      last_activity: '2026-12-10T11:00:00Z',
    },
    linkedPrs: [],
  });
  assert.equal(issuePolicyCancelled.bucket, 'needs_human');
  assert.equal(issuePolicyCancelled.stages[0].state, 'done');
  assert.equal(issuePolicyCancelled.stages[0].label, '已启动开发');
  assert.equal(issuePolicyCancelled.stages[1].state, 'blocked');
  assert.equal(issuePolicyCancelled.stages[1].label, '开发受阻');
});

test('classifyTaskDeliveryStage & groupHistoryByStage partition all task shapes (including task.request reviews) cleanly', () => {
  assert.equal(classifyTaskDeliveryStage({ kind: 'review.pr', target_type: 'pr' }), 'review');
  assert.equal(classifyTaskDeliveryStage({ kind: 'review.issue', target_type: 'issue' }), 'issue');
  assert.equal(classifyTaskDeliveryStage({ kind: 'task.request', endpoint: 'review', target_type: 'pr' }), 'review');
  assert.equal(classifyTaskDeliveryStage({ kind: 'task.request', endpoint: 'review', target_type: 'issue' }), 'issue');
  assert.equal(classifyTaskDeliveryStage({ kind: 'task.request', endpoint: 'reviewable_pull_request', target_type: 'issue' }), 'pr');
  assert.equal(classifyTaskDeliveryStage({ kind: 'development.issue', target_type: 'issue' }), 'pr');
  assert.equal(classifyTaskDeliveryStage({ kind: 'actions.failures', target_type: 'pr' }), 'gate');

  const groups = groupHistoryByStage(
    [
      { id: 't1', kind: 'review.issue', role_kind: 'review', target_type: 'issue', status: 'succeeded' },
      { id: 't1b', kind: 'task.request', role_kind: 'review', target_type: 'issue', status: 'succeeded' },
      { id: 't2', kind: 'development.issue', role_kind: 'development', target_type: 'issue', status: 'pr_opened' },
      { id: 't3', kind: 'review.pr', role_kind: 'review', target_type: 'pr', status: 'succeeded' },
      { id: 't3b', kind: 'task.request', role_kind: 'review', target_type: 'pr', status: 'succeeded' },
    ],
    [
      { id: 'e1', type: 'issues.opened', state: 'decided', decision: 'create' },
      { id: 'e2', type: 'pull_request.opened', state: 'decided', decision: 'create' },
      { id: 'e3', type: 'check_run.completed', state: 'filtered', decision: null },
      { id: 'e4', type: 'pull_request_review.submitted', state: 'decided', decision: 'continue' },
      { id: 'e5', type: 'pull_request.enqueued', state: 'decided', decision: 'ignore' },
    ],
  );
  const byKey = Object.fromEntries(groups.map(g => [g.key, g]));
  assert.deepEqual(byKey.issue.tasks.map(t => t.id), ['t1', 't1b']);
  assert.deepEqual(byKey.issue.dispatch_events.map(e => e.id), ['e1']);
  assert.deepEqual(byKey.pr.tasks.map(t => t.id), ['t2']);
  assert.deepEqual(byKey.pr.dispatch_events.map(e => e.id), ['e2']);
  assert.deepEqual(byKey.gate.dispatch_events.map(e => e.id), ['e3']);
  assert.deepEqual(byKey.review.tasks.map(t => t.id), ['t3', 't3b']);
  assert.deepEqual(byKey.review.dispatch_events.map(e => e.id), ['e4']);
  assert.deepEqual(byKey.merge.dispatch_events.map(e => e.id), ['e5']);
});

test('deriveIssueMainline grays out unreached stages (not_started) before PR opens, fixes multi-PR partial gap stale green, and reports mixed Bot+Human PR origin', () => {
  const passGate = classifyCommitChecks([makeRawCheck('check:unit', 'unit', 'completed', 'success')], {
    base_branch: 'main',
    configured: true,
    source: 'github_ruleset',
    items: [{ repository_id: '101', base_branch: 'main', check_key: 'unit', display_name: 'unit', source: 'github_ruleset', updated_by: 'sync', updated_at: '2026-12-10T08:00:00Z' }],
  });

  // 1. Open Issue without any PR yet (needs_information): PR / Gate / Review / Merge are ALL `not_started` (gray, not yellow waiting!).
  const pureIssue = deriveIssueMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    issueRow: {
      number: 700,
      title: 'Need clarification before opening PR',
      url: 'https://github.com/org/repo/issues/700',
      github_state: 'open',
      status: 'needs_information',
      reason: 'Missing reproduction steps',
      last_activity: '2026-12-10T09:00:00Z',
    },
    linkedPrs: [],
  });
  assert.equal(pureIssue.pr_origin, 'none');
  assert.equal(pureIssue.governing_pr_number, null);
  assert.equal(pureIssue.stages[0].state, 'blocked');
  assert.equal(pureIssue.stages[1].state, 'not_started');
  assert.equal(pureIssue.stages[2].state, 'not_started');
  assert.equal(pureIssue.stages[3].state, 'not_started');
  assert.equal(pureIssue.stages[4].state, 'not_started');

  // 2. Partial delivery gap: Step 1 PR #701 merged, Step 2 actively developing (no open PR yet) ->
  //    Gate & Review MUST be `not_started` (`待新 PR 触发`), NEVER stale green from merged PR #701!
  const mergedStep1 = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: {
      number: 701,
      title: 'feat: step 1',
      url: 'https://github.com/org/repo/pull/701',
      github_state: 'closed',
      draft: false,
      merged: true,
      merged_at: '2026-12-10T09:00:00Z',
      is_bot_pr: true,
      author_login: 'launchpad-bot',
      head_sha: 'a'.repeat(40),
      status: 'merged',
      last_activity: '2026-12-10T09:00:00Z',
    },
    gate: passGate,
    mergeQueue: null,
    activePolicyMode: 'none',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: true, human_approvals_count: 1, changes_requested: false, sync_known: true, updated_at: '2026-12-10T08:55:00Z' },
    linkedBy: 'bot_source_issue',
  });
  const partialGap = deriveIssueMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    issueRow: {
      number: 702,
      title: 'Two-step feature',
      url: 'https://github.com/org/repo/issues/702',
      github_state: 'open',
      status: 'developing',
      development: { task_id: 't-step2', status: 'implementing', updated_at: '2026-12-10T10:00:00Z' },
      last_activity: '2026-12-10T10:00:00Z',
    },
    linkedPrs: [mergedStep1],
    deliveryDeclaration: { status: 'partial', declared: true, remaining_items: ['Implement step 2'], blocked_by: [] },
    closingKeywordOk: false,
  });
  assert.equal(partialGap.bucket, 'bot_working');
  assert.equal(partialGap.stages[1].state, 'active');
  assert.equal(partialGap.stages[2].state, 'not_started', 'Gate must not inherit stale green from merged step-1 PR');
  assert.equal(partialGap.stages[3].state, 'not_started', 'Review must not inherit stale green from merged step-1 PR');
  assert.equal(partialGap.stages[4].state, 'waiting');
  assert.match(partialGap.stages[4].label, /部分 PR 已合入/);

  // 3. Multi-PR mixed origin (Bot PR + Human PR linked to same Issue) -> pr_origin === 'mixed' + governing_pr_number set
  const failGate = classifyCommitChecks([makeRawCheck('check:unit', 'unit', 'completed', 'failure')], {
    base_branch: 'main',
    configured: true,
    source: 'github_ruleset',
    items: [{ repository_id: '101', base_branch: 'main', check_key: 'unit', display_name: 'unit', source: 'github_ruleset', updated_by: 'sync', updated_at: '2026-12-10T08:00:00Z' }],
  });
  const humanOpenPr = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: {
      number: 705,
      title: 'fix: follow-up from maintainer',
      url: 'https://github.com/org/repo/pull/705',
      github_state: 'open',
      draft: false,
      merged: false,
      is_bot_pr: false,
      author_login: 'alice',
      head_sha: 'b'.repeat(40),
      status: 'reviewed',
      last_activity: '2026-12-10T11:00:00Z',
    },
    gate: failGate,
    mergeQueue: null,
    activePolicyMode: 'none',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: false, human_approvals_count: 0, changes_requested: false, sync_known: true, updated_at: '2026-12-10T10:50:00Z' },
    linkedBy: 'closing_keyword',
  });
  assert.equal(humanOpenPr.author_login, 'alice');
  // Failed gate -> Merge stage is `not_started` (gray) instead of redundant yellow waiting!
  assert.equal(humanOpenPr.stages[2].state, 'failed');
  assert.equal(humanOpenPr.stages[4].state, 'not_started');

  const mixedIssue = deriveIssueMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    issueRow: { number: 706, title: 'Mixed Bot + Human delivery', url: 'https://github.com/org/repo/issues/706', github_state: 'open', status: 'pr_opened', last_activity: '2026-12-10T11:00:00Z' },
    linkedPrs: [humanOpenPr, mergedStep1],
  });
  assert.equal(mixedIssue.pr_origin, 'mixed');
  assert.equal(mixedIssue.governing_pr_number, 705);
  assert.equal(mixedIssue.is_bot_pr, true);

  // 4. Draft PR with zero checks yet -> Gate, Review, Merge are all `not_started`
  const emptyGate = classifyCommitChecks([], { base_branch: 'main', configured: false, source: 'unconfigured', items: [] });
  const draftPr = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: { number: 708, title: 'WIP draft', url: 'https://github.com/org/repo/pull/708', github_state: 'open', draft: true, merged: false, is_bot_pr: false, author_login: 'bob', status: 'draft', last_activity: '2026-12-10T10:00:00Z' },
    gate: emptyGate,
    mergeQueue: null,
    activePolicyMode: 'none',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: false, human_approvals_count: 0, changes_requested: false, sync_known: false, updated_at: null },
  });
  assert.equal(draftPr.stages[2].state, 'not_started');
  assert.equal(draftPr.stages[3].state, 'not_started');
  assert.equal(draftPr.stages[4].state, 'not_started');

  // 5. Open Issue whose only linked PR was closed unmerged + active redevelopment ->
  //    PR stage MUST be `active` (`正在重新开发 PR`) and Gate/Review/Merge MUST be `not_started` (NEVER closed/skipped!).
  const closedPr = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: {
      number: 801,
      title: 'Aborted attempt',
      url: 'https://github.com/org/repo/pull/801',
      github_state: 'closed',
      draft: false,
      merged: false,
      closed_at: '2026-12-10T09:00:00Z',
      is_bot_pr: true,
      status: 'closed_unmerged',
      last_activity: '2026-12-10T09:00:00Z',
    },
    gate: passGate,
    mergeQueue: null,
    activePolicyMode: 'none',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: false, human_approvals_count: 0, changes_requested: false, sync_known: true, updated_at: '2026-12-10T08:50:00Z' },
    linkedBy: 'bot_source_issue',
  });
  const redevAfterClose = deriveIssueMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    issueRow: {
      number: 800,
      title: 'Redeveloping after closed PR',
      url: 'https://github.com/org/repo/issues/800',
      github_state: 'open',
      status: 'developing',
      development: { task_id: 't-redev-800', status: 'implementing', updated_at: '2026-12-10T10:00:00Z' },
      last_activity: '2026-12-10T10:00:00Z',
    },
    linkedPrs: [closedPr],
  });
  assert.equal(redevAfterClose.bucket, 'bot_working');
  assert.equal(redevAfterClose.stages[1].state, 'active');
  assert.equal(redevAfterClose.stages[1].label, '正在重新开发 PR');
  assert.equal(redevAfterClose.stages[2].state, 'not_started');
  assert.equal(redevAfterClose.stages[3].state, 'not_started');
  assert.equal(redevAfterClose.stages[4].state, 'not_started');
  assert.doesNotMatch(redevAfterClose.stages[4].label, /部分 PR 已合入/);

  // 6. Third-party bot PR (e.g. dependabot[bot] or metric_is_bot_pr=true without platform registration):
  //    is_external_bot=true, is_bot_pr=false, pr_origin='bot' (NEVER misclassified as 'human'!).
  const dependabotPr = derivePrMainline({
    repositoryId: '101',
    fullName: 'org/repo',
    prRow: {
      number: 802,
      title: 'chore(deps): bump vitest',
      url: 'https://github.com/org/repo/pull/802',
      github_state: 'open',
      draft: false,
      merged: false,
      is_bot_pr: false,
      metric_is_bot_pr: true,
      author_login: 'dependabot[bot]',
      head_sha: 'c'.repeat(40),
      status: 'reviewed',
      last_activity: '2026-12-10T11:00:00Z',
    },
    gate: passGate,
    mergeQueue: null,
    activePolicyMode: 'none',
    approvalEvaluation: null,
    humanReview: { formal_non_author_approved: false, human_approvals_count: 0, changes_requested: false, sync_known: true, updated_at: '2026-12-10T10:50:00Z' },
  });
  assert.equal(dependabotPr.is_bot_pr, false);
  assert.equal(dependabotPr.is_external_bot, true);
  assert.equal(dependabotPr.author_login, 'dependabot[bot]');
  const depMainline = standalonePrAsMainline('101', 'org/repo', dependabotPr, []);
  assert.equal(depMainline.pr_origin, 'bot');
  assert.equal(depMainline.is_bot_pr, false);
  assert.equal(depMainline.is_external_bot, true);
});

test('a development or review someone paused reads as paused on the mainline; a real block still reads as blocked', () => {
  const at = '2026-12-10T11:00:00Z', task = error_code => ({ task_id: 't-9', status: 'paused', error_code, updated_at: at });
  const gate = classifyCommitChecks([], { base_branch: 'main', configured: false, source: 'unconfigured', items: [] });
  const issue = tasks => deriveIssueMainline({ repositoryId: '101', fullName: 'org/repo', linkedPrs: [],
    issueRow: { number: 9, title: 'Nine', github_state: 'open', status: 'blocked', reason: '人工暂停', last_activity: at, ...tasks } });
  const pr = tasks => derivePrMainline({ repositoryId: '101', fullName: 'org/repo', gate, mergeQueue: null, activePolicyMode: 'none', approvalEvaluation: null,
    humanReview: { formal_non_author_approved: false, human_approvals_count: 0, changes_requested: false, sync_known: true, updated_at: at },
    prRow: { number: 10, title: 'Ten', github_state: 'open', draft: false, merged: false, is_bot_pr: true, head_sha: 'c'.repeat(40), status: 'blocked', reason: '人工暂停', last_activity: at, ...tasks } });
  const shown = item => [item.stages[1].state, item.stages[1].label, item.headline.now, item.headline.blocked_on, item.headline.waiting_on.label, item.headline.primary_action.label];
  const open = '打开已暂停的任务', wait = '等你决定是否继续';
  assert.deepEqual(shown(issue({ development: task('user_pause') })), ['waiting', '开发已暂停', '开发已由人工暂停', null, wait, open]);
  assert.deepEqual(shown(pr({ development: task('user_pause') })), ['waiting', '跟进修改已暂停', '跟进修改任务已由人工暂停', null, wait, open]);
  assert.equal(issue({ review: task('user_pause') }).headline.now, '评估已由人工暂停');
  assert.equal(pr({ review: task('user_pause') }).headline.now, 'PR 检视任务已由人工暂停');
  for (const item of [issue({ development: task('user_pause') }), pr({ development: task('user_pause') })]) assert.equal(item.bucket, 'needs_human');
  assert.deepEqual(shown(issue({ development: task('bot_pr_author_changed') })).slice(0, 4), ['blocked', '开发受阻', '开发或评估受阻', '人工暂停']);
  assert.deepEqual(shown(pr({ development: task('bot_pr_author_changed') })).slice(0, 3), ['blocked', '跟进修改受阻', '跟进修改任务受阻']);
});
