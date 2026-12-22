import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
const byTestId = (root, id) => {
  let hit = null;
  walk(root, node => { if (!hit && node.dataset?.testid === id) hit = node; });
  return hit;
};
const anchors = (root) => {
  const found = [];
  walk(root, node => { if (node.tagName === 'A') found.push(node); });
  return found;
};

const headline = {
  window: { name: '30d', days: 30, from: '2026-11-19T04:00:00.000Z', to: '2026-12-19T04:00:00.000Z', baseline_from: '2026-10-20T04:00:00.000Z', baseline_to: '2026-11-19T04:00:00.000Z' },
  merged_current: 12, merged_baseline: 14, sufficient: true, rollback_escape: false,
  metrics: [
    { key: 'ready_to_merge', value: 6, baseline: 8, unit: 'hours', direction: 'lower_is_better', ratio: 0.75, status: 'green', sample_count: 12, baseline_sample_count: 14, details: { p90_hours: 10, baseline_p90_hours: 12 } },
    { key: 'review_round_trip', value: 3, baseline: 2.5, unit: 'hours', direction: 'lower_is_better', ratio: 1.2, status: 'yellow', sample_count: 12, baseline_sample_count: 14, details: { round_trip_hours: 2, baseline_round_trip_hours: 2, rounds_p95: 2, baseline_rounds_p95: 2 } },
    { key: 'ai_review_dismissal', value: 25, baseline: 10, unit: 'pct', direction: 'lower_is_better', ratio: 2.5, status: 'red', sample_count: 8, baseline_sample_count: 9, details: { adoption_rate_pct: 75, baseline_adoption_rate_pct: 90, must_fix_resolution_rate_pct: 80 } },
    { key: 'ci_first_pass', value: 80, baseline: 90, unit: 'pct', direction: 'higher_is_better', ratio: 1.125, status: 'yellow', sample_count: 5, baseline_sample_count: 6, details: { rerun_waste_rate_pct: 10, baseline_rerun_waste_rate_pct: 5 } },
  ],
};

test('efficiency dashboard renders four health lamps per project and deep-links each lamp to the 30d delivery metric', async () => {
  const snapshot = {
    repositories: [
      { repository_id: '101', full_name: 'acme/app', headline },
      { repository_id: '202', full_name: 'acme/web', headline: { ...headline, merged_current: 4, merged_baseline: 3, sufficient: false, metrics: headline.metrics.map(m => ({ ...m, status: 'gray', ratio: null })) } },
    ],
  };
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/workbench.js', 'static/efficiency.js'], (method, path) => {
    if (path === '/api/pr-metrics/cross-repo-snapshot?window=30d') return [200, snapshot];
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  page.run(`
    try { Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { return true; } }); } catch {}
    me = { id: 'admin', role: 'super_admin' };
    tab = 'efficiency'; renderVersion = 1; location.hash = '#/efficiency';
  `);
  await page.run('renderEfficiencyPage(1)');
  await settle();
  assert.deepEqual(page.requests, ['GET /api/pr-metrics/cross-repo-snapshot?window=30d']);
  const root = page.$('console-page');
  const cards = [];
  walk(root, node => { if (node.dataset?.testid === 'efficiency-project-card') cards.push(node); });
  assert.equal(cards.length, 2);
  assert.ok(textOf(root).includes('数据不足：30 天已合 PR 需达到 10 个（当前 4，基线 3）'));
  const lamps = anchors(cards[0]).filter(a => a.dataset.metricKey);
  assert.deepEqual(lamps.map(a => a.dataset.metricKey), ['ready_to_merge', 'review_round_trip', 'ai_review_dismissal', 'ci_first_pass']);
  assert.equal(lamps[0].href, '#/projects/101/overview/delivery?window=30d&metric=ready_to_merge');
  assert.equal(lamps[2].dataset.status, 'red');
  const deliveryLink = anchors(cards[0]).find(a => a.dataset.testid === 'efficiency-project-delivery-link');
  assert.equal(deliveryLink.href, '#/projects/101/overview/delivery?window=30d');
});

