import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Redactor } from '../../../../dist/agent/common.js';
import { configuredRedactor } from '../../../../dist/core/redaction.js';
import { defaultModelGateway } from '../../../../dist/harness/model-gateway.js';
import { agentBackends } from '../../../../dist/roles/backends.js';
import { resolveRole, saveConfiguration } from '../../../../dist/roles/definition.js';
import { antigravityAccess, registerStoreSubscriptionService } from '../../../../dist/subscriptions/gateway.js';
import { CliSubscriptionService } from '../../../../dist/subscriptions/service.js';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { openStore, seed } from '../../../fixtures/store.mjs';

/**
 * Fake `agy` binary emitting the exact wire shapes captured from real Antigravity CLI 1.6.7:
 * - `usage --json`: `{ status: "SUCCESS", response: "...", usage: { input_tokens: 0, ... }, command: { name: "usage", data: { groups: [...], credits: {...} } } }`
 * - `models`: tab-separated `<id>\t<Display Name>`
 * - `acp`: JSON-RPC `initialize`, `session/new`, `session/set_config_option(model)` with real `configOptions`
 */
function createFakeAgyBinary(dir, options = {}) {
  const scriptPath = join(dir, 'fake-agy.mjs');
  const binPath = join(dir, 'agy');
  const initialToken = options.initialAccessToken ?? 'ya29.initial-secret-access-token';
  const refreshedToken = options.refreshedAccessToken ?? 'ya29.refreshed-secret-access-token';
  const refreshToken = options.refreshToken ?? '1//super-secret-refresh-token';
  const email = options.email ?? 'team@example.com';

  writeFileSync(scriptPath, `
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const home = process.env.HOME;
const tokenFile = join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');

if (args.includes('login')) {
  process.stdout.write('Please open the following URL in your browser:\\n');
  process.stdout.write('https://accounts.google.com/o/oauth2/v2/auth?client_id=fake-agy&state=st123\\n');
  process.stdout.write('Enter the authorization code: ');
  const rl = createInterface({ input: process.stdin });
  rl.once('line', line => {
    rl.close();
    const trimmed = line.trim();
    if (!trimmed || trimmed.includes('BAD_CODE')) {
      process.stderr.write('invalid_grant\\n');
      process.exit(1);
    }
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
    const expiry = trimmed.includes('EXPIRED_NOW')
      ? new Date(Date.now() - 60_000).toISOString()
      : trimmed.includes('NEAR_EXPIRY')
        ? new Date(Date.now() + 2 * 60_000).toISOString()
        : new Date(Date.now() + 3600_000).toISOString();
    const tokenVal = trimmed.includes('REAUTH_NEW')
      ? 'ya29.reauth-brand-new-secret-token'
      : ${JSON.stringify(initialToken)};
    writeFileSync(tokenFile, JSON.stringify({
      token: {
        access_token: tokenVal,
        token_type: 'Bearer',
        refresh_token: ${JSON.stringify(refreshToken)},
        expiry,
      },
      auth_method: 'consumer',
      id_token_email: ${JSON.stringify(email)},
      user_tier: 'Google AI Ultra',
    }, null, 2), { mode: 0o600 });
    chmodSync(tokenFile, 0o600);
    process.stdout.write('Logged in successfully.\\n');
    process.exit(0);
  });
} else if (args.includes('usage')) {
  const raw = JSON.parse(readFileSync(tokenFile, 'utf8'));
  const expMs = Date.parse(raw.token?.expiry || '');
  if (!Number.isFinite(expMs) || expMs <= Date.now() + 6 * 60_000) {
    raw.token.access_token = ${JSON.stringify(refreshedToken)};
    raw.token.expiry = new Date(Date.now() + 3600_000).toISOString();
    writeFileSync(tokenFile, JSON.stringify(raw, null, 2), { mode: 0o600 });
  }
  const usageEnvelope = {
    status: 'SUCCESS',
    response: 'Quota summary',
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    command: {
      name: 'usage',
      data: {
        plan: 'Google AI Ultra',
        groups: [
          {
            name: 'Gemini 3.1 Pro',
            buckets: [
              { id: 'g1-5h', name: '5 Hour Limit', window: '5h', remaining_fraction: 0.78, reset_time: '2026-12-31T20:00:00Z' },
              { id: 'g1-wk', name: 'Weekly Limit', window: 'weekly', remaining_fraction: 0.92, reset_time: '2027-01-06T00:00:00Z' },
            ],
          },
          {
            name: 'Claude / GPT',
            buckets: [
              { id: 'g2-5h', name: '5 Hour Limit', window: '5h', remaining_fraction: 0.41, reset_time: '2026-12-31T19:00:00Z' },
              { id: 'g2-wk', name: 'Weekly Limit', window: 'weekly', remaining_fraction: 0.85, reset_time: '2027-01-06T00:00:00Z' },
            ],
          },
        ],
        credits: { balance: 1500, total_remaining: 1420, unit: 'credits', overage_enabled: false },
      },
    },
  };
  process.stdout.write(JSON.stringify(usageEnvelope) + '\\n');
  process.exit(0);
} else if (args.includes('models')) {
  process.stdout.write([
    'gemini-3.1-pro\\tGemini 3.1 Pro',
    'gemini-3.1-pro-high\\tGemini 3.1 Pro (High)',
    'gemini-3-flash\\tGemini 3 Flash',
  ].join('\\n') + '\\n');
  process.exit(0);
} else if (args[0] === 'acp') {
  const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
  const modelOptions = [
    { value: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
    { value: 'gemini-3.1-pro-high', name: 'Gemini 3.1 Pro (High)' },
    { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
  ];
  const configForModel = modelId => {
    const opts = [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: modelId, options: modelOptions }];
    if (modelId === 'gemini-3.1-pro') {
      opts.push({
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra High' },
        ],
      });
    }
    return opts;
  };
  const rl = createInterface({ input: process.stdin });
  rl.on('line', line => {
    if (!line.trim()) return;
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') {
      send({ id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.6.7' }, agentCapabilities: { sessionCapabilities: { close: {} } } } });
    } else if (method === 'session/new') {
      send({ id, result: { sessionId: 'probe-sess-1', configOptions: configForModel('gemini-3.1-pro') } });
    } else if (method === 'session/set_config_option' && params?.configId === 'model') {
      send({ id, result: { configOptions: configForModel(params.value) } });
    } else if (method === 'session/close') {
      send({ id, result: {} });
      process.exit(0);
    } else if (id !== undefined) {
      send({ id, error: { code: -32601, message: 'Method not found' } });
    }
  });
} else {
  process.stderr.write('unknown command\\n');
  process.exit(2);
}
`, { mode: 0o700 });
  writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

test('CliSubscriptionService seals OAuth credentials in PostgreSQL, probes real 1.6.7 formats, enforces strict relay allowlist, retries 401, and revokes immediately', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-sub-st-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agyBin = createFakeAgyBinary(dir);

  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','org','github_app','1','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('101','org/repo','org','a')");
  await seed(store, "INSERT INTO policies(repository_id,enabled) VALUES('101',1)");
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation) VALUES('t1','101','task.request','running','fixture','{}',1,1)");

  const service = new CliSubscriptionService({
    store,
    resolveBinary: cli => (cli === 'antigravity_cli' ? agyBin : null),
    onAccountDisabledOrDeleted: accountId => { void antigravityAccess.revokeAccount(accountId); },
  });
  registerStoreSubscriptionService(store, service);
  t.after(() => service.close());

  // 1. Headless OAuth login state machine & actor isolation
  const started = await service.startLogin('admin-1', { cli: 'antigravity_cli', label: '主力订阅' });
  assert.match(started.auth_url, /^https:\/\/accounts\.google\.com\//);

  await assert.rejects(
    () => service.completeLogin('admin-2', started.session_id, { code: 'valid-code' }),
    { status: 404, code: 'subscription_login_session_not_found' },
  );
  assert.equal(service.cancelLogin('admin-2', started.session_id), false);

  const acct = await service.completeLogin('admin-1', started.session_id, { code: 'EXPIRED_NOW_CODE' });
  assert.equal(acct.label, '主力订阅');
  assert.equal(acct.email, 'team@example.com');
  assert.equal(acct.user_tier, 'Google AI Ultra');
  assert.equal(acct.enabled, true);
  assert.equal(acct.usage?.supported, true);
  assert.equal(acct.usage?.groups.length, 2);
  assert.equal(acct.usage?.groups[0].buckets[0].label, '5 Hour Limit');
  assert.equal(acct.usage?.groups[0].buckets[0].remaining_percent, 78);
  assert.equal(acct.usage?.credits?.remaining, 1420);

  // Models come from real tab-separated `agy models` + real ACP `configOptions` for per-model thought_level!
  assert.deepEqual(acct.models.map(m => m.id), ['gemini-3.1-pro', 'gemini-3.1-pro-high', 'gemini-3-flash']);
  assert.deepEqual(acct.models[0].efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(acct.models[0].default_effort, 'high');
  assert.deepEqual(acct.models[1].efforts, []);
  assert.deepEqual(acct.models[2].efforts, []);

  // Never leaks secrets in views or DB ciphertext.
  const serialized = JSON.stringify(acct);
  assert.equal(serialized.includes('ya29.'), false);
  assert.equal(serialized.includes('1//super-secret'), false);
  const [rawRow] = await store.pg.sql`SELECT credentials_enc FROM cli_subscription_accounts WHERE id=${acct.id}`;
  assert.ok(rawRow?.credentials_enc);
  assert.equal(String(rawRow.credentials_enc).includes('ya29.'), false);
  assert.equal(String(rawRow.credentials_enc).includes('1//super-secret'), false);

  const redactor = configuredRedactor(store);
  assert.equal(redactor.text('leak 1//super-secret-refresh-token here').includes('1//super-secret-refresh-token'), false);

  // 2. Single-flight refresh returns rotated access token and updates DB.
  const [fresh1, fresh2] = await Promise.all([
    service.getFreshAccessToken(acct.id),
    service.getFreshAccessToken(acct.id),
  ]);
  assert.equal(fresh1.accessToken, 'ya29.refreshed-secret-access-token');
  assert.equal(fresh2.accessToken, 'ya29.refreshed-secret-access-token');

  // 3. Control-plane AntigravityRelayAccess over loopback ModelGatewayHub
  const upstreamCalls = [];
  let forceFirst401 = true;
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    upstreamCalls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    if (forceFirst401 && req.url?.startsWith('/v1internal:streamGenerateContent')) {
      forceFirst401 = false;
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 401, message: 'token expired' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: 'hello' }] } }], usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 40, cachedContentTokenCount: 20 } } })}\n\n`);
    res.end();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  const loopback = await defaultModelGateway.acquireLoopbackHandle();
  t.after(() => loopback.close());
  const runToken = 'rrt_' + randomBytes(24).toString('hex');
  const relaySession = antigravityAccess.register({
    store,
    subscriptionService: service,
    accountId: acct.id,
    task: { id: 't1', repository_id: '101', active_role: 'dev' },
    runId: 'run-sub-1',
    runAccess: {
      token: runToken,
      check: presented => { if (presented !== runToken) throw new Error('run_token_invalid'); },
      verify: async presented => { if (presented !== runToken) throw new Error('run_token_invalid'); },
    },
    redactor: new Redactor(),
    configuredModel: 'gemini-3.1-pro',
    upstreamOrigin: `http://127.0.0.1:${upstream.address().port}`,
  });
  t.after(() => relaySession.close());

  // Security: account-mutating RPCs and unmetered generation RPCs MUST be rejected with 403 and NEVER reach upstream.
  for (const forbiddenPath of [
    '/v1internal:setUserSettings',
    '/v1internal:setCodeAssistGlobalUserSetting',
    '/v1internal:claimBankedQuotaReset',
    '/v1internal:deleteInstance',
    '/v1internal:revokeAuthorizedDevice',
    '/v1internal:streamProxyCommand',
    '/v1internal:writeTrajectoryAcls',
    '/v1internal:generateChat',
    '/v1internal:streamGenerateChat',
    '/v1internal:internalAtomicAgenticChat',
    '/v1internal:generateVideo',
    '/v1internal:bad/../path',
  ]) {
    const blocked = await fetch(`${loopback.url}${forbiddenPath}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${runToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(blocked.status, 403, `${forbiddenPath} must be denied with 403`);
  }
  assert.equal(upstreamCalls.length, 0, 'blocked methods must never touch upstream');

  const badTok = await fetch(`${loopback.url}/v1internal:loadCodeAssist`, {
    method: 'POST',
    headers: { Authorization: 'Bearer rrt_wrong' },
    body: '{}',
  });
  assert.equal(badTok.status, 401);

  // Valid generation call triggers single transparent 401 force-refresh retry, streams SSE, and accounts tokens.
  const genRes = await fetch(`${loopback.url}/v1internal:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${runToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-3.1-pro', contents: [] }),
  });
  assert.equal(genRes.status, 200);
  const sseBody = await genRes.text();
  assert.match(sseBody, /hello/);
  assert.equal(upstreamCalls.length, 2, 'retried once transparently on upstream 401');
  assert.equal(upstreamCalls[1].auth, 'Bearer ya29.refreshed-secret-access-token');
  assert.equal(upstreamCalls[1].auth.includes(runToken), false, 'run token never reaches upstream');

  await relaySession.drain();
  const modelReqs = await store.pg.sql`SELECT model_id, model_name, input_tokens, output_tokens, cached_input_tokens, state FROM model_requests WHERE task_id='t1'`;
  assert.equal(modelReqs.length, 1);
  assert.equal(modelReqs[0].model_id, `antigravity_cli:${acct.id}`);
  assert.equal(modelReqs[0].model_name, 'gemini-3.1-pro');
  assert.equal(Number(modelReqs[0].input_tokens), 150);
  assert.equal(Number(modelReqs[0].output_tokens), 40);
  assert.equal(Number(modelReqs[0].cached_input_tokens), 20);
  assert.equal(modelReqs[0].state, 'received');

  // 4. Role definition validation, agentBackends readiness, and resolveRole binding
  const backends = await agentBackends(store, '101');
  const agyBackend = backends.find(b => b.id === 'antigravity_cli');
  assert.ok(agyBackend);
  assert.deepEqual(agyBackend.supported_model_sources, ['cli_subscription']);
  assert.equal(agyBackend.runtime_status.cli_subscriptions.accounts.length, 1);
  assert.equal(agyBackend.runtime_status.cli_subscriptions.accounts[0].id, acct.id);

  await assert.rejects(
    () => saveConfiguration(store, '101', {
      expected_revision: 0,
      roles: [{ role_id: 'dev', harness_ref: { id: 'antigravity_cli', version: '1', effort: 'turbo' } }],
    }, 'admin-1'),
    { status: 400, code: 'invalid_role_reference' },
  );
  await assert.rejects(
    () => saveConfiguration(store, '101', {
      expected_revision: 0,
      roles: [{ role_id: 'manager', harness_ref: { id: 'antigravity_cli', version: '1' } }],
    }, 'admin-1'),
    { status: 400, code: 'harness_role_unsupported' },
  );

  const saved = await saveConfiguration(store, '101', {
    expected_revision: 0,
    roles: [{
      role_id: 'dev',
      harness_ref: {
        id: 'antigravity_cli',
        version: '1',
        subscription_account_id: acct.id,
        model: 'gemini-3.1-pro',
        effort: 'xhigh',
      },
    }],
  }, 'admin-1');
  const resolved = await resolveRole(store, '101', 'dev', 'task.request', { configuration: saved, persist: false });
  assert.equal(resolved.snapshot.harness.id, 'antigravity_cli');
  assert.equal(resolved.snapshot.harness.subscription_account_id, acct.id);
  assert.equal(resolved.snapshot.harness.model, 'gemini-3.1-pro');
  assert.equal(resolved.snapshot.harness.effort, 'xhigh');
  assert.equal(resolved.snapshot.model.source, 'external_harness');
  assert.equal(resolved.snapshot.model.id, `antigravity_cli:${acct.id}`);

  // 5. Disabling the account immediately revokes active relay sessions and blocks new resolves.
  await service.updateAccount(acct.id, { enabled: false }, 'admin-1');
  const afterDisable = await fetch(`${loopback.url}/v1internal:loadCodeAssist`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${runToken}` },
    body: '{}',
  });
  assert.equal(afterDisable.status, 401);
  await assert.rejects(
    () => resolveRole(store, '101', 'dev', 'task.request', { configuration: saved, persist: false }),
    { code: 'subscription_account_unavailable' },
  );
});

test('CliSubscriptionService guards re-login against stale refresh overwrites and falls back to still-valid token on early refresh failure', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-sub-race-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agyBin = createFakeAgyBinary(dir);

  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());

  let mode = 'normal';
  let releaseStaleUsage;
  let staleUsageEntered;
  const staleUsageEnteredPromise = new Promise(resolve => { staleUsageEntered = resolve; });

  const service = new CliSubscriptionService({
    store,
    resolveBinary: cli => (cli === 'antigravity_cli' ? agyBin : null),
    probeAcpModels: async () => [],
    runCliCommand: async (_binary, args) => {
      if (args.includes('usage')) {
        if (mode === 'transient_fail') {
          return { exitCode: 1, stdout: '', stderr: 'HTTP 503 quota endpoint unavailable' };
        }
        if (mode === 'stale_fail_race') {
          staleUsageEntered();
          await new Promise(resolve => { releaseStaleUsage = resolve; });
          return { exitCode: 1, stdout: '', stderr: 'invalid_grant: old token revoked' };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'SUCCESS',
            usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
            command: { name: 'usage', data: { groups: [] } },
          }),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: 'gemini-3.1-pro\tGemini 3.1 Pro\n', stderr: '' };
    },
  });
  t.after(() => service.close());

  // 1. Login with a token that expires in 2 minutes (inside the 5-minute refresh lead window).
  const s1 = await service.startLogin('admin-1', { cli: 'antigravity_cli', label: '早刷回退测试' });
  const acct = await service.completeLogin('admin-1', s1.session_id, { code: 'NEAR_EXPIRY' });

  // Early refresh fails transiently (quota endpoint 503) -> MUST fall back to the still-valid access token!
  mode = 'transient_fail';
  const fallback = await service.getFreshAccessToken(acct.id);
  assert.equal(fallback.accessToken, 'ya29.initial-secret-access-token');
  const afterFallback = await service.getAccount(acct.id);
  assert.equal(afterFallback?.status, 'active');

  // 2. Re-login race: start a slow stale refreshUsage that will fail with `invalid_grant`,
  // complete a re-login with fresh credentials while it is in flight, then release the stale job.
  mode = 'stale_fail_race';
  const stalePromise = service.refreshUsage(acct.id, { force: true }).catch(err => err);
  await staleUsageEnteredPromise;

  mode = 'normal';
  const reauthStart = await service.startLogin('admin-1', { cli: 'antigravity_cli', account_id: acct.id });
  const reauthDone = await service.completeLogin('admin-1', reauthStart.session_id, { code: 'REAUTH_NEW' });
  assert.equal(reauthDone.status, 'active');

  releaseStaleUsage();
  await stalePromise;

  // Stale refresh MUST NOT overwrite the newer re-authenticated credentials or flip status to `expired`!
  const finalView = await service.getAccount(acct.id);
  assert.equal(finalView?.status, 'active');
  const freshAfterRace = await service.getFreshAccessToken(acct.id);
  assert.equal(freshAfterRace.accessToken, 'ya29.reauth-brand-new-secret-token');
});

test('/api/cli-subscriptions enforces super_admin write isolation and read-only enabled summaries for project admins', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-sub-api-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agyBin = createFakeAgyBinary(dir);

  const h = await harness(undefined, undefined, store => ({
    cliSubscriptions: new CliSubscriptionService({
      store,
      resolveBinary: cli => (cli === 'antigravity_cli' ? agyBin : null),
      onAccountDisabledOrDeleted: accountId => { void antigravityAccess.revokeAccount(accountId); },
    }),
  }));
  t.after(() => h.stop());

  const { admin } = await setup(h);
  const bot = await account(admin);
  await repository(admin, bot.id, '101');
  const projPass = testPassword();
  await admin('/api/users', 'POST', { username: 'proj-admin', password: projPass, role: 'project_admin', repository_ids: ['101'] });
  const noRepoPass = testPassword();
  await admin('/api/users', 'POST', { username: 'no-repo', password: noRepoPass, role: 'project_admin', repository_ids: [] });

  const start1 = await admin('/api/cli-subscriptions/login/start', 'POST', { cli: 'antigravity_cli', label: '启用账号' });
  assert.equal(start1.status, 201);
  const comp1 = await admin('/api/cli-subscriptions/login/complete', 'POST', { session_id: start1.value.session_id, code: 'ok-1' });
  assert.equal(comp1.status, 201);
  const id1 = comp1.value.account.id;

  const start2 = await admin('/api/cli-subscriptions/login/start', 'POST', { cli: 'antigravity_cli', label: '停用账号' });
  const comp2 = await admin('/api/cli-subscriptions/login/complete', 'POST', { session_id: start2.value.session_id, code: 'ok-2' });
  const id2 = comp2.value.account.id;
  const dis2 = await admin(`/api/cli-subscriptions/${id2}`, 'PATCH', { enabled: false });
  assert.equal(dis2.status, 200);
  assert.equal(dis2.value.account.enabled, false);

  const projClient = h.client();
  assert.equal((await projClient('/api/auth/login', 'POST', { username: 'proj-admin', password: projPass })).status, 200);
  const projList = await projClient('/api/cli-subscriptions');
  assert.equal(projList.status, 200);
  assert.equal(projList.value.can_manage, false);
  assert.equal(projList.value.accounts.length, 1);
  assert.equal(projList.value.accounts[0].id, id1);
  assert.equal(JSON.stringify(projList.value).includes('ya29.'), false);
  assert.equal((await projClient('/api/cli-subscriptions/login/start', 'POST', { cli: 'antigravity_cli' })).status, 403);
  assert.equal((await projClient(`/api/cli-subscriptions/${id1}`, 'PATCH', { label: 'hacked' })).status, 403);
  assert.equal((await projClient(`/api/cli-subscriptions/${id1}`, 'DELETE')).status, 403);

  const noRepoClient = h.client();
  assert.equal((await noRepoClient('/api/auth/login', 'POST', { username: 'no-repo', password: noRepoPass })).status, 200);
  assert.equal((await noRepoClient('/api/cli-subscriptions')).status, 403);

  const delRes = await admin(`/api/cli-subscriptions/${id2}`, 'DELETE');
  assert.equal(delRes.status, 200);
  assert.equal(delRes.value.ok, true);
  const afterDel = await admin('/api/cli-subscriptions');
  assert.equal(afterDel.value.accounts.length, 1);
});
