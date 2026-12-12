// Contract tests of the Codex app-server dialect inside the container runner against test/fixtures/codex-app-server.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRole } from '../../../../dist/roles/run.js';
import { roleApi } from '../../../../dist/roles/api.js';
import { TaskError } from '../../../../dist/agent/common.js';
import { LineRpc, codexAppServer, enabledFeatures, deniedFeatures } from '../../../../dist/harness/app-server.js';
import { codexConfiguration } from '../../../../dist/harness/codex.js';
import { instanceUsage } from '../../../../dist/roles/role-run.js';
import { roleHarness } from '../../../../dist/roles/harness.js';
import { authorizeKnowledgeTask } from '../../../fixtures/knowledge-fixture.mjs';
import {
  tool,
  fixture,
  results,
  DEFAULT_CANCEL_GRACE_MS,
  TERMINAL_GRACE_MS,
  HANG_MS,
} from '../../../fixtures/codex-harness-fixture.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';

test('Codex app-server: handshake, stdio MCP task tools, thread/turn binding, queryable native items, no private reasoning', async t => {
  const f = await fixture(t, { FIXTURE_TOKEN: 'fixture-secret-171', FIXTURE_FRAGMENT: 'true' });
  const out = await runRole(f.spec, 'dev', undefined, 'codex');
  assert.equal(out.result.summary, 'actual fixture result');
  const state = f.state();
  assert.deepEqual([state.protocol, state.model, state.modelProvider, state.cliVersion, state.lastTurnStatus, state.recoveryMode], ['codex-app-server', 'gpt-fixture', 'bot_relay', '0.166.0', 'completed', 'new_session']);
  const launch = JSON.parse(readFileSync(join(f.home, 'launch.json'), 'utf8'));
  assert.ok(launch.args.some(a => String(a) === 'model_provider="bot_relay"'), 'platform Codex must pin process-level -c model_provider="bot_relay"');
  const methods = f.lines('requests.jsonl').map(r => r.method);
  assert.deepEqual(methods.slice(0, 4), ['initialize', 'initialized', 'skills/list', 'thread/start']);
  assert.ok(methods.indexOf('mcpServerStatus/list') < methods.indexOf('turn/start'), 'tools are verified before the first turn');
  assert.ok(methods.lastIndexOf('experimentalFeature/list') < methods.indexOf('turn/start'), 'built-in tools are verified before the first turn');
  const started = f.lines('requests.jsonl').find(r => r.method === 'thread/start');
  assert.ok(started.keys.includes('developerInstructions') && started.keys.includes('config'));
  assert.deepEqual(
    f.lines('mcp-params.jsonl')[0].mcp_env_vars,
    ['BOT_RUN_TOKEN', 'BOT_WORKSPACE_ID'],
    'thread/start MCP server config forwards BOT_RUN_TOKEN and BOT_WORKSPACE_ID across Codex env_clear()',
  );
  const generatedToml = readFileSync(join(f.home, 'config.toml'), 'utf8');
  assert.match(generatedToml, /env_vars = \["BOT_RUN_TOKEN", "BOT_WORKSPACE_ID"\]/);

  const events = f.events(), bound = events.find(e => e.type === 'session_bound');
  assert.deepEqual(
    [bound.threadId, bound.protocol, bound.tools, bound.approvalPolicy, bound.sandbox.type, bound.model, bound.enabledBuiltins, bound.disabledBuiltins],
    [state.sessionId, 'codex-app-server', ['add_project_secrets', 'finish', 'list_project_secrets', 'read_managed_task', 'read_task_record', 'read_tool_result', 'submit_feedback'], 'never', 'workspaceWrite', 'gpt-fixture', [...enabledFeatures], [...deniedFeatures]],
  );
  const turns = events.filter(e => e.type === 'turn');
  assert.deepEqual(turns.map(e => [e.phase, e.status ?? null, e.usage ?? null]), [['started', null, null], ['ended', 'completed', 'observed']]);
  assert.equal(state.lastTurnId, turns[0].turnId);
  const message = events.find(e => e.type === 'message');
  assert.match(message.text, /^公开输出 fixture public output/);
  assert.equal(message.turnId, turns[0].turnId);

  // Native tools must remain visible alongside MCP receipts for diagnosis and provenance.
  assert.ok(events.filter(e=>e.type==='tool'&&['commandExecution','fileChange','subAgentActivity'].includes(e.itemType)).length>0);
  assert.ok(events.some(e => e.type === 'tool' && e.itemType === 'mcpToolCall' && e.title === 'bot.read_task_record'));
  assert.equal(events.filter(e => e.type === 'tool' && e.itemType === 'plan').length, 1);

  const anomalies = events.filter(e => e.stage === 'protocol_anomaly').map(e => e.anomaly).sort();
  assert.deepEqual(anomalies, ['duplicate_item', 'unexpected_response', 'unknown_notification']);
  const all = JSON.stringify(copyAll(f.s, 'SELECT data FROM task_history'));
  assert.ok(!all.includes('PRIVATE_FIXTURE_REASONING'), 'private reasoning never enters the trace');
  assert.ok(!all.includes('fixture-secret-171'), 'configured secrets are redacted');

  const types = (await f.runEvents()).map(e => e.type);
  for (const type of ['run_started', 'session_bound', 'turn', 'usage', 'tool_call', 'tool_result']) assert.ok(types.includes(type), type);
  const usage = await instanceUsage(f.s, out.instance_id);
  assert.deepEqual([usage.model_requests, usage.input_tokens, usage.output_tokens, usage.unknown_requests, usage.semantics], [1, 100, 10, 0, 'exact']);
  assert.equal(f.reads, 1);
  assert.equal(copyGet(f.s, "SELECT count(*) n FROM model_requests WHERE accounting_source='native'").n, 0);
  assert.equal(copyGet(f.s, "SELECT count(*) n FROM model_requests WHERE accounting_source='codex_events'").n, 1);
  assert.equal(copyGet(f.s, 'SELECT recovery_mode FROM task_runs ORDER BY rowid DESC LIMIT 1').recovery_mode, 'new_session');
  assert.equal(copyGet(f.s, 'SELECT cli_version FROM task_runs ORDER BY rowid DESC LIMIT 1').cli_version, '0.166.0');
});

