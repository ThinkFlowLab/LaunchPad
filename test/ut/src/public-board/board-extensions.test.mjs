import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
import {
  BOARD_EXTENSION_LIMITS,
  createBoardExtension,
  parseBoardExtensionRuntimeInput,
  parseBoardExtensionTriggersInput,
  updateBoardExtension,
  validateBoardExtensionCommand,
  validateBoardExtensionOutputDir,
  validateBoardExtensionRoutingMode,
  validateBoardExtensionSlug,
} from '../../../../dist/public-board/extensions.js';
import {
  BOARD_SCRIPTS_LIMITS,
  boardScriptsRevision,
  boardScriptsRoot,
  deleteBoardScript,
  listBoardScripts,
  readBoardScript,
  removeProjectBoardScripts,
  saveBoardScript,
} from '../../../../dist/public-board/scripts.js';
import { ALLOWED_APP_OUTPUT_EXTENSIONS } from '../../../../dist/public-board/security-scan.js';
import {
  boardExtensionWebhook,
  claimDueExtensionTriggers,
  matchExtensionWebhookRule,
  matchesBranchPattern,
  matchesPathPattern,
  matchesWorkflowPattern,
} from '../../../../dist/public-board/extension-triggers.js';
import {
  packBoardBundleParts,
  runBoardExtension,
  unpackBoardBundlePartToDir,
} from '../../../../dist/public-board/extension-runner.js';

async function memStore(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 7));
  t.after(() => store.close());
  return store;
}

test('validateBoardExtensionSlug, command, output_dir, and routing_mode enforce strict static-tab contracts', () => {
  assert.equal(validateBoardExtensionSlug('e2e-nightly'), 'e2e-nightly');
  assert.equal(validateBoardExtensionSlug('  Coverage2  '), 'coverage2');
  for (const bad of ['overview', 'management', 'issues', 'prs', 'ci', '', '-leading', 'has_underscore', 'a/b', 'a'.repeat(33)]) {
    assert.throws(() => validateBoardExtensionSlug(bad), err => err?.code === 'invalid_board_extension_slug');
  }

  const secret = 'OBS_SUPER_SECRET_KEY_99887766';
  assert.equal(validateBoardExtensionCommand('bash "$BOARD_SCRIPTS_DIR/build.sh"', [secret]), 'bash "$BOARD_SCRIPTS_DIR/build.sh"');
  assert.throws(
    () => validateBoardExtensionCommand(`python3 build.py --key ${secret}`, [secret]),
    err => err?.code === 'board_extension_secret_in_source',
  );
  assert.throws(
    () => validateBoardExtensionCommand('echo hi\necho bye'),
    err => err?.code === 'invalid_board_extension_command',
  );

  assert.equal(validateBoardExtensionOutputDir(null), null);
  assert.equal(validateBoardExtensionOutputDir(''), null);
  assert.equal(validateBoardExtensionOutputDir('dist'), 'dist');
  assert.equal(validateBoardExtensionOutputDir('./docs/.vitepress/dist/'), 'docs/.vitepress/dist');
  for (const badDir of ['/abs/dist', '../escape', 'a/../b', 'a\\b', '.git/dist']) {
    assert.throws(() => validateBoardExtensionOutputDir(badDir), err => err?.code === 'invalid_board_extension_output_dir' || err?.code === 'forbidden_extension_path');
  }

  assert.equal(validateBoardExtensionRoutingMode('static'), 'static');
  assert.equal(validateBoardExtensionRoutingMode('spa'), 'spa');
  assert.throws(() => validateBoardExtensionRoutingMode('history'), err => err?.code === 'invalid_board_extension_routing_mode');
  assert.throws(() => validateBoardExtensionRoutingMode(undefined), err => err?.code === 'invalid_board_extension_routing_mode');
});

