import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { readConsoleScriptSync } from '../../../dist/console/modules.js';

const workspaceSrc = readConsoleScriptSync(fileURLToPath(new URL('../../../static/workspace.js', import.meta.url)));
const projectSrc = readConsoleScriptSync(fileURLToPath(new URL('../../../static/project.js', import.meta.url)));
const workbenchSrc = readFileSync(new URL('../../../static/workbench.js', import.meta.url), 'utf8');
const indexHtml = readFileSync(new URL('../../../static/index.html', import.meta.url), 'utf8');
const assetsSrc = readFileSync(new URL('../../../src/console/assets.ts', import.meta.url), 'utf8');

function loadFn(src, names) {
  const ctx = vm.createContext({ console, URLSearchParams });
  vm.runInContext(`${src}\n;globalThis.__exports = { ${names.join(', ')} };`, ctx);
  return ctx.__exports;
}

test('parseWorkbenchRoute maps 3 primary tabs, redirects retired overview/delivery and overview/ops, and preserves legacy subroutes', () => {
  const { parseWorkbenchRoute, roleCapacityMeta } = loadFn(workspaceSrc, ['parseWorkbenchRoute', 'roleCapacityMeta']);
  const { normalizeProjectHash } = loadFn(projectSrc, ['normalizeProjectHash']);

  const parse = item => structuredClone(parseWorkbenchRoute(item));

  // Default & 3 primary tabs (协作看板, 交付进展, 项目体检; Role Pool lives in AI 团队 -> 角色池; delivery metrics live on public board)
  assert.deepEqual(parse(''), { view: 'workbench', subview: null, group: 'all', offset: 0 });
  assert.deepEqual(parse(undefined), { view: 'workbench', subview: null, group: 'all', offset: 0 });
  assert.deepEqual(parse('workbench'), { view: 'workbench', subview: null, group: 'all', offset: 0 });
  assert.equal(parse('roles'), null);
  assert.deepEqual(parse('delivery-progress'), { view: 'delivery', subview: null, group: 'all', offset: 0 });
  assert.deepEqual(parse('delivery-progress.needs_human.20'), { view: 'delivery', subview: null, group: 'needs_human', offset: 20 });
  assert.deepEqual(parse('objects'), { view: 'delivery', subview: null, group: 'all', offset: 0 });
  assert.deepEqual(parse('delivery'), { view: 'workbench', subview: null, group: 'all', offset: 0 });
  assert.deepEqual(parse('health'), { view: 'health', subview: null, group: 'all', offset: 0 });

  // Legacy overview/roles redirect is removed; retired overview/delivery and overview/ops redirect to project overview.
  assert.equal(normalizeProjectHash('#/projects/101/overview/roles'), null);
  assert.deepEqual(structuredClone(normalizeProjectHash('#/projects/101/overview/delivery?window=30d&metric=ci_first_pass')), { hash: '#/projects/101/overview' });
  assert.deepEqual(structuredClone(normalizeProjectHash('#/projects/101/overview/ops')), { hash: '#/projects/101/overview' });
  assert.deepEqual(structuredClone(normalizeProjectHash('#/projects/101/overview/objects')), { hash: '#/projects/101/overview/delivery-progress' });
  assert.deepEqual(structuredClone(normalizeProjectHash('#/projects/101/overview/issues.needs_human')), { hash: '#/projects/101/overview/delivery-progress.needs_human' });
  assert.deepEqual(structuredClone(normalizeProjectHash('#/projects/101/overview/prs.merged')), { hash: '#/projects/101/overview/delivery-progress.done' });

  // Shared role capacity formatter used by Role Pool split view
  assert.equal(roleCapacityMeta({ enabled: false, limit: 1, running: [], ready: [] }, 3).text, '已停用');
  assert.equal(roleCapacityMeta({ enabled: true, limit: 1, running: [{ delegated_active: false }], ready: [{}] }, 3).text, '满载 1/1 · 排队 1');
  assert.equal(roleCapacityMeta({ enabled: true, limit: null, running: [], ready: [] }, 4).text, '空闲 0/4');
  assert.equal(roleCapacityMeta({ enabled: true, limit: 2, running: [], ready: [] }, 4).text, '空闲 0/2');
  assert.equal(roleCapacityMeta({ enabled: true, limit: null, running: [{ delegated_active: true }], ready: [{}] }, 3).text, '待调度 · 排队 1');

  // Legacy route compatibility (mapped smoothly onto unified delivery buckets)
  assert.deepEqual(parse('summary'), { view: 'health', subview: null, group: 'all', offset: 0 });
  assert.deepEqual(parse('ops'), { view: 'workbench', subview: null, group: 'all', offset: 0 });
  assert.deepEqual(parse('issues'), { view: 'delivery', subview: 'issues', group: 'all', offset: 0 });
  assert.deepEqual(parse('issues.needs_human.20'), { view: 'delivery', subview: 'issues', group: 'needs_human', offset: 20 });
  assert.deepEqual(parse('prs'), { view: 'delivery', subview: 'prs', group: 'all', offset: 0 });
  assert.deepEqual(parse('prs.ready_for_human_review'), { view: 'delivery', subview: 'prs', group: 'needs_human', offset: 0 });
  assert.deepEqual(parse('prs.needs_attention.40'), { view: 'delivery', subview: 'prs', group: 'needs_human', offset: 40 });
  assert.deepEqual(parse('tasks'), { view: 'tasks', subview: null, group: 'all', offset: 0 });
  assert.deepEqual(parse('tasks.active.10'), { view: 'tasks', subview: null, group: 'active', offset: 10 });
  assert.deepEqual(parse('attention.20'), { view: 'tasks', subview: null, group: 'attention', offset: 20 });

  // Invalid routes still return null so 404 state renders
  assert.equal(parse('unknown-tab'), null);
  assert.equal(parse('prs.invalid_state'), null);
});

