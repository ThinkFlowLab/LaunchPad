import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {
  BOARD_DATA_LIMITS,
  boardDataRevision,
  boardDataRoot,
  deleteBoardData,
  listBoardData,
  loadBoardDataForRun,
  readBoardData,
  removeProjectBoardData,
  saveBoardData,
  saveBoardDataBatch,
} from '../../../../dist/public-board/data.js';
import {
  GITHUB_ACTIONS_OIDC_ISSUER,
  boardIngestAudience,
  createBoardOidcRule,
  deleteBoardOidcRule,
  listBoardOidcRules,
  matchesOidcRefPattern,
  normalizeWorkflowPath,
  updateBoardOidcRule,
  validateOidcRefPattern,
  verifyGithubBoardOidcToken,
} from '../../../../dist/public-board/oidc.js';

async function memStore(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 7));
  t.after(() => store.close());
  return store;
}

async function seedRepo(store, id = '101', fullName = 'acme/widgets') {
  await seed(
    store,
    "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc1','App','github_app','1','{}','2026-01-01T00:00:00Z')",
  );
  await seed(
    store,
    'INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)',
    id,
    fullName,
    '9001',
    'acc1',
  );
}

test('board data storage enforces path safety, case/directory collisions, overwrite mode, and fail-closed secret + gzip scans', async t => {
  const store = await memStore(t);
  await seedRepo(store);
  const boardDir = mkdtempSync(join(tmpdir(), 'board-data-ut-'));
  t.after(() => rmSync(boardDir, { recursive: true, force: true }));

  const saved = await saveBoardData(
    store,
    boardDir,
    '101',
    { path: 'bench/gaia/run-1.json', content: JSON.stringify({ score: 0.91 }) },
    'admin1',
  );
  assert.equal(saved.file.path, 'bench/gaia/run-1.json');
  assert.equal(saved.total_files, 1);
  assert.equal(saved.revision, 1);
  assert.equal(boardDataRevision(store, '101'), 1);

  const readBack = await readBoardData(boardDir, '101', 'bench/gaia/run-1.json');
  assert.equal(readBack.encoding, 'utf8');
  assert.equal(JSON.parse(readBack.content).score, 0.91);

  // Prefix filter
  await saveBoardData(store, boardDir, '101', { path: 'e2e/latest.json', content: '{"passed":42}' }, 'admin1');
  const benchOnly = await listBoardData(boardDir, '101', { prefix: 'bench' });
  assert.equal(benchOnly.matched_files, 1);
  assert.equal(benchOnly.total_files, 2);
  assert.equal(benchOnly.files[0].path, 'bench/gaia/run-1.json');

  // Case-insensitive collision & directory/file collision
  await assert.rejects(
    () => saveBoardData(store, boardDir, '101', { path: 'Bench/gaia/run-1.json', content: '{}' }, 'admin1'),
    err => err?.code === 'board_data_path_conflict',
  );
  await assert.rejects(
    () => saveBoardData(store, boardDir, '101', { path: 'bench/gaia', content: '{}' }, 'admin1'),
    err => err?.code === 'board_data_path_conflict',
  );

  // Path safety: hidden files, traversal, credential extensions blocked
  for (const badPath of ['../escape.json', '/abs.json', '.hidden/a.json', 'bench/.env', 'bench/key.pem']) {
    await assert.rejects(
      () => saveBoardData(store, boardDir, '101', { path: badPath, content: '{}' }, 'admin1'),
      err => err?.code === 'invalid_board_data_path' || err?.code === 'forbidden_extension_path',
    );
  }

  // allowOverwrite: false blocks overwriting existing path
  await assert.rejects(
    () => saveBoardDataBatch(
      store,
      boardDir,
      '101',
      [{ path: 'bench/gaia/run-1.json', bytes: Buffer.from('{"score":0.95}') }],
      'oidc:r1',
      { allowOverwrite: false },
    ),
    err => err?.code === 'board_data_already_exists',
  );

  // Fail-closed secret scan: high-confidence token, PEM, presigned URL, and gzipped secret
  const fakeBpat = `bpat_${'a'.repeat(12)}.${'b'.repeat(48)}`;
  await assert.rejects(
    () => saveBoardData(store, boardDir, '101', { path: 'bench/leak.txt', content: `token=${fakeBpat}` }, 'admin1'),
    err => err?.code === 'board_data_secret_blocked',
  );
  await assert.rejects(
    () => saveBoardData(store, boardDir, '101', { path: 'bench/key.txt', content: '-----BEGIN PRIVATE KEY-----\nabc' }, 'admin1'),
    err => err?.code === 'board_data_secret_blocked',
  );
  await assert.rejects(
    () => saveBoardData(store, boardDir, '101', {
      path: 'bench/url.json',
      content: '{"u":"https://bucket.example.com/a.json?X-Amz-Signature=deadbeef1234"}',
    }, 'admin1'),
    err => err?.code === 'board_data_secret_blocked',
  );

  // Legitimate gzipped JSON succeeds; gzipped secret is caught on decompressed scan; corrupt .gz is rejected
  const cleanGz = gzipSync(Buffer.from('{"ok":true,"metric":123}'));
  const savedGz = await saveBoardData(store, boardDir, '101', {
    path: 'bench/archive.json.gz',
    content: cleanGz.toString('base64'),
    encoding: 'base64',
  }, 'admin1');
  assert.equal(savedGz.file.path, 'bench/archive.json.gz');

  const secretGz = gzipSync(Buffer.from(`{"secret":"${fakeBpat}"}`));
  await assert.rejects(
    () => saveBoardData(store, boardDir, '101', {
      path: 'bench/secret.json.gz',
      content: secretGz.toString('base64'),
      encoding: 'base64',
    }, 'admin1'),
    err => err?.code === 'board_data_secret_blocked',
  );
  await assert.rejects(
    () => saveBoardData(store, boardDir, '101', {
      path: 'bench/corrupt.json.gz',
      content: Buffer.from('not-a-gzip').toString('base64'),
      encoding: 'base64',
    }, 'admin1'),
    err => err?.code === 'invalid_board_data_gzip',
  );

  // Batch atomicity: if second file fails secret scan, first file is NOT written
  await assert.rejects(
    () => saveBoardDataBatch(
      store,
      boardDir,
      '101',
      [
        { path: 'bench/atomic-a.json', bytes: Buffer.from('{"a":1}') },
        { path: 'bench/atomic-b.json', bytes: Buffer.from(`{"k":"${fakeBpat}"}`) },
      ],
      'admin1',
    ),
    err => err?.code === 'board_data_secret_blocked',
  );
  await assert.rejects(() => readBoardData(boardDir, '101', 'bench/atomic-a.json'), err => err?.code === 'board_data_not_found');

  // loadBoardDataForRun always marks executable: false and skips symlinks
  const root = boardDataRoot(boardDir, '101');
  const outside = join(boardDir, 'outside.txt');
  writeFileSync(outside, 'secret-outside');
  symlinkSync(outside, join(root, 'escape-link.txt'));
  const runFiles = await loadBoardDataForRun(boardDir, '101');
  assert.ok(runFiles.length >= 3);
  assert.ok(runFiles.every(f => f.executable === false));
  assert.ok(!runFiles.some(f => f.path.includes('escape-link')));

  // Delete & full project cleanup
  const del = await deleteBoardData(store, boardDir, '101', 'e2e/latest.json', 'admin1');
  assert.equal(del.deleted, true);
  assert.equal(BOARD_DATA_LIMITS.max_files, 2000);
  await removeProjectBoardData(boardDir, '101');
  assert.equal(existsSync(root), false);
});