test('independent board scripts store enforces path safety, case-conflict, symlinks, size, fail-closed secrets, and revision tracking', async t => {
  const store = await memStore(t);
  await seed(store, `INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc1','App','github_app','1','{}','2026-01-01T00:00:00Z')`);
  await seed(store, `INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','octo/hello','10','acc1')`);
  const boardDir = mkdtempSync(join(tmpdir(), 'board-scripts-ut-'));
  t.after(() => rmSync(boardDir, { recursive: true, force: true }));

  assert.equal(boardScriptsRevision(store, '101'), 0);
  const emptyList = await listBoardScripts(boardDir, '101');
  assert.deepEqual(emptyList.files, []);
  assert.equal(emptyList.total_bytes, 0);

  // Save executable UTF-8 script in nested dir.
  const saved1 = await saveBoardScript(store, boardDir, '101', {
    path: 'scripts/build.sh',
    content: '#!/usr/bin/env bash\necho ok\n',
    executable: true,
  }, 'u1');
  assert.equal(saved1.script.path, 'scripts/build.sh');
  assert.equal(saved1.script.executable, true);
  assert.equal(boardScriptsRevision(store, '101'), 1);

  const listed1 = await listBoardScripts(boardDir, '101');
  assert.equal(listed1.files.length, 1);
  assert.equal(listed1.files[0].path, 'scripts/build.sh');
  assert.equal(listed1.files[0].executable, true);

  const read1 = await readBoardScript(boardDir, '101', 'scripts/build.sh');
  assert.equal(read1.content, '#!/usr/bin/env bash\necho ok\n');
  assert.equal(read1.encoding, 'utf8');
  assert.equal(read1.executable, true);

  // Case-insensitive conflict rejected.
  await assert.rejects(
    () => saveBoardScript(store, boardDir, '101', { path: 'scripts/BUILD.SH', content: 'echo dup\n' }, 'u1'),
    err => err?.code === 'board_script_path_conflict',
  );

  // Path traversal & forbidden sensitive filenames rejected.
  for (const badPath of ['/etc/passwd', '../escape.sh', 'a\\b.sh', '.env', '.env.local', 'keys.pem', 'tls/server.key', '.git/config', 'ssh/id_rsa']) {
    await assert.rejects(
      () => saveBoardScript(store, boardDir, '101', { path: badPath, content: 'x' }, 'u1'),
      err => ['invalid_extension_path', 'forbidden_extension_path'].includes(err?.code),
      `expected ${badPath} to be rejected`,
    );
  }

  // Secret & presigned URL in UTF-8 or base64 content rejected fail-closed.
  await assert.rejects(
    () => saveBoardScript(store, boardDir, '101', {
      path: 'leak.py',
      content: 'TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz123456"\n',
    }, 'u1'),
    err => err?.code === 'board_script_secret_blocked',
  );
  await assert.rejects(
    () => saveBoardScript(store, boardDir, '101', {
      path: 'leak.bin',
      encoding: 'base64',
      content: Buffer.from('https://s3.example.com/a?X-Amz-Signature=deadbeef1234').toString('base64'),
    }, 'u1'),
    err => err?.code === 'board_script_secret_blocked',
  );

  // Oversized single file rejected.
  await assert.rejects(
    () => saveBoardScript(store, boardDir, '101', {
      path: 'huge.txt',
      content: 'a'.repeat(BOARD_SCRIPTS_LIMITS.max_file_bytes + 1),
    }, 'u1'),
    err => err?.code === 'board_script_file_too_large',
  );

  // Symlink planted inside scripts dir is refused on read/save.
  const root101 = boardScriptsRoot(boardDir, '101');
  symlinkSync('/etc/hosts', join(root101, 'evil-link.txt'));
  await assert.rejects(
    () => readBoardScript(boardDir, '101', 'evil-link.txt'),
    err => err?.code === 'forbidden_extension_path',
  );
  rmSync(join(root101, 'evil-link.txt'));

  // Delete cleans up file and empty parent directory, and bumps revision.
  const del = await deleteBoardScript(store, boardDir, '101', 'scripts/build.sh', 'u1');
  assert.equal(del.deleted, true);
  assert.equal(boardScriptsRevision(store, '101'), 2);
  assert.equal(existsSync(join(root101, 'scripts')), false);

  await saveBoardScript(store, boardDir, '101', { path: 'a.sh', content: 'echo 1\n' }, 'u1');
  assert.equal(existsSync(root101), true);
  await removeProjectBoardScripts(boardDir, '101');
  assert.equal(existsSync(root101), false);
});

