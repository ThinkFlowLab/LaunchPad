import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { identityFixture } from '../../../fixtures/identity-fixture.mjs';
import { channelFixture, boundGroup, repositoryAssistant } from '../../../fixtures/channel-fixture.mjs';
import { createSession } from '../../../../dist/identity/users.js';
import { createModelGatewayHub } from '../../../../dist/harness/model-gateway.js';
import { secretAccess } from '../../../../dist/projects/secret-access.js';
import { createProjectSecretEnvironment, updateProjectSecretEnvironment } from '../../../../dist/projects/secrets.js';
import { ManagementService, parameterHash } from '../../../../dist/management/service.js';
import { RuleService } from '../../../../dist/rules/service.js';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { resolvePrincipalActor } from '../../../../dist/identity/authorization.js';
import { SecretBroker } from '../../../../runner/secret-broker.mjs';
import { NodeModelProxy } from '../../../../manager/node-model-proxy.mjs';
import { auditAll, copyGet } from '../../../fixtures/identity-copies.mjs';

const botSecretBin = fileURLToPath(new URL('../../../../runner/bot-secret.mjs', import.meta.url));

function runCli(args, { env = {}, stdin = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [botSecretBin, ...args], {
      env: { PATH: process.env.PATH, ...env },
      stdio: [stdin !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
    if (stdin !== null) {
      child.stdin.end(stdin);
    }
  });
}

test('Console REST API enforces config.write authorization, optimistic locking, CSRF, and never leaks secrets', async t => {
  const f = await identityFixture(t);
  const memberPw = testPassword();
  // Create a project admin on 101 and a read-only member on 101.
  const admin101Res = await f.admin('/api/users', 'POST', { username: 'admin101', password: memberPw, repository_ids: ['101'] });
  assert.equal(admin101Res.status, 201);
  const admin101 = f.h.client();
  const admin101Login = await admin101('/api/auth/login', 'POST', { username: 'admin101', password: memberPw });
  assert.equal(admin101Login.status, 200);

    // Super admin creates an environment with plain, secret, and pending variables.
    const secretPlaintext = 'super_secret_console_token_884422';
    const created = await f.admin('/api/repositories/101/secrets', 'POST', {
      name: 'staging',
      description: 'Staging credentials',
      variables: [
        { name: 'API_KEY', is_secret: true, value: secretPlaintext, description: 'External API' },
        { name: 'PENDING_TOKEN', is_secret: true, description: 'Await human input' },
        { name: 'BASE_URL', is_secret: false, value: 'https://staging.example.com' },
      ],
    });
    assert.equal(created.status, 201);
    assert.ok(!JSON.stringify(created.value).includes(secretPlaintext));
    const envId = created.value.environment.id;

    // Project admin on 101 can GET, fill pending value, and rotate secret (never seeing plaintext).
    const listed = await admin101('/api/repositories/101/secrets');
    assert.equal(listed.status, 200);
    assert.equal(listed.value.environments.length, 1);
    assert.ok(!JSON.stringify(listed.value).includes(secretPlaintext));

    const pendingId = listed.value.environments[0].variables.find(v => v.name === 'PENDING_TOKEN').id;
    const filled = await admin101(`/api/repositories/101/secrets/${envId}/variables/${pendingId}`, 'PUT', {
      expected_version: 1,
      value: 'human_filled_secret_773311',
    });
    assert.equal(filled.status, 200);
    assert.equal(filled.value.environment.version, 2);
    assert.equal(filled.value.variable.has_value, true);
    assert.equal(filled.value.variable.value, null);
    assert.ok(!JSON.stringify(filled.value).includes('human_filled_secret_773311'));

    // Stale expected_version fails with 409.
    const stale = await admin101(`/api/repositories/101/secrets/${envId}`, 'PUT', {
      expected_version: 1,
      description: 'Stale write',
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.value.error, 'project_secret_version_conflict');
    assert.equal(stale.value.detail.current_version, 2);

    // Unknown field rejected with 400.
    const badField = await admin101(`/api/repositories/101/secrets/${envId}`, 'PUT', {
      expected_version: 2,
      bogus: true,
    });
    assert.equal(badField.status, 400);
    assert.equal(badField.value.error, 'unknown_field');

    // Read-only GitHub member (tasks.read only, no config.write) is denied GET and POST with 403!
    Object.assign(f.state, { id: 9001, login: 'ro-member', owner: false, permission: 'read' });
    const roLogin = await f.login();
    const roCred = await createSession(f.h.store, roLogin.result.principal_id, roLogin.result.identity_id);
    const roClient = async (path, method = 'GET', data) => {
      const r = await fetch(f.h.admin + path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Connection: 'close',
          Cookie: `bot_session=${roCred.token}`,
          'X-CSRF-Token': roCred.csrf,
        },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      });
      return { status: r.status, value: await r.json() };
    };
    const roGet = await roClient('/api/repositories/101/secrets');
    assert.equal(roGet.status, 403);
    const roPost = await roClient('/api/repositories/101/secrets', 'POST', { name: 'rogue', variables: [] });
    assert.equal(roPost.status, 403);

    // Project admin on 101 cannot access 201!
    const crossGet = await admin101('/api/repositories/201/secrets');
    assert.equal(crossGet.status, 403);

    // Audit records never contain secret values.
    const auditRows = (await auditAll(f.h.store, "SELECT * FROM audit WHERE action LIKE 'project_secret_env.%'"));
    assert.ok(auditRows.length >= 2);
    assert.ok(!JSON.stringify(auditRows).includes(secretPlaintext));
    assert.ok(!JSON.stringify(auditRows).includes('human_filled_secret_773311'));
});

