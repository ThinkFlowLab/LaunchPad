import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const settle = () => new Promise(resolve => setTimeout(resolve, 25));
const walk = (node, visit) => {
  if (!node) return;
  visit(node);
  for (const child of node.children || []) walk(child, visit);
};
const textOf = (node) => {
  if (!node) return '';
  return [node.textContent || '', ...(node.children || []).map(textOf)].join(' ');
};
const findByTestId = (node, id) => {
  let hit = null;
  walk(node, cur => { if (!hit && cur.dataset?.testid === id) hit = cur; });
  return hit;
};
const anchors = (node) => {
  const found = [];
  walk(node, cur => { if (cur.tagName === 'A') found.push(cur); });
  return found;
};

const sampleGuardrails = {
  repository_id: '101',
  default_branch: 'main',
  sampled_at: '2026-12-12T12:00:00.000Z',
  high_risk_stale: {
    count: 1,
    sla_hours: 24,
    breached: true,
    pr_numbers: [42],
    items: [{ pr_number: 42, title: 'ci: release script', age_hours: 31.2, high_risk_reasons: ['CI/工作流配置: .github/workflows/release.yml'] }],
  },
  open_conflicts: {
    open_non_draft_count: 4,
    conflicted_count: 1,
    conflict_ratio_pct: 25,
    target_pct: 20,
    breached: true,
    pr_numbers: [42],
    items: [],
  },
  main_ci: {
    status: 'broken',
    broken_since: '2026-12-12T08:30:00.000Z',
    failing_workflows: ['Unit Checks'],
    last_green_at: '2026-12-12T06:00:00.000Z',
    red_duration_hours: 3.5,
    sla_hours: 2,
    breached: true,
  },
};

test('deliveryEntryTarget routes published projects to matching public-board tabs and falls back safely when unpublished', () => {
  const page = loadConsole(['static/app.js', 'static/views.js'], () => [200, {}]);
  const res = JSON.parse(JSON.stringify(page.run(`(() => ({
    tabs: {
      ready_to_merge: publicBoardTabForMetric('ready_to_merge'),
      review_round_trip: publicBoardTabForMetric('review_round_trip'),
      ai_review_dismissal: publicBoardTabForMetric('ai_review_dismissal'),
      ci_first_pass: publicBoardTabForMetric('ci_first_pass'),
      main_ci: publicBoardTabForMetric('main_ci'),
      other: publicBoardTabForMetric('unknown_metric'),
    },
    publishedPrs: deliveryEntryTarget('101', 'https://boards.example.test/boards/acme/app/', { tab: 'prs' }),
    publishedCi: deliveryEntryTarget('101', 'https://boards.example.test/boards/acme/app/#stale', { tab: 'ci' }),
    publishedUnknownTab: deliveryEntryTarget('101', 'https://boards.example.test/boards/acme/app/', { tab: 'invalid' }),
    unpublishedBoardSettings: deliveryEntryTarget('101', null, { tab: 'prs', fallback: 'board_settings' }),
    unpublishedOverview: deliveryEntryTarget('101', '', { tab: 'overview', fallback: 'overview' }),
    unsafeProtocol: deliveryEntryTarget('101', 'javascript:alert(1)', { tab: 'ci', fallback: 'board_settings' }),
  }))()`)));

  assert.deepEqual(res.tabs, {
    ready_to_merge: 'prs',
    review_round_trip: 'prs',
    ai_review_dismissal: 'prs',
    ci_first_pass: 'ci',
    main_ci: 'ci',
    other: 'overview',
  });
  assert.deepEqual(res.publishedPrs, { href: 'https://boards.example.test/boards/acme/app/#prs', external: true });
  assert.deepEqual(res.publishedCi, { href: 'https://boards.example.test/boards/acme/app/#ci', external: true });
  assert.deepEqual(res.publishedUnknownTab, { href: 'https://boards.example.test/boards/acme/app/#overview', external: true });
  assert.deepEqual(res.unpublishedBoardSettings, { href: '#/projects/101/integrations?tab=board', external: false });
  assert.deepEqual(res.unpublishedOverview, { href: '#/projects/101/overview', external: false });
  assert.deepEqual(res.unsafeProtocol, { href: '#/projects/101/integrations?tab=board', external: false });
});

