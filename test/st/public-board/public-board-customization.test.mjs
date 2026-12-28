import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { publicBoardFixture } from '../../fixtures/public-board-fixtures.mjs';
import { Onboarding } from '../../../dist/onboarding/service.js';
import { publicBoardApi } from '../../../dist/public-board/api.js';
import { resolvePrincipalActor } from '../../../dist/identity/authorization.js';
import { repository, testPassword } from '../../fixtures/helpers.mjs';
import { seed } from '../../fixtures/store.mjs';
import { copyGet, auditGet } from '../../fixtures/identity-copies.mjs';

function rawRequest(origin, path, { method = 'GET', headers = {}, body } = {}) {
  const target = new URL(path, origin);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method,
      headers: { Connection: 'close', ...headers },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('independent public board origin is strictly required (no single-domain fallback), enforces Host isolation, zero cookies, console 307 redirects, and probe verification', async t => {
  let listenerUrl = '';
  const f = await publicBoardFixture(t, undefined, { independentOrigin: false }, store => ({
    publicOrigin: 'https://deploy-bot.example.com',
    onboarding: new Onboarding(store, {
      probe: async raw => {
        const target = new URL(raw);
        if (target.hostname === 'redirect.invalid') return { status: 302, body: '' };
        if (target.hostname === 'forged.invalid') return { status: 200, body: JSON.stringify({ proof: 'wrong' }) };
        const res = await rawRequest(listenerUrl, target.pathname + target.search, { headers: { Host: target.hostname } });
        return { status: res.status, body: res.body };
      },
    }),
  }));
  const { h, boards, owner, admin } = f;
  listenerUrl = h.webhook;
  await repository(admin, owner.id, '101');

  // Without an independent public board origin:
  // 1) Webhooks & seed do NOT collect snapshots;
  // 2) Console host rejects all /dashboard/* and /boards/* routes with 404 (zero single-domain fallback);
  // 3) Enabling a board or triggering manual collection fails with 409 board_origin_required (disabling stays allowed);
  // 4) Installations API reports board_state='origin_required', board_url=null, board_origin_configured=false.
  await f.hook('seed-before-origin');
  await boards.seed();
  await boards.drain();
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM public_board_jobs').n, 0);
  for (const blockedPath of ['/dashboard/', '/boards/', '/boards/octo/hello/', '/boards/octo/hello/apps/demo/index.html']) {
    assert.equal((await rawRequest(h.webhook, blockedPath)).status, 404, `unconfigured ${blockedPath}`);
  }
  const enableWithoutOrigin = await admin('/api/installations/101/board', 'PATCH', { enabled: true });
  assert.equal(enableWithoutOrigin.status, 409);
  assert.equal(enableWithoutOrigin.value.error, 'board_origin_required');
  const collectWithoutOrigin = await admin('/api/repositories/101/board/collect', 'POST', {});
  assert.equal(collectWithoutOrigin.status, 409);
  assert.equal(collectWithoutOrigin.value.error, 'board_origin_required');
  const listedBefore = (await admin('/api/installations')).value.repositories.find(r => r.id === '101');
  assert.equal(listedBefore.board_enabled, true);
  assert.equal(listedBefore.board_state, 'origin_required');
  assert.equal(listedBefore.board_url, null);
  assert.equal(listedBefore.board_origin_configured, false);
  // Turning off visibility stays allowed even without an independent board origin; clear explicit row afterwards to keep default public visibility.
  assert.equal((await admin('/api/installations/101/board', 'PATCH', { enabled: false })).status, 200);
  await seed(h.store, "DELETE FROM public_board_settings WHERE repository_id='101'");

  // Set console verified public address via real HTTP API first.
  const setConsole = await admin('/api/onboarding/address', 'POST', { origin: 'https://bot.example.com' });
  assert.equal(setConsole.status, 201);
  // Console public address alone still NEVER enables single-domain board fallback.
  assert.equal((await rawRequest(h.webhook, '/boards/octo/hello/', { headers: { Host: 'bot.example.com' } })).status, 404);
  assert.equal((await admin('/api/installations')).value.repositories.find(r => r.id === '101').board_url, null);

  // Rejects same hostname as verified console origin OR deployment BOT_PUBLIC_ORIGIN, plus redirects, forged proofs, and malformed URLs.
  const sameHost = await admin('/api/onboarding/board-origin', 'POST', { origin: 'https://bot.example.com' });
  assert.equal(sameHost.status, 400);
  assert.equal(sameHost.value.error, 'board_origin_must_differ_from_console');
  const sameDeployHost = await admin('/api/onboarding/board-origin', 'POST', { origin: 'https://deploy-bot.example.com' });
  assert.equal(sameDeployHost.status, 400);
  assert.equal(sameDeployHost.value.error, 'board_origin_must_differ_from_console');
  const sameHostPort = await admin('/api/onboarding/board-origin', 'POST', { origin: 'https://bot.example.com:8443' });
  assert.equal(sameHostPort.status, 400);
  assert.equal(sameHostPort.value.error, 'board_origin_must_differ_from_console');
  assert.equal((await admin('/api/onboarding/board-origin', 'POST', { origin: 'https://redirect.invalid' })).value.error, 'webhook_probe_failed');
  assert.equal((await admin('/api/onboarding/board-origin', 'POST', { origin: 'https://forged.invalid' })).value.error, 'webhook_probe_failed');
  assert.equal((await admin('/api/onboarding/board-origin', 'POST', { origin: 'http://boards.example.com' })).value.error, 'public_https_origin_required');

  // Verify and save independent board origin via real HTTP API + real probe!
  // Saving automatically seeds collection for enabled repositories so boards become live immediately after drain.
  const setBoard = await admin('/api/onboarding/board-origin', 'POST', { origin: 'https://boards.example.com' });
  assert.equal(setBoard.status, 201, JSON.stringify(setBoard.value));
  assert.equal(setBoard.value.public_board_origin.origin, 'https://boards.example.com');
  assert.equal(setBoard.value.public_board_origin.source, 'console');
  assert.ok(setBoard.value.public_board_origin.checked_at);
  await boards.drain();

  // Bidirectional check: updating console address to match the saved board origin is rejected!
  const collideConsole = await admin('/api/onboarding/address', 'POST', { origin: 'https://boards.example.com' });
  assert.equal(collideConsole.status, 400);
  assert.equal(collideConsole.value.error, 'board_origin_must_differ_from_console');

  // 1. Console host redirects /dashboard/* and /boards/* (with query string) via 307 (non-permanent, safe to clear/change) to the independent board origin.
  for (const [path, expected] of [
    ['/dashboard/', 'https://boards.example.com/dashboard/'],
    ['/dashboard/data/index.json?ts=1', 'https://boards.example.com/dashboard/data/index.json?ts=1'],
    ['/boards/', 'https://boards.example.com/boards/'],
    ['/boards/octo/hello/', 'https://boards.example.com/boards/octo/hello/'],
  ]) {
    const res = await rawRequest(h.webhook, path, { headers: { Host: 'bot.example.com' } });
    assert.equal(res.status, 307, `console host ${path}`);
    assert.equal(res.headers.location, expected);
  }
  // Non-GET/HEAD on board paths returns 404.
  assert.equal((await rawRequest(h.webhook, '/dashboard/', { method: 'POST', headers: { Host: 'bot.example.com' } })).status, 404);
  // Console write API rejects Origin matching the independent board domain.
  const forgedOriginWrite = await admin('/api/installations/101/board', 'PATCH', { enabled: true }, { Origin: 'https://boards.example.com' });
  assert.equal(forgedOriginWrite.status, 403);
  assert.equal(forgedOriginWrite.value.error, 'origin_forbidden');

  // 2. Independent board host serves /, /dashboard/*, /boards/*, and probe ONLY; never sets cookies; rejects all control-plane routes.
  const boardHeaders = { Host: 'boards.example.com', Cookie: admin.cookie() };
  const rootRedirect = await rawRequest(h.webhook, '/', { headers: boardHeaders });
  assert.equal(rootRedirect.status, 308);
  assert.equal(rootRedirect.headers.location, '/dashboard/');
  assert.equal(rootRedirect.headers['set-cookie'], undefined);

  for (const allowedPath of [
    '/dashboard/',
    '/dashboard/data/index.json',
    '/boards/',
    '/boards/octo/hello/',
    '/boards/octo/hello/data/snapshot.json',
    '/boards/octo/hello/data/manifest.json',
  ]) {
    const res = await rawRequest(h.webhook, allowedPath, { headers: boardHeaders });
    assert.equal(res.status, 200, `board host ${allowedPath}`);
    assert.equal(res.headers['set-cookie'], undefined, `board host must never set cookies on ${allowedPath}`);
    assert.match(String(res.headers['content-security-policy']), /frame-ancestors 'self'/);
  }

  // Re-verifying the already-active board origin succeeds because /.well-known/bot-webhook-probe stays reachable on the board host.
  const reverify = await admin('/api/onboarding/board-origin', 'POST', { origin: 'https://boards.example.com' });
  assert.equal(reverify.status, 201);

  // Probe endpoint returns 404 probe_expired for unknown nonce, never console HTML.
  const probeMiss = await rawRequest(h.webhook, '/.well-known/bot-webhook-probe?nonce=missing', { headers: boardHeaders });
  assert.equal(probeMiss.status, 404);
  assert.equal(JSON.parse(probeMiss.body).error, 'probe_expired');

  // Every control-plane route is strictly 404 on the independent board host, even with a valid admin session cookie!
  for (const blockedPath of [
    '/api/setup',
    '/api/auth/me',
    '/api/users',
    '/api/onboarding',
    '/auth/github/start',
    '/auth/github/callback',
    '/onboarding/github/callback',
    '/hooks/github/' + 'a'.repeat(48) + '/' + 'b'.repeat(48),
    '/external/events',
    '/healthz',
    '/readyz',
    '/app.js',
    '/index.html',
  ]) {
    const res = await rawRequest(h.webhook, blockedPath, { headers: boardHeaders });
    assert.equal(res.status, 404, `board host must reject ${blockedPath}`);
    assert.equal(res.headers['set-cookie'], undefined);
  }
  assert.equal((await rawRequest(h.webhook, '/dashboard/', { method: 'POST', headers: boardHeaders })).status, 404);

  // boardStatus / installations API reports published state and the independent board origin URL.
  const listed = (await admin('/api/installations')).value.repositories.find(r => r.id === '101');
  assert.equal(listed.board_state, 'published');
  assert.equal(listed.board_url, 'https://boards.example.com/boards/octo/hello/');
  assert.equal(listed.board_origin_configured, true);

  // Clearing board origin via API immediately stops public board serving (404 on both hosts, zero fallback to console).
  const delRes = await admin('/api/onboarding/board-origin', 'DELETE', {});
  assert.equal(delRes.status, 200);
  assert.equal(delRes.value.public_board_origin.origin, null);
  assert.equal(delRes.value.public_board_origin.source, 'none');
  assert.equal((await rawRequest(h.webhook, '/boards/octo/hello/', { headers: { Host: 'bot.example.com' } })).status, 404);
  assert.equal((await rawRequest(h.webhook, '/dashboard/', { headers: { Host: 'bot.example.com' } })).status, 404);
  assert.equal((await rawRequest(h.webhook, '/boards/octo/hello/', { headers: { Host: 'boards.example.com' } })).status, 404);
  const listedAfterClear = (await admin('/api/installations')).value.repositories.find(r => r.id === '101');
  assert.equal(listedAfterClear.board_state, 'origin_required');
  assert.equal(listedAfterClear.board_url, null);
  assert.equal(listedAfterClear.board_origin_configured, false);
});

test('project board config API enforces RBAC and optimistic locking, preserves visibility, and propagates settings through real collectors', async t => {
  const f = await publicBoardFixture(t);
  const { h, boards, owner, admin, state, get } = f;

  // Register repository 101 as a project so /api/repositories/101/board is reachable.
  await repository(admin, owner.id, '101');
  // Add a second branch run on release/1.0 so branch_lines produces real line_sections data.
  state.extraRuns.push({
    id: 950,
    name: 'Release CI',
    workflow_id: 22,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    head_branch: 'release/1.0',
    head_sha: 'c'.repeat(40),
    run_attempt: 1,
    created_at: new Date().toISOString(),
    run_started_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    html_url: 'https://github.com/octo/hello/actions/runs/950',
    pull_requests: [],
  });

  // Create a project_admin with access to 101 and an outsider without access.
  const memberPassword = testPassword();
  const outsiderPassword = testPassword();
  await admin('/api/users', 'POST', { username: 'proj-admin', password: memberPassword, role: 'project_admin', repository_ids: ['101'] });
  await admin('/api/users', 'POST', { username: 'outsider', password: outsiderPassword, role: 'project_admin', repository_ids: [] });

  const member = h.client();
  assert.equal((await member('/api/auth/login', 'POST', { username: 'proj-admin', password: memberPassword })).status, 200);
  const outsider = h.client();
  assert.equal((await outsider('/api/auth/login', 'POST', { username: 'outsider', password: outsiderPassword })).status, 200);

  // Unauthenticated and outsider are rejected.
  assert.equal((await h.client()('/api/repositories/101/board')).status, 401);
  assert.equal((await outsider('/api/repositories/101/board')).status, 403);
  assert.equal((await outsider('/api/repositories/101/board', 'PUT', { expected_revision: 1, stale_days: 15 })).status, 403);
  // Project admin still cannot touch global installation-level board endpoint or global board-origin.
  assert.equal((await member('/api/installations/101/board', 'PATCH', { enabled: false })).status, 403);
  assert.equal((await member('/api/onboarding/board-origin', 'POST', { origin: 'https://boards.example.com' })).status, 403);
  assert.equal((await member('/api/onboarding/board-origin', 'DELETE', {})).status, 403);

  // Project admin reads default board settings.
  const initial = await member('/api/repositories/101/board');
  assert.equal(initial.status, 200);
  assert.equal(initial.value.can_configure, true);
  assert.equal(initial.value.can_toggle_visibility, true);
  assert.equal(initial.value.board.enabled, true);
  assert.equal(initial.value.board.enabled_explicit, false);
  assert.equal(initial.value.board.revision, 1);

  // Missing CSRF or stale expected_revision is rejected.
  assert.equal((await member('/api/repositories/101/board', 'PUT', { expected_revision: 1, stale_days: 15 }, { 'X-CSRF-Token': '' })).status, 403);
  const conflict = await member('/api/repositories/101/board', 'PUT', { expected_revision: 99, stale_days: 15 });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.value.error, 'board_config_revision_conflict');

  // Project admin saves custom board config -> triggers immediate re-collection without changing enabled_explicit!
  const saved = await member('/api/repositories/101/board', 'PUT', {
    expected_revision: 1,
    title_label: '研发测试看板',
    stale_days: 12,
    review_sla_days: 5,
    pr_idle_days: 9,
    branch_lines: [{ key: 'release-1', ref: 'release/1.0' }],
    internal_contributors: ['alice', 'bob'],
    builtin_tabs: [
      { id: 'ci', enabled: true },
      { id: 'overview', enabled: true },
      { id: 'management', enabled: true },
      { id: 'prs', enabled: false },
      { id: 'issues', enabled: true },
    ],
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.value));
  assert.equal(saved.value.board.revision, 2);
  assert.equal(saved.value.board.enabled_explicit, false, 'saving project board config must NOT lock explicit visibility');

  // Drain the collector and verify ALL customized settings reached snapshot.json, manifest.json, config.json, and /boards/!
  await boards.drain();

  const snapshot = (await get('/boards/octo/hello/data/snapshot.json')).data;
  assert.deepEqual(snapshot.deployment, { label: '研发测试看板' });
  assert.deepEqual(snapshot.config, { stale_days: 12, review_sla_days: 5, pr_idle_days: 9 });
  assert.equal(snapshot.sections.issues.data.stale_days_threshold, 12);
  assert.equal(snapshot.sections.prs.data.review_sla_days, 5);
  assert.deepEqual(snapshot.lines.map(line => ({ key: line.key, ref: line.ref, default: line.default })), [
    { key: 'main', ref: 'main', default: true },
    { key: 'release-1', ref: 'release/1.0', default: false },
  ]);
  assert.ok(snapshot.line_sections['release-1']?.ci, 'configured branch_lines produces dedicated line_sections CI view');

  const manifest = (await get('/boards/octo/hello/data/manifest.json')).data;
  assert.equal(manifest.schema, 'launchpad.board-manifest/v1');
  assert.equal(manifest.repository, 'octo/hello');
  assert.equal(manifest.title_label, '研发测试看板');
  assert.equal(manifest.revision, 2);
  assert.deepEqual(manifest.builtin_tabs, [
    { id: 'ci', enabled: true },
    { id: 'overview', enabled: true },
    { id: 'management', enabled: true },
    { id: 'prs', enabled: false },
    { id: 'issues', enabled: true },
  ]);

  const dashboardConfig = (await get('/dashboard/data/config.json')).data;
  assert.equal(dashboardConfig.longOpenIssueDays, 12);
  assert.deepEqual(dashboardConfig.internalContributors['octo/hello'], ['alice', 'bob']);

  const boardsIndex = await (await fetch(f.boardOrigin + '/boards/')).text();
  assert.match(boardsIndex, /研发测试看板/);

  // Manual re-collect endpoint works for project_admin while enabled.
  const recollect = await member('/api/repositories/101/board/collect', 'POST', {});
  assert.equal(recollect.status, 201);

  // Because project_admin's config edit kept enabled_explicit=0, turning the repo private still hides the board immediately!
  state.private = true;
  await f.hook('turned-private');
  assert.equal((await get('/boards/octo/hello/data/snapshot.json')).status, 404);
  const collectWhileOff = await member('/api/repositories/101/board/collect', 'POST', {});
  assert.equal(collectWhileOff.status, 409);
  assert.equal(collectWhileOff.value.error, 'board_not_enabled');
});