test('Gateway /v1/secrets/*, SecretBroker SO_PEERCRED ancestor verification, bot-secret CLI, untrusted PR isolation, and NodeModelProxy forwarding', async t => {
  const h = await harness(t);
  const dir = mkdtempSync('/tmp/bsec-');
  const gateway = createModelGatewayHub();
  let broker = null;
  let loopback = null;
  let proxy = null;
  let clusterServer = null;
  const grantsToClose = [];

  try {
    const { admin } = await setup(h);
    const a = await account(admin);
    await repository(admin, a.id, '101');
    await repository(admin, a.id, '202');

    const secretVal = 'prod_api_key_secret_99112233';
    const env1 = await createProjectSecretEnvironment(h.store, '101', {
      name: 'staging',
      description: 'Staging secrets',
      allow_untrusted_pr: false,
      variables: [
        { name: 'API_KEY', is_secret: true, value: secretVal },
        { name: 'PENDING_VAR', is_secret: true },
        { name: 'PUBLIC_URL', is_secret: false, value: 'https://staging.example.com' },
      ],
    }, 'admin');
    await createProjectSecretEnvironment(h.store, '101', {
      name: 'public-ci',
      allow_untrusted_pr: true,
      variables: [{ name: 'CI_FLAG', is_secret: false, value: 'enabled' }],
    }, 'admin');

    loopback = await gateway.acquireLoopbackHandle();

    // 1. Test real SecretBroker + SO_PEERCRED ancestor chain + bot-secret CLI (multi-level child process!).
    let trustedLive = true;
    const trustedGrant = secretAccess.issue({
      store: h.store,
      repository: '101',
      task: 'task-trusted',
      role: 'dev',
      trusted: true,
      live: () => trustedLive,
    });
    grantsToClose.push(trustedGrant);

    const brokerSock = join(dir, 'secret-agent.sock');
    broker = new SecretBroker({
      socketPath: brokerSock,
      upstream: { url: loopback.url },
    });
    await broker.start();

    // Unregistered caller (this test process itself) MUST be denied by SO_PEERCRED!
    const deniedRes = await runCli(['list', '--json'], {
      env: { BOT_LOCAL_EXECUTION: 'true', BOT_SECRET_BROKER: '1', BOT_SECRET_SOCK: brokerSock },
    });
    assert.notEqual(deniedRes.code, 0);
    assert.match(deniedRes.stderr, /secret_caller_denied/);

    // Spawn a detached shell leader, register its PID as an agent, and run nested subshell -> bot-secret!
    const runViaRegisteredParent = (shellCmd, grantPayload) => new Promise((resolve, reject) => {
      // Wait briefly until parent registers our PID (avoid race in test; daemon registers synchronously on spawn!).
      const child = spawn('/bin/sh', ['-c', `sleep 0.05; /bin/sh -c ${JSON.stringify(shellCmd)}`], {
        detached: true,
        windowsHide: true,
        env: {
          PATH: process.env.PATH,
          BOT_LOCAL_EXECUTION: 'true',
          ...broker.environment(),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const registered = broker.register(child.pid, grantPayload, 'agent', 'a'.repeat(48));
      assert.equal(registered, true);
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('error', reject);
      child.on('close', code => {
        broker.release(child.pid);
        resolve({ code, stdout, stderr });
      });
    });

    // Multi-level subprocess: shell -> nested shell -> bot-secret list --json
    const listOut = await runViaRegisteredParent(`"${process.execPath}" "${botSecretBin}" list --json`, trustedGrant.payload);
    assert.equal(listOut.code, 0, listOut.stderr);
    const listJson = JSON.parse(listOut.stdout);
    assert.equal(listJson.ok, true);
    assert.equal(listJson.environments.length, 2);
    assert.ok(!listOut.stdout.includes(secretVal));

    // bot-secret get returns raw value cleanly
    const getOut = await runViaRegisteredParent(`"${process.execPath}" "${botSecretBin}" get staging API_KEY`, trustedGrant.payload);
    assert.equal(getOut.code, 0, getOut.stderr);
    assert.equal(getOut.stdout, secretVal);

    // bot-secret get on pending variable fails with console link
    const pendingGet = await runViaRegisteredParent(`"${process.execPath}" "${botSecretBin}" get staging PENDING_VAR`, trustedGrant.payload);
    assert.notEqual(pendingGet.code, 0);
    assert.match(pendingGet.stderr, /secret_value_pending/);
    assert.match(pendingGet.stderr, /#\/projects\/101\/secrets/);

    // bot-secret run injects available variables into child env in memory (and warns about skipped pending var)
    const runOut = await runViaRegisteredParent(
      `"${process.execPath}" "${botSecretBin}" run staging -- "${process.execPath}" -e "process.stdout.write(process.env.API_KEY + '|' + process.env.PUBLIC_URL + '|' + String(process.env.PENDING_VAR))"`,
      trustedGrant.payload,
    );
    assert.equal(runOut.code, 0, runOut.stderr);
    assert.equal(runOut.stdout, `${secretVal}|https://staging.example.com|undefined`);
    assert.match(runOut.stderr, /PENDING_VAR/);

    // bot-secret run --only PENDING_VAR fails fast with secret_value_pending
    const onlyPending = await runViaRegisteredParent(
      `"${process.execPath}" "${botSecretBin}" run staging --only PENDING_VAR -- "${process.execPath}" -e "console.log('nope')"`,
      trustedGrant.payload,
    );
    assert.notEqual(onlyPending.code, 0);
    assert.match(onlyPending.stderr, /secret_value_pending/);

    // bot-secret add creates name-only pending placeholder AND --value-stdin creates secret without overwriting filled vars
    const addPending = await runViaRegisteredParent(
      `"${process.execPath}" "${botSecretBin}" add staging NEW_SECRET --secret --json`,
      trustedGrant.payload,
    );
    assert.equal(addPending.code, 0, addPending.stderr);
    const addPendingJson = JSON.parse(addPending.stdout);
    assert.deepEqual(addPendingJson.added, ['NEW_SECRET']);
    assert.ok(addPendingJson.pending_variables.includes('NEW_SECRET'));

    const addOverwrite = await runViaRegisteredParent(
      `"${process.execPath}" "${botSecretBin}" add staging API_KEY --secret --value attempt-overwrite`,
      trustedGrant.payload,
    );
    assert.notEqual(addOverwrite.code, 0);
    assert.match(addOverwrite.stderr, /project_secret_var_exists/);

    // 2. Live revocation: once live() returns false, SecretBroker request immediately fails with 401!
    trustedLive = false;
    const afterRevoke = await runViaRegisteredParent(`"${process.execPath}" "${botSecretBin}" get staging API_KEY`, trustedGrant.payload);
    assert.notEqual(afterRevoke.code, 0);
    assert.match(afterRevoke.stderr, /secret_grant_invalid/);

    // 3. Untrusted PR isolation (via BOT_LOCAL_EXECUTION loopback fallback too!).
    const untrustedGrant = secretAccess.issue({
      store: h.store,
      repository: '101',
      task: 'task-pr-untrusted',
      role: 'dev',
      trusted: false,
      live: () => true,
    });
    grantsToClose.push(untrustedGrant);
    const localEnv = {
      BOT_LOCAL_EXECUTION: 'true',
      BOT_SECRET_GATEWAY_URL: loopback.url,
      BOT_SECRET_GRANT: untrustedGrant.payload.grant,
    };
    const untrustedList = await runCli(['list', '--json'], { env: localEnv });
    assert.equal(untrustedList.code, 0, untrustedList.stderr);
    assert.deepEqual(JSON.parse(untrustedList.stdout).environments.map(e => e.name), ['public-ci']);

    const untrustedDeny = await runCli(['get', 'staging', 'API_KEY'], { env: localEnv });
    assert.notEqual(untrustedDeny.code, 0);
    assert.match(untrustedDeny.stderr, /secret_untrusted_denied/);

    const untrustedAllow = await runCli(['get', 'public-ci', 'CI_FLAG'], { env: localEnv });
    assert.equal(untrustedAllow.code, 0, untrustedAllow.stderr);
    assert.equal(untrustedAllow.stdout, 'enabled');

    // Untrusted PR is ALWAYS denied adding environments or variables, even on allow_untrusted_pr env!
    const untrustedAdd = await runCli(['add', 'public-ci', 'EVIL_VAR', '--plain', '--value', 'bad'], { env: localEnv });
    assert.notEqual(untrustedAdd.code, 0);
    assert.match(untrustedAdd.stderr, /secret_untrusted_denied/);

    // Enabling allow_untrusted_pr on staging takes effect IMMEDIATELY without re-issuing grant!
    const currentStaging = copyGet(h.store, "SELECT version FROM project_secret_environments WHERE id=?", env1.id);
    await updateProjectSecretEnvironment(h.store, '101', env1.id, { expected_version: currentStaging.version, allow_untrusted_pr: true }, 'admin');
    const nowAllowed = await runCli(['get', 'staging', 'PUBLIC_URL'], { env: localEnv });
    assert.equal(nowAllowed.code, 0, nowAllowed.stderr);
    assert.equal(nowAllowed.stdout, 'https://staging.example.com');

    // 4. Remote NodeModelProxy HTTP fallback forwarding `/v1/secrets/*` to control-plane ModelGatewayHub!
    clusterServer = createHttpServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/cluster/nodes/model-proxy') {
        const targetPath = url.searchParams.get('path') || '/';
        const innerMethod = (url.searchParams.get('method') || 'POST').toUpperCase();
        const runToken = String(req.headers['x-bot-run-token'] || '');
        req.url = targetPath;
        req.method = innerMethod;
        req.headers = { ...req.headers, authorization: `Bearer ${runToken}` };
        gateway.handleIncoming(req, res);
        return;
      }
      res.writeHead(404).end();
    });
    clusterServer.listen(0, '127.0.0.1');
    await once(clusterServer, 'listening');
    const clusterAddr = clusterServer.address();
    const proxySock = join(dir, 'node-gateway.sock');
    proxy = new NodeModelProxy({
      socketPath: proxySock,
      baseUrl: `http://127.0.0.1:${clusterAddr.port}`,
      getSessionToken: () => 'bnsess_test_session_token',
      isWsOpen: () => false,
    });
    await proxy.start();

    // Point a second SecretBroker at the NodeModelProxy UDS socket and verify end-to-end!
    const remoteBrokerSock = join(dir, 'remote-secret.sock');
    const remoteBroker = new SecretBroker({
      socketPath: remoteBrokerSock,
      upstream: { socketPath: proxySock },
    });
    await remoteBroker.start();
    try {
      const remoteGrant = secretAccess.issue({
        store: h.store,
        repository: '101',
        task: 'task-remote',
        role: 'dev',
        trusted: true,
        live: () => true,
      });
      grantsToClose.push(remoteGrant);
      const remoteRes = await new Promise((resolve, reject) => {
        const child = spawn('/bin/sh', ['-c', `sleep 0.05; "${process.execPath}" "${botSecretBin}" get staging API_KEY`], {
          detached: true,
          windowsHide: true,
          env: { PATH: process.env.PATH, BOT_LOCAL_EXECUTION: 'true', ...remoteBroker.environment() },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        remoteBroker.register(child.pid, remoteGrant.payload, 'command', 'b'.repeat(48));
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', d => { stdout += d; });
        child.stderr.on('data', d => { stderr += d; });
        child.on('error', reject);
        child.on('close', code => { remoteBroker.release(child.pid); resolve({ code, stdout, stderr }); });
      });
      assert.equal(remoteRes.code, 0, remoteRes.stderr);
      assert.equal(remoteRes.stdout, secretVal);
    } finally {
      await remoteBroker.close();
    }

    // 5. Daemon integration: runner/daemon.mjs starts SecretBroker in a fresh process with BOT_LOCAL_EXECUTION!
    const daemonDir = mkdtempSync('/tmp/bdmn-');
    try {
      const daemonScript = `
        import { startRunnerDaemon } from ${JSON.stringify(fileURLToPath(new URL('../../../../runner/daemon.mjs', import.meta.url)))};
        import { join } from 'node:path';
        const dir = process.env.TEST_DAEMON_DIR;
        const d = await startRunnerDaemon({
          socketPath: join(dir, 'runner.sock'),
          token: 'd'.repeat(64),
          ssh: false,
          secrets: { upstream: { url: process.env.TEST_UPSTREAM_URL } },
        });
        console.log(JSON.stringify({ ok: Boolean(d.secrets), sock: d.secrets?.socketPath || null }));
        await d.close();
      `;
      const daemonCheck = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', daemonScript], {
          env: {
            PATH: process.env.PATH,
            BOT_LOCAL_EXECUTION: 'true',
            BOT_LOCAL_WORKSPACE: join(daemonDir, 'ws'),
            TEST_DAEMON_DIR: daemonDir,
            TEST_UPSTREAM_URL: loopback.url,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', d => { stdout += d; });
        child.stderr.on('data', d => { stderr += d; });
        child.on('error', reject);
        child.on('close', code => resolve({ code, stdout, stderr }));
      });
      assert.equal(daemonCheck.code, 0, daemonCheck.stderr);
      const parsed = JSON.parse(daemonCheck.stdout.trim());
      assert.equal(parsed.ok, true);
      assert.equal(parsed.sock, join(daemonDir, 'secret-agent.sock'));
    } finally {
      rmSync(daemonDir, { recursive: true, force: true });
    }
  } finally {
    for (const g of grantsToClose) g.close();
    await broker?.close();
    await proxy?.close();
    if (clusterServer) await new Promise(r => clusterServer.close(() => r()));
    await loopback?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Management assistant query/command and AssistantSecretProvider respect live config.write, never persist secrets in receipts, and deny Feishu group assistants', async t => {
  const f = await channelFixture(t);
  const store = f.h.store;
  const gateway = createModelGatewayHub();
  let loopback = null;
  let assistantGrant = null;
  try {
    const adminPrincipal = f.principal;
    const adminActor = resolvePrincipalActor(store, adminPrincipal, null, undefined, 'web');
    const rules = new RuleService(store);
    const tasks = new TaskCommands(store);
    const mgmt = new ManagementService(store, rules, tasks);

    // 1. Management query & command work for project admin / super admin with config.write.
    const initial = await mgmt.query(adminActor, {
      operation: 'list_project_secrets',
      target: { project_id: '101' },
      arguments: {},
    });
    assert.equal(initial.project_id, '101');
    assert.equal(initial.console_path, '#/projects/101/secrets');
    assert.deepEqual(initial.environments, []);

    const secretInput = 'assistant_added_secret_55443322';
    const submittedCmd = {
      operation: 'project_secrets.add',
      target: { project_id: '101' },
      arguments: {
        environment: 'deploy',
        description: 'Deploy env',
        variables: [
          { name: 'DEPLOY_KEY', is_secret: true, value: secretInput },
          { name: 'HUMAN_ONLY_KEY', is_secret: true },
          { name: 'REGION', is_secret: false, value: 'ap-east-1' },
        ],
      },
      expected_revision: initial.revision,
      idempotency_key: 'sec-add-1',
      source_conversation: 'conv-1',
      source_message: 'msg-1',
    };
    const receipt = await mgmt.submit(adminActor, submittedCmd);
    assert.equal(receipt.state, 'succeeded');
    assert.equal(receipt.result.console_path, '#/projects/101/secrets');
    assert.deepEqual(receipt.result.pending_variables, ['HUMAN_ONLY_KEY']);
    // CRITICAL: secret plaintext NEVER appears in management receipt OR management_commands DB row,
    // and neither the receipt, read API, list_audit, nor DB parameter_hash can confirm a candidate secret value!
    assert.equal(receipt.parameter_hash, undefined);
    assert.ok(!JSON.stringify(receipt).includes(secretInput));
    const readBack = mgmt.read(adminActor, receipt.id);
    assert.equal(readBack.parameter_hash, undefined);
    const auditRes = await mgmt.query(adminActor, {
      operation: 'list_audit',
      target: { project_id: '101' },
      arguments: {},
    });
    const auditEntry = auditRes.audit.find(a => a.id === receipt.id);
    assert.ok(auditEntry);
    assert.equal(auditEntry.parameter_hash, undefined);

    const rawCandidateHash = parameterHash(submittedCmd);
    const sanitizedExpectedHash = parameterHash({
      ...submittedCmd,
      arguments: {
        ...submittedCmd.arguments,
        variables: [
          { name: 'DEPLOY_KEY', is_secret: true, value: '[redacted]' },
          { name: 'HUMAN_ONLY_KEY', is_secret: true },
          { name: 'REGION', is_secret: false, value: 'ap-east-1' },
        ],
      },
    });
    const cmdRow = copyGet(store, 'SELECT * FROM management_commands WHERE id=?', receipt.id);
    assert.ok(!String(cmdRow.arguments).includes(secretInput));
    assert.ok(!String(cmdRow.result).includes(secretInput));
    assert.notEqual(cmdRow.parameter_hash, rawCandidateHash);
    assert.equal(cmdRow.parameter_hash, sanitizedExpectedHash);
    assert.ok(!JSON.stringify(receipt).includes(rawCandidateHash));
    assert.ok(!JSON.stringify(readBack).includes(rawCandidateHash));
    assert.ok(!JSON.stringify(auditEntry).includes(rawCandidateHash));

    // Reusing the same idempotency_key with a different non-secret structure still triggers 409 idempotency_conflict.
    await assert.rejects(
      () => mgmt.submit(adminActor, {
        ...submittedCmd,
        arguments: { ...submittedCmd.arguments, environment: 'other-env' },
      }),
      err => err.status === 409 && err.code === 'idempotency_conflict',
    );

    // Verify list_project_secrets shows metadata (plain value visible, secret value null).
    const listed = await mgmt.query(adminActor, {
      operation: 'list_project_secrets',
      target: { project_id: '101' },
      arguments: {},
    });
    assert.equal(listed.environments.length, 1);
    assert.equal(listed.environments[0].variables.find(v => v.name === 'DEPLOY_KEY').value, null);
    assert.equal(listed.environments[0].variables.find(v => v.name === 'REGION').value, 'ap-east-1');

    // 2. Feishu group assistant binding is STRICTLY DENIED both list_project_secrets and project_secrets.add
    // even when the group binding has project_configuration='write'!
    await repositoryAssistant(f, { project_tasks: 'write', project_configuration: 'write' });
    const groupChat = await boundGroup(f, ['101'], 'oc_group_sec');
    const bindings = f.service.serviceBindings;
    const binding = (await bindings.active(groupChat.id));
    assert.ok(binding, 'group binding should be active');
    const groupActor = (await bindings.actor(binding, '101', ['tasks.read', 'config.write']));
    await assert.rejects(
      async () => bindings.checkOperation(binding, 'list_project_secrets', false),
      err => err.status === 403,
    );
    await assert.rejects(
      async () => bindings.checkOperation(binding, 'project_secrets.add', true),
      err => err.status === 403,
    );
    await assert.rejects(
      () => mgmt.query(groupActor, { operation: 'list_project_secrets', target: { project_id: '101' }, arguments: {} }),
      err => err.status === 403 && err.code === 'capability_forbidden',
    );
    await assert.rejects(
      () => mgmt.submit(groupActor, {
        operation: 'project_secrets.add',
        target: { project_id: '101' },
        arguments: { environment: 'evil', variables: [{ name: 'X', is_secret: false, value: '1' }] },
        expected_revision: listed.revision,
        idempotency_key: 'sec-group-denied',
        source_conversation: groupChat.id,
        source_message: 'feishu:m1',
      }),
      err => err.status === 403 && err.code === 'capability_forbidden',
    );

    // 3. AssistantSecretProvider with multi-project --project selection + live revocation on permission loss!
    loopback = await gateway.acquireLoopbackHandle();
    const repo101 = copyGet(store, "SELECT id, full_name FROM repositories WHERE id='101'");
    const repo202 = copyGet(store, "SELECT id, full_name FROM repositories WHERE id='202'");
    let authorizedProjects = [
      { id: String(repo101.id), full_name: String(repo101.full_name) },
      ...(repo202 ? [{ id: String(repo202.id), full_name: String(repo202.full_name) }] : []),
    ];
    assistantGrant = secretAccess.issueAssistant({
      store,
      subject: 'management:msg-1',
      actorId: adminPrincipal,
      resolveProjects: () => authorizedProjects,
      live: () => true,
    });
    assert.ok(assistantGrant);

    const asstEnv = {
      BOT_LOCAL_EXECUTION: 'true',
      BOT_SECRET_GATEWAY_URL: loopback.url,
      BOT_SECRET_GRANT: assistantGrant.payload.grant,
    };

    // With explicit --project, assistant computer reads the sealed secret stored by ManagementService!
    const asstGet = await runCli(['get', 'deploy', 'DEPLOY_KEY', '--project', String(repo101.full_name)], { env: asstEnv });
    assert.equal(asstGet.code, 0, asstGet.stderr);
    assert.equal(asstGet.stdout, secretInput);

    // Permission loss immediately revokes access on the next call!
    authorizedProjects = [];
    const afterPermLoss = await runCli(['get', 'deploy', 'DEPLOY_KEY', '--project', String(repo101.full_name)], { env: asstEnv });
    assert.notEqual(afterPermLoss.code, 0);
    assert.match(afterPermLoss.stderr, /secret_project_forbidden|secret_grant_invalid/);
  } finally {
    assistantGrant?.close();
    await loopback?.close();
  }
});
