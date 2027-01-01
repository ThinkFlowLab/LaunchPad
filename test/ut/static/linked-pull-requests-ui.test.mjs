import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

// The Issue detail's linked pull request block (#61): every PR linked by a closing keyword, with its state, diff, CI
// and merge state; when none is linked the block says so instead of guessing from a branch or a title.

const scripts = ['static/app.js', 'static/views.js', 'static/workspace.js'];
const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].join(' ');

const pr = (overrides = {}) => ({
  number: 12,
  title: 'fix: 修复登录',
  state: 'open',
  draft: false,
  author: 'alice',
  additions: 9,
  deletions: 3,
  changed_files: 2,
  head_sha: 'a'.repeat(40),
  base_ref: 'main',
  head_ref: 'fix-login',
  mergeable: true,
  mergeable_state: 'clean',
  url: 'https://github.com/acme/widgets/pull/12',
  linked_by: 'closing_keyword',
  updated_at: '2026-12-02T00:00:00Z',
  checks: { total: 1, passed: 1, failed: 0, running: 0 },
  ...overrides,
});

function panel(detail) {
  const page = loadConsole(scripts, () => [200, {}]);
  return textOf(page.run(`renderIssueChainPanel(${JSON.stringify(detail)}, 'r', 7)`));
}

test('the Issue detail shows each linked PR with its author, diff, CI and merge state', () => {
  const text = panel({
    issue: { number: 7 },
    linked_pull_requests_total: 2,
    linked_pull_requests_truncated: false,
    linked_pull_requests: [
      pr(),
      pr({ number: 13, title: 'feat: 新入口', state: 'merged', author: 'bob', additions: 40, deletions: 12, changed_files: 5, checks: null }),
    ],
    tasks: [],
    dispatch_events: [],
  });

  assert.match(text, /关联 PR（2）/);
  assert.match(text, /#12 fix: 修复登录/);
  assert.match(text, /@alice/);
  assert.match(text, /\+9 −3/);
  assert.match(text, /CI 1\/1 ✓/);
  assert.match(text, /可合并/);
  assert.match(text, /开放中/);
  assert.match(text, /#13 feat: 新入口/);
  assert.match(text, /已合并/);
  assert.match(text, /CI 未知/);
});

test('a draft PR and an unknown merge state are named as such, never assumed mergeable', () => {
  const text = panel({
    issue: { number: 7 },
    linked_pull_requests_total: 1,
    linked_pull_requests: [pr({ draft: true, mergeable: null, mergeable_state: 'unknown', checks: { total: 2, passed: 1, failed: 1, running: 0 } })],
    tasks: [],
    dispatch_events: [],
  });
  assert.match(text, /草稿/);
  assert.doesNotMatch(text, /可合并/);
  assert.match(text, /合并状态未知/);
  assert.match(text, /CI 1 失败/);
});

test('without a linked PR the block states the closing keyword rule, and a truncated list reports its total', () => {
  const empty = panel({ issue: { number: 7 }, linked_pull_requests_total: 0, linked_pull_requests: [], tasks: [], dispatch_events: [] });
  assert.match(empty, /关联 PR（0）/);
  assert.match(empty, /暂无关联 PR/);
  assert.match(empty, /closing keyword/);
  assert.match(empty, /不会根据分支名或标题猜测/);

  const truncated = panel({
    issue: { number: 7 },
    linked_pull_requests_total: 51,
    linked_pull_requests_truncated: true,
    linked_pull_requests: [pr()],
    tasks: [],
    dispatch_events: [],
  });
  assert.match(truncated, /关联 PR（显示 1 \/ 共 51 个）/);
});

test('PR detail omits the Issue-only linked PR block, marks stale reviews, and humanizes legacy task kinds (#608)', () => {
  const text = panel({
    pr: {
      number: 10,
      status: 'ready_for_human_review',
      bot_pr: { source_issue_number: 3, source_issue_url: 'https://github.com/acme/widgets/issues/3' },
      review: {
        task_id: 't-rev-1',
        status: 'succeeded',
        conclusion: 'human_decision_required',
        human_action: '请决定如何处理 gate 检查',
        recommendation: '较早提交上 gate 失败。',
        head_sha: 'aaaaaaa111111111111111111111111111111111',
        current_head_sha: 'bbbbbbb222222222222222222222222222222222',
        stale: true,
        stale_reason: 'newer_commit',
        updated_at: '2026-11-06T08:00:00Z',
      },
    },
    linked_issues: [{ number: 3, title: '出库数量超过库存', url: 'https://github.com/acme/widgets/issues/3', linked_by: 'bot_source_issue' }],
    tasks: [
      { id: 't-1', kind: 'review.pr', role_kind: 'review', status: 'succeeded', summary: 'review.pr #10', head_sha: 'aaaaaaa111111111111111111111111111111111', updated_at: '2026-11-06T08:00:00Z' },
      { id: 't-2', kind: 'development.issue', role_kind: 'development', status: 'pr_opened', summary: 'development.issue #3', updated_at: '2026-11-20T08:00:00Z' },
    ],
    dispatch_events: [{ id: 'ev-1', type: 'pull_request.synchronize', state: 'decided', decision: 'continue', summary: '', reason: '新提交已推送' }],
  });

  assert.doesNotMatch(text, /关联 PR（0）|暂无关联 PR/);
  assert.match(text, /关联 Issue（1）/);
  assert.match(text, /#3 出库数量超过库存/);
  assert.match(text, /旧版本结论/);
  assert.match(text, /对应旧提交 aaaaaaa（当前提交 bbbbbbb）/);
  assert.match(text, /当时指出：请决定如何处理 gate 检查/);
  assert.doesNotMatch(text, /需人工处理：请决定如何处理 gate 检查/);
  assert.match(text, /检视 PR #10/);
  assert.match(text, /开发 Issue #3/);
  assert.doesNotMatch(text, /review\.pr #10|development\.issue #3/);
  assert.match(text, /PR 推送新提交/);
});

test('merged and closed_unmerged PR rows render explicit terminal badges and timestamps (#608)', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  const mergedRow = page.run(`renderWorkbenchPrRow(${JSON.stringify({
    number: 24, title: 'Merged feature', status: 'merged', github_state: 'closed', merged: true,
    merged_at: '2026-11-20T12:00:00Z', reason: 'PR 已合入', last_activity: '2026-11-20T12:00:00Z',
  })}, { expanded: false, detail: null, loading: false, err: null, onToggle() {} })`);
  const mergedText = textOf(mergedRow);
  assert.match(mergedText, /已合入/);
  assert.match(mergedText, /合入于/);
  assert.doesNotMatch(mergedText, /等待 AI 检视|已关闭，未合入/);

  const closedRow = page.run(`renderWorkbenchPrRow(${JSON.stringify({
    number: 21, title: 'Closed unmerged PR', status: 'closed_unmerged', github_state: 'closed', merged: false,
    closed_at: '2026-11-19T09:00:00Z', reason: 'PR 已关闭，未合入', last_activity: '2026-11-19T09:00:00Z',
  })}, { expanded: false, detail: null, loading: false, err: null, onToggle() {} })`);
  const closedText = textOf(closedRow);
  assert.match(closedText, /已关闭，未合入/);
  assert.match(closedText, /关闭于/);
  assert.doesNotMatch(closedText, /等待 AI 检视|已合入/);
});
