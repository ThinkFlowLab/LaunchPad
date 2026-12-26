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
  assert.deepEqual(res.order, ['commands', 'projects', 'tasks', 'actions']);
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

test('retired overview/delivery links with query params redirect smoothly to project overview', () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/workspace.js'], () => [200, {}]);
  assert.deepEqual(
    JSON.parse(JSON.stringify(page.run("normalizeProjectHash('#/projects/101/overview/delivery?window=30d&metric=ci_first_pass')"))),
    { hash: '#/projects/101/overview' },
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(page.run("normalizeProjectHash('#/projects/101/overview/delivery?window=30d&metric=unknown_metric')"))),
    { hash: '#/projects/101/overview' },
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(page.run("normalizeProjectHash('#/projects/101/overview/ops')"))),
    { hash: '#/projects/101/overview' },
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(page.run("parseWorkbenchRoute('delivery')"))),
    { view: 'workbench', subview: null, group: 'all', offset: 0 },
  );
});