test('LPBB1 bundle pack/unpack round-trips multi-part static sites, encodes executable flags, and rejects traversal/disallowed extensions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lpbb1-ut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const files = [
    { path: 'index.html', bytes: Buffer.from('<!doctype html><h1>Hello</h1>', 'utf8'), executable: false },
    { path: 'assets/app.js', bytes: Buffer.from('console.log("ok");\n', 'utf8'), executable: false },
    { path: 'bin/run.sh', bytes: Buffer.from('#!/bin/sh\necho hi\n', 'utf8'), executable: true },
  ];
  // Force multiple parts via small partRawTarget.
  const parts = packBoardBundleParts(files, 40);
  assert.ok(parts.length >= 2, `expected multiple parts, got ${parts.length}`);

  // Verify the LPBB1 header encodes executable flag=1 for bin/run.sh (used by container script unpacker).
  const lastPart = parts[parts.length - 1];
  const lastPayload = lastPart[6] === 1 ? gunzipSync(lastPart.subarray(7)) : lastPart.subarray(7);
  assert.equal(lastPayload[0], 1, 'expected executable flag 1 in LPBB1 header for bin/run.sh');

  const dest = join(dir, 'unpacked');
  const seenLower = new Set();
  const fileMetas = [];
  let remainingFiles = 100;
  let remainingBytes = 1024 * 1024;
  for (const part of parts) {
    const r = await unpackBoardBundlePartToDir(part, dest, {
      forbidHidden: true,
      maxDecompressedBytes: 1024 * 1024,
      maxRemainingFiles: remainingFiles,
      maxRemainingBytes: remainingBytes,
      maxSingleFileBytes: 1024 * 1024,
      seenLower,
      fileMetas,
    });
    remainingFiles -= r.addedFiles;
    remainingBytes -= r.addedBytes;
  }
  assert.equal(fileMetas.length, 3);
  assert.equal(readFileSync(join(dest, 'index.html'), 'utf8'), '<!doctype html><h1>Hello</h1>');
  // Unpacked outputs on control plane are intentionally written non-executable (0o600).
  assert.equal((statSync(join(dest, 'bin/run.sh')).mode & 0o111), 0);

  // Disallowed extension (.map) rejected when allowedExtensions is enforced.
  const badParts = packBoardBundleParts([
    { path: 'app.js.map', bytes: Buffer.from('{}', 'utf8'), executable: false },
  ]);
  await assert.rejects(
    () => unpackBoardBundlePartToDir(badParts[0], join(dir, 'bad-ext'), {
      forbidHidden: true,
      allowedExtensions: ALLOWED_APP_OUTPUT_EXTENSIONS,
      maxDecompressedBytes: 1024,
      maxRemainingFiles: 10,
      maxRemainingBytes: 1024,
      maxSingleFileBytes: 1024,
      seenLower: new Set(),
      fileMetas: [],
    }),
    err => (err?.runnerCode || err?.code) === 'board_output_unsupported_file_type',
  );

  // Path traversal entry inside bundle rejected.
  const traversalParts = packBoardBundleParts([
    { path: '../escape.html', bytes: Buffer.from('x', 'utf8'), executable: false },
  ]);
  await assert.rejects(
    () => unpackBoardBundlePartToDir(traversalParts[0], join(dir, 'bad-path'), {
      forbidHidden: true,
      allowedExtensions: ALLOWED_APP_OUTPUT_EXTENSIONS,
      maxDecompressedBytes: 1024,
      maxRemainingFiles: 10,
      maxRemainingBytes: 1024,
      maxSingleFileBytes: 1024,
      seenLower: new Set(),
      fileMetas: [],
    }),
    err => (err?.runnerCode || err?.code) === 'invalid_extension_path',
  );
});