test('command palette groups follow the fixed order, cap each group at 5 and total at 20, and only search provided permission-scoped data', () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/command-palette.js'], () => [200, {}]);
  const res = JSON.parse(JSON.stringify(page.run(`(() => {
    const repositories = Array.from({ length: 7 }, (_, i) => ({ id: String(100 + i), full_name: 'acme/repo-' + i }));
    const tasks = Array.from({ length: 6 }, (_, i) => ({ id: 'task-' + i, kind: 'development.issue', status: 'implementing', object_number: 10 + i, summary: '进行中任务 ' + i, repository_id: '100', full_name: 'acme/repo-0' }));
    const decisions = Array.from({ length: 3 }, (_, i) => ({ id: 'dec-' + i, task_id: 'task-dec-' + i, source_type: 'issue', object_number: 20 + i, title: '待决定 ' + i, repository_id: '100', full_name: 'acme/repo-0' }));
    const humanReviews = Array.from({ length: 3 }, (_, i) => ({ repository_id: '100', full_name: 'acme/repo-0', number: 30 + i, title: '待检视 ' + i, is_bot_pr: i % 2 === 0 }));
    const groups = buildCommandPaletteGroups({ repositories, tasks, decisions, humanReviews });
    const ordered = filterCommandPaletteGroups(groups, '');
    const search = filterCommandPaletteGroups(groups, 'repo-3');
    const unknown = filterCommandPaletteGroups(groups, 'no-such-result-xyz');
    return {
      order: ordered.map(g => g.key),
      counts: ordered.map(g => g.items.length),
      total: ordered.reduce((n, g) => n + g.items.length, 0),
      search: search.map(g => [g.key, g.items.map(i => i.title)]),
      unknown,
    };
  })()`)));
  assert.deepEqual(res.order, ['commands', 'projects', 'tasks', 'actions', 'efficiency']);
  assert.ok(res.counts.every(n => n <= 5), JSON.stringify(res.counts));
  assert.ok(res.total <= 20);
  assert.deepEqual(res.search[0][0], 'projects');
  assert.ok(res.search.some(([, titles]) => titles.some(title => title.includes('repo-3'))));
  assert.deepEqual(res.unknown, []);
});

test('plain-language labels stay intact while the glossary technical details block is removed from settings and receipt pages', async () => {
  const scripts = [
    'static/i18n.js',
    'static/app.js',
    'static/views.js',
    'static/project.js',
    'static/settings.js',
    'static/management.js',
    'static/workspace.js',
    'static/release.js',
    'static/knowledge.js',
  ];
  const page = loadConsole(scripts, (method, path) => {
    if (path === '/api/repositories/101/manager') {
      return [200, { manager: { prompt: { revision: 1 }, mention_names: [], events: { 'issue.labels': [], 'pull_request.labels': [] } } }];
    }
    if (path.startsWith('/api/tasks?')) return [200, { summary: { active: 0 }, tasks: [] }];
    return [200, {}];
  });
  const res = JSON.parse(JSON.stringify(page.run(`(() => ({
    technicalDetailsType: typeof technicalDetails,
    technicalTermOriginalsType: typeof technicalTermOriginals,
    zhNav: i18nMessages['zh-CN']['settings.nav.installations'],
    enNav: i18nMessages.en['settings.nav.installations'],
    zhCeiling: i18nMessages['zh-CN']['taskCreate.error.capability_ceiling'],
    enCeiling: i18nMessages.en['taskCreate.error.capability_ceiling'],
    zhReceipt: i18nMessages['zh-CN']['taskCreate.receipt_aria'],
  }))()`)));
  assert.equal(res.technicalDetailsType, 'undefined');
  assert.equal(res.technicalTermOriginalsType, 'undefined');
  assert.equal(res.zhNav, '项目接入');
  assert.equal(res.enNav, 'Connections');
  assert.ok(res.zhCeiling.includes('权限上限'));
  assert.ok(res.enCeiling.includes('permission limits'));
  assert.equal(res.zhReceipt, '创建任务确认记录');

  // Project settings keeps the real project-tech-info fold and no longer appends a technical-details glossary.
  page.run(`
    const nativeCreateElement = document.createElement;
    document.createElement = tag => {
      const el = nativeCreateElement(tag);
      if (el.tagName === 'FORM') Object.defineProperty(el, 'elements', { get() {
        const controls = el.querySelectorAll('input, select, textarea').filter(control => control.name);
        const named = Object.assign([...controls], {});
        for (const name of new Set(controls.map(control => control.name))) {
          const radios = controls.filter(control => control.name === name && control.type === 'radio');
          named[name] = radios.length ? { value: (radios.find(radio => radio.checked) || {}).value || '' } : controls.find(control => control.name === name);
        }
        return named;
      } });
      return el;
    };
    me = { id: 'u-admin', role: 'super_admin', csrf_token: 'csrf' };
    current = {
      id: '101',
      section: 'basic',
      canConfigure: true,
      repository: { id: '101', full_name: 'acme/app', owner_id: '10', account_id: 'acc-1' },
      account: { id: 'acc-1', name: 'bot-app' },
      installed: { id: '101', owner_login: 'acme', installation_id: '9', installed: true },
      policy: {
        enabled: true,
        capability_ceiling: 'review_only',
        auto_merge_policy: 'disallow',
        base_branch: 'main',
        review_label: '',
        development_label: 'ai:dev',
        developing_label: '',
        needs_human_label: '',
      },
      environment: { observation: { status: 'available', state: 'running' }, environment: { computer: { cpus: 2, memory_mb: 2048 } } },
      rules: {},
      models: [],
    };
  `);
  const projectBodyNode = page.run("projectBody('basic')");
  await settle();
  assert.equal(byTestId(projectBodyNode, 'technical-details'), null);
  assert.equal(projectBodyNode.querySelector('.technical-details'), null);
  assert.ok(!textOf(projectBodyNode).includes('技术详情（Technical details）'));
  assert.ok(byTestId(projectBodyNode, 'project-tech-info'));

  // System settings no longer appends a technical-details glossary at the bottom of settings pages.
  page.run(`
    settingsCards.access = async () => [card('系统设置测试卡片')];
    location.hash = '#/settings/access';
    renderVersion = 1;
  `);
  await page.run('renderSettings(1)');
  const settingsPanel = page.$('settings-panel');
  assert.equal(byTestId(settingsPanel, 'technical-details'), null);
  assert.equal(settingsPanel.querySelector('.technical-details'), null);
  assert.ok(!textOf(settingsPanel).includes('技术详情（Technical details）'));

  // Management receipt page no longer appends a technical-details glossary.
  const receiptNodes = page.run(`managementReceiptBody({
    id: 'cmd-1',
    operation: 'task.create',
    state: 'succeeded',
    project_id: '101',
    principal_id: 'u-admin',
    channel: 'console',
    created_at: '2026-12-20T00:00:00.000Z',
    updated_at: '2026-12-20T00:00:05.000Z',
    target: {},
    arguments: { request: 'check build' },
    result: { id: 'task-1' },
  })`);
  for (const node of receiptNodes) {
    assert.equal(byTestId(node, 'technical-details'), null);
    assert.equal(node.querySelector?.('.technical-details') ?? null, null);
    assert.ok(!textOf(node).includes('技术详情（Technical details）'));
  }

  assert.ok(!readFileSync('static/shell.css', 'utf8').includes('.technical-details'));
});

