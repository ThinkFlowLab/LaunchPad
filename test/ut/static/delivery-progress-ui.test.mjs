import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].join(' ');
const findByTestId = (node, id) => {
  if (!node) return null;
  if (node.dataset?.testid === id) return node;
  for (const child of node.children || []) {
    const found = findByTestId(child, id);
    if (found) return found;
  }
  return null;
};

function makeSampleMainline(overrides = {}) {
  return {
    repository_id: '101',
    full_name: 'openJiuwen-ai/DigitalMate',
    object_type: 'issue',
    number: 9124,
    title: 'Support incremental batcher across 2 stages',
    url: 'https://github.com/openJiuwen-ai/DigitalMate/issues/9124',
    detail_url: '#/projects/101/delivery/issue/9124',
    github_state: 'open',
    merged: false,
    merged_at: null,
    closed_at: null,
    bucket: 'needs_human',
    waiting_since: '2026-12-10T08:00:00.000Z',
    last_activity: '2026-12-10T10:00:00.000Z',
    is_bot_pr: true,
    is_high_risk: false,
    high_risk_stale: false,
    has_conflict: false,
    workflows_touched: false,
    count_key: 'issue:101:9124',
    stages: [
      { key: 'issue', title: 'Issue', state: 'done', label: '分步交付中', detail: '部分交付 · 剩余 1 项', stale: false, updated_at: '2026-12-10T08:00:00.000Z' },
      { key: 'pr', title: 'PR', state: 'done', label: '已开 PR #9125', detail: null, stale: false, updated_at: '2026-12-10T08:30:00.000Z' },
      { key: 'gate', title: '门禁', state: 'failed', label: '必需检查 1 项失败', detail: 'Gate / Merge', stale: false, updated_at: '2026-12-10T09:00:00.000Z' },
      { key: 'review', title: '检视', state: 'waiting', label: '待人工检视与批准', detail: '审批策略影子模式仅供参考', stale: true, updated_at: '2026-12-10T09:10:00.000Z' },
      { key: 'merge', title: '合入', state: 'waiting', label: '待合入', detail: null, stale: false, updated_at: null },
    ],
    headline: {
      now: '必需门禁 Gate / Merge 失败',
      blocked_on: '必需检查失败：Gate / Merge',
      waiting_on: { actor: 'human', label: '等你排查门禁失败', since: '2026-12-10T09:00:00.000Z' },
      primary_action: { label: '查看失败检查', href: 'https://ci.example/merge', kind: 'github' },
    },
    delivery: { status: 'partial', declared: true, remaining_items: ['补齐阶段二重试回退'], blocked_by: [], closing_keyword: false },
    pull_requests: [
      {
        number: 9125,
        title: 'feat: stage 1 batcher',
        url: 'https://github.com/openJiuwen-ai/DigitalMate/pull/9125',
        detail_url: '#/projects/101/delivery/pr/9125',
        github_state: 'open',
        draft: false,
        merged: false,
        merged_at: null,
        closed_at: null,
        is_bot_pr: true,
        head_sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        base_branch: 'main',
        linked_by: 'bot_source_issue',
        shared_with_issues: [9126],
        workflows_touched: false,
        has_conflict: false,
        high_risk_stale: false,
        is_high_risk: false,
        diff_files_count: 6,
        gate: {
          base_branch: 'main',
          configured: true,
          config_source: 'manual',
          required: {
            total: 2,
            passed: 1,
            failed: 1,
            running: 0,
            skipped: 0,
            missing: 0,
            items: [
              { check_key: 'status:Gate / Merge', name: 'Gate / Merge', kind: 'status', outcome: 'failed', status: 'completed', conclusion: 'failure', details_url: 'https://ci.example/merge', updated_at: '2026-12-10T09:00:00.000Z', required: true },
              { check_key: 'status:Gate / L1', name: 'Gate / L1', kind: 'status', outcome: 'passed', status: 'completed', conclusion: 'success', details_url: 'https://ci.example/l1', updated_at: '2026-12-10T08:55:00.000Z', required: true },
            ],
          },
          other: {
            total: 2,
            passed: 1,
            failed: 0,
            running: 0,
            skipped: 1,
            missing: 0,
            items: [
              { check_key: 'check:lint', name: 'lint', kind: 'check', outcome: 'passed', status: 'completed', conclusion: 'success', details_url: null, updated_at: '2026-12-10T08:50:00.000Z', required: false },
              { check_key: 'check:docs', name: 'docs', kind: 'check', outcome: 'skipped', status: 'completed', conclusion: 'skipped', details_url: null, updated_at: '2026-12-10T08:50:00.000Z', required: false },
            ],
          },
          all_passed: 2,
          all_failed: 1,
          all_running: 0,
          all_skipped: 1,
        },
        review: {
          ai: {
            state: 'done',
            label: 'AI 检视需人工决定',
            detail: '旧提交上需要决定',
            conclusion: 'human_decision_required',
            human_action: '确认缓存上限',
            task_id: 't-rev-9125',
            head_sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            current_head_sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            stale: true,
            stale_reason: 'head_moved',
            updated_at: '2026-12-10T08:40:00.000Z',
          },
          human: {
            state: 'unknown',
            label: '未知 / 未同步',
            detail: '审批策略影子模式仅供参考（参考需 2 人，当前 0 人）',
            approval_policy_mode: 'shadow',
            policy_enforced: false,
            evaluation_outcome: 'unsatisfied',
            required_approvals: 2,
            qualifying_approvals: 0,
            missing_approvals: 2,
            formal_non_author_approved: false,
            human_approvals_count: 0,
            changes_requested: false,
            sync_known: false,
            updated_at: null,
          },
        },
        merge_queue: {
          repository_id: '101',
          pr_number: 9125,
          source: 'launchpad',
          base_branch: 'main',
          state: 'queued',
          position: 2,
          locked_head_sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          reason: null,
          updated_at: '2026-12-10T09:12:00.000Z',
        },
      },
    ],
    linked_issues: [],
    ...overrides,
  };
}