test('webhook matching (including push paths glob), cooldown coalescing, and cron skip-misfire scheduling work deterministically', async t => {
  assert.equal(matchesBranchPattern('release/1.2', 'release/*'), true);
  assert.equal(matchesBranchPattern('release/v1.0', 'release/v1.*'), true);
  assert.equal(matchesBranchPattern('release/v1x0', 'release/v1.*'), false);
  assert.equal(matchesBranchPattern('main', 'release/*'), false);
  const t0 = performance.now();
  assert.equal(matchesBranchPattern('a'.repeat(100), '*a'.repeat(20) + 'b'), false);
  assert.ok(performance.now() - t0 < 50, 'matchesBranchPattern took too long on adversarial wildcard input');
  assert.equal(matchesWorkflowPattern('Nightly E2E', '.github/workflows/ui-e2e-full-nightly.yml', 'ui-e2e-full-nightly.yml'), true);

  // Path glob matching (`*` single-segment vs `**` multi-segment, linear time).
  assert.equal(matchesPathPattern('docs/guide/intro.md', 'docs/**'), true);
  assert.equal(matchesPathPattern('docs/intro.md', 'docs/**'), true);
  assert.equal(matchesPathPattern('docs/guide/intro.md', 'docs/*.md'), false);
  assert.equal(matchesPathPattern('docs/intro.md', 'docs/*.md'), true);
  assert.equal(matchesPathPattern('src/app/page.tsx', '**/page.tsx'), true);
  assert.equal(matchesPathPattern('page.tsx', '**/page.tsx'), true);
  assert.equal(matchesPathPattern('README.md', 'docs/**'), false);
  const tp0 = performance.now();
  assert.equal(matchesPathPattern('a/'.repeat(40) + 'x', '**/a/**/a/**/a/**/b'), false);
  assert.ok(performance.now() - tp0 < 50, 'matchesPathPattern took too long on adversarial glob input');

  // Push webhook with paths filter matches only when at least one changed file matches.
  const pushHit = matchExtensionWebhookRule(
    { event: 'push', branch: 'main', paths: ['docs/**', 'web/*.html'] },
    'push',
    {
      ref: 'refs/heads/main',
      after: 'd'.repeat(40),
      commits: [{ added: ['docs/guide/start.md'], modified: ['README.md'], removed: [] }],
    },
  );
  assert.ok(pushHit?.matched);
  assert.deepEqual(pushHit.trigger.changed_files, ['docs/guide/start.md', 'README.md']);

  const pushMiss = matchExtensionWebhookRule(
    { event: 'push', branch: 'main', paths: ['docs/**'] },
    'push',
    {
      ref: 'refs/heads/main',
      after: 'd'.repeat(40),
      commits: [{ added: [], modified: ['src/index.ts'], removed: [] }],
    },
  );
  assert.equal(pushMiss, null);

  // Full store test for cooldown coalescing + Cron skip misfire.
  const store = await memStore(t);
  await seed(store, `INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc1','App','github_app','1','{}','2026-01-01T00:00:00Z')`);
  await seed(store, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at)
    VALUES('acc1','101','1','octo/hello','10','octo',0,1,'2026-01-01T00:00:00Z')`);

  // Without an independent public board origin, enabling a static tab fails with 409 board_origin_required,
  // while saving a disabled draft succeeds and webhook/schedule triggers stay inert.
  await assert.rejects(
    () => createBoardExtension(store, '101', {
      slug: 'e2e',
      title: 'E2E',
      enabled: true,
      command: 'node build.mjs',
    }, 'u1'),
    err => err?.status === 409 && err?.code === 'board_origin_required',
  );
  const draftWithoutOrigin = await createBoardExtension(store, '101', {
    slug: 'draft-only',
    title: 'Draft Only',
    enabled: false,
    command: 'node build.mjs',
  }, 'u1');
  assert.equal(draftWithoutOrigin.enabled, false);
  assert.equal((await boardExtensionWebhook(store, 'acc1', 'push', {
    ref: 'refs/heads/main',
    after: 'b'.repeat(40),
    repository: { id: 101 },
    commits: [{ added: ['docs/index.md'], modified: [], removed: [] }],
  }, { now: 100_000 })).length, 0);
  assert.equal((await claimDueExtensionTriggers(store, 200_000)).length, 0);

  // Configure independent board origin to unlock enabled static tabs and triggers.
  await store.settings.set('public_board.origin', { origin: 'https://boards.example.com', checked_at: '2026-01-01T00:00:00Z' });

  const created = await createBoardExtension(store, '101', {
    slug: 'docs',
    title: 'Docs',
    command: 'npm run build',
    output_dir: 'dist',
    routing_mode: 'static',
    triggers: {
      webhooks: [{ event: 'push', branch: 'main', paths: ['docs/**'] }],
      schedule: { cron: '0 * * * *', timezone: 'UTC' },
      cooldown_ms: 60_000,
    },
  }, 'u1');

  await seed(store, 'UPDATE public_board_extensions SET last_collected_at=100000, next_scheduled_at=9999999999999 WHERE id=?', created.id);
  const matched = await boardExtensionWebhook(store, 'acc1', 'push', {
    ref: 'refs/heads/main',
    after: 'b'.repeat(40),
    repository: { id: 101 },
    commits: [{ added: ['docs/index.md'], modified: [], removed: [] }],
  }, { now: 110_000 });
  assert.deepEqual(matched, [created.id]);

  assert.equal((await claimDueExtensionTriggers(store, 120_000)).length, 0);
  const claimed1 = await claimDueExtensionTriggers(store, 160_000);
  assert.equal(claimed1.length, 1);
  assert.equal(claimed1[0].triggerKind, 'webhook');
  assert.equal(claimed1[0].triggerRef, 'push:' + 'b'.repeat(12));

  // Cron misfire 'skip' fires once and skips to next future slot.
  const oneAm = Date.UTC(2026, 11, 3, 1, 0, 0);
  const nineThirty = Date.UTC(2026, 11, 3, 9, 30, 0);
  const tenAm = Date.UTC(2026, 11, 3, 10, 0, 0);
  await seed(store, 'UPDATE public_board_extensions SET next_scheduled_at=?, last_collected_at=NULL WHERE id=?', oneAm, created.id);
  const claimedCron = await claimDueExtensionTriggers(store, nineThirty);
  assert.equal(claimedCron.length, 1);
  assert.equal(claimedCron[0].triggerKind, 'schedule');
  assert.equal(Number(copyGet(store, 'SELECT next_scheduled_at FROM public_board_extensions WHERE id=?', created.id).next_scheduled_at), tenAm);
  assert.equal((await claimDueExtensionTriggers(store, nineThirty + 1000)).length, 0);
});

test('runtime input enforces 50 MiB project-admin / 200 MiB super-admin ceilings and independent origin gate on enable', async t => {
  assert.equal(parseBoardExtensionRuntimeInput({ max_output_bytes: 50 * 1024 * 1024 }, undefined, { isSuperAdmin: false }).max_output_bytes, 50 * 1024 * 1024);
  assert.throws(
    () => parseBoardExtensionRuntimeInput({ max_output_bytes: 80 * 1024 * 1024 }, undefined, { isSuperAdmin: false }),
    err => err?.code === 'board_extension_output_limit_super_admin_only',
  );
  assert.equal(parseBoardExtensionRuntimeInput({ max_output_bytes: 200 * 1024 * 1024 }, undefined, { isSuperAdmin: true }).max_output_bytes, 200 * 1024 * 1024);

  assert.throws(
    () => parseBoardExtensionTriggersInput({ schedule: { cron: 'bad cron', timezone: 'UTC' } }),
    err => err?.code === 'invalid_schedule_cron',
  );
  assert.throws(
    () => parseBoardExtensionTriggersInput({ schedule: { cron: '0 4 * * *', timezone: 'Mars/Phobos' } }),
    err => err?.code === 'invalid_schedule_timezone',
  );

  // Creating enabled tab without independent origin fails with 409 board_origin_required; disabled draft succeeds.
  const store = await memStore(t);
  await seed(store, `INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc1','App','github_app','1','{}','2026-01-01T00:00:00Z')`);
  await seed(store, `INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','octo/hello','10','acc1')`);

  await assert.rejects(
    () => createBoardExtension(store, '101', { slug: 'docs', title: 'Docs', command: 'npm run build', enabled: true }, 'u1'),
    err => err?.status === 409 && err?.code === 'board_origin_required',
  );
  const draft = await createBoardExtension(store, '101', { slug: 'docs', title: 'Docs', command: 'npm run build', enabled: false }, 'u1');
  assert.equal(draft.enabled, false);
  assert.equal(draft.command, 'npm run build');

  await assert.rejects(
    () => updateBoardExtension(store, '101', 'docs', { expected_revision: 1, enabled: true }, 'u1'),
    err => err?.status === 409 && err?.code === 'board_origin_required',
  );
});