test('Codex permission requests allow own-thread container workspace commands/edits and refuse escalations or foreign threads', async t => {
  const f = await fixture(t, { FIXTURE_PERMISSIONS: 'true' });
  await runRole(f.spec, 'dev', undefined, 'codex');
  const answers = method => f.lines('responses.jsonl').filter(r => r.method === method).map(r => r.response);
  assert.deepEqual(answers('item/commandExecution/requestApproval'), [{ decision: 'accept' }, { decision: 'decline' }]);
  assert.deepEqual(answers('item/fileChange/requestApproval'), [{ decision: 'accept' }]);
  assert.deepEqual(answers('item/permissions/requestApproval'), [{ permissions: {} }]);
  assert.deepEqual(answers('mcpServer/elicitation/request'), [{ action: 'accept', content: {} }, { action: 'accept', content: {} }, { action: 'decline' }]);
  assert.deepEqual(answers('item/tool/requestUserInput'), [{ answers: {} }]);
  assert.equal(answers('item/tool/call')[0].success, false);
  assert.equal(answers('account/chatgptAuthTokens/refresh')[0].error.code, -32601);
  assert.equal(answers('attestation/generate')[0].error.code, -32601);
  assert.deepEqual([...answers('applyPatchApproval'), ...answers('execCommandApproval')], [{ decision: 'abort' }, { decision: 'abort' }]);

  const permissions = f.events().filter(e => e.type === 'permission');
  assert.deepEqual([permissions.length, new Set(permissions.map(p => p.method)).size], [13, codexAppServer.serverRequests.length]);
  assert.equal(permissions.filter(p => p.allowed).length, 4);
  assert.equal(permissions.find(p => p.threadId === 'foreign-thread').reason, 'foreign_thread');
  const denied = copyAll(f.s, "SELECT data FROM task_history WHERE type='capability_denied'").map(r => JSON.parse(r.data));
  assert.ok(denied.some(d => d.tool === 'codex:item/commandExecution/requestApproval' && d.reason === 'foreign_thread'));
  assert.ok(denied.some(d => d.tool === 'codex:item/permissions/requestApproval' && d.reason === 'sandbox_escalation_outside_role_authority'));
  const categories = (await f.runEvents()).filter(e => e.type === 'permission').map(e => e.category);
  assert.deepEqual([categories.filter(c => c === 'progress').length, categories.filter(c => c === 'denied').length], [4, 9]);
});