test('collaboration workbench renders top delivery guardrails strip pointing main CI to public board or board settings', async () => {
  let publicBoardUrl = 'https://boards.example.test/boards/acme/app/';
  const observedUrls = [];
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/workbench.js'], (_method, path) => {
    if (path.startsWith('/api/repositories/101/workbench')) {
      return [200, {
        repository: { id: '101', full_name: 'acme/app', enabled: true },
        can_write_tasks: true,
        revision: 'rev1',
        public_board_url: publicBoardUrl,
        counts: { decisions: 0, human_reviews: 1, bot_prs_ready: 1, human_prs_reviewed: 0, running: 0, queued: 0, slots: 2, blockers: 0 },
        decisions: [],
        human_reviews: {
          bot_prs: [
            {
              id: 'pr:101:42', repository_id: '101', full_name: 'acme/app', number: 42,
              title: 'ci: release script', url: 'https://github.com/acme/app/pull/42', is_bot_pr: true,
              status: 'ready_for_human_review', review_tier: 'ci_passed', workflows_touched: true,
              is_high_risk: true, high_risk_stale: true, high_risk_sla_hours: 24, age_hours: 31.2,
              high_risk_reasons: ['CI/工作流配置: .github/workflows/release.yml'],
              has_conflict: true, mergeable_state: 'dirty',
            },
          ],
          human_prs: [],
        },
        running: [],
        queued: [],
        queued_total: 0,
        recent_activity: { items: [], counts: {}, total: 0, has_more: false },
        blockers: [],
        blockers_total: 0,
        delivery_guardrails: sampleGuardrails,
      }];
    }
    return [200, {}];
  });
  const win = page.run('window');

  const container = win.document.createElement('div');
  container.isConnected = true;
  const ctrl = win.createCollaborationWorkbenchController({
    repositoryId: '101',
    container,
    alive: () => true,
    onPublicBoardUrl: url => observedUrls.push(url),
  });
  await ctrl.loadFull();
  await settle();

  const guardBar = findByTestId(container, 'workbench-delivery-guardrails');
  assert.ok(guardBar, 'top delivery guardrails strip should render on collaboration board');
  const guardText = textOf(guardBar);
  assert.ok(guardText.includes('红灯 3 小时 30 分钟'));
  assert.ok(guardText.includes('1 个滞留告警'));
  assert.ok(guardText.includes('25%'));

  const mainCi = findByTestId(container, 'wb-guard-main-ci');
  assert.equal(mainCi.href, 'https://boards.example.test/boards/acme/app/#ci');
  assert.equal(mainCi.target, '_blank');
  assert.equal(mainCi.rel, 'noopener');
  assert.equal(findByTestId(container, 'wb-guard-high-risk').href, '#/projects/101/overview/delivery-progress?high_risk=1');
  assert.equal(findByTestId(container, 'wb-guard-conflicts').href, '#/projects/101/overview/delivery-progress?conflicted=1');

  const boardText = textOf(container);
  assert.ok(boardText.includes('高风险滞留'));
  assert.ok(boardText.includes('有合并冲突'));

  // Unpublished repository falls back cleanly to project board settings without target=_blank.
  publicBoardUrl = null;
  await ctrl.loadFull();
  await settle();
  const mainCiFallback = findByTestId(container, 'wb-guard-main-ci');
  assert.equal(mainCiFallback.href, '#/projects/101/integrations?tab=board');
  assert.equal(mainCiFallback.target, undefined);
  assert.deepEqual(observedUrls, ['https://boards.example.test/boards/acme/app/', null]);
});

