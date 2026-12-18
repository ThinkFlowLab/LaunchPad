import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = ['static/app.js', 'static/views.js', 'static/project.js'];

function loadStaticTabHelper() {
  const code = readFileSync(resolve('public-board/single-repo/static/static-tab.js'), 'utf8');
  const windowObj = {};
  vm.runInNewContext(code, { window: windowObj, URL, CSS: { escape: s => s }, console }, { filename: 'static-tab.js' });
  return windowObj.GSBStaticTab;
}

test('GSBStaticTab supports managed structured board tab path while blocking traversal and cross-origin URLs', () => {
  const S = loadStaticTabHelper();
  assert.equal(S.safeStaticTabUrl('./managed/', 'custom-board', true), './managed/');
  assert.equal(S.safeStaticTabUrl('./managed/index.html', 'custom-board', true), './managed/index.html');
  assert.equal(S.safeStaticTabUrl('./apps/custom-board/', 'custom-board', true), null);
  assert.equal(S.safeStaticTabUrl('./managed/../data/snapshot.json', 'custom-board', true), null);
  assert.equal(S.safeStaticTabUrl('https://evil.example/managed/', 'custom-board', true), null);

  assert.equal(
    S.buildStaticTabFrameUrl({
      slug: 'custom-board',
      is_managed: true,
      revision: 7,
      last_collected_at: 1730000000000,
      app_path: './managed/',
    }),
    './managed/?rev=7&ts=1730000000000',
  );
});

test('board editor route parsing, component catalog, pure-DOM renderer, and error mappings work cleanly', () => {
  const page = loadConsole(scripts, () => [200, {}]);

  // Route parsing accepts hyphenated board-editor section.
  assert.deepEqual(
    JSON.parse(JSON.stringify(page.run(`projectRoute('#/projects/101/board-editor')`))),
    { id: '101', section: 'board-editor', item: null },
  );

  // All 15 built-in component types exist (8 layout + 7 business widgets) and create valid defaults.
  const catalog = JSON.parse(JSON.stringify(page.run(`BOARD_EDITOR_COMPONENT_CATALOG`)));
  assert.equal(catalog.filter(c => c.category === 'layout').length, 8);
  assert.equal(catalog.filter(c => c.category === 'widget').length, 7);

  const builtCount = page.run(`(() => {
    const blocks = BOARD_EDITOR_COMPONENT_CATALOG.map(c => createDefaultBoardBlock(c.type));
    const doc = { schema: 'launchpad.managed-board/v1', slug: 'custom-board', title: '测试看板', subtitle: '副标题', blocks, ai_steps: [] };
    const meta = buildBoardBlockMetaMap(doc);
    const canvas = renderManagedBoardCanvasDom(doc, {
      resolved: { renderedAtIso: '2026-12-18T10:00:00Z', files: {}, aiSteps: {} },
      selectedBlockId: blocks[0].id,
      pickMode: true,
      canConfigure: true,
      diffByBlockId: new Map([[blocks[0].id, { kind: 'updated', fields: ['title'] }]]),
      activeTabs: new Map(),
      onSelectBlock: () => {},
      onInspectBlock: () => {},
      onAddChild: () => {},
      onDeleteBlock: () => {},
      onMoveBlock: () => {},
      onTabChange: () => {},
    });
    return { blocksLen: blocks.length, metaSize: meta.size, childCount: canvas.children.length };
  })()`);
  assert.equal(builtCount.blocksLen, 15);
  assert.ok(builtCount.metaSize >= 15);
  assert.ok(builtCount.childCount >= 16);

  // Error hints map every structured board editor error cleanly in Chinese.
  assert.match(page.run(`boardEditorErrorText({ code: 'board_revision_conflict' })`), /版本已发生变化/);
  assert.match(page.run(`boardEditorErrorText({ code: 'managed_board_secret_blocked' })`), /安全扫描/);
  assert.match(page.run(`boardEditorErrorText({ code: 'managed_ai_step_self_recursion' })`), /防自递归|自递归/);
  assert.match(page.run(`boardEditorErrorText({ code: 'patch_out_of_target_scope' })`), /超出/);
  assert.match(page.run(`boardEditorErrorText({ code: 'target_block_not_found' })`), /已被删除/);
});
