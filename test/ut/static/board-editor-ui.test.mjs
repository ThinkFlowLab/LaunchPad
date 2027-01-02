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

test('GSBStaticTab only allows ./apps/<slug>/ paths and blocks legacy ./managed/, traversal, and cross-origin URLs', () => {
  const S = loadStaticTabHelper();
  assert.equal(S.safeStaticTabUrl('./apps/quality/', 'quality'), './apps/quality/');
  assert.equal(S.safeStaticTabUrl('./apps/quality/index.html', 'quality'), './apps/quality/index.html');
  assert.equal(S.safeStaticTabUrl('./managed/', 'custom-board'), null);
  assert.equal(S.safeStaticTabUrl('./managed/index.html', 'custom-board'), null);
  assert.equal(S.safeStaticTabUrl('./apps/other-slug/', 'quality'), null);
  assert.equal(S.safeStaticTabUrl('./apps/quality/../../data/snapshot.json', 'quality'), null);
  assert.equal(S.safeStaticTabUrl('https://evil.example/apps/quality/', 'quality'), null);

  assert.equal(
    S.buildStaticTabFrameUrl({
      slug: 'quality',
      revision: 7,
      last_collected_at: 1730000000000,
      app_path: './apps/quality/',
    }),
    './apps/quality/?rev=7&ts=1730000000000',
  );
  assert.equal(
    S.buildStaticTabFrameUrl({
      slug: 'custom-board',
      revision: 1,
      app_path: './managed/',
    }),
    null,
  );
});

test('unified board editor route parsing, query tab, unified diff DOM renderer, and error hints work cleanly', () => {
  const page = loadConsole(scripts, () => [200, {}]);

  assert.deepEqual(
    JSON.parse(JSON.stringify(page.run(`projectRoute('#/projects/101/board-editor?tab=quality-report')`))),
    { id: '101', section: 'board-editor', item: null },
  );
  assert.equal(page.run(`boardEditorQueryTab('#/projects/101/board-editor?tab=Quality-Report')`), 'quality-report');
  assert.equal(page.run(`boardEditorQueryTab('#/projects/101/board-editor?tab=Overview')`), 'overview');
  assert.equal(page.run(`boardEditorQueryTab('#/projects/101/board-editor')`), null);

  // Built-in tab resolution matches live public board order, enabled flags, legacy 4-tab backfill, and fallback.
  assert.deepEqual(
    JSON.parse(JSON.stringify(page.run(`boardEditorVisibleBuiltinTabs(null).map(t => t.id)`))),
    ['overview', 'management', 'issues', 'prs', 'ci'],
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(page.run(`boardEditorVisibleBuiltinTabs({
      builtin_tabs: [
        { id: 'ci', enabled: true },
        { id: 'issues', enabled: false },
        { id: 'overview', enabled: true },
        { id: 'prs', enabled: true },
      ],
    }).map(t => t.id)`))),
    ['ci', 'overview', 'management', 'prs'],
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(page.run(`boardEditorVisibleBuiltinTabs({
      builtin_tabs: [
        { id: 'overview', enabled: false },
        { id: 'management', enabled: false },
        { id: 'issues', enabled: false },
        { id: 'prs', enabled: false },
        { id: 'ci', enabled: false },
      ],
    }).map(t => t.id)`))),
    ['overview', 'management', 'issues', 'prs', 'ci'],
  );

  // Unified diff renderer safely renders config diff & file diffs with textContent (no raw HTML injection).
  const diffCheck = page.run(`(() => {
    const textOf = n => [n.textContent || '', ...(n.children || []).map(textOf)].join(' ');
    const emptyDom = renderUnifiedDiffDom(null);
    const preview = {
      slug: 'quality-report',
      summary: '优化标题并高亮失败率 <script>alert(1)</script>',
      expected_revision: 3,
      expected_scripts_revision: 5,
      extension_diff: [{ field: 'title', before: '旧标题', after: '新标题' }],
      file_diffs: [{
        path: 'quality-report/build.mjs',
        op: 'update',
        added_lines: 2,
        removed_lines: 1,
        unified_diff: '--- a/quality-report/build.mjs\\n+++ b/quality-report/build.mjs\\n@@ -1,1 +1,2 @@\\n-old\\n+new1\\n+new2',
      }],
    };
    const dom = renderUnifiedDiffDom(preview);
    const emptyText = textOf(emptyDom);
    const domText = textOf(dom);
    return {
      emptyHasState: emptyText.includes('暂无待确认的变更 Diff'),
      hasPath: domText.includes('$BOARD_SCRIPTS_DIR/quality-report/build.mjs'),
      hasAdded: domText.includes('+2'),
      hasRemoved: domText.includes('-1'),
      hasConfigDiff: domText.includes('旧标题') && domText.includes('新标题'),
      scriptTagCount: dom.querySelectorAll('script').length,
    };
  })()`);
  assert.equal(diffCheck.emptyHasState, true);
  assert.equal(diffCheck.hasPath, true);
  assert.equal(diffCheck.hasAdded, true);
  assert.equal(diffCheck.hasRemoved, true);
  assert.equal(diffCheck.hasConfigDiff, true);
  assert.equal(diffCheck.scriptTagCount, 0);

  // Error hints map every unified board editor error cleanly in Chinese.
  assert.match(page.run(`boardEditorErrorText({ code: 'board_extension_revision_conflict' })`), /版本冲突/);
  assert.match(page.run(`boardEditorErrorText({ code: 'board_scripts_revision_conflict' })`), /版本冲突/);
  assert.match(page.run(`boardEditorErrorText({ code: 'board_script_secret_blocked' })`), /安全扫描/);
  assert.match(page.run(`boardEditorErrorText({ code: 'board_preview_scope_mismatch' })`), /不匹配/);
  assert.match(page.run(`boardEditorErrorText({ code: 'board_preview_expired' })`), /已过期/);
  assert.match(page.run(`boardEditorErrorText({ code: 'board_origin_required' })`), /独立公开看板域名/);
  assert.match(page.run(`boardEditorErrorText({ code: 'board_builtin_not_collected' })`), /静态快照/);

  // Rollover trim warning wording distinguishes note-only trimming from dropped carried tasks.
  assert.equal(page.run(`boardEditorRolloverTrimNotice([])`), '');
  assert.match(page.run(`boardEditorRolloverTrimNotice(['weekly_plan_notes'], { detailed: true })`), /精简部分携带正文以保留完整承诺/);
  assert.match(page.run(`boardEditorRolloverTrimNotice(['weekly_plan_notes'])`), /精简部分携带正文，原文保留在来源归档中/);
  assert.match(page.run(`boardEditorRolloverTrimNotice(['weekly_plan_notes', 'carried_tasks'])`), /省略延续的遗留\/质量任务/);

  // Sidebar & mobile nav entry for public board: i18n labels and dedicated board icon mapping.
  assert.equal(page.run(`i18nMessages['zh-CN']['nav.public_board']`), '公开看板');
  assert.equal(page.run(`i18nMessages.en['nav.public_board']`), 'Public board');
  page.run(readFileSync(resolve('static/shell.js'), 'utf8').replace(/\ninitConsoleShell\(\);?\s*$/, '\n'));
  assert.equal(page.run(`consoleIconName('#/projects/101/board-editor')`), 'board');
  assert.equal(page.run(`consoleIconName('#/projects/101/board-editor?tab=management')`), 'board');
});
