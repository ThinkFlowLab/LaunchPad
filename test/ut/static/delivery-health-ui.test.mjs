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

test('deliveryEntryTarget routes published projects to matching public-board tabs and falls back safely when unpublished', () => {
  const page = loadConsole(['static/app.js', 'static/views.js'], () => [200, {}]);
  const res = JSON.parse(JSON.stringify(page.run(`(() => ({
    publishedPrs: deliveryEntryTarget('101', 'https://boards.example.test/boards/acme/app/', { tab: 'prs' }),
    publishedCi: deliveryEntryTarget('101', 'https://boards.example.test/boards/acme/app/#stale', { tab: 'ci' }),
    publishedUnknownTab: deliveryEntryTarget('101', 'https://boards.example.test/boards/acme/app/', { tab: 'invalid' }),
    unpublishedBoardSettings: deliveryEntryTarget('101', null, { tab: 'prs', fallback: 'board_settings' }),
    unpublishedTasks: deliveryEntryTarget('101', '', { tab: 'overview', fallback: 'tasks' }),
    unsafeProtocol: deliveryEntryTarget('101', 'javascript:alert(1)', { tab: 'ci', fallback: 'board_settings' }),
  }))()`)));

  assert.deepEqual(res.publishedPrs, { href: 'https://boards.example.test/boards/acme/app/#prs', external: true });
  assert.deepEqual(res.publishedCi, { href: 'https://boards.example.test/boards/acme/app/#ci', external: true });
  assert.deepEqual(res.publishedUnknownTab, { href: 'https://boards.example.test/boards/acme/app/#overview', external: true });
  assert.deepEqual(res.unpublishedBoardSettings, { href: '#/projects/101/integrations?tab=board', external: false });
  assert.deepEqual(res.unpublishedTasks, { href: '#/projects/101/tasks', external: false });
  assert.deepEqual(res.unsafeProtocol, { href: '#/projects/101/integrations?tab=board', external: false });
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
