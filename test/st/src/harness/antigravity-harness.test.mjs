import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Redactor } from '../../../../dist/agent/common.js';
import { roleHarness } from '../../../../dist/roles/harness.js';
import { antigravityAccess, registerStoreSubscriptionService } from '../../../../dist/subscriptions/gateway.js';
import { CliSubscriptionService } from '../../../../dist/subscriptions/service.js';
import { openStore, seed } from '../../../fixtures/store.mjs';

const REAL_OAUTH_ACCESS = 'ya29.real-control-plane-only-access-token';
const REAL_OAUTH_REFRESH = '1//real-control-plane-only-refresh-token';

function writeFakeAgyAcpBinary(dir, captureFile) {
  const scriptPath = join(dir, 'fake-agy-acp.mjs');
  const binPath = join(dir, 'agy');
  writeFileSync(scriptPath, `
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const home = process.env.HOME;
const captureFile = ${JSON.stringify(captureFile)};
const tokenPath = join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
const settingsPath = join(home, '.gemini', 'antigravity-cli', 'settings.json');
const skillsPath = join(home, '.gemini', 'config', 'skills.json');

if (args.includes('login')) {
  process.stdout.write('https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=1\\n');
  const rl = createInterface({ input: process.stdin });
  rl.once('line', () => {
    rl.close();
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
    writeFileSync(tokenPath, JSON.stringify({
      token: {
        access_token: ${JSON.stringify(REAL_OAUTH_ACCESS)},
        token_type: 'Bearer',
        refresh_token: ${JSON.stringify(REAL_OAUTH_REFRESH)},
        expiry: new Date(Date.now() + 3600_000).toISOString(),
      },
      auth_method: 'consumer',
      id_token_email: 'runner-test@example.com',
      user_tier: 'Google AI Ultra',
    }, null, 2), { mode: 0o600 });
    chmodSync(tokenPath, 0o600);
    process.exit(0);
  });
} else if (args.includes('usage')) {
  process.stdout.write(JSON.stringify({
    status: 'SUCCESS',
    response: 'Quota summary',
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    command: { name: 'usage', data: { plan: 'Google AI Ultra', groups: [] } },
  }) + '\\n');
  process.exit(0);
} else if (args.includes('models')) {
  process.stdout.write('gemini-3.1-pro\\tGemini 3.1 Pro\\ngemini-3.1-pro-high\\tGemini 3.1 Pro (High)\\n');
  process.exit(0);
} else if (args[0] === 'acp') {
  const endpointIdx = args.indexOf('--cloud_code_endpoint');
  const cloudCodeEndpoint = endpointIdx >= 0 ? args[endpointIdx + 1] : '';
  const captured = {
    argv: args,
    home,
    dbus: process.env.DBUS_SESSION_BUS_ADDRESS,
    tokenFile: existsSync(tokenPath) ? JSON.parse(readFileSync(tokenPath, 'utf8')) : null,
    settingsFile: existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, 'utf8')) : null,
    skillsFile: existsSync(skillsPath) ? JSON.parse(readFileSync(skillsPath, 'utf8')) : null,
    configOptions: [],
    loadedSessionId: null,
    mcpUrl: null,
  };
  const flushCapture = () => {
    if (cloudCodeEndpoint) writeFileSync(captureFile, JSON.stringify(captured, null, 2));
  };
  flushCapture();

  let mcpServer = null;
  let activeModel = 'gemini-3.1-pro';
  const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
  const rl = createInterface({ input: process.stdin });

  const configOptionsFor = modelId => {
    const opts = [{
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: modelId,
      options: [
        { value: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
        { value: 'gemini-3.1-pro-high', name: 'Gemini 3.1 Pro (High)' },
      ],
    }];
    if (modelId === 'gemini-3.1-pro') {
      opts.push({
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra High' },
        ],
      });
    }
    return opts;
  };

  async function callMcpTool(name, toolArgs) {
    const headers = { 'content-type': 'application/json', accept: 'application/json' };
    for (const h of mcpServer?.headers || []) headers[h.name] = h.value;
    const init = await fetch(mcpServer.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fake-agy', version: '1.6.7' } } }),
    });
    const sessionHeader = init.headers.get('mcp-session-id');
    if (sessionHeader) headers['mcp-session-id'] = sessionHeader;
    await init.text();
    const call = await fetch(mcpServer.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: toolArgs } }),
    });
    return await call.json();
  }

  rl.on('line', async line => {
    if (!line.trim()) return;
    const frame = JSON.parse(line);
    const { id, method, params } = frame;
    if (method === 'initialize') {
      send({
        id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'Antigravity ACP Server', version: '1.6.7' },
          agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, sessionCapabilities: { close: {} } },
        },
      });
    } else if (method === 'session/new') {
      mcpServer = params?.mcpServers?.[0] || null;
      captured.mcpUrl = mcpServer?.url || null;
      flushCapture();
      send({ id, result: { sessionId: 'agy-sess-001', configOptions: configOptionsFor(activeModel) } });
    } else if (method === 'session/load') {
      mcpServer = params?.mcpServers?.[0] || null;
      captured.loadedSessionId = params?.sessionId || null;
      flushCapture();
      send({ id, result: {} });
    } else if (method === 'session/set_config_option') {
      if (params?.configId === 'model') {
        if (!['gemini-3.1-pro', 'gemini-3.1-pro-high'].includes(params.value)) {
          send({ id, error: { code: -32602, message: 'Unknown model ID: ' + params.value } });
          return;
        }
        activeModel = params.value;
      } else if (params?.configId === 'thought_level') {
        if (activeModel !== 'gemini-3.1-pro' || !['low', 'high', 'xhigh'].includes(params.value)) {
          send({ id, error: { code: -32602, message: 'Thinking level "' + params.value + '" is not offered for model "' + activeModel + '"' } });
          return;
        }
      }
      captured.configOptions.push({ configId: params?.configId, value: params?.value });
      flushCapture();
      send({ id, result: { configOptions: configOptionsFor(activeModel) } });
    } else if (method === 'session/prompt') {
      const placeholderAccess = captured.tokenFile?.token?.access_token || '';
      const relayResp = await fetch(cloudCodeEndpoint + '/v1internal:streamGenerateContent?alt=sse', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + placeholderAccess,
        },
        body: JSON.stringify({ model: activeModel, contents: [] }),
      });
      const sse = await relayResp.text();
      if (!relayResp.ok) {
        send({ id, error: { code: -32000, message: 'relay_http_' + relayResp.status } });
        return;
      }
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'verified-from-relay' } } } });
      if (mcpServer) {
        await callMcpTool('finish', { summary: sse.includes('upstream-ok') ? 'relay-verified' : 'relay-unexpected' });
      }
      send({ id, result: { stopReason: 'end_turn', _meta: { antigravity: { turnUsage: { inputTokens: 88, outputTokens: 22 } } } } });
    } else if (method === 'session/close') {
      send({ id, result: {} });
      process.exit(0);
    } else if (id !== undefined) {
      send({ id, error: { code: -32601, message: 'not found' } });
    }
  });
}
`, { mode: 0o700 });
  writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

test('antigravityCliHarness runs end-to-end with zero real OAuth credentials in container, Restricted Mode on untrusted checkouts, skills.json, model/effort config, native resume, and waiting_configuration on invalid model/effort', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-harness-st-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const captureFile = join(root, 'capture.json');
  const agyBin = writeFakeAgyAcpBinary(root, captureFile);

  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','org','github_app','1','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('101','org/repo','org','a')");
  await seed(store, "INSERT INTO policies(repository_id,enabled) VALUES('101',1)");
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation) VALUES('t-agy','101','task.request','running','fixture','{}',1,1)");

  const subscriptionService = new CliSubscriptionService({
    store,
    resolveBinary: cli => (cli === 'antigravity_cli' ? agyBin : null),
    onAccountDisabledOrDeleted: accountId => { void antigravityAccess.revokeAccount(accountId); },
  });
  registerStoreSubscriptionService(store, subscriptionService);
  t.after(() => subscriptionService.close());

  const startedLogin = await subscriptionService.startLogin('admin-1', { cli: 'antigravity_cli', label: '测试订阅' });
  const acct = await subscriptionService.completeLogin('admin-1', startedLogin.session_id, { code: 'ok-code' });

  const upstreamRequests = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    upstreamRequests.push({
      url: req.url,
      authorization: req.headers.authorization,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: 'upstream-ok' }] } }], usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 50 } } })}\n\n`);
    res.end();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  const workspaceRoot = join(root, 'local-ws');
  const runToken = 'rrt_' + randomBytes(24).toString('hex');
  const harnessStateBox = { value: {} };
  const driver = roleHarness('antigravity_cli');

  const makeSpec = ({ trustedCheckout, egress, fileTools, commands, model = 'gemini-3.1-pro', effort = 'xhigh' }) => {
    const events = [];
    const spec = {
      store,
      task: { id: 't-agy', repository_id: '101', active_role: 'dev' },
      redactor: new Redactor(),
      guard: async () => {},
      system: 'Complete the task.',
      prompt: 'Inspect and finish.',
      tools: [{ type: 'function', function: { name: 'finish', description: 'Submit result', parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] } } }],
      finish: { name: 'finish', validate: args => ({ summary: String(args.summary) }) },
      runAccess: {
        token: runToken,
        check: presented => { if (presented !== runToken) throw new Error('run_token_invalid'); },
        verify: async presented => { if (presented !== runToken) throw new Error('run_token_invalid'); },
      },
      roleRun: { instance_id: 'inst-agy-1', role: 'dev', version: '1', harness: 'antigravity_cli', recovery_mode: 'new_session' },
      harnessState: { value: harnessStateBox.value, save: v => { harnessStateBox.value = v; } },
      harnessAccess: { workspace: commands ? 'write' : fileTools, fileTools, commands, network: egress, github: { repository: 'org/repo', scopes: [] }, trustedCheckout },
      harnessSkillSet: {
        setHash: 'a'.repeat(64),
        scope: 'project-101',
        storeRoot: join(root, 'skill-store'),
        hostRoot: join(root, 'skill-store', 'project-101', 'sets', 'a'.repeat(64)),
        hostPluginDir: join(root, 'skill-store', 'project-101', 'sets', 'a'.repeat(64), 'bot'),
        hostSkillsDir: join(root, 'skill-store', 'project-101', 'sets', 'a'.repeat(64), 'bot', 'skills'),
        containerRoot: '/opt/bot-skills/sets/' + 'a'.repeat(64),
        containerPluginDir: '/opt/bot-skills/sets/' + 'a'.repeat(64) + '/bot',
        containerSkillsDir: '/opt/bot-skills/sets/' + 'a'.repeat(64) + '/bot/skills',
        skills: [],
      },
      containerOptions: {
        egress,
        localWorkspaceRoot: workspaceRoot,
        executableOverride: { executable: agyBin, version: '1.6.7' },
        subscriptionAccountId: acct.id,
        ...(model ? { antigravityModel: model } : {}),
        ...(effort ? { antigravityEffort: effort } : {}),
        cliSubscriptionService: subscriptionService,
        antigravityUpstreamOrigin: `http://127.0.0.1:${upstream.address().port}`,
        acpLocalLeaseMs: 15_000,
      },
      onHarnessEvent: ev => events.push(ev),
    };
    return { spec, events };
  };

  const prevSkillDir = process.env.BOT_SKILL_STORE_DIR;
  const mappedSkillDir = join(root, 'skill-store', 'project-101', 'sets', 'a'.repeat(64), 'bot', 'skills', 'demo-skill');
  mkdirSync(mappedSkillDir, { recursive: true });
  writeFileSync(join(mappedSkillDir, 'SKILL.md'), '---\nname: demo-skill\n---\nDemo instructions.\n');
  process.env.BOT_SKILL_STORE_DIR = join(root, 'skill-store');
  t.after(() => {
    if (prevSkillDir === undefined) delete process.env.BOT_SKILL_STORE_DIR;
    else process.env.BOT_SKILL_STORE_DIR = prevSkillDir;
  });

  // Run 1: Untrusted checkout (external PR) + read-only + egress=false
  const run1 = makeSpec({ trustedCheckout: false, egress: false, fileTools: 'read', commands: false });
  await driver.prepare(run1.spec);
  const out1 = await driver.adapter(run1.spec)({});
  assert.deepEqual(out1, { summary: 'relay-verified' });

  const cap1 = JSON.parse(readFileSync(captureFile, 'utf8'));
  assert.equal(cap1.dbus, '');
  assert.equal(cap1.tokenFile.token.access_token, runToken, 'container receives placeholder run token only');
  assert.equal(cap1.tokenFile.token.refresh_token, '', 'container never receives refresh_token');
  assert.equal('unified' in cap1.tokenFile, false, 'placeholder omits unified: true');
  assert.equal(JSON.stringify(cap1.tokenFile).includes(REAL_OAUTH_ACCESS), false, 'real access_token never enters container');
  assert.equal(JSON.stringify(cap1.tokenFile).includes(REAL_OAUTH_REFRESH), false, 'real refresh_token never enters container');

  assert.deepEqual(cap1.settingsFile.trustedWorkspaces, []);
  assert.ok(cap1.settingsFile.permissions.deny.includes('write_file(*)'));
  assert.ok(cap1.settingsFile.permissions.deny.includes('command(*)'));
  assert.ok(cap1.settingsFile.permissions.deny.includes('read_url(*)'));
  assert.ok(cap1.settingsFile.permissions.deny.includes('execute_url(*)'));
  assert.ok(cap1.settingsFile.permissions.allow.includes('mcp(bot/*)'));
  assert.equal(cap1.skillsFile.entries.length, 1);

  assert.deepEqual(cap1.configOptions, [
    { configId: 'model', value: 'gemini-3.1-pro' },
    { configId: 'thought_level', value: 'xhigh' },
  ]);

  assert.equal(upstreamRequests.length, 1);
  assert.equal(upstreamRequests[0].authorization, `Bearer ${REAL_OAUTH_ACCESS}`);
  assert.equal(existsSync(join(cap1.home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')), false);
  assert.equal(harnessStateBox.value.sessionId, 'agy-sess-001');

  // Run 2: Trusted checkout + resumes native session via session/load!
  const run2 = makeSpec({ trustedCheckout: true, egress: true, fileTools: 'write', commands: true });
  await driver.prepare(run2.spec);
  const out2 = await driver.adapter(run2.spec)({});
  assert.deepEqual(out2, { summary: 'relay-verified' });

  const cap2 = JSON.parse(readFileSync(captureFile, 'utf8'));
  assert.equal(cap2.loadedSessionId, 'agy-sess-001', 'resumed via ACP session/load');
  assert.equal(cap2.settingsFile.trustedWorkspaces.length, 1, 'trusted checkout adds repo root to trustedWorkspaces');
  assert.deepEqual(cap2.settingsFile.permissions.deny, []);
  assert.equal(existsSync(join(cap2.home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')), false);

  // Run 3: Rejected unknown model ID MUST stop with waiting_configuration (not retry_wait).
  const badModelRun = makeSpec({ trustedCheckout: true, egress: true, fileTools: 'write', commands: true, model: 'High', effort: '' });
  await driver.prepare(badModelRun.spec);
  await assert.rejects(
    () => driver.adapter(badModelRun.spec)({}),
    err => err.code === 'antigravity_model_unavailable' && err.state === 'waiting_configuration',
  );

  // Run 4: Rejected thought_level on a model that does not offer it MUST stop with waiting_configuration (not retry_wait).
  const badEffortRun = makeSpec({ trustedCheckout: true, egress: true, fileTools: 'write', commands: true, model: 'gemini-3.1-pro-high', effort: 'high' });
  await driver.prepare(badEffortRun.spec);
  await assert.rejects(
    () => driver.adapter(badEffortRun.spec)({}),
    err => err.code === 'antigravity_effort_unsupported' && err.state === 'waiting_configuration',
  );
});
