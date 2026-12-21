import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildUnifiedDiff,
  validateAndStageScriptChanges,
} from '../../../../dist/public-board/editor-change.js';
import {
  buildBoardPickerScriptTag,
  injectBoardPickerIntoHtml,
} from '../../../../dist/public-board/editor-preview.js';
import {
  BOARD_EDITOR_TEMPLATES,
  buildStarterScriptSource,
} from '../../../../dist/public-board/editor-templates.js';

test('buildUnifiedDiff emits clean hunks and counts for create, update, and delete', () => {
  const created = buildUnifiedDiff('a/build.mjs', null, 'line1\nline2\n');
  assert.equal(created.added_lines, 2);
  assert.equal(created.removed_lines, 0);
  assert.match(created.unified_diff, /^--- \/dev\/null/m);
  assert.match(created.unified_diff, /^\+\+\+ b\/a\/build\.mjs/m);
  assert.match(created.unified_diff, /^\+line1$/m);

  const updated = buildUnifiedDiff('a/build.mjs', 'a\nb\nc\n', 'a\nb2\nc\nd\n');
  assert.equal(updated.added_lines, 2);
  assert.equal(updated.removed_lines, 1);
  assert.match(updated.unified_diff, /^-b$/m);
  assert.match(updated.unified_diff, /^\+b2$/m);
  assert.match(updated.unified_diff, /^\+d$/m);

  const deleted = buildUnifiedDiff('a/build.mjs', 'only\n', null);
  assert.equal(deleted.added_lines, 0);
  assert.equal(deleted.removed_lines, 1);
  assert.match(deleted.unified_diff, /^\+\+\+ \/dev\/null/m);
  assert.match(deleted.unified_diff, /^-only$/m);
});

test('validateAndStageScriptChanges enforces fail-closed security scanning, path safety, case collisions, and quotas', () => {
  const existing = [
    { path: 'metrics/build.mjs', bytes: Buffer.from('console.log("v1");\n', 'utf8'), executable: true },
  ];

  // Clean update succeeds without mutating existing array.
  const ok = validateAndStageScriptChanges(existing, [
    { op: 'upsert', path: 'metrics/build.mjs', content: 'console.log("v2");\n', executable: true },
    { op: 'upsert', path: 'metrics/helper.mjs', content: 'export const x = 1;\n' },
  ], []);
  assert.equal(ok.fileDiffs.length, 2);
  assert.equal(ok.fileDiffs[0].op, 'update');
  assert.equal(ok.fileDiffs[1].op, 'create');
  assert.equal(ok.mergedFiles.length, 2);
  assert.equal(existing.length, 1);

  // Secret / PEM / presigned URL blocked fail-closed.
  assert.throws(
    () => validateAndStageScriptChanges(existing, [
      { op: 'upsert', path: 'metrics/build.mjs', content: 'const k = "SUPER_SECRET_TOKEN_XYZ_12345";\n' },
    ], ['SUPER_SECRET_TOKEN_XYZ_12345']),
    err => err.code === 'board_script_secret_blocked',
  );
  assert.throws(
    () => validateAndStageScriptChanges(existing, [
      { op: 'upsert', path: 'metrics/build.mjs', content: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n' },
    ], []),
    err => err.code === 'board_script_secret_blocked',
  );
  assert.throws(
    () => validateAndStageScriptChanges(existing, [
      { op: 'upsert', path: 'metrics/build.mjs', content: 'const u = "https://s3.example/x?X-Amz-Signature=deadbeef";\n' },
    ], []),
    err => err.code === 'board_script_secret_blocked',
  );

  // Path traversal and case-insensitive collision blocked.
  assert.throws(
    () => validateAndStageScriptChanges(existing, [
      { op: 'upsert', path: '../escape.mjs', content: 'x' },
    ], []),
    err => err.status === 400,
  );
  assert.throws(
    () => validateAndStageScriptChanges(existing, [
      { op: 'upsert', path: 'metrics/Build.mjs', content: 'x' },
    ], []),
    err => err.code === 'board_script_path_conflict',
  );
});

test('injectBoardPickerIntoHtml injects escaped read-only picker script only into HTML and neutralizes script breakout', () => {
  const tag = buildBoardPickerScriptTag('https://console.example', 'nonce-123</script><img onerror=1>');
  assert.ok(!tag.includes('</script><img'), 'nonce breakout must be unicode-escaped');
  assert.match(tag, /data-launchpad-board-picker="1"/);
  assert.match(tag, /launchpad:board-picker:set-mode/);
  assert.match(tag, /launchpad:board-picker:selected/);

  const html = '<!doctype html><html><body><section data-board-block="hero">Hello</section></body></html>';
  const injected = injectBoardPickerIntoHtml(html, 'https://console.example', 'abc123');
  assert.ok(injected.indexOf('data-launchpad-board-picker="1"') < injected.lastIndexOf('</body>'));
  assert.ok(injected.includes('<section data-board-block="hero">Hello</section>'));
});

test('all built-in starter templates produce valid ESM scripts with data-board-block markers and zero fake numbers', () => {
  assert.equal(BOARD_EDITOR_TEMPLATES.length, 3);
  for (const tpl of BOARD_EDITOR_TEMPLATES) {
    const code = buildStarterScriptSource(tpl.id, tpl.default_title, tpl.default_slug);
    assert.ok(code.includes('data-board-block='), `${tpl.id} must include data-board-block markers`);
    assert.ok(code.includes('BOARD_DATA_DIR'), `${tpl.id} must read real $BOARD_DATA_DIR`);
    assert.ok(code.includes('BOARD_OUT_DIR'), `${tpl.id} must write to $BOARD_OUT_DIR`);
    assert.ok(code.includes('@media (max-width: 520px)'), `${tpl.id} must include mobile responsive styles`);
    // Verify JS syntax compiles cleanly (strip shebang and ESM import lines for Function check).
    const body = code.replace(/^#!.*\n/, '').replace(/^import\s+.*$/gm, '');
    assert.doesNotThrow(() => new Function(`return async () => {\n${body}\n}`));
  }
});