test('runBoardExtension reports terminating signal instead of collapsing null exit_code to code -1', async t => {
  const store = await memStore(t);
  const sealed = store.secrets.seal({ token: 'ghp_signal_test_token_1234567890' }, 'account:acc1');
  await seed(store, `INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc1','Bot','bot_account',NULL,?,'2026-01-01T00:00:00Z')`, sealed);
  await seed(store, `INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','octo/hello','10','acc1')`);
  await createBoardExtension(store, '101', { slug: 'docs', title: 'Docs', command: 'npm run build', enabled: false }, 'u1');

  const boardDir = mkdtempSync(join(tmpdir(), 'board-ext-signal-ut-'));
  t.after(() => rmSync(boardDir, { recursive: true, force: true }));

  const commitSha = '1'.repeat(40);
  const treeSha = '2'.repeat(40);
  const github = createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const send = value => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (pathname === '/repositories/101' || pathname === '/repos/octo/hello') return send({ id: 101, owner: { id: 10 }, default_branch: 'main', full_name: 'octo/hello' });
    if (pathname === '/repos/octo/hello/git/ref/heads/main') return send({ object: { sha: commitSha } });
    if (pathname === `/repos/octo/hello/git/commits/${commitSha}`) return send({ tree: { sha: treeSha } });
    if (pathname === `/repos/octo/hello/git/trees/${treeSha}`) return send({ sha: treeSha, tree: [], truncated: false });
    res.writeHead(404); res.end();
  });
  github.listen(0, '127.0.0.1');
  await once(github, 'listening');
  t.after(() => new Promise(resolve => { github.close(resolve); github.closeAllConnections?.(); }));

  let commandResult = { exit_code: null, signal: 'SIGKILL', timed_out: false, output: 'building...' };
  const manager = {
    async call(method, path, body) {
      if (method === 'GET' && path === '/v1/projects/101') return { state: 'ready', generation: 1 };
      if (method === 'POST' && path === '/v1/projects/101/execute') {
        if (body?.request?.type === 'workspace_command') return { ok: true, result: commandResult };
        return { ok: true, result: {} };
      }
      throw new Error(`unexpected manager call ${method} ${path}`);
    },
  };

  const deps = {
    store,
    boardDirectory: boardDir,
    manager,
    apiUrl: `http://127.0.0.1:${github.address().port}`,
    now: () => 1_700_000_000_000,
    publishOutputs: async () => {},
  };

  const killed = await runBoardExtension(deps, {
    repositoryId: '101',
    slug: 'docs',
    mode: 'dry_run',
    triggerKind: 'manual',
    persistRunRecord: false,
  });
  assert.equal(killed.status, 'failed');
  assert.equal(killed.error_code, 'board_extension_command_failed');
  assert.equal(killed.error_message, 'Build command terminated by signal SIGKILL.');
  assert.ok(!killed.error_message.includes('code -1'));

  commandResult = { exit_code: 2, signal: null, timed_out: false, output: 'failed' };
  const exited = await runBoardExtension(deps, {
    repositoryId: '101',
    slug: 'docs',
    mode: 'dry_run',
    triggerKind: 'manual',
    persistRunRecord: false,
  });
  assert.equal(exited.status, 'failed');
  assert.equal(exited.error_code, 'board_extension_command_failed');
  assert.equal(exited.error_message, 'Build command exited with code 2.');
});