test('efficiency deep-link query picks the 30d window and metric, falling back to the project delivery view for unknown values', () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/overview.js'], () => [200, {}]);
  page.run("location.hash = '#/projects/101/overview/delivery?window=30d&metric=ci_first_pass'");
  assert.equal(page.run('deliveryInitialWindow()'), '30d');
  assert.equal(page.run('deliveryFocusMetric()'), 'ci_first_pass');
  page.run("location.hash = '#/projects/101/overview/delivery?window=30d&metric=unknown_metric'");
  assert.equal(page.run('deliveryFocusMetric()'), null);
  page.run("location.hash = '#/projects/101/overview/delivery?window=999d'");
  assert.equal(page.run('deliveryInitialWindow()'), '7d');

  const snap = {
    observability: {
      dwell: { ready_to_merge: { p50_hours: 6, p90_hours: 10, samples: 12 }, ttfr: { p50_hours: 3, samples: 12 }, review_to_approval: { p50_hours: 2 }, review_rounds: { p95: 2 } },
      ai_review: { available: true, resolution_rate_pct: 75, dismissed_rate_pct: 25, must_fix_resolution_rate_pct: 80, findings_total: 8 },
      ci_gate: { available: true, first_pass_rate_pct: 80, rerun_waste_rate_pct: 10, runs: 5 },
    },
  };
  const focusedCard = page.run(`(() => {
    const el = deliveryHeadlineSection(${JSON.stringify(snap)}, 'ci_first_pass');
    const cards = el.querySelectorAll('.delivery-headline-card');
    return {
      count: cards.length,
      keys: cards.map(c => c.dataset.metricKey),
      focused: cards.filter(c => c.classList.contains('is-focused')).map(c => c.dataset.metricKey),
      titles: cards.map(c => c.querySelector('.delivery-metric-title').textContent),
      focusedText: cards.find(c => c.classList.contains('is-focused')).querySelectorAll('span').map(s => s.textContent).join(' '),
    };
  })()`);
  assert.ok(focusedCard.focusedText.includes('已定位'));
  assert.ok(focusedCard.titles.includes('CI 首次通过率'));
  assert.equal(focusedCard.count, 4);
  assert.deepEqual(focusedCard.keys, ['ready_to_merge', 'review_round_trip', 'ai_review_dismissal', 'ci_first_pass']);
  assert.deepEqual(focusedCard.focused, ['ci_first_pass']);
});

