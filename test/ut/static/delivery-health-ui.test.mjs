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
    unpublishedTasks: deliveryEntryTarget('101', '', { tab: 'overview', fallback: 'tasks' }),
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
  assert.deepEqual(res.unpublishedTasks, { href: '#/projects/101/tasks', external: false });
  assert.deepEqual(res.unsafeProtocol, { href: '#/projects/101/integrations?tab=board', external: false });
});

test('cross-repo delivery snapshot table links published repos to public board and unpublished repos to the project’s tasks', async () => {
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
  assert.equal(links[1].href, '#/projects/202/tasks');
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
