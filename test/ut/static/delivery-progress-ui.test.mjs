import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].join(' ');
const findAll = (node, pred, out = []) => {
  if (!node) return out;
  if (pred(node)) out.push(node);
  for (const child of node.children || []) findAll(child, pred, out);
  return out;
};
const findByTestId = (node, id) => findAll(node, n => n.dataset?.testid === id)[0] || null;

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

  // Multi-PR Issue with Bot + Human PR shows `Bot + 人类 PR`, marks governing PR, and renders per-PR 5-stage mini tracks on expand
  const multiPrItem = makeSampleMainline({
    pr_origin: 'mixed',
    governing_pr_number: 9125,
    pull_requests: [
      { ...item.pull_requests[0], stages: item.stages },
      {
        ...item.pull_requests[0],
        number: 9128,
        title: 'fix: maintainer polish',
        url: 'https://github.com/openJiuwen-ai/DigitalMate/pull/9128',
        detail_url: '#/projects/101/delivery/pr/9128',
        is_bot_pr: false,
        author_login: 'alice',
        linked_by: 'closing_keyword',
        shared_with_issues: [],
        stages: item.stages.map(s => ({ ...s, state: s.key === 'merge' ? 'not_started' : 'done', label: s.key === 'merge' ? '待合入' : '已完成' })),
      },
    ],
  });
  const multiRow = page.run(`renderDeliveryProgressRow(${JSON.stringify(multiPrItem)}, { expanded: true, detail: ${JSON.stringify({ ...detail, item: multiPrItem })}, loading: false, err: null, onToggle: () => {} })`);
  const multiText = textOf(multiRow);
  assert.match(multiText, /Bot \+ 人类 PR/);
  assert.match(multiText, /人类 PR · @alice/);
  assert.match(multiText, /当前主线主导/);
  assert.equal(findAll(multiRow, n => n.dataset?.testid === 'dm-pr-mini-track').length, 2, 'multi-PR cards each display a compact 5-stage track');
  assert.equal(findAll(multiRow, n => n.classList?.contains('dm-linked-pr-chip') && n.classList?.contains('is-governing')).length, 1, 'governing PR chip is highlighted');

  // Standalone human PR shows purple PR chip, `人类 PR · @alice`, and gray `not_started` stage
  const humanPrRow = page.run(`renderDeliveryProgressRow(${JSON.stringify(makeSampleMainline({
    object_type: 'pr',
    number: 9200,
    detail_url: '#/projects/101/delivery/pr/9200',
    is_bot_pr: false,
    pr_origin: 'human',
    governing_pr_number: 9200,
    stages: [
      { key: 'issue', title: 'Issue', state: 'skipped', label: '无关联 Issue', detail: null, stale: false, updated_at: null },
      { key: 'pr', title: 'PR', state: 'done', label: 'PR #9200 已提交', detail: null, stale: false, updated_at: null },
      { key: 'gate', title: '门禁', state: 'not_started', label: '草稿待触发', detail: null, stale: false, updated_at: null },
      { key: 'review', title: '检视', state: 'not_started', label: '草稿待转正', detail: null, stale: false, updated_at: null },
      { key: 'merge', title: '合入', state: 'not_started', label: '草稿待转正', detail: null, stale: false, updated_at: null },
    ],
    pull_requests: [{ ...item.pull_requests[0], number: 9200, is_bot_pr: false, author_login: 'alice' }],
  }))}, { expanded: false, detail: null, loading: false, err: null, onToggle: () => {} })`);
  assert.equal(humanPrRow.dataset.prOrigin, 'human');
  assert.match(textOf(humanPrRow), /人类 PR · @alice/);
  assert.equal(findAll(humanPrRow, n => n.dataset?.stageState === 'not_started').length, 3);

  // Third-party bot PR (dependabot[bot]) renders `外部 Bot · @dependabot[bot]`, NEVER `人类 PR` and NEVER platform-bot tooltip!
  const extBotRow = page.run(`renderDeliveryProgressRow(${JSON.stringify(makeSampleMainline({
    object_type: 'pr',
    number: 9201,
    detail_url: '#/projects/101/delivery/pr/9201',
    is_bot_pr: false,
    is_external_bot: true,
    pr_origin: 'bot',
    governing_pr_number: 9201,
    pull_requests: [{ ...item.pull_requests[0], number: 9201, is_bot_pr: false, is_external_bot: true, author_login: 'dependabot[bot]' }],
  }))}, { expanded: true, detail: ${JSON.stringify({
    ...detail,
    item: makeSampleMainline({
      object_type: 'pr',
      number: 9201,
      detail_url: '#/projects/101/delivery/pr/9201',
      is_bot_pr: false,
      is_external_bot: true,
      pr_origin: 'bot',
      governing_pr_number: 9201,
      pull_requests: [{ ...item.pull_requests[0], number: 9201, is_bot_pr: false, is_external_bot: true, author_login: 'dependabot[bot]' }],
    }),
  })}, loading: false, err: null, onToggle: () => {} })`);
  const extText = textOf(extBotRow);
  assert.match(extText, /外部 Bot · @dependabot\[bot\]/);
  assert.doesNotMatch(extText, /人类 PR/);
  const extBadge = findAll(extBotRow, n => n.dataset?.externalBot === '1')[0];
  assert.ok(extBadge, 'renders external bot origin badge');
  assert.doesNotMatch(extBadge.title || '', /平台 Bot/);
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
        counts: {
          all: 25, needs_human: 10, bot_working: 5, waiting_ci_or_queue: 10, done: 3,
          high_risk_stale: 1, conflicted: 2, gate_failed: 3, in_queue: 1, only_bot: 4,
          type_all: 25, type_issue: 18, type_pr: 7,
          origin_all: 25, origin_bot: 4, origin_human: 11, origin_no_pr: 10,
        },
        total: 25,
        has_more: off + 20 < 25,
        limit: 20,
        offset: off,
        sort: 'priority',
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

  // Verify quick-filter segmented controls (type + origin), focus pills, and sort control exist and trigger API query params
  assert.equal(findAll(root, n => Boolean(n.dataset?.deliveryType)).length, 3);
  assert.equal(findAll(root, n => Boolean(n.dataset?.deliveryOrigin)).length, 4);
  assert.ok(findAll(root, n => n.dataset?.deliveryFilter === 'gate_failed')[0]);
  assert.ok(findAll(root, n => n.dataset?.deliveryFilter === 'in_queue')[0]);
  assert.ok(findAll(root, n => Boolean(n.dataset?.deliverySort))[0]);
  const clearBtn = findAll(root, n => Boolean(n.dataset?.deliveryClear))[0];
  assert.ok(clearBtn && clearBtn.hidden, 'clear button stays hidden when no secondary filter is active');

  findAll(root, n => n.dataset?.deliveryOrigin === 'human')[0].click();
  await settle();
  assert.ok(seenUrls.some(u => u.includes('origin=human')), 'origin=human forwarded to API');
  assert.equal(clearBtn.hidden, false, 'clear button appears once secondary filter is active');
  clearBtn.click();
  await settle();
  assert.equal(clearBtn.hidden, true, 'clear button hides after resetting filters');
});