test('OIDC rule validation, ref matching, audience resolution, and JWT verification enforce strict GitHub Actions policies', async t => {
  const store = await memStore(t);
  await seedRepo(store, '202', 'openJiuwen-ai/DigitalMate');

  // Workflow normalization
  assert.equal(normalizeWorkflowPath('bench-gaia.yml'), '.github/workflows/bench-gaia.yml');
  assert.equal(normalizeWorkflowPath('.github/workflows/e2e.yaml'), '.github/workflows/e2e.yaml');
  for (const badWf of ['', '*.yml', '.github/workflows/*.yml', 'sub/dir.yml', '.github/workflows/../x.yml', 'bench.sh']) {
    assert.throws(() => normalizeWorkflowPath(badWf), err => err?.code === 'invalid_board_oidc_workflow');
  }

  // Ref pattern validation & matching
  assert.equal(validateOidcRefPattern('refs/heads/main'), 'refs/heads/main');
  assert.equal(validateOidcRefPattern('refs/heads/release/*'), 'refs/heads/release/*');
  assert.equal(validateOidcRefPattern('refs/tags/v*'), 'refs/tags/v*');
  for (const badRef of ['main', '*', 'refs/heads/*', 'refs/tags/*', 'refs/pull/12/merge', 'refs/heads/a..b']) {
    assert.throws(() => validateOidcRefPattern(badRef), err => err?.code === 'invalid_board_oidc_refs');
  }
  assert.equal(matchesOidcRefPattern('refs/heads/release/2.1', 'refs/heads/release/*'), true);
  assert.equal(matchesOidcRefPattern('refs/tags/release/2.1', 'refs/heads/release/*'), false);
  assert.equal(matchesOidcRefPattern('refs/tags/v1.4.0', 'refs/tags/v*'), true);

  // Rule CRUD rejects pull_request / pull_request_target events
  await assert.rejects(
    () => createBoardOidcRule(store, '202', {
      name: 'Unsafe PR',
      workflow: 'ci.yml',
      refs: ['refs/heads/main'],
      events: ['pull_request'],
    }, 'u1'),
    err => err?.code === 'invalid_board_oidc_events',
  );
  await assert.rejects(
    () => createBoardOidcRule(store, '202', {
      name: 'Unsafe PRT',
      workflow: 'ci.yml',
      refs: ['refs/heads/main'],
      events: ['pull_request_target'],
    }, 'u1'),
    err => err?.code === 'invalid_board_oidc_events',
  );

  const created = await createBoardOidcRule(store, '202', {
    name: 'GAIA Bench',
    workflow: 'bench-gaia.yml',
    refs: ['refs/heads/main', 'refs/heads/release/*'],
    events: ['schedule', 'workflow_dispatch'],
    path_prefix: '/bench/gaia/',
    allow_overwrite: false,
    trigger_extensions: ['bench'],
  }, 'u1');
  assert.equal(created.workflow, '.github/workflows/bench-gaia.yml');
  assert.equal(created.path_prefix, 'bench/gaia');
  assert.equal(created.allow_overwrite, false);
  assert.deepEqual(created.trigger_extensions, ['bench']);
  assert.equal((await listBoardOidcRules(store, '202')).length, 1);

  const updated = await updateBoardOidcRule(store, '202', created.id, { enabled: false, environment: 'board-prod' }, 'u1');
  assert.equal(updated.enabled, false);
  assert.equal(updated.environment, 'board-prod');
  assert.equal((await deleteBoardOidcRule(store, '202', created.id, 'u1')).deleted, true);

  // Audience resolution: undefined when unconfigured, uses fallback or saved onboarding.public
  assert.equal(boardIngestAudience(store), undefined);
  assert.equal(boardIngestAudience(store, 'https://bot.example.com'), 'https://bot.example.com/api/board-ingest/v1');
  await store.settings.set('onboarding.public', { origin: 'https://verified.example.com' });
  assert.equal(boardIngestAudience(store, 'https://bot.example.com'), 'https://verified.example.com/api/board-ingest/v1');

  // Cryptographic JWT verification with local RSA keypair
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  jwk.kid = 'gh-actions-key-1';
  jwk.alg = 'RS256';
  const jwks = createLocalJWKSet({ keys: [jwk] });
  const audience = 'https://verified.example.com/api/board-ingest/v1';

  const makeToken = async (overrides = {}, { issuer = GITHUB_ACTIONS_OIDC_ISSUER, aud = audience, header = {}, ttl = 300 } = {}) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      repository: 'openJiuwen-ai/DigitalMate',
      repository_id: '202',
      repository_owner_id: '9001',
      workflow_ref: 'openJiuwen-ai/DigitalMate/.github/workflows/bench-gaia.yml@refs/heads/main',
      ref: 'refs/heads/main',
      ref_type: 'branch',
      event_name: 'schedule',
      sha: 'a'.repeat(40),
      run_id: '987654321',
      run_attempt: '1',
      actor: 'github-actions[bot]',
      ...overrides,
    })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: 'gh-actions-key-1', ...header })
      .setIssuer(issuer)
      .setAudience(aud)
      .setSubject('repo:openJiuwen-ai/DigitalMate:ref:refs/heads/main')
      .setIssuedAt(now)
      .setNotBefore(now - 2)
      .setExpirationTime(now + ttl)
      .setJti(`jti-${Math.random().toString(16).slice(2)}`)
      .sign(privateKey);
  };

  const okTok = await makeToken();
  const claims = await verifyGithubBoardOidcToken(`Bearer ${okTok}`, audience, jwks);
  assert.equal(claims.repository_id, '202');
  assert.equal(claims.event_name, 'schedule');
  assert.equal(claims.run_id, '987654321');

  // Wrong audience (e.g. token minted for /external/token) -> 401
  const wrongAud = await makeToken({}, { aud: 'https://verified.example.com/external/token' });
  await assert.rejects(() => verifyGithubBoardOidcToken(`Bearer ${wrongAud}`, audience, jwks), err => err?.code === 'board_oidc_unauthorized');

  // Wrong issuer -> 401
  const wrongIss = await makeToken({}, { issuer: 'https://evil.example.com' });
  await assert.rejects(() => verifyGithubBoardOidcToken(`Bearer ${wrongIss}`, audience, jwks), err => err?.code === 'board_oidc_unauthorized');

  // Excessive lifetime (>600s) -> 401
  const longLived = await makeToken({}, { ttl: 900 });
  await assert.rejects(() => verifyGithubBoardOidcToken(`Bearer ${longLived}`, audience, jwks), err => err?.code === 'board_oidc_unauthorized');

  // Header jku injection -> 401
  const jkuTok = await makeToken({}, { header: { jku: 'https://evil.example.com/jwks.json' } });
  await assert.rejects(() => verifyGithubBoardOidcToken(`Bearer ${jkuTok}`, audience, jwks), err => err?.code === 'board_oidc_unauthorized');

  // pull_request event -> 403 board_oidc_event_forbidden
  const prTok = await makeToken({ event_name: 'pull_request' });
  await assert.rejects(() => verifyGithubBoardOidcToken(`Bearer ${prTok}`, audience, jwks), err => err?.code === 'board_oidc_event_forbidden');

  // refs/pull/* -> 403
  const pullRefTok = await makeToken({
    ref: 'refs/pull/42/merge',
    workflow_ref: 'openJiuwen-ai/DigitalMate/.github/workflows/bench-gaia.yml@refs/pull/42/merge',
  });
  await assert.rejects(() => verifyGithubBoardOidcToken(`Bearer ${pullRefTok}`, audience, jwks), err => err?.code === 'board_oidc_forbidden');
});

