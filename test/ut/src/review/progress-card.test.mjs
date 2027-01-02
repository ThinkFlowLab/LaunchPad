// Unit tests for #49 S2: the single structured in-place progress card (whitelist fields, redaction, markers).
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractProgressCardSection, renderProgressCard, renderProgressSnapshot, upsertProgressCardSection } from '../../../../dist/review/pr-progress-card.js';
import { summaryComment } from '../../../../dist/github/text.js';

const base = {
  language: 'en', taskId: 'task-1', task: { status: 'running', result: {} },
  milestones: {
    plan: { conclusion: 'Split at every "="', decisions: [{ decision: 'Reuse splitOnce', reason: 'Simpler' }], changes: ['src/parse.js'], acceptance: ['unit test'] },
    completed: { changes: ['fix'], tests: ['npm test: 9 passed'] },
  },
  progress: {
    task_id: 'task-1', generated_at: '2026-12-19T00:00:00.000Z', elapsed_ms: 7000, running: true,
    stage: { key: 'verify', label: '本地验证' }, stages: [], current_action: null,
    files: { proposed: ['src/b.js'], changed: ['src/a.js'] },
    verification: { total: 1, passed: 0, failed: 1, running: 0, latest: [{ command: 'npm test', state: 'failed', exit_code: 1, at: null }] },
  },
  origin: 'https://console.example', redactor: { publicationPattern: /SECRET-[A-Z0-9]+/g },
};