test('cross-repo delivery snapshot table links published repos to public board and unpublished repos to project overview', async () => {
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
    if (path.startsWith('/api/pr-metrics/cross-repo-snapshot')) {
      return [200, {
        totals: { repositories: 2, breached: 1, attention: 0, healthy: 1, merged_7d: 5, reverts_7d: 0, reverts_30d: 0, high_risk_stale_total: 0, main_ci_red_repos: 0, nightly_breached_repos: 0 },
        repositories: [
          {
            repository_id: '101', full_name: 'acme/app', default_branch: 'main', health_status: 'breached', breach_count: 1,
            merged_7d: 3, merge_p50_hours: 4, merge_p90_hours: 12, merge_p90_breached: false,
            reverts_7d_count: 0, reverts_7d_rate_per_1k: 0, reverts_30d_count: 0, reverts_30d_rate_per_1k: 0,
            fix_forward_30d_count: 0, revert_attention: false, revert_breached: false,
            high_risk_stale_count: 0, high_risk_stale_breached: false,
            open_non_draft_count: 2, conflicted_count: 0, conflict_ratio_pct: 0, conflict_breached: false,
            main_ci_status: 'healthy', main_ci_red_hours: 0, main_ci_breached: false,
            nightly_count: 0, primary_nightly: null, release_last_tag: null, release_cadence_days: null, release_overdue_days: null, release_breached: false,
            formal_approved_rate_pct: 80, human_approved_rate_pct: 60, ai_approved_rate_pct: 20,
            public_board_url: 'https://boards.example.test/boards/acme/app/',
          },
          {
            repository_id: '202', full_name: 'acme/web', default_branch: 'main', health_status: 'healthy', breach_count: 0,
            merged_7d: 2, merge_p50_hours: 3, merge_p90_hours: 9, merge_p90_breached: false,
            reverts_7d_count: 0, reverts_7d_rate_per_1k: 0, reverts_30d_count: 0, reverts_30d_rate_per_1k: 0,
            fix_forward_30d_count: 0, revert_attention: false, revert_breached: false,
            high_risk_stale_count: 0, high_risk_stale_breached: false,
            open_non_draft_count: 1, conflicted_count: 0, conflict_ratio_pct: 0, conflict_breached: false,
            main_ci_status: 'healthy', main_ci_red_hours: 0, main_ci_breached: false,
            nightly_count: 0, primary_nightly: null, release_last_tag: null, release_cadence_days: null, release_overdue_days: null, release_breached: false,
            formal_approved_rate_pct: 100, human_approved_rate_pct: 100, ai_approved_rate_pct: 0,
            public_board_url: null,
          },
        ],
      }];
    }
    return [200, {}];
  });
  page.run(`
    tab = 'projects';
    renderVersion = 1;
    projectListViewMode = 'delivery';
  `);
  await page.run('renderCrossRepoDeliverySnapshot(1)');
  await settle();

  const table = findByTestId(page.$('rows'), 'cross-repo-delivery-table');
  assert.ok(table);
  const links = anchors(table);
  assert.equal(links.length, 2);
  assert.equal(links[0].href, 'https://boards.example.test/boards/acme/app/#overview');
  assert.equal(links[0].target, '_blank');
  assert.equal(links[0].rel, 'noopener');
  assert.equal(links[1].href, '#/projects/202/overview');
  assert.equal(links[1].target, undefined);
  assert.ok(links.every(a => !String(a.href).includes('/overview/delivery')));
});

test('project checkup crosslink points to published public board or board settings according to publish state and permissions', async () => {
  let overviewPayload = {
    repository_full_name: 'acme/app',
    permissions: { can_write_tasks: true, can_configure: true },
    settings: { enabled: true, target_scores: {}, revision: 1 },
    latest_run: null,
    active_run: null,
    trend: [],
    goals: [],
    finding_states: [],
    public_board_url: 'https://boards.example.test/boards/acme/app/',
    delivery_health: { health_status: 'breached', breaches: [{ severity: 'breach' }] },
  };
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/overview.js'], (_method, path) => {
    if (path === '/api/repositories/101/overview') return [200, overviewPayload];
    return [200, {}];
  });
  const win = page.run('window');
  win.document.createDocumentFragment = () => win.document.createElement('div');
  win.document.createTextNode = text => Object.assign(win.document.createElement('#text'), { textContent: String(text) });
  assert.equal(win.createDeliveryMetricsTabController, undefined);
  assert.equal(win.createDeliveryHealthDashboard, undefined);

  const container = win.document.createElement('section');
  container.isConnected = true;
  const ctrl = win.createCaretakingOverviewController({
    repositoryId: '101',
    container,
    alive: () => true,
  });
  await ctrl.loadFull();
  await settle();

  let boardLink = findByTestId(container, 'overview-delivery-board-link');
  assert.ok(boardLink);
  assert.equal(boardLink.href, 'https://boards.example.test/boards/acme/app/#overview');
  assert.equal(boardLink.target, '_blank');
  assert.equal(boardLink.rel, 'noopener');
  assert.ok(textOf(boardLink).includes('打开公开看板 →'));

  // Unpublished + configurable admin -> 配置公开看板 →
  overviewPayload = { ...overviewPayload, public_board_url: null, permissions: { can_write_tasks: true, can_configure: true } };
  await ctrl.loadFull();
  await settle();
  boardLink = findByTestId(container, 'overview-delivery-board-link');
  assert.equal(boardLink.href, '#/projects/101/integrations?tab=board');
  assert.equal(boardLink.target, undefined);
  assert.ok(textOf(boardLink).includes('配置公开看板 →'));

  // Unpublished + read-only viewer -> 查看公开看板设置 →
  overviewPayload = { ...overviewPayload, public_board_url: null, permissions: { can_write_tasks: false, can_configure: false } };
  await ctrl.loadFull();
  await settle();
  boardLink = findByTestId(container, 'overview-delivery-board-link');
  assert.equal(boardLink.href, '#/projects/101/integrations?tab=board');
  assert.ok(textOf(boardLink).includes('查看公开看板设置 →'));
});

