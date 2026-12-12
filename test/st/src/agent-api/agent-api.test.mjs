import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { PublicBoards } from '../../../../dist/public-board/service.js';
import { seed } from '../../../fixtures/store.mjs';

const execFileAsync = promisify(execFile);

async function agentFetch(base, path, token, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      Connection: 'close',
      ...headers,
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-json response */ }
  return { status: res.status, headers: res.headers, text, json };
}

test('Agent API supports Personal Token CRUD, Standard Web API, MCP Streamable HTTP, Skill docs, and strict isolation', async t => {
  const boardDir = mkdtempSync(join(tmpdir(), 'agent-api-boards-'));
  t.after(() => rmSync(boardDir, { recursive: true, force: true }));
  let boards;
  const h = await harness(t, undefined, store => {
    boards = new PublicBoards(store, boardDir);
    return {
      boards,
      publicOrigin: 'https://bot.example.test',
      publicBoardOrigin: 'https://boards.example.test',
    };
  });
  const { admin } = await setup(h);
  const acc = await account(admin);
  const repoA = await repository(admin, acc.id, '101');
  const repoB = await repository(admin, acc.id, '102');

  // 1. Public discovery & Skill/Docs endpoints work without auth and reflect deployment origin
  const disc = await agentFetch(h.admin, '/api/agent/v1', null);
  assert.equal(disc.status, 200);
  assert.equal(disc.json.api_version, 'v1');
  assert.equal(disc.json.endpoints.mcp, 'https://bot.example.test/api/agent/v1/mcp');
  assert.equal(disc.json.endpoints.bootstrap_doc, 'https://bot.example.test/docs/agent-bootstrap.md');
  assert.equal(disc.json.endpoints.tools_reference, 'https://bot.example.test/docs/agent-skill/references/tools.md');
  assert.equal(disc.json.endpoints.workflows_reference, 'https://bot.example.test/docs/agent-skill/references/workflows.md');
  assert.equal(disc.json.endpoints.board_ingest, 'https://bot.example.test/api/board-ingest/v1');

  const bootstrapRes = await agentFetch(h.admin, '/docs/agent-bootstrap.md', null);
  assert.equal(bootstrapRes.status, 200);
  assert.match(bootstrapRes.headers.get('content-type') || '', /text\/markdown/);
  assert.match(bootstrapRes.text, /Launchpad Agent Bootstrap Guide/);
  assert.match(bootstrapRes.text, /https:\/\/bot\.example\.test\/api\/agent\/v1\/whoami/);
  assert.match(bootstrapRes.text, /https:\/\/bot\.example\.test\/api\/agent\/v1\/tools/);
  assert.match(bootstrapRes.text, /https:\/\/bot\.example\.test\/docs\/agent-api\.md/);
  assert.match(bootstrapRes.text, /https:\/\/bot\.example\.test\/docs\/agent-skill\/references\/tools\.md/);
  assert.match(bootstrapRes.text, /https:\/\/bot\.example\.test\/api\/board-ingest\/v1/);

  const docRes = await agentFetch(h.admin, '/docs/agent-api.md', null);
  assert.equal(docRes.status, 200);
  assert.match(docRes.text, /Launchpad Agent API/);

  const manifestRes = await agentFetch(h.admin, '/docs/agent-skill/manifest.json', null);
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.json.schema, 'launchpad.agent-skill/v1');
  assert.equal(manifestRes.json.mcp_url, 'https://bot.example.test/api/agent/v1/mcp');
  assert.equal(manifestRes.json.bootstrap_url, 'https://bot.example.test/docs/agent-bootstrap.md');
  assert.ok(manifestRes.json.files.some(f => f.path === 'SKILL.md'));
  assert.ok(manifestRes.json.files.some(f => f.path === 'scripts/launchpad.py' && f.executable === true));

  for (const rel of ['SKILL.md', 'references/tools.md', 'references/workflows.md', 'scripts/launchpad.py']) {
    const fileRes = await agentFetch(h.admin, `/docs/agent-skill/${rel}`, null);
    assert.equal(fileRes.status, 200, rel);
    assert.ok(fileRes.text.length > 100, rel);
  }

  // 2. Console session creates tokens via /api/identity/tokens
  const listEmpty = await admin('/api/identity/tokens');
  assert.equal(listEmpty.status, 200);
  assert.equal(listEmpty.value.tokens.length, 0);
  assert.equal(listEmpty.value.projects.length, 2);
  assert.equal(listEmpty.value.endpoints.bootstrap_url, 'https://bot.example.test/docs/agent-bootstrap.md');
  assert.equal(listEmpty.value.endpoints.board_ingest_url, 'https://bot.example.test/api/board-ingest/v1');

  const createdRead = await admin('/api/identity/tokens', 'POST', {
    name: 'Read-only Alpha',
    scopes: ['read'],
    project_ids: [repoA.id],
    expires_in_days: 7,
  });
  assert.equal(createdRead.status, 201);
  assert.equal(createdRead.headers.get('cache-control'), 'no-store');
  const readToken = createdRead.value.token;
  assert.match(readToken, /^bpat_[a-f0-9]{12}\.[a-f0-9]{48}$/);

  const createdFull = await admin('/api/identity/tokens', 'POST', {
    name: 'Board & Config Agent',
    expires_in_days: 30,
  });
  assert.equal(createdFull.status, 201);
  assert.deepEqual(createdFull.value.record.scopes, ['read', 'tasks', 'knowledge', 'board', 'config']);
  assert.equal(createdFull.value.record.project_ids, null);
  assert.equal(createdFull.value.record.viewable, true);
  const fullToken = createdFull.value.token;

  // Owner web session can repeatedly read sealed token secret via /api/identity/tokens/:id/secret
  const secretRead1 = await admin(`/api/identity/tokens/${createdFull.value.record.id}/secret`);
  assert.equal(secretRead1.status, 200);
  assert.equal(secretRead1.value.token, fullToken);
  const secretRead2 = await admin(`/api/identity/tokens/${createdFull.value.record.id}/secret`);
  assert.equal(secretRead2.status, 200);
  assert.equal(secretRead2.value.token, fullToken);

  // Another signed-in user CANNOT read someone else's token secret
  const otherPass = testPassword();
  const createdOther = await admin('/api/users', 'POST', { username: 'token-other', password: otherPass, repository_ids: [repoA.id] });
  assert.equal(createdOther.status, 201);
  const other = h.client();
  assert.equal((await other('/api/auth/login', 'POST', { username: 'token-other', password: otherPass })).status, 200);
  const crossUserSecret = await other(`/api/identity/tokens/${createdFull.value.record.id}/secret`);
  assert.equal(crossUserSecret.status, 404);

  // 3. Agent tokens CANNOT access internal console /api/* endpoints (strict isolation)
  for (const internalPath of ['/api/identity/tokens', `/api/identity/tokens/${createdFull.value.record.id}/secret`, '/api/auth/me', '/api/repositories']) {
    const blocked = await agentFetch(h.admin, internalPath, fullToken);
    assert.equal(blocked.status, 401, `${internalPath} must reject Agent API tokens`);
  }

  // Missing or bogus token rejected with WWW-Authenticate
  const noAuth = await agentFetch(h.admin, '/api/agent/v1/whoami', null);
  assert.equal(noAuth.status, 401);
  assert.match(noAuth.headers.get('www-authenticate') || '', /Bearer/);

  // 4. Standard Web API: whoami, tools, project pinning, scope enforcement
  const who = await agentFetch(h.admin, '/api/agent/v1/whoami', readToken);
  assert.equal(who.status, 200);
  assert.equal(who.json.ok, true);
  assert.deepEqual(who.json.token.scopes, ['read']);
  assert.deepEqual(who.json.projects.map(p => p.id), [repoA.id]);

  const toolsRead = await agentFetch(h.admin, '/api/agent/v1/tools', readToken);
  assert.equal(toolsRead.status, 200);
  assert.ok(toolsRead.json.tools.every(item => item.scope === null || item.scope === 'read'));
  const toolsAll = await agentFetch(h.admin, '/api/agent/v1/tools?all=1', readToken);
  assert.ok(toolsAll.json.tools.some(item => item.name === 'board_script_save' && item.permitted === false));

  // Project resolution works by owner/repo (URL-encoded in REST path) and enforces project_ids pinning
  const cfgAlpha = await agentFetch(h.admin, `/api/agent/v1/projects/${encodeURIComponent(repoA.full_name)}/config`, readToken);
  assert.equal(cfgAlpha.status, 200);
  assert.equal(cfgAlpha.json.result.project_id, repoA.id);
  assert.ok(cfgAlpha.json.result.revision);

  const cfgBetaBlocked = await agentFetch(h.admin, `/api/agent/v1/projects/${encodeURIComponent(repoB.full_name)}/config`, readToken);
  assert.equal(cfgBetaBlocked.status, 403);
  assert.equal(cfgBetaBlocked.json.error, 'token_project_forbidden');

  // Read-only token refused on write tools
  const writeDenied = await agentFetch(h.admin, '/api/agent/v1/tools/board_script_save', readToken, {
    method: 'POST',
    body: { project: repoA.full_name, path: 'builders/hi.py', content: 'print(1)\n' },
  });
  assert.equal(writeDenied.status, 403);
  assert.equal(writeDenied.json.error, 'token_scope_forbidden');
  assert.equal(writeDenied.json.detail.required_scope, 'board');

  // 5. Board scripts & custom tab lifecycle + secret placeholders + overview goals via Web API
  const saveScript = await agentFetch(h.admin, `/api/agent/v1/projects/${encodeURIComponent(repoA.full_name)}/board/scripts`, fullToken, {
    method: 'PUT',
    body: { path: 'builders/hello.py', encoding: 'utf8', content: 'print("hello board")\n' },
  });
  assert.equal(saveScript.status, 200);
  assert.equal(saveScript.json.ok, true);

  // Security scan blocks embedding a bpat_ token inside board scripts
  const leakBlocked = await agentFetch(h.admin, '/api/agent/v1/tools/board_script_save', fullToken, {
    method: 'POST',
    body: { project: repoA.id, path: 'builders/leak.py', content: `SECRET = "${fullToken}"\n` },
  });
  assert.equal(leakBlocked.status, 400);

  const readScript = await agentFetch(
    h.admin,
    `/api/agent/v1/projects/${repoA.id}/board/scripts?path=${encodeURIComponent('builders/hello.py')}`,
    fullToken,
  );
  assert.equal(readScript.status, 200);
  assert.match(readScript.json.result.script.content, /hello board/);

  const saveExt = await agentFetch(h.admin, `/api/agent/v1/projects/${repoA.id}/board/extensions/metrics`, fullToken, {
    method: 'PUT',
    body: {
      title: 'Metrics',
      command: 'python3 "$BOARD_SCRIPTS_DIR/builders/hello.py"',
      routing_mode: 'static',
      runtime: { github_read: false, timeout_seconds: 120 },
    },
  });
  assert.equal(saveExt.status, 200, JSON.stringify(saveExt.json));
  assert.equal(saveExt.json.result.extension.slug, 'metrics');

  const extDetail = await agentFetch(h.admin, `/api/agent/v1/projects/${repoA.id}/board/extensions/metrics`, fullToken);
  assert.equal(extDetail.status, 200);
  assert.equal(extDetail.json.result.extension.title, 'Metrics');

  // Secrets add-only + metadata-only list (never exposes secret values)
  const addSec = await agentFetch(h.admin, `/api/agent/v1/projects/${repoA.id}/secrets`, fullToken, {
    method: 'POST',
    body: {
      environment: 'board-metrics',
      description: 'Board credentials',
      variables: [
        { name: 'PUBLIC_HOST', is_secret: false, value: 'metrics.example' },
        { name: 'API_KEY', is_secret: true, value: null, description: 'Fill in console' },
      ],
    },
  });
  assert.equal(addSec.status, 201);
  const listSec = await agentFetch(h.admin, `/api/agent/v1/projects/${repoA.id}/secrets?environment=board-metrics`, fullToken);
  assert.equal(listSec.status, 200);
  assert.equal(listSec.json.result.environments[0].name, 'board-metrics');

  // Project update with stale expected_revision returns 409 management_revision_conflict + current_revision
  const conflict = await agentFetch(h.admin, `/api/agent/v1/projects/${repoA.id}/config`, fullToken, {
    method: 'PATCH',
    body: { expected_revision: 'stale-rev', review_language: 'zh' },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error, 'management_revision_conflict');
  assert.ok(conflict.json.detail.current_revision);

  const okUpdate = await agentFetch(h.admin, `/api/agent/v1/projects/${repoA.id}/config`, fullToken, {
    method: 'PATCH',
    body: { expected_revision: conflict.json.detail.current_revision, review_language: 'zh' },
  });
  assert.equal(okUpdate.status, 200);

  // Overview goal save via tool endpoint (tasks scope)
  const goalSave = await agentFetch(h.admin, '/api/agent/v1/tools/overview_goal_save', fullToken, {
    method: 'POST',
    body: {
      project: repoA.full_name,
      kind: 'milestone',
      title: 'Ship Agent API v1',
      criteria: ['Web API and MCP both pass integration tests'],
    },
  });
  assert.equal(goalSave.status, 200);
  assert.ok(goalSave.json.result.goal?.id);

  // 6. MCP Streamable HTTP (/api/agent/v1/mcp)
  const mcpGet = await agentFetch(h.admin, '/api/agent/v1/mcp', fullToken);
  assert.equal(mcpGet.status, 405);
  assert.equal(mcpGet.headers.get('allow'), 'POST, DELETE');

  const mcpInit = await agentFetch(h.admin, '/api/agent/v1/mcp', fullToken, {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } },
  });
  assert.equal(mcpInit.status, 200);
  assert.equal(mcpInit.json.result.protocolVersion, '2025-03-26');
  assert.equal(mcpInit.json.result.serverInfo.name, 'launchpad');

  const mcpNotif = await agentFetch(h.admin, '/api/agent/v1/mcp', fullToken, {
    method: 'POST',
    body: { jsonrpc: '2.0', method: 'notifications/initialized' },
  });
  assert.equal(mcpNotif.status, 202);

  const mcpList = await agentFetch(h.admin, '/api/agent/v1/mcp', readToken, {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  });
  assert.equal(mcpList.status, 200);
  assert.ok(mcpList.json.result.tools.some(item => item.name === 'projects_list' && item.annotations.readOnlyHint === true));
  assert.equal(mcpList.json.result.tools.some(item => item.name === 'board_script_save'), false);

  const mcpCallOk = await agentFetch(h.admin, '/api/agent/v1/mcp', fullToken, {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'board_scripts_list', arguments: { project: repoA.full_name } } },
  });
  assert.equal(mcpCallOk.status, 200);
  assert.equal(mcpCallOk.json.result.isError, false);
  assert.ok(mcpCallOk.json.result.structuredContent.files.some(f => f.path === 'builders/hello.py'));

  const mcpCallDenied = await agentFetch(h.admin, '/api/agent/v1/mcp', readToken, {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'board_scripts_list', arguments: { project: repoA.full_name } } },
  });
  assert.equal(mcpCallDenied.status, 200);
  assert.equal(mcpCallDenied.json.result.isError, true);
  assert.equal(mcpCallDenied.json.result.structuredContent.error, 'token_scope_forbidden');

  // 6b. Bundled zero-dependency Skill CLI (agent-skill/launchpad/scripts/launchpad.py) works end-to-end
  const cliPath = resolve('agent-skill/launchpad/scripts/launchpad.py');
  const { stdout: whoamiOut } = await execFileAsync('python3', ['-B', cliPath, 'whoami'], {
    env: { ...process.env, LAUNCHPAD_URL: h.admin, LAUNCHPAD_TOKEN: fullToken },
    encoding: 'utf8',
  });
  const cliWhoami = JSON.parse(whoamiOut);
  assert.equal(cliWhoami.ok, true);
  assert.equal(cliWhoami.user.username, 'administrator');

  const { stdout: callOut } = await execFileAsync('python3', ['-B', cliPath, 'call', 'board_scripts_list', JSON.stringify({ project: repoA.full_name })], {
    env: { ...process.env, LAUNCHPAD_URL: h.admin, LAUNCHPAD_TOKEN: fullToken },
    encoding: 'utf8',
  });
  const cliCall = JSON.parse(callOut);
  assert.equal(cliCall.ok, true);
  assert.ok(cliCall.result.files.some(f => f.path === 'builders/hello.py'));

  // 7. Deletion/revocation in console hard-deletes the token row, removes it from list, and immediately terminates access
  const revokeRes = await admin(`/api/identity/tokens/${createdFull.value.record.id}`, 'DELETE', {});
  assert.equal(revokeRes.status, 200);
  assert.equal(revokeRes.value.deleted, true);
  assert.equal(revokeRes.value.record.status, 'revoked');
  assert.equal(revokeRes.value.record.viewable, false);

  const listAfterDelete = await admin('/api/identity/tokens');
  assert.equal(listAfterDelete.status, 200);
  assert.equal(listAfterDelete.value.tokens.some(t => t.id === createdFull.value.record.id), false);

  const secretAfterRevoke = await admin(`/api/identity/tokens/${createdFull.value.record.id}/secret`);
  assert.equal(secretAfterRevoke.status, 404);
  assert.equal(secretAfterRevoke.value.error, 'agent_token_not_found');

  // Legacy token without token_encrypted reports viewable=false and 404 on secret read
  await seed(h.store, 'UPDATE agent_api_tokens SET token_encrypted=NULL WHERE id=?', createdRead.value.record.id);
  const legacySecret = await admin(`/api/identity/tokens/${createdRead.value.record.id}/secret`);
  assert.equal(legacySecret.status, 404);
  assert.equal(legacySecret.value.error, 'agent_token_secret_unavailable');

  const afterRevokeWeb = await agentFetch(h.admin, '/api/agent/v1/whoami', fullToken);
  assert.equal(afterRevokeWeb.status, 401);
  const afterRevokeMcp = await agentFetch(h.admin, '/api/agent/v1/mcp', fullToken, {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 5, method: 'ping', params: {} },
  });
  assert.equal(afterRevokeMcp.status, 401);
});