test('project overview renames the health tab to 项目体检 while keeping health/summary routes', () => {
  assert.match(workspaceSrc, /项目体检/);
  assert.doesNotMatch(workspaceSrc, /AI 评估与路线图/);
  const { parseWorkbenchRoute } = loadFn(workspaceSrc, ['parseWorkbenchRoute']);
  assert.equal(structuredClone(parseWorkbenchRoute('health')).view, 'health');
  assert.equal(structuredClone(parseWorkbenchRoute('summary')).view, 'health');
});

test('buildDecisionAssistantPrompt includes decision question, options, missing items, and read-first discussion guardrail', () => {
  const { buildDecisionAssistantPrompt, WORKBENCH_ACTIVITY_CATEGORIES } = loadFn(workbenchSrc, [
    'buildDecisionAssistantPrompt',
    'WORKBENCH_ACTIVITY_CATEGORIES',
  ]);

  assert.deepEqual(
    structuredClone(WORKBENCH_ACTIVITY_CATEGORIES).map(([key]) => key),
    ['all', 'pr', 'review', 'fix', 'human', 'skipped'],
  );

  const prompt = buildDecisionAssistantPrompt({
    repository_id: '101',
    full_name: 'org/repo',
    source_type: 'issue',
    object_number: 42,
    title: 'Add strict rate limiting',
    url: 'https://github.com/org/repo/issues/42',
    decision: {
      question: '按租户还是按全局限流？',
      context: '大租户突发流量会影响其他租户。',
      options: [
        { id: 'A', title: '按租户配额', recommended: true, summary: '隔离性最好' },
        { id: 'B', title: '全局共享桶', recommended: false },
      ],
      missing_items: ['高峰 QPS 基线'],
    },
  });

  assert.match(prompt, /org\/repo/);
  assert.match(prompt, /Issue #42/);
  assert.match(prompt, /未经我确认不要直接发 GitHub 评论或修改代码/);
  assert.match(prompt, /按租户还是按全局限流/);
  assert.match(prompt, /方案 A：按租户配额（AI 推荐）/);
  assert.match(prompt, /高峰 QPS 基线/);
  assert.match(prompt, /https:\/\/github\.com\/org\/repo\/issues\/42/);
});

test('workbench static assets are registered in both static/index.html and src/console/assets.ts whitelist', () => {
  assert.match(indexHtml, /href="\/workbench\.css"/);
  assert.match(indexHtml, /src="\/workbench\.js"/);
  assert.match(assetsSrc, /'\/workbench\.css':\s*\['workbench\.css',\s*'text\/css'\]/);
  assert.match(assetsSrc, /'\/workbench\.js':\s*\['workbench\.js',\s*'text\/javascript'\]/);
});
