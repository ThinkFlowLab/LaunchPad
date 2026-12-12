import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { PublicBoards } from '../../../dist/public-board/service.js';
import { claimDueExtensionTriggers } from '../../../dist/public-board/extension-triggers.js';
import { GITHUB_ACTIONS_OIDC_ISSUER } from '../../../dist/public-board/oidc.js';
import { removeProjectRecords } from '../../../dist/projects/removal.js';
import { seed } from '../../fixtures/store.mjs';

async function rawFetch(base, path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { Connection: 'close', ...headers },
    ...(body !== undefined ? { body } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  return { status: res.status, headers: res.headers, text, json };
}

test('GitHub Actions OIDC board data ingest works end-to-end with discovery, single/batch upload, tab triggers, Agent API, host isolation, and project cleanup', async t => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  jwk.kid = 'gh-oidc-st-1';
  jwk.alg = 'RS256';
  const boardOidcKeys = createLocalJWKSet({ keys: [jwk] });

  const boardDir = mkdtempSync(join(tmpdir(), 'board-oidc-st-'));
  t.after(() => rmSync(boardDir, { recursive: true, force: true }));

  const publicOrigin = 'https://bot.example.test';
  const expectedAudience = `${publicOrigin}/api/board-ingest/v1`;
  let boards;
  const h = await harness(t, undefined, store => {
    boards = new PublicBoards(store, boardDir);
    return {
      boards,
      boardOidcKeys,
      publicOrigin,
      publicBoardOrigin: 'https://boards.example.test',
    };
  });

  const { admin } = await setup(h);
  const acc = await account(admin);
  const repoA = await repository(admin, acc.id, '101');
  const repoB = await repository(admin, acc.id, '102');

  // Make repoA installed & public so extension triggers are eligible
  await seed(
    h.store,
    `INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,private,installed,synced_at)
     VALUES(?,?,?,?,0,1,?)
     ON CONFLICT(account_id,repository_id) DO UPDATE SET full_name=excluded.full_name,owner_id=excluded.owner_id,private=0,installed=1,synced_at=excluded.synced_at`,
    acc.id,
    repoA.id,
    repoA.full_name,
    '9001',
    new Date().toISOString(),
  );

  const signOidc = async (overrides = {}, { aud = expectedAudience } = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const ref = overrides.ref || 'refs/heads/main';
    const repoName = overrides.repository || repoA.full_name;
    const wf = overrides.workflow || '.github/workflows/bench.yml';
    const { workflow: _w, ...rest } = overrides;
    return new SignJWT({
      repository: repoName,
      repository_id: repoA.id,
      repository_owner_id: '9001',
      workflow_ref: `${repoName}/${wf}@${ref}`,
      ref,
      ref_type: ref.startsWith('refs/tags/') ? 'tag' : 'branch',
      event_name: 'workflow_dispatch',
      sha: 'c'.repeat(40),
      run_id: '777001',
      run_attempt: '1',
      actor: 'ci-runner',
      ...rest,
    })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: 'gh-oidc-st-1' })
      .setIssuer(GITHUB_ACTIONS_OIDC_ISSUER)
      .setAudience(aud)
      .setSubject(`repo:${repoName}:ref:${ref}`)
      .setIssuedAt(now)
      .setNotBefore(now - 2)
      .setExpirationTime(now + 300)
      .setJti(`jti-${Math.random().toString(16).slice(2)}`)
      .sign(privateKey);
  };

  // 1. Public discovery works without auth
  const disc = await rawFetch(h.admin, '/api/board-ingest/v1');
  assert.equal(disc.status, 200);
  assert.equal(disc.json.api, 'launchpad-board-ingest');
  assert.equal(disc.json.auth.audience, expectedAudience);

  // 2. Host isolation: independent board origin MUST reject /api/board-ingest/v1 with 404
  const boardHostBlocked = await new Promise((resolveReq, rejectReq) => {
    const target = new URL(h.admin);
    const req = http.request({
      hostname: target.hostname,
      port: Number(target.port),
      method: 'GET',
      path: '/api/board-ingest/v1',
      headers: { Host: 'boards.example.test', Connection: 'close' },
    }, res => {
      res.resume();
      res.on('end', () => resolveReq({ status: res.statusCode }));
    });
    req.on('error', rejectReq);
    req.end();
  });
  assert.equal(boardHostBlocked.status, 404);

  // 3. Default-deny before any OIDC rule is configured
  const tokDefault = await signOidc();
  const deniedDefault = await rawFetch(h.admin, '/api/board-ingest/v1/files/bench/run-1.json', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${tokDefault}`, 'Content-Type': 'application/json' },
    body: '{"score":0.88}',
  });
  assert.equal(deniedDefault.status, 403);
  assert.equal(deniedDefault.json.error, 'board_oidc_forbidden');

  // 4. Create a custom static-site tab (`bench`) and an OIDC rule via Console API
  const extRes = await admin(`/api/repositories/${repoA.id}/board/extensions`, 'POST', {
    slug: 'bench',
    title: 'Benchmark',
    enabled: true,
    command: 'cp "$BOARD_DATA_DIR/bench/run-1.json" "$BOARD_OUT_DIR/data.json"',
    routing_mode: 'static',
    triggers: { webhooks: [], schedule: null, cooldown_ms: 0 },
  });
  assert.equal(extRes.status, 201);

  const ruleRes = await admin(`/api/repositories/${repoA.id}/board/oidc-rules`, 'POST', {
    name: 'Bench Nightly Upload',
    workflow: 'bench.yml',
    refs: ['refs/heads/main', 'refs/heads/release/*'],
    events: ['schedule', 'workflow_dispatch'],
    path_prefix: 'bench',
    allow_overwrite: true,
    trigger_extensions: ['bench'],
  });
  assert.equal(ruleRes.status, 201);
  const ruleId = ruleRes.value.rule.id;
  assert.equal(ruleRes.value.rule.workflow, '.github/workflows/bench.yml');

  // 5. Single-file raw PUT upload succeeds, persists to <boardDir>/data/<repoId>/, and queues oidc_ingest trigger
  const putRes = await rawFetch(h.admin, '/api/board-ingest/v1/files/bench/run-1.json', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${tokDefault}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ score: 0.92, passed: 152 }),
  });
  assert.equal(putRes.status, 200);
  assert.equal(putRes.json.ok, true);
  assert.equal(putRes.json.repository_id, repoA.id);
  assert.equal(putRes.json.rule.id, ruleId);
  assert.deepEqual(putRes.json.triggered_extensions, ['bench']);
  assert.equal(putRes.headers.get('cache-control'), 'no-store');

  const storedPath = join(boardDir, 'data', repoA.id, 'bench', 'run-1.json');
  assert.equal(existsSync(storedPath), true);
  assert.equal(JSON.parse(readFileSync(storedPath, 'utf8')).score, 0.92);

  // Verify extension trigger queue contains oidc_ingest context and is claimable
  const claimed = await claimDueExtensionTriggers(h.store, Date.now() + 1000);
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].extension.slug, 'bench');
  assert.equal(claimed[0].triggerKind, 'oidc_ingest');
  assert.equal(claimed[0].triggerContext.rule_id, ruleId);
  assert.deepEqual(claimed[0].triggerContext.paths, ['bench/run-1.json']);

  // 6. Explicit /repos/:owner/:repo/files/... succeeds on matching repo and returns 403 on mismatch
  const repoMatchPut = await rawFetch(h.admin, `/api/board-ingest/v1/repos/${repoA.full_name}/files/bench/run-2.json?trigger=false`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${tokDefault}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ score: 0.94 }),
  });
  assert.equal(repoMatchPut.status, 200);
  assert.deepEqual(repoMatchPut.json.triggered_extensions, []);

  const repoMismatchPut = await rawFetch(h.admin, `/api/board-ingest/v1/repos/${repoB.full_name}/files/bench/run-3.json`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${tokDefault}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(repoMismatchPut.status, 403);
  assert.equal(repoMismatchPut.json.error, 'board_oidc_repository_mismatch');

  // 7. Path outside path_prefix rejected with 403 board_oidc_path_forbidden
  const badPrefix = await rawFetch(h.admin, '/api/board-ingest/v1/files/e2e/run-1.json', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${tokDefault}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(badPrefix.status, 403);
  assert.equal(badPrefix.json.error, 'board_oidc_path_forbidden');

  // 8. Batch JSON upload writes multiple files atomically and blocks leaked secrets without partial writes
  const batchOk = await rawFetch(h.admin, '/api/board-ingest/v1/uploads', {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokDefault}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      trigger: false,
      files: [
        { path: 'bench/batch/a.json', content: '{"a":1}' },
        { path: 'bench/batch/b.csv', content: Buffer.from('col1,col2\n1,2\n').toString('base64'), encoding: 'base64' },
      ],
    }),
  });
  assert.equal(batchOk.status, 200);
  assert.equal(batchOk.json.files.length, 2);

  const secretTok = `bpat_${'1'.repeat(12)}.${'2'.repeat(48)}`;
  const batchLeak = await rawFetch(h.admin, '/api/board-ingest/v1/uploads', {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokDefault}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      files: [
        { path: 'bench/batch/clean.json', content: '{"clean":true}' },
        { path: 'bench/batch/leaked.json', content: `{"token":"${secretTok}"}` },
      ],
    }),
  });
  assert.equal(batchLeak.status, 400);
  assert.equal(batchLeak.json.error, 'board_data_secret_blocked');
  assert.equal(existsSync(join(boardDir, 'data', repoA.id, 'bench', 'batch', 'clean.json')), false);

  // 9. Console upload history & Agent API (`board` scope) manage data & OIDC rules
  const uploadsList = await admin(`/api/repositories/${repoA.id}/board/oidc-uploads`);
  assert.equal(uploadsList.status, 200);
  assert.equal(uploadsList.value.uploads.length, 3);

  const createdTok = await admin('/api/identity/tokens', 'POST', {
    name: 'Board OIDC Admin Token',
    scopes: ['read', 'board'],
    expires_in_days: 7,
  });
  assert.equal(createdTok.status, 201);
  const agentToken = createdTok.value.token;

  const agentRules = await rawFetch(h.admin, `/api/agent/v1/projects/${encodeURIComponent(repoA.full_name)}/board/oidc-rules`, {
    headers: { Authorization: `Bearer ${agentToken}` },
  });
  assert.equal(agentRules.status, 200);
  assert.equal(agentRules.json.result.rules.length, 1);
  assert.equal(agentRules.json.result.audience, expectedAudience);

  const agentData = await rawFetch(h.admin, `/api/agent/v1/projects/${encodeURIComponent(repoA.full_name)}/board/data?prefix=bench`, {
    headers: { Authorization: `Bearer ${agentToken}` },
  });
  assert.equal(agentData.status, 200);
  assert.equal(agentData.json.result.matched_files, 4);

  const agentRead = await rawFetch(h.admin, `/api/agent/v1/projects/${encodeURIComponent(repoA.full_name)}/board/data?path=${encodeURIComponent('bench/run-1.json')}`, {
    headers: { Authorization: `Bearer ${agentToken}` },
  });
  assert.equal(agentRead.status, 200);
  assert.equal(JSON.parse(agentRead.json.result.file.content).passed, 152);

  // Create a second append-only rule via Agent API
  const agentCreateRule = await rawFetch(h.admin, `/api/agent/v1/projects/${encodeURIComponent(repoA.full_name)}/board/oidc-rules`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Immutable E2E Archive',
      workflow: 'e2e.yml',
      refs: ['refs/heads/main'],
      events: ['push'],
      path_prefix: 'e2e',
      allow_overwrite: false,
    }),
  });
  assert.equal(agentCreateRule.status, 201);
  const e2eRuleId = agentCreateRule.json.result.rule.id;

  const e2eTok = await signOidc({ workflow: '.github/workflows/e2e.yml', event_name: 'push' });
  const e2eFirst = await rawFetch(h.admin, '/api/board-ingest/v1/files/e2e/run-500.json', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${e2eTok}`, 'Content-Type': 'application/json' },
    body: '{"pass":true}',
  });
  assert.equal(e2eFirst.status, 200);
  const e2eDup = await rawFetch(h.admin, '/api/board-ingest/v1/files/e2e/run-500.json', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${e2eTok}`, 'Content-Type': 'application/json' },
    body: '{"pass":false}',
  });
  assert.equal(e2eDup.status, 409);
  assert.equal(e2eDup.json.error, 'board_data_already_exists');

  // Delete rule via Agent API
  const delRule = await rawFetch(h.admin, `/api/agent/v1/projects/${encodeURIComponent(repoA.full_name)}/board/oidc-rules/${encodeURIComponent(e2eRuleId)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${agentToken}` },
  });
  assert.equal(delRule.status, 200);

  // 10. Project removal cleans up OIDC rules, uploads, board_data_rev, and on-disk data dir
  await removeProjectRecords(h.store, repoA.id, { files: true });
  await boards.removeProject(repoA.id);
  assert.equal((await h.store.pg.sql`SELECT id FROM public_board_oidc_rules WHERE repository_id=${repoA.id}`).length, 0);
  assert.equal((await h.store.pg.sql`SELECT id FROM public_board_oidc_uploads WHERE repository_id=${repoA.id}`).length, 0);
  assert.equal(existsSync(join(boardDir, 'data', repoA.id)), false);
});
