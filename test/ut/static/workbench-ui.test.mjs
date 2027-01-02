import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { readConsoleScriptSync } from '../../../dist/console/modules.js';

const workspaceSrc = readConsoleScriptSync(fileURLToPath(new URL('../../../static/workspace.js', import.meta.url)));
const workbenchSrc = readFileSync(new URL('../../../static/workbench.js', import.meta.url), 'utf8');
const indexHtml = readFileSync(new URL('../../../static/index.html', import.meta.url), 'utf8');
const assetsSrc = readFileSync(new URL('../../../src/console/assets.ts', import.meta.url), 'utf8');

function loadFn(src, names) {
  const ctx = vm.createContext({ console, URLSearchParams });
  vm.runInContext(`${src}\n;globalThis.__exports = { ${names.join(', ')} };`, ctx);
  return ctx.__exports;
}

test('a role says how full it is in one phrase', () => {
  const { roleCapacityMeta } = loadFn(workspaceSrc, ['roleCapacityMeta']);
  assert.equal(roleCapacityMeta({ enabled: false, limit: 1, running: [], ready: [] }, 3).text, '已停用');
  assert.equal(roleCapacityMeta({ enabled: true, limit: 1, running: [{ delegated_active: false }], ready: [{}] }, 3).text, '满载 1/1 · 排队 1');
  assert.equal(roleCapacityMeta({ enabled: true, limit: null, running: [], ready: [] }, 4).text, '空闲 0/4');
  assert.equal(roleCapacityMeta({ enabled: true, limit: 2, running: [], ready: [] }, 4).text, '空闲 0/2');
  assert.equal(roleCapacityMeta({ enabled: true, limit: null, running: [{ delegated_active: true }], ready: [{}] }, 3).text, '待调度 · 排队 1');
});

test('buildDecisionAssistantPrompt includes decision question, options, missing items, and read-first discussion guardrail', () => {
  const { buildDecisionAssistantPrompt } = loadFn(workbenchSrc, ['buildDecisionAssistantPrompt']);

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