test('deliveryDetailSection skips redundant DOM replacement on unchanged 5s polls and preserves stage/checks fold state across data updates', async t => {
  let titleVersion = 1;
  let unconfiguredOtherChecks = false;
  const baseItem = makeSampleMainline({
    bucket: 'needs_human',
    pull_requests: [
      {
        ...makeSampleMainline().pull_requests[0],
        gate: {
          ...makeSampleMainline().pull_requests[0].gate,
          configured: false,
          config_source: 'unconfigured',
          all_failed: 1,
        },
      },
    ],
  });
  const makeDetail = () => ({
    item: {
      ...baseItem,
      title: `Support incremental batcher v${titleVersion}`,
      pull_requests: [
        {
          ...baseItem.pull_requests[0],
          gate: {
            ...baseItem.pull_requests[0].gate,
            configured: !unconfiguredOtherChecks,
            config_source: unconfiguredOtherChecks ? 'unconfigured' : 'manual',
            all_failed: 1,
          },
        },
      ],
    },
    stage_history: [
      { key: 'issue', title: 'Issue 分诊与讨论', tasks: [{ id: 't-i1', kind: 'review.issue', role_kind: 'review', status: 'succeeded', summary: 'review.issue #9124', updated_at: '2026-12-10T08:05:00Z' }], dispatch_events: [] },
      { key: 'pr', title: 'PR 开发与修订', tasks: [{ id: 't-p1', kind: 'development.issue', role_kind: 'development', status: 'pr_opened', summary: `开发 Issue #9124 v${titleVersion}`, updated_at: '2026-12-10T08:30:00Z' }], dispatch_events: [] },
    ],
    tasks_total: 2,
    dispatch_events_total: 0,
  });

  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/workspace.js'], (_method, url) => {
    if (url === '/api/board/delivery-progress/101/issue/9124') return [200, makeDetail()];
    return [200, {}];
  });
  page.run(`
    try { Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { return true; } }); } catch {}
    document.createTextNode = text => Object.assign(document.createElement('#text'), { textContent: String(text) });
    window.__capturePoll = fn => { window.__polls.push(fn); return window.__polls.length; };
    window.__polls = [];
    setTimeout = (fn, ms) => (ms === 5000 ? window.__capturePoll(fn) : 0);
  `);
  t.after(() => page.run('current = null;'));

  const settle = () => new Promise(r => setTimeout(r, 20));
  const [root] = page.run(`(() => {
    me = { id: 'u1' };
    current = { id: '101', section: 'delivery', item: 'issue/9124' };
    location.hash = '#/projects/101/delivery/issue/9124';
    return deliveryDetailSection();
  })()`);
  await settle();

  const prFoldBefore = findAll(root, n => n.dataset?.stageHistory === 'pr')[0];
  const otherFoldBefore = findAll(root, n => n.dataset?.otherChecksFold === '9125')[0];
  assert.ok(prFoldBefore && otherFoldBefore, 'renders stage-history and other-checks folds');
  assert.equal(Boolean(prFoldBefore.open), false);
  assert.equal(Boolean(otherFoldBefore.open), false);

  // User opens the PR stage-history fold and the other-checks fold.
  prFoldBefore.open = true;
  for (const fn of prFoldBefore.listeners.toggle || []) fn({ type: 'toggle', target: prFoldBefore });
  otherFoldBefore.open = true;
  for (const fn of otherFoldBefore.listeners.toggle || []) fn({ type: 'toggle', target: otherFoldBefore });

  // Poll 1: unchanged payload -> MUST keep the exact same DOM node open without rebuilding bodyHost.
  assert.equal(page.run('window.__polls.length'), 1, 'schedules 5s background poll');
  page.run('window.__polls.shift()()');
  await settle();
  const prFoldAfterUnchanged = findAll(root, n => n.dataset?.stageHistory === 'pr')[0];
  assert.equal(prFoldAfterUnchanged, prFoldBefore, 'unchanged poll keeps exact same stage-history DOM node');
  assert.equal(Boolean(prFoldAfterUnchanged.open), true, 'stage-history fold stays open after unchanged poll');

  // Poll 2: payload changes (new title + task summary) -> re-renders fresh content while preserving open folds!
  titleVersion = 2;
  unconfiguredOtherChecks = true;
  page.run('window.__polls.shift()()');
  await settle();
  assert.match(textOf(root), /Support incremental batcher v2/, 'renders updated detail title');
  const prFoldAfterUpdate = findAll(root, n => n.dataset?.stageHistory === 'pr')[0];
  const otherFoldAfterUpdate = findAll(root, n => n.dataset?.otherChecksFold === '9125')[0];
  assert.equal(Boolean(prFoldAfterUpdate.open), true, 'stage-history fold stays open after data-changed poll');
  assert.equal(Boolean(otherFoldAfterUpdate.open), true, 'other-checks fold stays open after data-changed poll');

  // User explicitly closes the default-open other-checks fold; a subsequent update keeps it closed!
  otherFoldAfterUpdate.open = false;
  for (const fn of otherFoldAfterUpdate.listeners.toggle || []) fn({ type: 'toggle', target: otherFoldAfterUpdate });
  titleVersion = 3;
  page.run('window.__polls.shift()()');
  await settle();
  assert.match(textOf(root), /Support incremental batcher v3/);
  assert.equal(Boolean(findAll(root, n => n.dataset?.otherChecksFold === '9125')[0].open), false, 'explicitly closed default-open fold stays closed across updates');
  assert.equal(Boolean(findAll(root, n => n.dataset?.stageHistory === 'pr')[0].open), true, 'stage-history fold remains open');
});