test('Codex container run routes OpenAI Responses API through loopback model relay and reconciles codex_events usage without double counting', async t => {
  const upstream = createServer(async (req, res) => {
    for await (const _ of req) {}
    assert.equal(req.headers.authorization, 'Bearer codex-upstream-secret-705');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'resp_codex_705',
      object: 'response',
      model: 'gpt-5-codex',
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
      usage: { input_tokens: 45, output_tokens: 15, total_tokens: 60 },
    }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => { upstream.closeAllConnections?.(); upstream.close(resolve); }));

  const f = await fixture(t, { FIXTURE_NATIVE_WORKSPACE: 'true' }, { model: 'gpt-5-codex' });
  const credFile = join(f.root, 'codex-upstream.key');
  writeFileSync(credFile, 'codex-upstream-secret-705', { mode: 0o600 });
  f.configure({ FIXTURE_NATIVE_WORKSPACE: 'true', FIXTURE_PROJECT_TOOL:'project-tool-834' }, {
    model: 'gpt-5-codex',
    provider: {
      baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`,
      credentialFile: credFile,
      interfaceType: 'openai-responses',
      authHeader: 'bearer',
    },
  });

  const projectBin=join(f.root,'sessions','home','.local','bin');mkdirSync(projectBin,{recursive:true});writeFileSync(join(projectBin,'project-tool-834'),'#!/bin/sh\nprintf project-tool-visible\n',{mode:0o755});
  const out = await runRole(f.spec, 'dev', undefined, 'codex');
  assert.equal(out.result.summary, 'codex native container verified');
  assert.equal(out.result.projectToolOut,'project-tool-visible');
  assert.equal(out.result.shellOut, 'written natively by codex');
  assert.equal(out.result.relayStatus, 200);
  assert.equal(out.result.relayId, 'resp_codex_705');
  assert.equal(existsSync(join(out.result.cwd, 'native-codex.txt')), true);

  // Gateway model_requests recorded exact 45 in / 15 out without double-counting codex_events.
  const usage = await instanceUsage(f.s, out.instance_id);
  assert.deepEqual([usage.model_requests, usage.input_tokens, usage.output_tokens], [1, 45, 15]);
  assert.equal(copyGet(f.s, "SELECT count(*) n FROM model_requests WHERE accounting_source='codex_events'").n, 0);
  assert.equal(copyGet(f.s, 'SELECT count(*) n FROM model_requests').n, 1);
});

test('Codex resume continues the own thread, counts usage once and rebuilds explicitly when local state is lost', async t => {
  const f = await fixture(t);
  await runRole(f.spec, 'dev', undefined, 'codex');
  const thread = f.state().sessionId;
  const spec = await f.reopen();
  const second = await runRole(spec, 'dev');
  assert.deepEqual([f.state().sessionId, f.state().recoveryMode], [thread, 'native_resume']);
  assert.ok(f.lines('requests.jsonl').some(r => r.method === 'thread/resume'));
  assert.equal(copyGet(f.s, 'SELECT recovery_mode FROM task_runs ORDER BY rowid DESC LIMIT 1').recovery_mode, 'native_resume');
  const usage = await instanceUsage(f.s, second.instance_id);
  assert.deepEqual([usage.model_requests, usage.total_tokens], [2, 220]);
  assert.equal(f.reads, 2);
  rmSync(join(f.home, 'threads'), { recursive: true });
  await runRole(spec, 'dev');
  const rebuilt = f.state();
  assert.notEqual(rebuilt.sessionId, thread);
  assert.deepEqual([rebuilt.recoveryMode, rebuilt.previousSessionId], ['rebuilt_from_task_records', thread]);
  assert.ok(f.events().some(e => e.recovery === 'native_resume_failed' && e.previousSessionId === thread));
});

test('Codex keeps its native thread across runs without legacy SQLite memory view invalidation', async t => {
  const f = await fixture(t);
  await authorizeKnowledgeTask(f.s);
  await runRole(f.spec, 'dev', undefined, 'codex');
  const thread = f.state().sessionId;
  await runRole(f.spec, 'dev');
  assert.equal(f.state().sessionId, thread);
  assert.equal(f.state().recoveryMode, 'native_resume');
  assert.ok(f.lines('requests.jsonl').some(r => r.method === 'thread/resume'));
  const input = f.lines('prompts.jsonl').at(-1).prompt;
  assert.ok(!input.includes('new_readable_memories'));
  assert.equal(copyGet(f.s, "SELECT count(*) n FROM task_history WHERE type='role_memory_view_changed'").n, 0);
});

test('Codex stream that ends before turn/completed fails; the next run reconciles the unconfirmed turn first', async t => {
  const f = await fixture(t, { FIXTURE_DISCONNECT: 'true' });
  await assert.rejects(runRole(f.spec, 'dev', undefined, 'codex'), { code: 'codex_connection_lost' });
  assert.equal(copyGet(f.s, 'SELECT status FROM task_runs ORDER BY rowid DESC LIMIT 1').status, 'fault');
  assert.equal(results(f.s), 0);
  assert.equal(f.state().lastTurnStatus, 'inProgress');
  const unconfirmed = f.state().lastTurnId;
  f.configure({});
  await runRole(f.spec, 'dev');
  const bound = f.events().filter(e => e.type === 'session_bound').at(-1);
  assert.deepEqual(bound.reconciled, { turnId: unconfirmed, recorded: 'inProgress', observed: 'interrupted' });
  assert.match(f.lines('prompts.jsonl').at(-1).prompt, new RegExp(`previous turn ${unconfirmed} did not end with a confirmed completion \\(observed: interrupted\\)`));
});

test('LineRpc reassembles split lines and characters, correlates answers and fails pending requests on a broken stream', async () => {
  const written = [], seen = [], anomalies = [];
  let failed = null;
  const rpc = new LineRpc(line => written.push(JSON.parse(line)), { notification: (method, params) => seen.push([method, params]), request: () => {}, anomaly: kind => anomalies.push(kind), failed: error => { failed = error; } });
  const pending = rpc.request('thread/start', {});
  const id = written[0].id;
  const bytes = Buffer.from([{ method: 'note', params: { text: '公开' } }, { id, result: { ok: true } }, { id, result: { ok: false } }].map(m => JSON.stringify(m) + '\n').join(''));
  for (let i = 0; i < bytes.length; i += 5) rpc.feed(bytes.subarray(i, i + 5));
  assert.deepEqual(await pending, { ok: true });
  assert.equal(seen[0][1].text, '公开');
  assert.deepEqual(anomalies, ['unexpected_response']);
  const second = rpc.request('turn/start', {});
  rpc.feed('not json\n');
  await assert.rejects(second, { code: 'codex_protocol_invalid' });
  assert.equal(failed.code, 'codex_protocol_invalid');
  await assert.rejects(rpc.request('turn/start', {}), { code: 'codex_protocol_invalid' });
  assert.equal(codexAppServer.cli, '0.166.0');
});

test('Codex launch configuration refuses shared homes, daemons, unsupported sandboxes and protocol mismatches', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bot-codex-config-'));
  const path = join(root, 'codex.json');
  const old = process.env.BOT_CODEX_CONFIG;
  process.env.BOT_CODEX_CONFIG = path;
  t.after(() => {
    if (old === undefined) delete process.env.BOT_CODEX_CONFIG;
    else process.env.BOT_CODEX_CONFIG = old;
    rmSync(root, { recursive: true, force: true });
  });
  const base = { command: process.execPath, args: ['app-server'], env: { CODEX_HOME: join(root, 'home') }, stateDirectory: join(root, 'sessions'), version: '0.166.0' };
  const load = value => { writeFileSync(path, JSON.stringify(value)); return codexConfiguration(); };
  assert.equal(load(base).protocol, 'codex-app-server');
  assert.equal(load({ ...base, sandbox: 'danger-full-access' }).sandbox, 'danger-full-access');
  assert.equal(load({ ...base, sandbox: 'workspace-write' }).sandbox, 'workspace-write');
  assert.equal(load({ ...base, sandbox: 'read-only' }).sandbox, 'read-only');
  for (const bad of [
    { env: {} },
    { env: { CODEX_HOME: 'relative' } },
    { env: { CODEX_HOME: join(process.env.HOME ?? '/root', '.codex') } },
    { args: ['app-server', 'proxy'] },
    { args: ['app-server', '--listen', 'ws://127.0.0.1:1'] },
    { args: ['exec'] },
    { sandbox: 'network-only' },
    { mode: 'auto' },
    { protocol: 'acp' },
    { version: undefined },
  ]) {
    assert.throws(() => load({ ...base, ...bad }), { code: 'codex_configuration_invalid' }, JSON.stringify(bad));
  }
});

 test('Codex retains project MCP servers and records their native activity without a Bot tool-name restriction',async t=>{
  const f=await fixture(t,{FIXTURE_EXTRA_SERVER:'true',FIXTURE_FOREIGN_MCP:'true'});
  const out=await runRole(f.spec,'dev',undefined,'codex');assert.equal(out.result.summary,'actual fixture result');
  assert.ok(f.events().some(event=>event.type==='tool'&&event.title==='github.push_files'));
 });

test('platform Codex uses the unified passthrough gateway with bot_relay provider and keeps provider keys out of container', async t => {
  const requests = [];
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    requests.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse(raw) });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: 'resp_gateway_unified', object: 'response', model: 'gpt-5-codex', output: [], usage: { input_tokens: 5, output_tokens: 2 } }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => { upstream.closeAllConnections?.(); upstream.close(resolve); }));
  const f = await fixture(t, { FIXTURE_NATIVE_WORKSPACE: 'true' }, { model: 'gpt-5-codex' });
  const keyFile = join(f.root, 'provider.key');
  writeFileSync(keyFile, 'gateway-only-secret-key', { mode: 0o600 });
  f.configure({ FIXTURE_NATIVE_WORKSPACE: 'true' }, { model: 'gpt-5-codex', provider: { baseUrl: `http://127.0.0.1:${upstream.address().port}/v1/responses`, credentialFile: keyFile, interfaceType: 'openai-responses' } });
  const out = await runRole(f.spec, 'dev', undefined, 'codex');
  assert.equal(out.result.relayId, 'resp_gateway_unified');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/v1/responses');
  assert.equal(requests[0].authorization, 'Bearer gateway-only-secret-key');
  const launch = JSON.parse(readFileSync(join(f.home, 'launch.json'), 'utf8'));
  assert.equal(launch.env_names.includes('BOT_NATIVE_MODEL_KEY'), false, 'provider key must never enter container');
  assert.ok(launch.args.some(a => String(a) === 'model_provider="bot_relay"'));
  assert.equal(copyGet(f.s, "SELECT count(*) n FROM model_requests WHERE accounting_source NOT IN ('codex_events','provider_requests') AND state='received'").n, 1);
  assert.doesNotMatch(JSON.stringify(f.events()), /gateway-only-secret-key/);
});

test('platform Codex rejects an incompatible non-Responses provider protocol upfront', async t => {
  const f = await fixture(t);
  const keyFile = join(f.root, 'provider.key');
  writeFileSync(keyFile, 'provider-key', { mode: 0o600 });
  f.configure({}, { model: 'gpt-fixture', provider: { baseUrl: 'http://127.0.0.1:1/v1', credentialFile: keyFile, interfaceType: 'openai-chat-completions' } });
  await assert.rejects(runRole(f.spec, 'dev', undefined, 'codex'), e => e.code === 'harness_model_api_unsupported' && e.state === 'waiting_configuration');
  assert.equal(copyGet(f.s, 'SELECT count(*) n FROM model_requests').n, 0);
});

test('Codex classifies deterministic modelProviderMismatch RPC errors as waiting_configuration instead of retry_wait', async t => {
  for (const [label, env] of [
    ['thread/start', { FIXTURE_PROVIDER_MISMATCH: 'true' }],
    ['turn/start', { FIXTURE_TURN_PROVIDER_MISMATCH: 'true' }],
  ]) {
    const f = await fixture(t, env);
    await assert.rejects(
      runRole(f.spec, 'dev', undefined, 'codex'),
      err => err instanceof TaskError && err.state === 'waiting_configuration' && /modelProviderMismatch|provider mismatch/i.test(String(err.detail)),
      `${label} modelProviderMismatch must map to waiting_configuration`,
    );
  }
});

