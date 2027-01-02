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

test('projectRoute and normalizeProjectHash support fixed mainline detail URLs and the required-checks focus', () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/workspace.js']);
  const routeIssue = JSON.parse(JSON.stringify(page.run("projectRoute('#/projects/101/delivery/issue/9124')")));
  assert.deepEqual(routeIssue, { id: '101', section: 'delivery', item: 'issue/9124' });

  const routePr = JSON.parse(JSON.stringify(page.run("projectRoute('#/projects/101/delivery/pr/9125')")));
  assert.deepEqual(routePr, { id: '101', section: 'delivery', item: 'pr/9125' });

  assert.deepEqual(JSON.parse(JSON.stringify(page.run("normalizeProjectHash('#/projects/101/basic?focus=required-checks')"))), { hash: '#/projects/101/basic', focus: 'required-checks' });
});

test('renderDeliveryChainPanel renders 5 stages, required vs collapsed checks, AI/Human 2-column shadow review, and merge queue card', () => {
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

  const panel = value => page.run(`renderDeliveryChainPanel(${JSON.stringify(value)}, '101')`);
  const row = panel(detail);
  const fullText = textOf(row);
  assert.match(fullText, /PR #9125/);
  assert.match(fullText, /同时关联 #9126/);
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
  const mergedRow = panel({ ...detail, item: mergedItem });
  const mergedText = textOf(mergedRow);
  assert.match(mergedText, /旧提交曾移出队列/);
  assert.match(mergedText, /队列必需检查未通过/);
  assert.doesNotMatch(mergedText, /CI_FAILURE/);

  // An Issue with a bot PR and a human PR names each PR's author, marks the governing one and draws a 5-stage mini track per PR.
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
  const multiRow = panel({ ...detail, item: multiPrItem });
  const multiText = textOf(multiRow);
  assert.match(multiText, /人类 PR · @alice/);
  assert.match(multiText, /当前主线主导/);
  assert.equal(findAll(multiRow, n => n.dataset?.testid === 'dm-pr-mini-track').length, 2, 'multi-PR cards each display a compact 5-stage track');

  // A human PR of its own names its author and keeps the stages it has not reached gray.
  const humanPrRow = panel({ ...detail, item: makeSampleMainline({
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
  }) });
  assert.match(textOf(humanPrRow), /人类 PR · @alice/);
  assert.equal(findAll(humanPrRow, n => n.dataset?.stageState === 'not_started').length, 3);

  // Third-party bot PR (dependabot[bot]) renders `外部 Bot · @dependabot[bot]`, NEVER `人类 PR` and NEVER platform-bot tooltip!
  const extBotRow = panel({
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
  });
  const extText = textOf(extBotRow);
  assert.match(extText, /外部 Bot · @dependabot\[bot\]/);
  assert.doesNotMatch(extText, /人类 PR/);
  const extBadge = findAll(extBotRow, n => n.dataset?.externalBot === '1')[0];
  assert.ok(extBadge, 'renders external bot origin badge');
  assert.doesNotMatch(extBadge.title || '', /平台 Bot/);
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