test('workspaceOverview delivery list preserves unaffected expanded rows and inner stage-history folds across sibling toggles and updates', async t => {
  let row1Title = 'First delivery item v1';
  let row2Title = 'Second delivery item v1';
  const base = makeSampleMainline();
  const makeItems = () => [
    { ...base, number: 9124, title: row1Title, detail_url: '#/projects/101/delivery/issue/9124', count_key: 'issue:101:9124' },
    { ...base, number: 9125, title: row2Title, detail_url: '#/projects/101/delivery/issue/9125', count_key: 'issue:101:9125' },
  ];
  const makeDetail = (num, title) => ({
    item: { ...base, number: num, title, detail_url: `#/projects/101/delivery/issue/${num}`, count_key: `issue:101:${num}` },
    stage_history: [
      { key: 'pr', title: 'PR 开发与修订', tasks: [{ id: `t-p-${num}`, kind: 'development.issue', role_kind: 'development', status: 'pr_opened', summary: `开发 Issue #${num}`, updated_at: '2026-12-10T08:30:00Z' }], dispatch_events: [] },
    ],
    tasks_total: 1,
    dispatch_events_total: 0,
  });

  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/workbench.js', 'static/overview.js', 'static/workspace.js'], (_method, url) => {
    if (url.startsWith('/api/board/delivery-progress?')) {
      return [200, {
        items: makeItems(),
        counts: { all: 2, needs_human: 2, bot_working: 0, waiting_ci_or_queue: 0, done: 0, high_risk_stale: 0, conflicted: 0, gate_failed: 2, in_queue: 0, only_bot: 2, type_all: 2, type_issue: 2, type_pr: 0, origin_all: 2, origin_bot: 2, origin_human: 0, origin_no_pr: 0 },
        total: 2, has_more: false, limit: 20, offset: 0, sort: 'priority',
        required_checks_configured: true, required_checks_source: 'manual', sampled_at: '2026-12-10T10:00:00.000Z',
      }];
    }
    if (url === '/api/board/delivery-progress/101/issue/9124') return [200, makeDetail(9124, row1Title)];
    if (url === '/api/board/delivery-progress/101/issue/9125') return [200, makeDetail(9125, row2Title)];
    if (url.startsWith('/api/repositories/101/role-board')) return [200, { roles: [], project: {} }];
    if (url.startsWith('/api/environments/101')) return [200, { environment: { state: 'ready' } }];
    if (url.startsWith('/api/repositories/101')) return [200, { policy: { enabled: true } }];
    return [200, {}];
  });
  page.run(`
    try { Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { return true; } }); } catch {}
    document.createTextNode = text => Object.assign(document.createElement('#text'), { textContent: String(text) });
    window.__polls = [];
    setTimeout = (fn, ms) => (ms === 5000 ? window.__polls.push(fn) : 0);
  `);
  t.after(() => page.run('current = null;'));

  const settle = () => new Promise(r => setTimeout(r, 25));
  const [root] = page.run(`(() => {
    me = { id: 'u1' };
    current = { id: '101', section: 'overview', item: 'delivery-progress' };
    location.hash = '#/projects/101/overview/delivery-progress';
    return workspaceOverview();
  })()`);
  await settle();

  // Expand Row #9124 and open its inner PR stage-history fold.
  findAll(root, n => n.dataset?.deliveryToggle === 'issue:9124')[0].click();
  await settle();
  const row1Before = findAll(root, n => n.dataset?.deliveryRow === 'issue:9124')[0];
  const row1FoldBefore = findAll(row1Before, n => n.dataset?.stageHistory === 'pr')[0];
  assert.ok(row1FoldBefore, 'renders inner stage-history fold in expanded row');
  row1FoldBefore.open = true;
  for (const fn of row1FoldBefore.listeners.toggle || []) fn({ type: 'toggle', target: row1FoldBefore });

  // Expanding sibling Row #9125 must reuse Row #9124 DOM node intact!
  findAll(root, n => n.dataset?.deliveryToggle === 'issue:9125')[0].click();
  await settle();
  assert.equal(findAll(root, n => n.dataset?.deliveryRow === 'issue:9124')[0], row1Before, 'toggling sibling row keeps Row #9124 DOM node untouched');
  assert.equal(Boolean(findAll(row1Before, n => n.dataset?.stageHistory === 'pr')[0].open), true);

  // Background poll where only Row #9125 changed must STILL reuse Row #9124 DOM node untouched!
  row2Title = 'Second delivery item v2';
  page.run('window.__polls.shift()()');
  await settle();
  assert.match(textOf(root), /Second delivery item v2/);
  assert.equal(findAll(root, n => n.dataset?.deliveryRow === 'issue:9124')[0], row1Before, 'sibling update keeps Row #9124 DOM node untouched');
  assert.equal(Boolean(findAll(row1Before, n => n.dataset?.stageHistory === 'pr')[0].open), true);

  // Background poll where Row #9124 itself changed re-renders Row #9124 while preserving its open stage-history fold!
  row1Title = 'First delivery item v2';
  page.run('window.__polls.shift()()');
  await settle();
  const row1After = findAll(root, n => n.dataset?.deliveryRow === 'issue:9124')[0];
  assert.match(textOf(row1After), /First delivery item v2/);
  assert.equal(Boolean(findAll(row1After, n => n.dataset?.stageHistory === 'pr')[0].open), true, 'Row #9124 stage-history fold stays open after self-update');
});