test('progress card renders only structured stage/plan/scope/verification fields and a console link', () => {
  const card = renderProgressCard(base);
  assert.match(card, /^### Development progress card/);
  assert.match(card, /\*\*Stage\*\*: Local verification/);
  assert.match(card, /#### Plan[\s\S]*Split at every "="/);
  assert.match(card, /\*\*Decisions made on its own\*\*: Reuse splitOnce: Simpler/);
  assert.match(card, /#### Changed scope[\s\S]*`src\/a\.js`[\s\S]*`src\/b\.js`/);
  assert.match(card, /#### Verification[\s\S]*passed 0 \/ failed 1 \/ running 0/);
  assert.match(card, /`npm test` \(failed, exit 1\)/);
  assert.match(card, /\*\*Tests\*\*[\s\S]*- npm test: 9 passed/);
  assert.match(card, /\*\*Console\*\*: \[Open task progress\]\(https:\/\/console\.example\/#\/tasks\/task-1\)/);
  // Free-form task output, summaries or unknown fields are never rendered.
  assert.doesNotMatch(card, /PRIVATE|raw output|summary|unknowns/);
  // Redaction runs over dynamic text.
  const secret = renderProgressCard({ ...base, milestones: { plan: { conclusion: 'token SECRET-ABC123', changes: ['src/x.js'] } }, progress: { ...base.progress, files: { proposed: [], changed: ['SECRET-XYZ/x.js'] }, verification: { ...base.progress.verification, latest: [{ command: 'curl -H token SECRET-TOKEN', state: 'failed', exit_code: 1, at: null }] } } });
  assert.ok(!secret.includes('SECRET-ABC123') && !secret.includes('SECRET-XYZ') && !secret.includes('SECRET-TOKEN'));
  assert.match(secret, /\[REDACTED\]/);
});

test('the card and its snapshot say that no check ran instead of counting none as passed', () => {
  const progress = { ...base.progress, verification: { total: 0, passed: 0, failed: 0, running: 0, latest: [] } };
  for (const [language, sentence] of [['en', 'no test, type check, lint or build command on record'], ['zh', '没有测试、类型检查、lint 或构建命令的运行记录']]) {
    const card = renderProgressCard({ ...base, language, progress }), snapshot = renderProgressSnapshot({ language, taskId: 'task-1', progress }).join('\n');
    assert.ok(card.includes(sentence) && card.includes('npm test: 9 passed'), card);
    assert.ok(snapshot.includes(sentence), snapshot);
    assert.doesNotMatch(card + snapshot, /(passed|通过) 0/);
  }
});

test('progress card shows the frozen handoff notice, disappeared stopped details and localized Chinese labels', () => {
  const frozen = renderProgressCard({ ...base, language: 'zh', frozen: { prNumber: 12, url: 'https://github.invalid/pull/12#issuecomment-9' } });
  assert.match(frozen, /### 开发进度卡/);
  assert.match(frozen, /本卡已冻结并交接至 \[PR #12 进度卡\]\(https:\/\/github\.invalid\/pull\/12#issuecomment-9\)/);
  assert.match(frozen, /\*\*阶段\*\*：本地验证/);
  const stopped = renderProgressCard({ ...base, task: { status: 'failed', result: {} }, milestones: { stopped: { reason: 'blocked on API', human_action: 'pick an option' } } });
  assert.match(stopped, /\*\*Status\*\*: Stopped/);
  assert.match(stopped, /\*\*Reason\*\*: blocked on API/);
  assert.match(stopped, /\*\*What a person needs to do\*\*: pick an option/);
});

test('progress card shows partial delivery remaining items, blocked dependencies, next step and Refs/Closes status', () => {
  const partial = renderProgressCard({ ...base, milestones: { ...base.milestones,
    completed: { ...base.milestones.completed, delivery_status: 'partial', remaining_items: ['Wire mount'], blocked_by: ['#77'] } },
    prNumber: 12, issueNumber: 5, closingKeywordOk: null, pr: { number: 12, updated: false } });
  assert.match(partial, /\*\*Status\*\*: Partial pull request #12 opened/);
  assert.match(partial, /\*\*Delivery\*\*: Partial delivery \(in progress\)/);
  assert.match(partial, /\*\*Pull request\*\*: #12 · Refs #5/);
  assert.match(partial, /\*\*Remaining\*\*\n- Wire mount/);
  assert.match(partial, /\*\*Blocked by\*\*: #77/);
  assert.match(partial, /\*\*Next step\*\*: Wait for the blocking dependency to merge/);
  const complete = renderProgressCard({ ...base, milestones: { ...base.milestones,
    completed: { ...base.milestones.completed, delivery_status: 'complete' } },
    prNumber: 12, issueNumber: 5, closingKeywordOk: false, pr: { number: 12, updated: false } });
  assert.match(complete, /Pull request #12 opened \(missing Closes #5\)/);
  assert.match(complete, /#12 · Missing Closes #5/);
  assert.match(complete, /\*\*Next step\*\*: Add Closes #5 to the pull request body/);
  // Legacy completed milestones without delivery_status still render the fail-safe delivery section on a PR card.
  const undeclared = renderProgressCard({ ...base, milestones: { ...base.milestones, completed: { changes: ['fix'], tests: ['npm test'] } },
    prNumber: 12, issueNumber: 5, closingKeywordOk: null, pr: { number: 12, updated: false } });
  assert.match(undeclared, /\*\*Status\*\*: Partial pull request #12 opened/);
  assert.match(undeclared, /\*\*Delivery\*\*: Delivery declaration missing \(treated as incomplete\)/);
  assert.match(undeclared, /\*\*Pull request\*\*: #12\n/);
  assert.doesNotMatch(undeclared, /Refs #5/);
  assert.match(undeclared, /\*\*Next step\*\*: Confirm whether this pull request completes Issue #5/);
  assert.doesNotMatch(undeclared, /delivery_status|remaining_items/);
  // A PR-backed card with no completed milestone at all still explains the missing declaration and next step.
  const noCompleted = renderProgressCard({ ...base, milestones: { plan: base.milestones.plan },
    prNumber: 12, issueNumber: 5, closingKeywordOk: null, pr: { number: 12, updated: false } });
  assert.match(noCompleted, /\*\*Status\*\*: Partial pull request #12 opened/);
  assert.match(noCompleted, /\*\*Delivery\*\*: Delivery declaration missing \(treated as incomplete\)/);
  assert.match(noCompleted, /\*\*Pull request\*\*: #12\n/);
  assert.doesNotMatch(noCompleted, /Refs #5/);
  assert.match(noCompleted, /\*\*Next step\*\*: Confirm whether this pull request completes Issue #5/);
  assert.doesNotMatch(noCompleted, /delivery_status|remaining_items/);
});

test('marked card sections replace in place without disturbing other blocks and never duplicate', () => {
  const section = renderProgressCard(base);
  const marked = upsertProgressCardSection('', 'task-1', section);
  assert.equal(extractProgressCardSection(marked, 'task-1'), section);
  const review = `Review overview.\n\n<!-- dept-bot:review:1 -->`;
  const withCard = upsertProgressCardSection(review, 'task-1', section);
  assert.ok(withCard.startsWith('<!-- dept-bot:progress-card:task-1:start -->'));
  assert.ok(withCard.endsWith(review));
  const updated = upsertProgressCardSection(withCard, 'task-1', 'new card body');
  assert.equal(extractProgressCardSection(updated, 'task-1'), 'new card body');
  assert.equal(updated.split('dept-bot:progress-card:task-1:start').length - 1, 1);
  assert.ok(updated.endsWith(review));
  // A second task's card coexists as its own marked section.
  const two = upsertProgressCardSection(updated, 'task-2', 'other card');
  assert.equal(extractProgressCardSection(two, 'task-1'), 'new card body');
  assert.equal(extractProgressCardSection(two, 'task-2'), 'other card');
});

test('review summary comments render handed-off progress cards alongside existing blocks', () => {
  const card = `<!-- dept-bot:progress-card:task-1:start -->\n${renderProgressCard(base)}\n<!-- dept-bot:progress-card:task-1:end -->`;
  const body = summaryComment({ language: 'en', kind: 'pr', overview: 'No findings.', discussion: [], coverage: 'Reviewed commit: abc', resolved: [], human: [], progressCards: [card] });
  assert.ok(body.startsWith(card));
  assert.match(body, /No findings\./);
  assert.match(body, /Reviewed commit: abc/);
});

test('progress card and snapshot render canonical 5-stage delivery mainline, pure English without CJK, redaction, and fixed mainline URL (#608)', () => {
  const samplePr = {
    number: 88,
    draft: false,
    merged: false,
    github_state: 'open',
    gate: {
      configured: true,
      required: { total: 2, passed: 1, failed: 1, running: 0, pending: 0, missing: 0, skipped: 0, items: [] },
      other: { total: 0, passed: 0, failed: 0, running: 0, skipped: 0, items: [] },
    },
    review: {
      ai: { state: 'done', stale: false },
      human: { state: 'waiting', policy_enforced: false, evaluation_outcome: null, human_approvals_count: 0, missing_approvals: null },
    },
    merge_queue: null,
  };
  const sampleMainline = {
    object_type: 'issue',
    repository_id: '101',
    full_name: 'acme/app',
    number: 42,
    detail_url: '#/projects/101/delivery/issue/42',
    bucket: 'needs_human',
    merged: false,
    github_state: 'open',
    has_conflict: false,
    workflows_touched: false,
    pull_requests: [samplePr],
    linked_issues: [{ number: 42, title: 'Fix', url: null, linked_by: 'closing_keyword' }],
    delivery: null,
    stages: [
      { key: 'issue', title: 'Issue', state: 'done', label: '已启动开发', detail: null, stale: false, updated_at: null },
      { key: 'pr', title: 'PR', state: 'done', label: 'PR #88 已提交', detail: null, stale: false, updated_at: null },
      { key: 'gate', title: '门禁', state: 'failed', label: '必需检查 1 项失败', detail: null, stale: false, updated_at: null },
      { key: 'review', title: '检视', state: 'waiting', label: '待人工检视', detail: null, stale: false, updated_at: null },
      { key: 'merge', title: '合入', state: 'waiting', label: '等待前置卡点解除', detail: null, stale: false, updated_at: null },
    ],
    headline: {
      now: 'PR #88 必需检查失败',
      blocked_on: 'Gate / Merge 未通过（SECRET-LEAK99）',
      waiting_on: { actor: 'human', label: '等你处理失败检查', since: null },
      primary_action: { label: '查看 PR', href: 'https://github.com/acme/app/pull/88', kind: 'github' },
    },
  };

  // English PR card: structured English rendering with ZERO CJK characters!
  const enPrMainline = { ...sampleMainline, object_type: 'pr', number: 88, detail_url: '#/projects/101/delivery/pr/88' };
  const enPrCard = renderProgressCard({ ...base, repositoryId: '101', issueNumber: 42, prNumber: 88, mainline: enPrMainline });
  assert.doesNotMatch(enPrCard, /[\u4e00-\u9fff]/, 'English progress card must never contain CJK characters');
  assert.match(enPrCard, /\*\*Delivery mainline\*\*: ✓ Issue \(linked #42\) → ✓ PR \(PR #88 opened\) → ✕ Gate \(1 required failed\) → ◷ Review \(awaiting human review\) → ◷ Merge \(pending merge\)/);
  assert.match(enPrCard, /\*\*Mainline status\*\*: Required checks failed · \*\*Waiting on\*\*: Human \/ maintainer/);
  assert.ok(!enPrCard.includes('SECRET-LEAK99'), 'mainline strings on progress card must pass redactor');
  assert.match(
    enPrCard,
    /\*\*Console\*\*: \[Open task progress\]\(https:\/\/console\.example\/#\/tasks\/task-1\) · \[Delivery mainline\]\(https:\/\/console\.example\/#\/projects\/101\/delivery\/pr\/88\)/,
  );

  // English fallback URL when mainline is omitted on a PR card still prefers PR over Issue
  const enFallbackPrCard = renderProgressCard({ ...base, repositoryId: '101', issueNumber: 42, prNumber: 88, mainline: null });
  assert.match(enFallbackPrCard, /\[Delivery mainline\]\(https:\/\/console\.example\/#\/projects\/101\/delivery\/pr\/88\)/);

  // Chinese PR card preserves canonical Chinese labels, headline, blocker, and redaction
  const zhPrCard = renderProgressCard({ ...base, language: 'zh', repositoryId: '101', issueNumber: null, prNumber: 88, mainline: enPrMainline });
  assert.match(zhPrCard, /\*\*交付主线\*\*：✓ Issue（已启动开发） → ✓ PR（PR #88 已提交） → ✕ 门禁（必需检查 1 项失败） → ◷ 检视（待人工检视） → ◷ 合入（等待前置卡点解除）/);
  assert.match(zhPrCard, /\*\*主线状态\*\*：PR #88 必需检查失败 · \*\*卡点\*\*：Gate \/ Merge 未通过（\[REDACTED\]） · \*\*轮候\*\*：等你处理失败检查/);
  assert.ok(!zhPrCard.includes('SECRET-LEAK99'), 'Chinese mainline strings on progress card must pass redactor');
  assert.match(
    zhPrCard,
    /\*\*控制台过程\*\*：\[查看任务过程\]\(https:\/\/console\.example\/#\/tasks\/task-1\) · \[查看交付主线\]\(https:\/\/console\.example\/#\/projects\/101\/delivery\/pr\/88\)/,
  );

  const snapLines = renderProgressSnapshot({
    language: 'zh',
    taskId: 'task-1',
    progress: null,
    origin: 'https://console.example/',
    repositoryId: '101',
    issueNumber: 42,
    prNumber: 88,
    mainline: sampleMainline,
    redactor: base.redactor,
  });
  assert.equal(snapLines.length, 2);
  assert.match(snapLines[0], /\*\*交付主线\*\*：✓ Issue（已启动开发）/);
  assert.match(snapLines[0], /\*\*主线状态\*\*：PR #88 必需检查失败/);
  assert.equal(
    snapLines[1],
    '**控制台过程**：[查看任务过程](https://console.example/#/tasks/task-1) · [查看交付主线](https://console.example/#/projects/101/delivery/issue/42)',
  );

  const enSnapLines = renderProgressSnapshot({
    language: 'en',
    taskId: 'task-1',
    progress: null,
    origin: 'https://console.example/',
    repositoryId: '101',
    issueNumber: 42,
    prNumber: 88,
    mainline: sampleMainline,
    redactor: base.redactor,
  });
  assert.doesNotMatch(enSnapLines.join('\n'), /[\u4e00-\u9fff]/, 'English Issue progress snapshot must never contain CJK characters');

  // Multi-PR English Issue snapshot must pick the actual governing PR (failing #9461), NOT pull_requests[0] (passing #9460)!
  const passingPr9460 = {
    ...samplePr,
    number: 9460,
    bucket: 'waiting_ci_or_queue',
    last_activity: '2026-12-10T09:05:00Z',
    gate: {
      configured: true,
      required: { total: 1, passed: 1, failed: 0, running: 0, skipped: 0, missing: 0, items: [] },
      other: { total: 0, passed: 0, failed: 0, running: 0, skipped: 0, items: [] },
    },
  };
  const failingPr9461 = {
    ...samplePr,
    number: 9461,
    bucket: 'needs_human',
    last_activity: '2026-12-10T09:10:00Z',
    gate: {
      configured: true,
      required: { total: 1, passed: 0, failed: 1, running: 0, skipped: 0, missing: 0, items: [] },
      other: { total: 0, passed: 0, failed: 0, running: 0, skipped: 0, items: [] },
    },
  };
  const multiPrEnSnap = renderProgressSnapshot({
    language: 'en',
    taskId: 'task-1',
    progress: null,
    origin: 'https://console.example/',
    repositoryId: '101',
    issueNumber: 42,
    prNumber: 9460,
    mainline: { ...sampleMainline, pull_requests: [passingPr9460, failingPr9461] },
    redactor: base.redactor,
  }).join('\n');
  assert.doesNotMatch(multiPrEnSnap, /[\u4e00-\u9fff]/, 'multi-PR English Issue snapshot must contain no CJK');
  assert.match(multiPrEnSnap, /PR \(2 PRs\) → ✕ Gate \(1 required failed\)/, 'must read gate from governing PR #9461 rather than pull_requests[0]');
  assert.match(multiPrEnSnap, /\*\*Mainline status\*\*: Required checks failed/);
});