test('projectRoute, normalizeProjectHash, and formatDocumentTitle support fixed mainline detail URLs and legacy bookmark redirects', () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/workspace.js']);
  const routeIssue = JSON.parse(JSON.stringify(page.run("projectRoute('#/projects/101/delivery/issue/9124')")));
  assert.deepEqual(routeIssue, { id: '101', section: 'delivery', item: 'issue/9124' });

  const routePr = JSON.parse(JSON.stringify(page.run("projectRoute('#/projects/101/delivery/pr/9125')")));
  assert.deepEqual(routePr, { id: '101', section: 'delivery', item: 'pr/9125' });

  assert.deepEqual(JSON.parse(JSON.stringify(page.run("normalizeProjectHash('#/projects/101/delivery')"))), { hash: '#/projects/101/overview/delivery-progress' });
  assert.deepEqual(JSON.parse(JSON.stringify(page.run("normalizeProjectHash('#/projects/101/overview/objects')"))), { hash: '#/projects/101/overview/delivery-progress' });
  assert.deepEqual(JSON.parse(JSON.stringify(page.run("normalizeProjectHash('#/projects/101/overview/issues.needs_human')"))), { hash: '#/projects/101/overview/delivery-progress.needs_human' });
  assert.deepEqual(JSON.parse(JSON.stringify(page.run("normalizeProjectHash('#/projects/101/overview/prs?filter=high_risk_stale')"))), { hash: '#/projects/101/overview/delivery-progress?high_risk=1' });
  assert.deepEqual(JSON.parse(JSON.stringify(page.run("normalizeProjectHash('#/projects/101/overview/prs.merged')"))), { hash: '#/projects/101/overview/delivery-progress.done' });
  assert.deepEqual(JSON.parse(JSON.stringify(page.run("normalizeProjectHash('#/projects/101/basic?focus=required-checks')"))), { hash: '#/projects/101/basic', focus: 'required-checks' });
});