test('project overview primary navigation renders strictly 3 tabs and redirects retired overview/delivery and overview/ops routes', async (t) => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/workbench.js', 'static/overview.js', 'static/workspace.js'], (_method, path) => {
    if (path.startsWith('/api/repositories/101/workbench')) {
      return [200, {
        repository: { id: '101', full_name: 'acme/app', enabled: true },
        can_write_tasks: true,
        revision: 'rev1',
        public_board_url: 'https://boards.example.test/boards/acme/app/',
        counts: { decisions: 0, human_reviews: 0, running: 0, queued: 0, slots: 2, blockers: 0 },
        decisions: [],
        human_reviews: { bot_prs: [], human_prs: [] },
        running: [],
        queued: [],
        queued_total: 0,
        recent_activity: { items: [], counts: {}, total: 0, has_more: false },
        blockers: [],
        blockers_total: 0,
        delivery_guardrails: sampleGuardrails,
      }];
    }
    if (path === '/api/environments/101') return [200, { environment: { state: 'running' } }];
    if (path === '/api/repositories/101') return [200, { policy: { enabled: true } }];
    return [200, {}];
  });
  page.run(`
    try { Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { return true; } }); } catch {}
    document.createDocumentFragment = () => document.createElement('div');
    document.createTextNode = text => Object.assign(document.createElement('#text'), { textContent: String(text) });
    window.__pollTimers = [];
    const __origSetTimeout = setTimeout;
    setTimeout = (fn, ms, ...args) => { const id = __origSetTimeout(fn, ms, ...args); window.__pollTimers.push(id); return id; };
    me = { id: 'admin', role: 'super_admin' };
    current = { id: '101', section: 'overview', item: null };
    location.hash = '#/projects/101/overview';
  `);
  t.after(() => page.run('current = null; for (const id of window.__pollTimers || []) clearTimeout(id);'));

  assert.deepEqual(JSON.parse(JSON.stringify(page.run("normalizeProjectHash('#/projects/101/overview/delivery')"))), { hash: '#/projects/101/overview' });
  assert.deepEqual(JSON.parse(JSON.stringify(page.run("normalizeProjectHash('#/projects/101/overview/delivery?window=30d&metric=ci_first_pass')"))), { hash: '#/projects/101/overview' });
  assert.deepEqual(JSON.parse(JSON.stringify(page.run("normalizeProjectHash('#/projects/101/overview/ops')"))), { hash: '#/projects/101/overview' });
  assert.deepEqual(JSON.parse(JSON.stringify(page.run("parseWorkbenchRoute('delivery')"))), { view: 'workbench', subview: null, group: 'all', offset: 0 });
  assert.deepEqual(JSON.parse(JSON.stringify(page.run("parseWorkbenchRoute('ops')"))), { view: 'workbench', subview: null, group: 'all', offset: 0 });

  const [root] = page.run('workspaceOverview()');
  await settle();
  const tabs = root.querySelectorAll('.workbench-tabs [data-workbench-view]');
  assert.deepEqual(tabs.map(t => t.dataset.workbenchView), ['workbench', 'delivery', 'health']);
  assert.equal(findByTestId(root, 'project-delivery-metrics'), null);
  const allLinks = anchors(root);
  assert.ok(allLinks.every(a => !/\/overview\/delivery(?:$|\?)/.test(String(a.href))), 'no dead overview/delivery links in workspace overview');
  const quickBoard = allLinks.find(a => a.classList.contains('workbench-quick-link') && a.href.startsWith('https://boards.example.test/'));
  assert.ok(quickBoard, 'footer quick link upgrades to published public board');
  assert.equal(quickBoard.href, 'https://boards.example.test/boards/acme/app/#overview');
  assert.equal(quickBoard.target, '_blank');
});
