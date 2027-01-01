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

test('terminal PR reviews distinguish pre-merge/pre-close final-commit reviews from older-commit reviews (#608)', () => {
  const sameCommitMerged = panel({
    pr: {
      number: 30,
      status: 'merged',
      merged: true,
      review: {
        task_id: 't-rev-30',
        status: 'succeeded',
        conclusion: 'ready_for_development',
        recommendation: 'Final commit looks good.',
        head_sha: 'c'.repeat(40),
        current_head_sha: 'c'.repeat(40),
        stale: true,
        stale_reason: 'pr_closed',
        updated_at: '2026-11-20T08:00:00Z',
      },
    },
    linked_issues: [],
    tasks: [],
    dispatch_events: [],
  });
  assert.match(sameCommitMerged, /合入前结论/);
  assert.doesNotMatch(sameCommitMerged, /旧版本结论/);
  assert.match(sameCommitMerged, /对应提交 ccccccc，该 PR 已合入/);

  const olderCommitMerged = panel({
    pr: {
      number: 31,
      status: 'merged',
      merged: true,
      review: {
        task_id: 't-rev-31',
        status: 'succeeded',
        conclusion: 'human_decision_required',
        human_action: '旧提交上需要决定',
        recommendation: 'Older commit note.',
        head_sha: 'a'.repeat(40),
        current_head_sha: 'b'.repeat(40),
        stale: true,
        stale_reason: 'pr_closed',
        updated_at: '2026-11-20T08:00:00Z',
      },
    },
    linked_issues: [],
    tasks: [],
    dispatch_events: [],
  });
  assert.match(olderCommitMerged, /旧版本结论/);
  assert.doesNotMatch(olderCommitMerged, /合入前结论/);
  assert.match(olderCommitMerged, /对应旧提交 aaaaaaa（最终提交 bbbbbbb），该 PR 已合入/);
  assert.match(olderCommitMerged, /当时指出：旧提交上需要决定/);

  const sameCommitClosed = panel({
    pr: {
      number: 32,
      status: 'closed_unmerged',
      merged: false,
      review: {
        task_id: 't-rev-32',
        status: 'succeeded',
        conclusion: 'ready_for_development',
        recommendation: 'Closed commit note.',
        head_sha: 'd'.repeat(40),
        current_head_sha: 'd'.repeat(40),
        stale: true,
        stale_reason: 'pr_closed',
        updated_at: '2026-11-20T08:00:00Z',
      },
    },
    linked_issues: [],
    tasks: [],
    dispatch_events: [],
  });
  assert.match(sameCommitClosed, /关闭前结论/);
  assert.doesNotMatch(sameCommitClosed, /旧版本结论/);
  assert.match(sameCommitClosed, /对应提交 ddddddd，该 PR 已关闭/);
});

test('completed delivery progress bucket (done) keeps pagination links active (#608)', async t => {
  const seenUrls = [];
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/workbench.js', 'static/overview.js', 'static/workspace.js'], (_method, url) => {
    seenUrls.push(url);
    if (url.startsWith('/api/board/delivery-progress?')) {
      const qs = new URLSearchParams(url.split('?')[1] || '');
      const off = Number(qs.get('offset') || 0);
      return [200, {
        items: [{
          repository_id: '101',
          full_name: 'org/repo',
          object_type: 'pr',
          number: 40 - off,
          title: `Merged PR #${40 - off}`,
          url: `https://github.com/org/repo/pull/${40 - off}`,
          detail_url: `#/projects/101/delivery/pr/${40 - off}`,
          github_state: 'closed',
          merged: true,
          merged_at: '2026-11-20T12:00:00Z',
          bucket: 'done',
          stages: [
            { key: 'issue', title: 'Issue', state: 'skipped', label: '无关联 Issue' },
            { key: 'pr', title: 'PR', state: 'done', label: 'PR 已合入' },
            { key: 'gate', title: '门禁', state: 'done', label: '已合入' },
            { key: 'review', title: '检视', state: 'done', label: '已合入' },
            { key: 'merge', title: '合入', state: 'done', label: '已合入' },
          ],
          headline: { now: 'PR 已合入', blocked_on: null, waiting_on: { actor: 'none', label: '已完成', since: null }, primary_action: null },
          pull_requests: [],
          linked_issues: [],
          last_activity: '2026-11-20T12:00:00Z',
        }],
        counts: { all: 25, needs_human: 0, bot_working: 0, waiting_ci_or_queue: 0, done: 25, high_risk_stale: 0, conflicted: 0, only_bot: 0 },
        total: 25,
        has_more: off + 20 < 25,
        limit: 20,
        offset: off,
        required_checks_configured: true,
        sampled_at: '2026-11-20T12:00:00Z',
      }];
    }
    if (url.startsWith('/api/repositories/101/role-board')) return [200, { roles: [], project: {} }];
    if (url.startsWith('/api/environments/101')) return [200, { environment: { state: 'ready' } }];
    if (url.startsWith('/api/repositories/101')) return [200, { policy: { enabled: true } }];
    return [200, {}];
  });
  page.run(`
    try { Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { return true; } }); } catch {}
    document.createTextNode = text => Object.assign(document.createElement('#text'), { textContent: String(text) });
    window.__pollTimers = [];
    const __origSetTimeout = setTimeout;
    setTimeout = (fn, ms, ...args) => { const id = __origSetTimeout(fn, ms, ...args); window.__pollTimers.push(id); return id; };
  `);
  t.after(() => page.run('current = null; for (const id of window.__pollTimers || []) clearTimeout(id);'));

  const settle = () => new Promise(r => setTimeout(r, 25));
  const [root1] = page.run(`(() => {
    me = { id: 'u1' };
    current = { id: '101', section: 'overview', item: 'delivery-progress.done' };
    location.hash = '#/projects/101/overview/delivery-progress.done';
    return workspaceOverview();
  })()`);
  await settle();
  const page1Links = root1.querySelectorAll('nav.console-inbox-paging a').map(a => ({ text: textOf(a).trim(), href: a.href }));
  assert.deepEqual(page1Links, [{ text: '下一页', href: '#/projects/101/overview/delivery-progress.done.20' }]);
  assert.ok(seenUrls.some(u => u.includes('/api/board/delivery-progress?') && u.includes('bucket=done') && u.includes('include_done=1') && u.includes('offset=0')));

  const [root2] = page.run(`(() => {
    current = { id: '101', section: 'overview', item: 'delivery-progress.done.20' };
    location.hash = '#/projects/101/overview/delivery-progress.done.20';
    return workspaceOverview();
  })()`);
  await settle();
  const page2Links = root2.querySelectorAll('nav.console-inbox-paging a').map(a => ({ text: textOf(a).trim(), href: a.href }));
  assert.deepEqual(page2Links, [{ text: '上一页', href: '#/projects/101/overview/delivery-progress.done' }]);
  assert.ok(seenUrls.some(u => u.includes('/api/board/delivery-progress?') && u.includes('bucket=done') && u.includes('include_done=1') && u.includes('offset=20')));
});