test('renderDeliveryProgressRow and renderDeliveryChainPanel render 5 stages, required vs collapsed checks, AI/Human 2-column shadow review, and merge queue card', () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/workspace.js']);
  page.run(`document.createTextNode = text => Object.assign(document.createElement('#text'), { textContent: String(text) });`);
  const item = makeSampleMainline();
  const detail = {
    item,
    stage_history: [
      { key: 'issue', title: 'Issue', tasks: [{ id: 't-i1', kind: 'review.issue', role_kind: 'review', status: 'succeeded', summary: 'review.issue #9124', updated_at: '2026-12-10T08:05:00Z' }], dispatch_events: [] },
      { key: 'pr', title: 'PR', tasks: [{ id: 't-p1', kind: 'development.issue', role_kind: 'development', status: 'pr_opened', summary: '开发 Issue #9124', updated_at: '2026-12-10T08:30:00Z' }], dispatch_events: [] },
      { key: 'gate', title: '门禁', tasks: [], dispatch_events: [] },
      { key: 'review', title: '检视', tasks: [], dispatch_events: [] },
      { key: 'merge', title: '合入', tasks: [], dispatch_events: [] },
    ],
    tasks_total: 2,
    dispatch_events_total: 0,
  };

  const row = page.run(`renderDeliveryProgressRow(${JSON.stringify(item)}, { expanded: true, detail: ${JSON.stringify(detail)}, loading: false, err: null, onToggle: () => {} })`);
  const fullText = textOf(row);
  assert.match(fullText, /#9124/);
  assert.match(fullText, /PR #9125/);
  assert.match(fullText, /同 PR 关联 #9126/);
  assert.match(fullText, /部分交付/);
  assert.match(fullText, /Gate \/ Merge/);
  assert.match(fullText, /Status/);
  assert.match(fullText, /其他检查（2 项：1 通过 · 1 跳过）/);
  assert.match(fullText, /旧版本结论/);
  assert.match(fullText, /当时指出：确认缓存上限/);
  assert.match(fullText, /影子模式 · 仅供参考/);
  assert.match(fullText, /未知 \/ 未同步/);
  assert.match(fullText, /平台合并队列/);
  assert.match(fullText, /排队第 2 位/);
  assert.match(fullText, /补齐阶段二重试回退/);
  assert.doesNotMatch(fullText, /delivery_status|remaining_items/);

  // Human-readable queue reason (no raw CI_FAILURE) & merged matching-commit stage pill has no false 「旧版本结论」
  const mergedItem = makeSampleMainline({
    stages: item.stages.map(s => (s.key === 'review' ? { ...s, state: 'done', label: '已合入', detail: '合入前结论', stale: false } : s)),
    pull_requests: [
      {
        ...item.pull_requests[0],
        head_sha: 'cccccccccccccccccccccccccccccccccccccccc',
        merge_queue: {
          repository_id: '101',
          pr_number: 9125,
          source: 'github_native',
          base_branch: 'main',
          state: 'removed',
          position: null,
          locked_head_sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          reason: 'CI_FAILURE',
          updated_at: '2026-12-10T09:12:00.000Z',
        },
      },
    ],
  });
  const mergedRow = page.run(`renderDeliveryProgressRow(${JSON.stringify(mergedItem)}, { expanded: true, detail: ${JSON.stringify({ ...detail, item: mergedItem })}, loading: false, err: null, onToggle: () => {} })`);
  const mergedText = textOf(mergedRow);
  assert.match(mergedText, /旧提交曾移出队列/);
  assert.match(mergedText, /队列必需检查未通过/);
  assert.doesNotMatch(mergedText, /CI_FAILURE/);
});

test('workspaceOverview on overview/delivery-progress collapses flow stats by default, shows required-checks hint, and paginates', async t => {
  const seenUrls = [];
  const sampleItem = makeSampleMainline();
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/workbench.js', 'static/overview.js', 'static/workspace.js'], (_method, url) => {
    seenUrls.push(url);
    if (url.startsWith('/api/board/delivery-progress?')) {
      const qs = new URLSearchParams(url.split('?')[1] || '');
      const off = Number(qs.get('offset') || 0);
      return [200, {
        items: [{ ...sampleItem, number: 9124 - off }],
        counts: { all: 25, needs_human: 10, bot_working: 5, waiting_ci_or_queue: 10, done: 3, high_risk_stale: 1, conflicted: 2, only_bot: 4 },
        total: 25,
        has_more: off + 20 < 25,
        limit: 20,
        offset: off,
        required_checks_configured: false,
        required_checks_source: 'unconfigured',
        sampled_at: '2026-12-10T10:00:00.000Z',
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
  const [root] = page.run(`(() => {
    me = { id: 'u1' };
    current = { id: '101', section: 'overview', item: 'delivery-progress' };
    location.hash = '#/projects/101/overview/delivery-progress';
    return workspaceOverview();
  })()`);
  await settle();

  const flowFold = findByTestId(root, 'objects-flow-fold');
  assert.ok(flowFold, 'renders collapsed Issue & PR trend fold');
  assert.equal(Boolean(flowFold.open), false, 'trend stats fold is collapsed by default');
  assert.ok(!seenUrls.some(u => u.includes('issue-pr-flow')), 'does not fetch flow stats until expanded');

  const hint = findByTestId(root, 'delivery-required-checks-hint');
  assert.ok(hint && !hint.hidden, 'shows unconfigured required-checks hint banner');

  const pageLinks = root.querySelectorAll('nav.console-inbox-paging a').map(a => ({ text: textOf(a).trim(), href: a.href }));
  assert.deepEqual(pageLinks, [{ text: '下一页', href: '#/projects/101/overview/delivery-progress.all.20' }]);
});