test('efficiency dashboard exports JSON and CSV per project with the displayed window', async () => {
  const snapshot = {
    window: { name: '30d' },
    repositories: [
      { repository_id: '101', full_name: 'acme/app', headline },
      { repository_id: '202', full_name: 'acme/web', headline },
    ],
  };
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/workbench.js', 'static/efficiency.js'], (method, path) => {
    if (path === '/api/pr-metrics/cross-repo-snapshot?window=30d') return [200, snapshot];
    const match = /^\/api\/repositories\/(\d+)\/pr-metrics\/export\?format=(json|csv)&window=30d$/.exec(path);
    if (!match) throw new Error(`Unexpected request: ${method} ${path}`);
    const [, repoId, format] = match;
    return format === 'csv'
      ? [200, { format: 'csv', filename: `pr-metrics-${repoId}-2026-12-19.csv`, content_type: 'text/csv; charset=utf-8', content: 'metric_id,label\r\n' }]
      : [200, { format: 'json', filename: `pr-metrics-${repoId}-2026-12-19.json`, repository_id: repoId, window: { name: '30d' }, definitions: [], observability: {} }];
  });
  page.run(`
    try { Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { return true; } }); } catch {}
    me = { id: 'admin', role: 'super_admin' };
    tab = 'efficiency'; renderVersion = 1; location.hash = '#/efficiency';
  `);
  await page.run('renderEfficiencyPage(1)');
  await settle();
  const controls = JSON.parse(JSON.stringify(page.run(`(() => {
    const walk = (node, visit) => { if (!node) return; visit(node); for (const child of node.children || []) walk(child, visit); };
    const cards = [];
    walk($('console-page'), node => { if (node.dataset?.testid === 'efficiency-project-card') cards.push(node); });
    const buttons = [], statuses = [];
    for (const card of cards) {
      walk(card, node => {
        if (node.tagName === 'BUTTON' && node.dataset?.testid?.startsWith('efficiency-export-')) buttons.push(node);
        if (node.dataset?.testid === 'efficiency-export-status') statuses.push(node);
      });
    }
    window.__efficiencyExportControls = { buttons, statuses };
    return cards.map(card => {
      const local = [];
      walk(card, node => { if (node.tagName === 'BUTTON' && node.dataset?.testid?.startsWith('efficiency-export-')) local.push(node); });
      return {
        projectId: card.dataset.projectId,
        buttons: local.map(node => ({
          testid: node.dataset.testid, format: node.dataset.format, repositoryId: node.dataset.repositoryId,
          label: node.textContent, ariaLabel: node.getAttribute('aria-label'),
        })),
      };
    });
  })()`)));
  assert.deepEqual(controls, [
    { projectId: '101', buttons: [
      { testid: 'efficiency-export-json', format: 'json', repositoryId: '101', label: '导出 JSON', ariaLabel: 'acme/app 导出 JSON' },
      { testid: 'efficiency-export-csv', format: 'csv', repositoryId: '101', label: '导出 CSV', ariaLabel: 'acme/app 导出 CSV' },
    ] },
    { projectId: '202', buttons: [
      { testid: 'efficiency-export-json', format: 'json', repositoryId: '202', label: '导出 JSON', ariaLabel: 'acme/web 导出 JSON' },
      { testid: 'efficiency-export-csv', format: 'csv', repositoryId: '202', label: '导出 CSV', ariaLabel: 'acme/web 导出 CSV' },
    ] },
  ]);
  const statuses = [];
  for (let index = 0; index < 4; index++) {
    page.run(`window.__efficiencyExportControls.buttons[${index}].click()`);
    await settle();
    statuses.push(page.run(`window.__efficiencyExportControls.statuses[${Math.floor(index / 2)}].textContent`));
  }
  assert.deepEqual(page.requests, [
    'GET /api/pr-metrics/cross-repo-snapshot?window=30d',
    'GET /api/repositories/101/pr-metrics/export?format=json&window=30d',
    'GET /api/repositories/101/pr-metrics/export?format=csv&window=30d',
    'GET /api/repositories/202/pr-metrics/export?format=json&window=30d',
    'GET /api/repositories/202/pr-metrics/export?format=csv&window=30d',
  ]);
  assert.deepEqual(statuses, [
    '已导出 pr-metrics-101-2026-12-19.json',
    '已导出 pr-metrics-101-2026-12-19.csv',
    '已导出 pr-metrics-202-2026-12-19.json',
    '已导出 pr-metrics-202-2026-12-19.csv',
  ]);
});