test('PostgreSQL records OIDC and task-data runs and rejects unknown trigger kinds', async t => {
  const store = await memStore(t);
  await seed(store, `INSERT INTO public_board_extensions(id,repository_id,slug,title,command,created_by,updated_by,created_at,updated_at)
    VALUES('ext1','101','bench','Bench','echo ok','u1','u1','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`);
  const sql = store.pg.sql;
  for (const kind of ['oidc_ingest', 'task_board_data']) {
    await sql`INSERT INTO public_board_extension_runs(id,extension_id,repository_id,mode,trigger_kind,status,created_at)
      VALUES(${`run-${kind}`},'ext1','101','publish',${kind},'succeeded','2026-01-02T00:00:00Z')`;
  }
  assert.deepEqual(
    (await sql`SELECT trigger_kind FROM public_board_extension_runs WHERE extension_id='ext1' ORDER BY trigger_kind`).map(row => row.trigger_kind),
    ['oidc_ingest', 'task_board_data'],
  );
  await assert.rejects(
    sql`INSERT INTO public_board_extension_runs(id,extension_id,repository_id,mode,trigger_kind,status,created_at)
      VALUES('run-bad','ext1','101','publish','unknown','succeeded','2026-01-02T00:00:00Z')`,
    /public_board_extension_runs_trigger_kind_check/,
  );
});
