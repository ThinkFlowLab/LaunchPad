import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicBoardFixture } from '../../fixtures/public-board-fixtures.mjs';
import { repository, testPassword } from '../../fixtures/helpers.mjs';
import { seed } from '../../fixtures/store.mjs';
import { createModelGatewayHub } from '../../../dist/harness/model-gateway.js';
import { RunnerClient } from '../../../manager/runner-client.mjs';
import { validateCall } from '../../../manager/project-runner-calls.mjs';
import { ManagementService } from '../../../dist/management/service.js';
import { RuleService } from '../../../dist/rules/service.js';
import { TaskCommands } from '../../../dist/tasks/commands.js';
import { resolvePrincipalActor } from '../../../dist/identity/authorization.js';
import { createProjectSecretEnvironment } from '../../../dist/projects/secrets.js';
import { readBoardScript } from '../../../dist/public-board/scripts.js';

const daemonModulePath = fileURLToPath(new URL('../../../runner/daemon.mjs', import.meta.url));

async function realRunnerManagerFixture(t, repositoryId) {
  const root = mkdtempSync(join(tmpdir(), 'board-editor-runner-'));
  const sockDir = mkdtempSync('/tmp/bedit-');
  const runnerSock = join(sockDir, 'runner.sock');
  const secretSock = join(sockDir, 'secret-agent.sock');
  const daemonToken = 'b'.repeat(64);

  const gw = createModelGatewayHub();
  const gwServer = http.createServer((req, res) => gw.handleIncoming(req, res));
  gwServer.on('upgrade', (req, socket, head) => gw.handleUpgrade(req, socket, head));
  gwServer.listen(0, '127.0.0.1');
  await once(gwServer, 'listening');
  const gwPort = gwServer.address().port;

  const bootScript = `
    import { startRunnerDaemon } from ${JSON.stringify(daemonModulePath)};
    const d = await startRunnerDaemon({
      socketPath: process.env.TEST_RUNNER_SOCK,
      token: process.env.TEST_DAEMON_TOKEN,
      ssh: false,
      secrets: {
        socketPath: process.env.TEST_SECRET_SOCK,
        upstream: { url: process.env.TEST_UPSTREAM_URL },
      },
    });
    process.stdout.write('READY\\n');
    const stop = async () => { await d.close(); process.exit(0); };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
  `;
  const daemonProc = spawn(process.execPath, ['--input-type=module', '-e', bootScript], {
    env: {
      PATH: process.env.PATH,
      BOT_LOCAL_EXECUTION: 'true',
      BOT_LOCAL_WORKSPACE: root,
      TEST_RUNNER_SOCK: runnerSock,
      TEST_SECRET_SOCK: secretSock,
      TEST_DAEMON_TOKEN: daemonToken,
      TEST_UPSTREAM_URL: `http://127.0.0.1:${gwPort}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let daemonErr = '';
  daemonProc.stderr.on('data', chunk => { daemonErr += chunk.toString('utf8'); });
  await new Promise((resolveReady, rejectReady) => {
    let out = '';
    const onData = chunk => {
      out += chunk.toString('utf8');
      if (out.includes('READY')) {
        daemonProc.stdout.off('data', onData);
        resolveReady();
      }
    };
    daemonProc.stdout.on('data', onData);
    daemonProc.once('exit', code => rejectReady(new Error(`daemon exited early (${code}): ${daemonErr}`)));
    daemonProc.once('error', rejectReady);
  });

  t.after(async () => {
    if (daemonProc.exitCode === null) {
      daemonProc.kill('SIGTERM');
      await Promise.race([once(daemonProc, 'exit'), new Promise(r => setTimeout(r, 3000))]);
      if (daemonProc.exitCode === null) daemonProc.kill('SIGKILL');
    }
    await new Promise(resolve => { gwServer.close(resolve); gwServer.closeAllConnections?.(); });
    rmSync(sockDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  const client = new RunnerClient({ socketPath: runnerSock, token: daemonToken });
  const manager = {
    async call(method, path, input) {
      if (method === 'GET' && path === `/v1/projects/${repositoryId}`) {
        return { repository_id: repositoryId, state: 'ready', generation: 1, revision: 1 };
      }
      if (method === 'POST' && path === `/v1/projects/${repositoryId}/execute`) {
        validateCall(input.request);
        const rawReq = {
          ...input.request,
          operation_id: input.operation_id,
          ...(input.ssh ? { ssh: input.ssh } : {}),
          ...(input.secrets ? { secrets: input.secrets } : {}),
        };
        return await client.execute(rawReq, { timeoutMs: (rawReq.timeout_ms || 30_000) + 30_000 });
      }
      throw new Error(`unexpected manager call ${method} ${path}`);
    },
  };
  return { root, manager };
}

async function stubBuiltInCollector(input) {
  mkdirSync(join(input.directory, 'board/data'), { recursive: true });
  mkdirSync(join(input.directory, 'public/data', String(input.repository.full_name)), { recursive: true });
  writeFileSync(
    join(input.directory, 'board/data/snapshot.json'),
    JSON.stringify({
      repository: { name: input.repository.full_name },
      generated_at: '2026-12-20T08:00:00Z',
      overview: { open_issues: 5, open_prs: 2 },
    }),
  );
  writeFileSync(
    join(input.directory, 'board/data/delivery-health.json'),
    JSON.stringify({ merged_count: 14, observability: { ci: { first_pass_rate: 0.92 } } }),
  );
  writeFileSync(
    join(input.directory, 'board/data/manifest.json'),
    JSON.stringify({ schema: 'launchpad.board-manifest/v1', repository: input.repository.full_name, extensions: [] }),
  );
  writeFileSync(join(input.directory, 'summary.json'), JSON.stringify({ repo: input.repository.full_name }));
  writeFileSync(join(input.directory, 'config.json'), JSON.stringify({ bots: [], longOpenIssueDays: 30, internalContributors: {} }));
}

async function loginAs(h, username, password) {
  const r = await fetch(`${h.admin}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: h.admin },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(r.status, 200);
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const body = await r.json();
  const csrf = body.csrf_token;
  return async (path, method = 'GET', payload = undefined) => {
    const res = await fetch(`${h.admin}${path}`, {
      method,
      headers: {
        Cookie: cookie,
        ...(method !== 'GET' ? { Origin: h.admin, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' } : {}),
      },
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
    });
    const text = await res.text();
    let value;
    try { value = text ? JSON.parse(text) : null; } catch { value = text; }
    return { status: res.status, headers: res.headers, value };
  };
}

test('unified public_board_extensions visual editor: migration cleanup, starter templates, isolated scriptOverrides dry_run, independent/sandbox preview serving, preview_board_extension_change RBAC, optimistic-lock apply-preview, and cleanup', async t => {
  const runnerEnv = await realRunnerManagerFixture(t, '101');
  const f = await publicBoardFixture(t, stubBuiltInCollector, {
    manager: runnerEnv.manager,
    cooldownMs: 0,
    independentOrigin: true,
  });
  const { h, boards, admin, owner } = f;
  await repository(admin, owner.id, '101');

  // Seed initial built-in snapshot.
  await f.hook('seed-builtin');
  await boards.drain();

  // 1. Migration 0076 dropped all legacy public_board_managed* tables and legacy endpoints return 404.
  const tables = await h.store.pg.sql`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name LIKE 'public_board_managed%'
  `;
  assert.equal(tables.length, 0, 'legacy public_board_managed* tables must be dropped');
  const legacyRoute = await admin('/api/repositories/101/board/managed');
  assert.equal(legacyRoute.status, 404);

  // 2. Empty editor state, built-in preview session, & starter templates.
  const emptyEditor = await admin('/api/repositories/101/board/editor');
  assert.equal(emptyEditor.status, 200);
  assert.deepEqual(emptyEditor.value.extensions, []);
  assert.equal(emptyEditor.value.templates.length, 3);
  assert.equal(emptyEditor.value.can_configure, true);
  assert.equal(emptyEditor.value.board.has_builtin_snapshot, true);

  // Built-in preview session serves live single-repo board HTML with hidden topbar + picker + real snapshot/delivery data.
  const badBuiltinTab = await admin('/api/repositories/101/board/editor/builtin-preview-session', 'POST', { tab: 'nope' });
  assert.equal(badBuiltinTab.status, 400);
  const builtinSess = await admin('/api/repositories/101/board/editor/builtin-preview-session', 'POST', { tab: 'overview' });
  assert.equal(builtinSess.status, 201);
  assert.equal(builtinSess.value.source, 'builtin');
  assert.equal(builtinSess.value.mode, 'independent_origin');
  assert.ok(builtinSess.value.preview_url.startsWith(`${f.boardOrigin}/boards/octo/hello/editor-preview/`));
  assert.ok(builtinSess.value.preview_url.endsWith('#overview'));

  const builtinHtmlRes = await fetch(builtinSess.value.preview_url);
  assert.equal(builtinHtmlRes.status, 200);
  const builtinHtml = await builtinHtmlRes.text();
  assert.ok(builtinHtml.includes('data-launchpad-editor-embed="1"'), 'builtin preview must hide duplicate topbar');
  assert.ok(builtinHtml.includes('data-launchpad-board-picker="1"'), 'builtin preview must inject read-only picker');
  assert.equal((await fetch(new URL('./style.css', builtinSess.value.preview_url))).status, 200);
  assert.equal((await fetch(new URL('./delivery-view.js', builtinSess.value.preview_url))).status, 200);
  const builtinSnap = await (await fetch(new URL('./data/snapshot.json', builtinSess.value.preview_url))).json();
  assert.equal(builtinSnap.overview.open_issues, 5);
  const dh7Res = await fetch(new URL('./data/delivery-health.json', builtinSess.value.preview_url));
  assert.equal(dh7Res.status, 200);
  assert.equal((await dh7Res.json()).observability?.window?.days, 7);
  const dh30Res = await fetch(new URL('./data/delivery-health.json?window=30d', builtinSess.value.preview_url));
  assert.equal(dh30Res.status, 200);
  assert.equal((await dh30Res.json()).observability?.window?.days, 30);
  const dhBadRes = await fetch(new URL('./data/delivery-health.json?window=invalid', builtinSess.value.preview_url));
  assert.equal(dhBadRes.status, 200);
  assert.equal((await dhBadRes.json()).observability?.window?.days, 7);
  const builtinManifest = await (await fetch(new URL('./data/manifest.json', builtinSess.value.preview_url))).json();
  assert.deepEqual(builtinManifest.extensions, []);

  const tplList = await admin('/api/repositories/101/board/editor/templates');
  assert.equal(tplList.status, 200);
  assert.equal(tplList.value.templates.length, 3);

  // Create real custom static-site tab from starter template.
  const created = await admin('/api/repositories/101/board/editor/from-template', 'POST', {
    template_id: 'delivery-overview',
    slug: 'delivery-custom',
    title: '交付效能总览',
  });
  assert.equal(created.status, 201);
  assert.equal(created.value.extension.slug, 'delivery-custom');
  assert.equal(created.value.script.path, 'delivery-custom/build.mjs');
  const initialScriptsRev = created.value.scripts_revision;
  assert.ok(initialScriptsRev >= 1);

  // Seed a real $BOARD_DATA_DIR file so starter build script picks up genuine data (zero fake data).
  const seededData = await admin('/api/repositories/101/board/data', 'PUT', {
    path: 'ai-board/delivery-custom/summary.json',
    content: JSON.stringify({ headline: '主干回归稳定', updated_at: '2026-12-20T08:00:00Z' }),
  });
  assert.equal(seededData.status, 200);

  // 3. Dry-run persists verified preview artifact to state/preview-apps/<slug>/<runId>/ and cleans older previews.
  const dry1 = await admin('/api/repositories/101/board/extensions/delivery-custom/runs', 'POST', { mode: 'dry_run' });
  assert.equal(dry1.status, 201);
  assert.equal(dry1.value.run.status, 'succeeded');
  const run1Id = dry1.value.run.preview.preview_run_id;
  assert.ok(run1Id, 'dry_run must return preview_run_id');
  assert.equal(dry1.value.run.preview.has_preview_artifact, true);

  const previewSlugDir = join(boards.directory, owner.id, '101', 'state', 'preview-apps', 'delivery-custom');
  assert.deepEqual(readdirSync(previewSlugDir), [run1Id]);
  // Live published-apps is STILL untouched!
  const publishedSlugDir = join(boards.directory, owner.id, '101', 'state', 'published-apps', 'delivery-custom');
  assert.equal(existsSync(publishedSlugDir), false);

  // Second dry-run cleans up previous run1Id preview directory automatically.
  const dry2 = await admin('/api/repositories/101/board/extensions/delivery-custom/runs', 'POST', { mode: 'dry_run' });
  assert.equal(dry2.status, 201);
  const run2Id = dry2.value.run.preview.preview_run_id;
  assert.notEqual(run2Id, run1Id);
  assert.deepEqual(readdirSync(previewSlugDir), [run2Id]);

  // 4. Independent-origin editor preview session: frame-ancestors, picker injection ONLY on preview, relative assets & ../../data/snapshot.json, cross-origin isolation.
  const sessRes = await admin('/api/repositories/101/board/extensions/delivery-custom/editor-preview-session', 'POST', {
    source: 'dry_run',
    run_id: run2Id,
  });
  assert.equal(sessRes.status, 201);
  assert.equal(sessRes.value.mode, 'independent_origin');
  assert.equal(sessRes.value.sandbox, null);
  assert.ok(sessRes.value.preview_url.startsWith(`${f.boardOrigin}/boards/octo/hello/editor-preview/`));

  const previewHtmlRes = await fetch(sessRes.value.preview_url);
  assert.equal(previewHtmlRes.status, 200);
  const previewCsp = previewHtmlRes.headers.get('content-security-policy') || '';
  assert.match(previewCsp, new RegExp(`frame-ancestors 'self' ${h.admin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  const previewHtml = await previewHtmlRes.text();
  assert.ok(previewHtml.includes('data-launchpad-board-picker="1"'), 'editor preview HTML must inject read-only picker script');
  assert.ok(previewHtml.includes('data-board-block="hero-summary"'), 'starter template HTML must expose hero-summary');
  assert.ok(previewHtml.includes('data-board-block="history-trend-chart"'), 'starter template HTML must expose SVG history chart');
  assert.ok(previewHtml.includes('data-board-block="distribution-bars"'), 'starter template HTML must expose distribution bars');
  assert.ok(previewHtml.includes('data-board-block="data-inventory"'), 'starter template HTML must expose interactive table');
  assert.ok(previewHtml.includes('主干回归稳定'), 'starter template must render real $BOARD_DATA_DIR data');

  // Relative ./styles.css aligns 1:1 with live board warm-paper palette, and ./app.js is valid JS.
  const relCssRes = await fetch(new URL('./styles.css', sessRes.value.preview_url));
  assert.equal(relCssRes.status, 200);
  const relCss = await relCssRes.text();
  assert.ok(relCss.includes('#f9f9f7'), 'starter template CSS must align with live board warm-paper palette');
  const relJsRes = await fetch(new URL('./app.js', sessRes.value.preview_url));
  assert.equal(relJsRes.status, 200);

  // Relative ./data.json and ../../data/snapshot.json both resolve with 200 on the preview path!
  const relDataRes = await fetch(new URL('./data.json', sessRes.value.preview_url));
  assert.equal(relDataRes.status, 200);
  const relDataJson = await relDataRes.json();
  assert.equal(relDataJson.slug, 'delivery-custom');
  const snapRes = await fetch(new URL('../../data/snapshot.json', sessRes.value.preview_url));
  assert.equal(snapRes.status, 200);
  const snapJson = await snapRes.json();
  assert.equal(snapJson.overview.open_issues, 5);

  // Independent board host still blocks /api/* strictly (404).
  const apiOnBoardHost = await fetch(`${f.boardOrigin}/api/auth/me`);
  assert.equal(apiOnBoardHost.status, 404);

  // 5. Publish live tab -> verify live /apps/<slug>/ has NO picker script and keeps frame-ancestors 'self'.
  const pubRes = await admin('/api/repositories/101/board/extensions/delivery-custom/runs', 'POST', { mode: 'publish' });
  assert.equal(pubRes.status, 201);
  assert.equal(pubRes.value.run.status, 'succeeded');

  const liveAppRes = await fetch(`${f.boardOrigin}/boards/octo/hello/apps/delivery-custom/`);
  assert.equal(liveAppRes.status, 200);
  const liveCsp = liveAppRes.headers.get('content-security-policy') || '';
  assert.match(liveCsp, /frame-ancestors 'self'/);
  assert.ok(!liveCsp.includes(h.admin), 'public /apps/ route must NOT allow console frame-ancestors');
  const liveHtml = await liveAppRes.text();
  assert.ok(!liveHtml.includes('data-launchpad-board-picker'), 'public /apps/ HTML must NEVER inject picker script');
  assert.ok(liveHtml.includes('主干回归稳定'));

  // 6. Degraded opaque-origin sandbox preview when independent board origin is NOT configured.
  const savedBoardOrigin = f.boardOrigin;
  await h.store.settings.remove('public_board.origin');
  const degradedSess = await admin('/api/repositories/101/board/extensions/delivery-custom/editor-preview-session', 'POST', {
    source: 'dry_run',
    run_id: run2Id,
  });
  assert.equal(degradedSess.status, 201);
  assert.equal(degradedSess.value.mode, 'sandbox_degraded');
  assert.equal(degradedSess.value.sandbox, 'allow-scripts');
  assert.ok(degradedSess.value.preview_url.startsWith('/board-preview/'));

  const sandboxHtmlRes = await fetch(`${h.admin}${degradedSess.value.preview_url}`);
  assert.equal(sandboxHtmlRes.status, 200);
  const sandboxCsp = sandboxHtmlRes.headers.get('content-security-policy') || '';
  assert.match(sandboxCsp, /sandbox allow-scripts/);
  assert.ok(!sandboxCsp.includes('allow-same-origin'), 'degraded sandbox MUST NEVER grant allow-same-origin');
  assert.equal(sandboxHtmlRes.headers.get('access-control-allow-origin'), '*');
  assert.ok((await sandboxHtmlRes.text()).includes('data-launchpad-board-picker="1"'));

  const sandboxDataRes = await fetch(`${h.admin}${degradedSess.value.preview_url}data.json`);
  assert.equal(sandboxDataRes.status, 200);
  assert.equal(sandboxDataRes.headers.get('access-control-allow-origin'), '*');

  // Degraded sandbox also supports built-in tab preview with opaque origin and CORS headers.
  const degradedBuiltin = await admin('/api/repositories/101/board/editor/builtin-preview-session', 'POST', { tab: 'ci' });
  assert.equal(degradedBuiltin.status, 201);
  assert.equal(degradedBuiltin.value.mode, 'sandbox_degraded');
  assert.equal(degradedBuiltin.value.sandbox, 'allow-scripts');
  assert.ok(degradedBuiltin.value.preview_url.startsWith('/board-preview/'));
  assert.ok(degradedBuiltin.value.preview_url.endsWith('#ci'));
  const degradedBuiltinHtmlRes = await fetch(`${h.admin}${degradedBuiltin.value.preview_url.split('#')[0]}`);
  assert.equal(degradedBuiltinHtmlRes.status, 200);
  assert.equal(degradedBuiltinHtmlRes.headers.get('access-control-allow-origin'), '*');
  assert.ok((await degradedBuiltinHtmlRes.text()).includes('data-launchpad-editor-embed="1"'));

  // Re-enabling independent origin fails closed on degraded /board-preview/ URL!
  await h.store.settings.set('public_board.origin', { origin: savedBoardOrigin, checked_at: new Date().toISOString() });
  const staleSandbox = await fetch(`${h.admin}${degradedSess.value.preview_url}`);
  assert.equal(staleSandbox.status, 404);

  // 7. Create a read-only viewer (tasks.read only) and a Feishu service principal for RBAC checks.
  const viewerPwd = testPassword();
  const viewerCreate = await admin('/api/users', 'POST', {
    username: 'board-editor-viewer',
    password: viewerPwd,
    repository_ids: ['101'],
  });
  assert.equal(viewerCreate.status, 201);
  const viewerPrincipal = (await h.store.pg.sql`SELECT id FROM principals WHERE user_id=${viewerCreate.value.user.id}`)[0];
  await seed(
    h.store,
    "UPDATE scoped_grants SET role='viewer',policy='explicit',capabilities=? WHERE principal_id=?",
    JSON.stringify(['tasks.read']),
    viewerPrincipal.id,
  );
  const viewerReq = await loginAs(h, 'board-editor-viewer', viewerPwd);

  // Viewer CAN read editor state and issue preview session, CANNOT create from template or apply-preview.
  const viewerEditor = await viewerReq('/api/repositories/101/board/editor');
  assert.equal(viewerEditor.status, 200);
  assert.equal(viewerEditor.value.can_configure, false);
  const viewerSess = await viewerReq('/api/repositories/101/board/extensions/delivery-custom/editor-preview-session', 'POST', {
    source: 'published',
  });
  assert.equal(viewerSess.status, 201);
  const viewerCreateTpl = await viewerReq('/api/repositories/101/board/editor/from-template', 'POST', {
    template_id: 'blank-responsive',
    slug: 'viewer-attempt',
  });
  assert.equal(viewerCreateTpl.status, 403);

  // 8. ManagementService preview_board_extension_change (memory-only scriptOverrides, RBAC, fail-closed secrets).
  const secretVal = 'board_editor_super_secret_987654';
  await createProjectSecretEnvironment(h.store, '101', {
    name: 'board-test-sec',
    variables: [{ name: 'API_KEY', is_secret: true, value: secretVal }],
  }, 'admin');

  const mgmt = new ManagementService(h.store, new RuleService(h.store), new TaskCommands(h.store), undefined);
  mgmt.boards = boards;

  const adminPrincipal = (await h.store.pg.sql`SELECT p.id FROM principals p JOIN users u ON u.id = p.user_id WHERE u.username='administrator' LIMIT 1`)[0];
  const adminActor = await resolvePrincipalActor(h.store, adminPrincipal.id);
  const viewerActor = await resolvePrincipalActor(h.store, viewerPrincipal.id);

  await seed(h.store, "INSERT INTO principals(id,kind,authorization_revision,active,project_id,tenant_id,maintenance) VALUES('p-svc-editor','service',1,1,NULL,'github.com:10','feishu-group-binding')");
  await seed(
    h.store,
    "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at) VALUES('g-svc-ed','p-svc-editor','github.com:10','101','project','service',?,'explicit_delegation',?,'channel_service_binding','chat:1',?)",
    JSON.stringify(['tasks.read', 'config.write']),
    adminPrincipal.id,
    Date.now(),
  );
  const svcActor = await resolvePrincipalActor(h.store, 'p-svc-editor');

  const originalScript = (await readBoardScript(boards.directory, '101', 'delivery-custom/build.mjs')).content;
  const updatedScript = originalScript.replace('交付效能总览', '交付效能总览（预览更新版）');

  // Service principal MUST be refused even with config.write.
  await assert.rejects(
    () => mgmt.query(svcActor, {
      operation: 'preview_board_extension_change',
      target: { project_id: '101' },
      arguments: {
        slug: 'delivery-custom',
        expected_revision: 1,
        expected_scripts_revision: initialScriptsRev,
        summary: 'svc attempt',
        script_changes: [{ op: 'upsert', path: 'delivery-custom/build.mjs', content: updatedScript }],
      },
    }),
    err => err.status === 403,
  );

  // Secret in script_changes MUST fail closed before touching disk or running container.
  await assert.rejects(
    () => mgmt.query(adminActor, {
      operation: 'preview_board_extension_change',
      target: { project_id: '101' },
      arguments: {
        slug: 'delivery-custom',
        expected_revision: 1,
        expected_scripts_revision: initialScriptsRev,
        summary: 'leak attempt',
        script_changes: [{ op: 'upsert', path: 'delivery-custom/build.mjs', content: `${updatedScript}\n// ${secretVal}\n` }],
      },
    }),
    err => err.code === 'board_script_secret_blocked',
  );

  // Viewer (tasks.read only) gets diff preview with zero disk/DB writes and skips dry_run execution.
  const viewerPreviewRes = await mgmt.query(viewerActor, {
    operation: 'preview_board_extension_change',
    target: { project_id: '101' },
    arguments: {
      slug: 'delivery-custom',
      expected_revision: 1,
      expected_scripts_revision: initialScriptsRev,
      summary: '只读预览测试',
      script_changes: [{ op: 'upsert', path: 'delivery-custom/build.mjs', content: updatedScript }],
      run_dry_run: true,
    },
  });
  const viewerPreview = viewerPreviewRes.preview;
  assert.equal(viewerPreview.kind, 'board_extension_change');
  assert.equal(viewerPreview.file_diffs.length, 1);
  assert.equal(viewerPreview.dry_run.executed, false);
  assert.equal(viewerPreview.dry_run.skipped_reason, 'config_write_required');

  // Admin gets diff + isolated in-memory scriptOverrides dry_run WITHOUT mutating $BOARD_SCRIPTS_DIR!
  const adminPreviewRes = await mgmt.query(adminActor, {
    operation: 'preview_board_extension_change',
    target: { project_id: '101' },
    arguments: {
      slug: 'delivery-custom',
      expected_revision: 1,
      expected_scripts_revision: initialScriptsRev,
      summary: '更新标题为预览更新版',
      script_changes: [{ op: 'upsert', path: 'delivery-custom/build.mjs', content: updatedScript }],
      extension_patch: { title: '交付效能总览 V2' },
      run_dry_run: true,
    },
  });
  const adminPreview = adminPreviewRes.preview;
  assert.equal(adminPreview.kind, 'board_extension_change');
  assert.equal(adminPreview.dry_run.executed, true);
  assert.equal(adminPreview.dry_run.status, 'succeeded');
  assert.ok(adminPreview.dry_run.preview_run_id);
  assert.equal(adminPreview.extension_diff.length, 1);
  assert.equal(adminPreview.extension_diff[0].after, '交付效能总览 V2');

  // Verify $BOARD_SCRIPTS_DIR on disk is STILL completely untouched!
  const diskAfterPreview = (await readBoardScript(boards.directory, '101', 'delivery-custom/build.mjs')).content;
  assert.equal(diskAfterPreview, originalScript);

  // Verify preview artifact actually rendered the in-memory script override!
  const overrideSess = await admin('/api/repositories/101/board/extensions/delivery-custom/editor-preview-session', 'POST', {
    source: 'dry_run',
    run_id: adminPreview.dry_run.preview_run_id,
  });
  assert.equal(overrideSess.status, 201);
  const overrideHtml = await (await fetch(overrideSess.value.preview_url)).text();
  assert.ok(overrideHtml.includes('交付效能总览（预览更新版）'));

  // 9. apply-preview: RBAC, scope mismatch, optimistic lock, and atomic save + publish!
  const viewerApply = await viewerReq('/api/repositories/101/board/extensions/delivery-custom/apply-preview', 'POST', {
    preview_id: adminPreview.preview_id,
    expected_revision: 1,
    expected_scripts_revision: initialScriptsRev,
  });
  assert.equal(viewerApply.status, 403);

  const wrongSlugApply = await admin('/api/repositories/101/board/extensions/other-tab/apply-preview', 'POST', {
    preview_id: adminPreview.preview_id,
    expected_revision: 1,
    expected_scripts_revision: initialScriptsRev,
  });
  assert.equal(wrongSlugApply.status, 409);
  assert.equal(wrongSlugApply.value.error, 'board_preview_scope_mismatch');

  const staleRevApply = await admin('/api/repositories/101/board/extensions/delivery-custom/apply-preview', 'POST', {
    expected_revision: 1,
    expected_scripts_revision: initialScriptsRev + 99,
    script_changes: [{ op: 'upsert', path: 'delivery-custom/build.mjs', content: updatedScript }],
  });
  assert.equal(staleRevApply.status, 409);
  assert.equal(staleRevApply.value.error, 'board_scripts_revision_conflict');

  const applied = await admin('/api/repositories/101/board/extensions/delivery-custom/apply-preview', 'POST', {
    preview_id: adminPreview.preview_id,
    expected_revision: 1,
    expected_scripts_revision: initialScriptsRev,
    publish: true,
  });
  assert.equal(applied.status, 201);
  assert.equal(applied.value.extension.title, '交付效能总览 V2');
  assert.equal(applied.value.extension.revision, 2);
  assert.ok(applied.value.scripts_revision > initialScriptsRev);
  assert.equal(applied.value.run?.status, 'succeeded');

  // Disk script and live hosted /apps/delivery-custom/ now match the confirmed preview!
  const diskAfterApply = (await readBoardScript(boards.directory, '101', 'delivery-custom/build.mjs')).content;
  assert.equal(diskAfterApply, updatedScript);
  const liveAfterApply = await (await fetch(`${f.boardOrigin}/boards/octo/hello/apps/delivery-custom/`)).text();
  assert.ok(liveAfterApply.includes('交付效能总览（预览更新版）'));
  assert.ok(!liveAfterApply.includes('data-launchpad-board-picker'));

  // 10. Deleting project cleans state/preview-apps and revokes active preview sessions.
  await boards.removeProject('101', owner.id);
  assert.equal(existsSync(previewSlugDir), false);
  const revokedPreview = await fetch(overrideSess.value.preview_url);
  assert.equal(revokedPreview.status, 404);
});