test('project administrators with config.write toggle project board visibility via PATCH /api/repositories/:id/board while preserving super-admin and non-human boundaries', async t => {
  const f = await publicBoardFixture(t, undefined, { independentOrigin: false });
  const { h, boards, owner, admin, state, get } = f;

  await repository(admin, owner.id, '101');
  const tenantId = String(copyGet(h.store, 'SELECT tenant_id FROM identity_projects WHERE project_id=?', '101').tenant_id);

  // Seed human roles: project_admin (direct repo grant), org_admin (org grant), project_member (tasks.write only),
  // project_reader (tasks.read only), and outsider (no access to repo 101).
  const projAdminPw = testPassword();
  const orgAdminPw = testPassword();
  const memberPw = testPassword();
  const readerPw = testPassword();
  const outsiderPw = testPassword();
  const projAdminUser = (await admin('/api/users', 'POST', {
    username: 'board-proj-admin',
    password: projAdminPw,
    role: 'project_admin',
    repository_ids: ['101'],
  })).value.user;
  await admin('/api/users', 'POST', {
    username: 'board-org-admin',
    password: orgAdminPw,
    role: 'project_admin',
    repository_ids: [],
    organization_ids: ['10'],
  });
  const memberUser = (await admin('/api/users', 'POST', {
    username: 'board-member',
    password: memberPw,
    role: 'project_admin',
    repository_ids: [],
  })).value.user;
  const readerUser = (await admin('/api/users', 'POST', {
    username: 'board-reader',
    password: readerPw,
    role: 'project_admin',
    repository_ids: [],
  })).value.user;
  await admin('/api/users', 'POST', {
    username: 'board-outsider',
    password: outsiderPw,
    role: 'project_admin',
    repository_ids: [],
  });

  const now = Date.now();
  await seed(h.store, "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at) VALUES('g-board-member',?,?,'101','project','project_member',?,'console','super','direct','test',?)",
    memberUser.id, tenantId, JSON.stringify(['tasks.read', 'tasks.write', 'tasks.manage_own']), now,
  );
  await seed(h.store, "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at) VALUES('g-board-reader',?,?,'101','project','project_reader',?,'console','super','direct','test',?)",
    readerUser.id, tenantId, JSON.stringify(['tasks.read']), now,
  );

  const projAdmin = h.client();
  assert.equal((await projAdmin('/api/auth/login', 'POST', { username: 'board-proj-admin', password: projAdminPw })).status, 200);
  const orgAdmin = h.client();
  assert.equal((await orgAdmin('/api/auth/login', 'POST', { username: 'board-org-admin', password: orgAdminPw })).status, 200);
  const member = h.client();
  assert.equal((await member('/api/auth/login', 'POST', { username: 'board-member', password: memberPw })).status, 200);
  const reader = h.client();
  assert.equal((await reader('/api/auth/login', 'POST', { username: 'board-reader', password: readerPw })).status, 200);
  const outsider = h.client();
  assert.equal((await outsider('/api/auth/login', 'POST', { username: 'board-outsider', password: outsiderPw })).status, 200);

  // 1. Without independent board origin: enabling fails with 409 board_origin_required, while disabling stays allowed.
  const enableNoOrigin = await projAdmin('/api/repositories/101/board', 'PATCH', { enabled: true });
  assert.equal(enableNoOrigin.status, 409);
  assert.equal(enableNoOrigin.value.error, 'board_origin_required');

  const disableNoOrigin = await projAdmin('/api/repositories/101/board', 'PATCH', { enabled: false });
  assert.equal(disableNoOrigin.status, 200, JSON.stringify(disableNoOrigin.value));
  assert.equal(disableNoOrigin.value.board.enabled, false);
  assert.equal(disableNoOrigin.value.board.enabled_explicit, true);
  assert.equal(disableNoOrigin.value.board.state, 'off');
  assert.equal(disableNoOrigin.value.board.url, null);
  assert.equal(disableNoOrigin.value.can_toggle_visibility, true);
  const auditRow = (await auditGet(h.store,
    "SELECT user_id, action, resource_id, repository_id FROM audit WHERE action='repository.board.updated' AND repository_id='101' ORDER BY rowid DESC LIMIT 1",
  ));
  assert.equal(auditRow.user_id, projAdminUser.id);
  assert.equal(auditRow.resource_id, '101');

  // 2. Configure independent board origin; project_admin can explicitly enable even a private repository and trigger immediate collection.
  const localBoardOrigin = h.webhook.replace('://127.0.0.1:', '://localhost:');
  await h.store.settings.set('public_board.origin', { origin: localBoardOrigin, checked_at: new Date().toISOString() });
  state.private = true;
  await seed(h.store, "UPDATE installed_repositories SET private=1 WHERE repository_id='101'");

  // Save custom config first to verify PATCH visibility toggle preserves custom config & revision.
  const cfgSaved = await projAdmin('/api/repositories/101/board', 'PUT', {
    expected_revision: 1,
    title_label: '项目管理员自管看板',
    stale_days: 18,
  });
  assert.equal(cfgSaved.status, 200);
  assert.equal(cfgSaved.value.board.enabled, false);
  assert.equal(cfgSaved.value.board.revision, 2);

  const enabledByProjAdmin = await projAdmin('/api/repositories/101/board', 'PATCH', { enabled: true });
  assert.equal(enabledByProjAdmin.status, 200, JSON.stringify(enabledByProjAdmin.value));
  assert.equal(enabledByProjAdmin.value.board.enabled, true);
  assert.equal(enabledByProjAdmin.value.board.enabled_explicit, true);
  assert.equal(enabledByProjAdmin.value.board.state, 'collecting');
  assert.equal(enabledByProjAdmin.value.board.url, `${localBoardOrigin}/boards/octo/hello/`);
  assert.equal(enabledByProjAdmin.value.board.revision, 2);
  assert.equal(enabledByProjAdmin.value.board.config.title_label, '项目管理员自管看板');
  assert.equal(enabledByProjAdmin.value.board.config.stale_days, 18);

  await boards.drain();
  assert.equal((await get('/boards/octo/hello/data/snapshot.json')).status, 200);

  // org_admin with tenant config.write can also turn visibility off and back on.
  const orgAdminRead = await orgAdmin('/api/repositories/101/board');
  assert.equal(orgAdminRead.status, 200);
  assert.equal(orgAdminRead.value.can_toggle_visibility, true);
  const disabledByOrgAdmin = await orgAdmin('/api/repositories/101/board', 'PATCH', { enabled: false });
  assert.equal(disabledByOrgAdmin.status, 200);
  assert.equal(disabledByOrgAdmin.value.board.enabled, false);
  assert.equal((await get('/boards/octo/hello/data/snapshot.json')).status, 404);
  const reenabledByOrgAdmin = await orgAdmin('/api/repositories/101/board', 'PATCH', { enabled: true });
  assert.equal(reenabledByOrgAdmin.status, 200);
  assert.equal(reenabledByOrgAdmin.value.board.enabled, true);

  // 3. Payload validation & installation scope checks match PATCH /api/installations/:id/board.
  assert.equal((await projAdmin('/api/repositories/101/board', 'PATCH', { enabled: true, extra: 1 })).status, 400);
  for (const badEnabled of ['true', 1, 0, null, {}]) {
    const res = await projAdmin('/api/repositories/101/board', 'PATCH', { enabled: badEnabled });
    assert.equal(res.status, 400);
    assert.equal(res.value.error, 'invalid_board_enabled');
  }
  await seed(h.store, "UPDATE installed_repositories SET installed=0 WHERE repository_id='101'");
  const uninstalledRes = await projAdmin('/api/repositories/101/board', 'PATCH', { enabled: false });
  assert.equal(uninstalledRes.status, 404);
  assert.equal(uninstalledRes.value.error, 'repository_not_installed');
  await seed(h.store, "UPDATE installed_repositories SET installed=1 WHERE repository_id='101'");

  // 4. Strict RBAC, CSRF, Origin, and super-admin boundary enforcement.
  assert.equal((await h.client()('/api/repositories/101/board', 'PATCH', { enabled: false })).status, 401);
  assert.equal((await outsider('/api/repositories/101/board', 'PATCH', { enabled: false })).status, 403);

  const memberView = await member('/api/repositories/101/board');
  assert.equal(memberView.status, 200);
  assert.equal(memberView.value.can_configure, false);
  assert.equal(memberView.value.can_toggle_visibility, false);
  const memberPatch = await member('/api/repositories/101/board', 'PATCH', { enabled: false });
  assert.equal(memberPatch.status, 403);
  assert.equal(memberPatch.value.error, 'capability_forbidden');

  const readerView = await reader('/api/repositories/101/board');
  assert.equal(readerView.status, 200);
  assert.equal(readerView.value.can_configure, false);
  assert.equal(readerView.value.can_toggle_visibility, false);
  const readerPatch = await reader('/api/repositories/101/board', 'PATCH', { enabled: false });
  assert.equal(readerPatch.status, 403);
  assert.equal(readerPatch.value.error, 'capability_forbidden');

  // Missing CSRF or forged independent board Origin is strictly rejected.
  const noCsrf = await projAdmin('/api/repositories/101/board', 'PATCH', { enabled: false }, { 'X-CSRF-Token': '' });
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.value.error, 'csrf_required');
  const forgedOrigin = await projAdmin('/api/repositories/101/board', 'PATCH', { enabled: false }, { Origin: localBoardOrigin });
  assert.equal(forgedOrigin.status, 403);
  assert.equal(forgedOrigin.value.error, 'origin_forbidden');

  // Non-human service principal and Feishu group-assistant binding are rejected even if granted config.write.
  await seed(h.store, "INSERT INTO principals(id,kind,authorization_revision,active,project_id,tenant_id,maintenance) VALUES('p-board-svc','service',1,1,NULL,?,'feishu-group-binding')",
    tenantId,
  );
  await seed(h.store, "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at) VALUES('g-board-svc','p-board-svc',?,'101','project','service',?,'explicit_delegation','super','channel_service_binding','chat:1',?)",
    tenantId, JSON.stringify(['tasks.read', 'config.write']), now,
  );
  await seed(h.store, "INSERT INTO users(id,username,password_hash,role,active) VALUES('u-board-group-bound','group-bound','h','project_admin',1)");
  await seed(h.store, "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at) VALUES('g-board-group-bound','u-board-group-bound',?,'101','project','project_admin',?,'console','super','direct','test',?)",
    tenantId, JSON.stringify(['tasks.read', 'config.write']), now,
  );
  await seed(h.store, "INSERT INTO channel_connectors(id,provider,app_id,installation_tenant,bot_open_id,application_type,transport,credential_ref,enabled,revision,created_at) VALUES('conn-board-1','feishu','cli_b1',?,'ou_b1','self_built','websocket','cred',1,1,?)",
    tenantId, now,
  );
  await seed(h.store, "INSERT INTO channel_chats(id,provider,app_id,installation_tenant,chat_id,chat_type,connector_id,state,revision,context_revision,created_at,last_received_at) VALUES('chat-board-1','feishu','cli_b1',?,'oc_b1','group','conn-board-1','active',1,1,?,?)",
    tenantId, now, now,
  );
  await seed(h.store, "INSERT INTO channel_service_bindings(id,chat_id,service_role_id,scope,principal_id,configured_by,participation,enabled,revision,created_at,updated_at,owner_id) VALUES('bind-board-1','chat-board-1','group-assistant','repositories','u-board-group-bound','super','mentions',1,1,?,?,'super')",
    now, now,
  );

  for (const principalId of ['p-board-svc', 'u-board-group-bound']) {
    const ctx = resolvePrincipalActor(h.store, principalId, tenantId, undefined, 'im');
    const apiActor = { id: principalId, username: principalId, role: 'project_admin', csrf: 'c', repositories: ['101'], context: ctx };
    const view = await publicBoardApi(h.store, apiActor, 'GET', new URL('http://local/api/repositories/101/board'), {}, boards);
    assert.equal(view.can_toggle_visibility, false, `${principalId} must not report can_toggle_visibility`);
    await assert.rejects(
      () => publicBoardApi(h.store, apiActor, 'PATCH', new URL('http://local/api/repositories/101/board'), { enabled: false }, boards),
      err => err.status === 403 && err.code === 'capability_forbidden',
      `${principalId} must be denied PATCH /api/repositories/101/board`,
    );
  }

  // Global installation-level toggle and global independent board-origin routes stay strictly super_admin only!
  for (const client of [projAdmin, orgAdmin]) {
    assert.equal((await client('/api/installations/101/board', 'PATCH', { enabled: false })).status, 403);
    assert.equal((await client('/api/onboarding/board-origin', 'POST', { origin: 'https://boards.example.com' })).status, 403);
    assert.equal((await client('/api/onboarding/board-origin', 'DELETE', {})).status, 403);
  }
});
