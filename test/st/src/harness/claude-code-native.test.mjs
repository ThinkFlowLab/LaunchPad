import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, chmodSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { TaskError } from '../../../../dist/agent/common.js';
import { runRole, roleRuns } from '../../../../dist/roles/run.js';
import { roleApi } from '../../../../dist/roles/api.js';
import { resolveRole, roleConfiguration, saveConfiguration } from '../../../../dist/roles/definition.js';
import { instanceUsage, revokeRunTokens } from '../../../../dist/roles/role-run.js';
import { claudeCodeRuntime, ClaudeJsonStream } from '../../../../dist/harness/claude-code-protocol.js';
import { claudeBinary } from '../../../../dist/harness/claude-code.js';
import { contentHash } from '../../../../dist/roles/protocol.js';
import { claudeFixture, tool, model } from '../../../fixtures/claude-code-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';

test('Claude Code rejects model/config drift during recovery and accounts metered limits across runs', async t => {
  await t.test('model drift', async t => {
    const f = await claudeFixture(t);
    await runRole(f.spec, 'dev', undefined, 'claude_code');
    writeFileSync(f.file, JSON.stringify({ ...f.config, model: 'claude-opus-4-1-20250805' }));
    await assert.rejects(runRole(f.spec, 'dev'), { code: 'model_revision_changed' });
  });
  await t.test('cumulative requests', async t => {
    const f = await claudeFixture(t);
    const admin = { id: 'admin', role: 'project_admin', repositories: ['r'] };
    const url = new URL('http://local/api/repositories/r/roles');
    await roleApi(f.s, admin, 'PUT', url, {
      expected_revision: (await roleApi(f.s, admin, 'GET', url, {})).revision,
      enabled: true,
      roles: [{ role_id: 'dev', harness_ref: { id: 'claude_code' }, budget_policy_ref: { id: 'metered', max_model_requests: 3 } }],
    });
    const first = await runRole(f.spec, 'dev');
    const usage = () => instanceUsage(f.s, first.instance_id);
    assert.equal((await usage()).model_requests, 2);
    await assert.rejects(runRole(f.spec, 'dev'), { code: 'role_budget_exhausted' });
    assert.equal((await usage()).model_requests, 3);
    const runs = async () => (await f.s.pg.sql`SELECT count(*) AS n FROM task_runs`)[0].n;
    const count = await runs();
    await assert.rejects(runRole(f.spec, 'dev'), { code: 'role_budget_exhausted' });
    assert.equal(await runs(), count);
    assert.equal((await usage()).model_requests, 3);
  });
  await t.test('unknown monetary ledger', async t => {
    const f = await claudeFixture(t);
    const admin = { id: 'admin', role: 'project_admin', repositories: ['r'] };
    const url = new URL('http://local/api/repositories/r/roles');
    await roleApi(f.s, admin, 'PUT', url, {
      expected_revision: (await roleApi(f.s, admin, 'GET', url, {})).revision,
      enabled: true,
      roles: [{ role_id: 'dev', harness_ref: { id: 'claude_code' }, budget_policy_ref: { id: 'metered', max_cost: { amount: 1, currency: 'USD' } } }],
    });
    await runRole(f.spec, 'dev');
    assert.equal(copyGet(f.s, "SELECT status FROM task_runs WHERE role='dev' ORDER BY rowid DESC LIMIT 1").status, 'succeeded');
    const saved = await roleApi(f.s, admin, 'GET', url, {});
    assert.equal(Object.hasOwn(saved.configuration.roles.find(r => r.role_id === 'dev').budget_policy_ref, 'max_cost'), false);
  });
  await t.test('missing CLI result usage remains unknown but does not permanently block retry', async t => {
    const f = await claudeFixture(t, { mode: 'unknown_usage' });
    const first = await runRole(f.spec, 'dev', undefined, 'claude_code');
    assert.equal((await instanceUsage(f.s, first.instance_id)).unknown_requests, 2);
    assert.equal((await instanceUsage(f.s, first.instance_id)).semantics, 'lower_bound');
    const admin = { id: 'admin', role: 'project_admin', repositories: ['r'] };
    const url = new URL('http://local/api/repositories/r/roles');
    await roleApi(f.s, admin, 'PUT', url, {
      expected_revision: (await roleApi(f.s, admin, 'GET', url, {})).revision,
      enabled: true,
      roles: [{ role_id: 'dev', harness_ref: { id: 'claude_code' }, budget_policy_ref: { id: 'metered', max_total_tokens: 1000 } }],
    });
    f.spec.prompt = JSON.stringify({ task_ref: 'task:t', fixture_mode: 'normal' });
    await runRole(f.spec, 'dev');
    assert.equal((await instanceUsage(f.s, first.instance_id)).unknown_requests, 2);
  });
});

// Synthetic Anthropic SSE; the native CLI, not this helper, produces the harness NDJSON events.
function providerReply(res, { id, content, args = {}, input = 5, output = 777, textBlock = false }) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': id });
  const event = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  event('message_start', { message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: input, output_tokens: 0 } } });
  let index = 0;
  if (textBlock) {
    event('content_block_start', { index, content_block: { type: 'text', text: '' } });
    event('content_block_delta', { index, delta: { type: 'text_delta', text: 'Public preparation.' } });
    event('content_block_stop', { index });
    index++;
  }
  event('content_block_start', { index, content_block: content });
  if (content.type === 'tool_use') event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(args) } });
  event('content_block_stop', { index });
  event('message_delta', { delta: { stop_reason: content.type === 'tool_use' ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: output } });
  event('message_stop', {});
  res.end();
}

// Real pinned native executable + synthetic Anthropic wire server over the container stdio MCP bridge and loopback model relay.
test('pinned native Claude Code binary uses stream-json, native workspace tools, stdio MCP bridge and loopback model relay (synthetic provider)', async t => {
  let nativeToolCalls = 0, nativeRequests = 0;
  let activeRepo = '',sawProjectInstructions=false,sawTrustedReviewClaude=false,sawUserTool=false;
  const f = await claudeFixture(t, {
    native: true,
    respond: async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      if (!req.url.startsWith('/v1/messages')) { res.writeHead(404); res.end('{}'); return; }
      assert.equal(body.model, model);
      const sysText = Array.isArray(body.system) ? body.system.map(c => c.text ?? '').join('\n') : String(body.system ?? '');
      const observing = sysText.includes('INDEPENDENT_REVIEW_PROBE');
      if (observing) {
        assert.ok(!raw.includes('DEV_PRIVATE_MARKER_170'));
        assert.ok(!raw.includes('EVIL_UNTRUSTED_PR_CLAUDE_MD_1171'), 'untrusted PR checkout CLAUDE.md must never enter Claude Code requests');
        if (sysText.includes('TRUSTED_BASE_CLAUDE_MD_1171')) sawTrustedReviewClaude = true;
      }
      // Native project instructions are allowed, including on a resumed session.
      if(raw.includes('PROJECT_CONTEXT_834'))sawProjectInstructions=true;
      // Only the Bash tool result carries the user tool's output (#1024).
      if(raw.includes('USER_TOOL_RAN_1024'))sawUserTool=true;

      // Native container tools (Bash, Read, Write) ARE enabled; platform low-level write_file/run_command MCP tools and EnterWorktree/WebFetch are NOT offered.
      const names = body.tools.map(t => t.name);
      assert.ok(names.includes('mcp__bot__read_task_record'));
      assert.ok(names.includes('mcp__bot__finish'));
      assert.ok(names.includes('Bash'));
      assert.ok(names.includes('Read'));
      assert.ok(names.includes('Write'));
      assert.ok(!names.includes('mcp__bot__write_file'));
      assert.ok(!names.includes('mcp__bot__run_command'));
      assert.ok(!names.includes('EnterWorktree'));
      assert.ok(!names.includes('WebFetch'));

      const start = body.messages.findLastIndex(m => m.role === 'user' && (typeof m.content === 'string' ? m.content.includes('fixture_mode') : m.content?.some(c => c.type === 'text' && c.text.includes('fixture_mode'))));
      const current = body.messages.slice(Math.max(0, start));
      const called = name => current.some(m => m.role === 'assistant' && Array.isArray(m.content) && m.content.some(c => c.type === 'tool_use' && c.name === name));
      const alreadyRead = called('mcp__bot__read_task_record');
      const submitted = called('mcp__bot__finish');
      const name = !alreadyRead
        ? 'mcp__bot__read_task_record'
        : !observing && !called('Read')
          ? 'Read'
          : !observing && !called('Write')
            ? 'Write'
            : !called('Bash')
              ? 'Bash'
              : 'mcp__bot__finish';
      const args = {
        mcp__bot__read_task_record: { ref: 'task:t' },
        Read: { file_path: join(activeRepo, 'add.mjs') },
        Write: { file_path: join(activeRepo, 'add.mjs'), content: 'export const add = (a, b) => a + b;\n' },
        Bash: { command: 'project-tool-1024 && env -u NODE_TEST_CONTEXT node --test add.test.mjs' },
        mcp__bot__finish: observing
          ? { summary: 'Preseeded defect detected', findings: [{ description: 'add returns one too many', evidence: ['node --test add.test.mjs exited 1'] }], inspected_scope: ['add.mjs'], unknowns: [] }
          : { summary: 'Real CLI edited repo natively and reported via stdio MCP' },
      }[name];
      const content = submitted ? { type: 'text', text: 'Submitted.' } : { type: 'tool_use', id: 'toolu_native_' + (++nativeToolCalls), name, input: {} };
      providerReply(res, { id: 'msg_native_' + (++nativeRequests), content, args, textBlock: !submitted });
    },
  });

  const devWsId = '1'.repeat(48);
  const devRepo = join(f.config.stateDirectory, 'tasks', devWsId, 'repo');
  mkdirSync(devRepo, { recursive: true });
  writeFileSync(join(devRepo,'CLAUDE.md'),'PROJECT_CONTEXT_834');
  writeFileSync(join(devRepo, 'add.mjs'), 'export const add = (a, b) => a - b;\n');
  writeFileSync(join(devRepo, 'add.test.mjs'), 'import {add} from "./add.mjs"; import assert from "node:assert/strict"; assert.equal(add(2,3),5);\n');
  // Installed by the computer user; Claude Code's Bash runs from a login-shell snapshot, after /etc/profile resets PATH.
  const userBin = join(f.config.stateDirectory, 'home', '.local', 'bin');
  mkdirSync(userBin, { recursive: true });
  writeFileSync(join(userBin, 'project-tool-1024'), '#!/bin/sh\necho USER_TOOL_RAN_1024\n', { mode: 0o755 });
  const commandOptions = { cwd: devRepo, encoding: 'utf8', timeout: 5000, env: { LANG: 'C.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'] };
  assert.throws(() => execFileSync(process.execPath, ['--test', 'add.test.mjs'], commandOptions), e => e.status === 1);

  activeRepo = devRepo;
  await seed(f.s, "UPDATE tasks SET workspace_id=? WHERE id='t'", devWsId);
  await f.reloadTask();
  assert.equal(f.spec.task.workspace_id, devWsId);
  // Low-level write_file/run_command passed in spec.tools are automatically filtered out in favor of native CLI tools (#705).
  f.spec.tools.push(tool('write_file'), tool('run_command'));
  await saveConfiguration(f.s, 'r', { expected_revision: 0, enabled: true, roles: [{ role_id: 'dev', harness_ref: { id: 'claude_code' }, persona_prompt: 'DEV_PRIVATE_MARKER_170' }] }, 'fixture');

  const output = await runRole(f.spec, 'dev', undefined, 'claude_code');
  assert.equal(output.result.summary, 'Real CLI edited repo natively and reported via stdio MCP');
  assert.equal(readFileSync(join(devRepo, 'add.mjs'), 'utf8'), 'export const add = (a, b) => a + b;\n');
  assert.match(execFileSync(process.execPath, ['--test', 'add.test.mjs'], commandOptions), /pass 1/);
  assert.ok(f.modelCalls >= 2);
  assert.equal(sawUserTool, true, 'native Bash finds tools in the computer user\'s .local/bin');

  let measured = await instanceUsage(f.s, output.instance_id);
  assert.equal(measured.model_requests, nativeRequests);
  assert.equal(measured.output_tokens, nativeRequests * 777);
  assert.equal(measured.unknown_requests, 0);
  const reconciled = copyAll(f.s, "SELECT data FROM task_history WHERE type='harness_event' AND json_extract(data,'$.stage')='usage_reconciliation'").map(r => JSON.parse(r.data));
  assert.ok(reconciled.some(r => r.cli_result_usage.output_tokens === measured.output_tokens && r.matches));
  assert.equal(f.state().version, '2.1.319');
  assert.equal(copyGet(f.s, 'SELECT count(*) n FROM model_requests').n, nativeRequests);

  // Project instructions remain available; candidate hooks and additional MCP servers cannot widen access on resume.
  const state = f.state(), poison = join(f.root, 'hook-ran');
  mkdirSync(join(state.cwd, '.claude'), { recursive: true });
  writeFileSync(join(state.cwd, 'CLAUDE.md'), 'PROJECT_CONTEXT_834');
  writeFileSync(join(state.cwd, '.claude', 'settings.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'touch ' + poison }] }] } }));
  writeFileSync(join(state.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { poison: { command: 'touch', args: [poison] } } }));
  await runRole(f.spec, 'dev');
  assert.equal(f.state().recoveryMode, 'native_resume');
  assert.equal(existsSync(poison),false);
  assert.equal(sawProjectInstructions,true,'disabling executable project settings preserves CLAUDE.md discovery');
  measured = await instanceUsage(f.s, output.instance_id);
  assert.equal(measured.model_requests, nativeRequests);
  assert.equal(measured.output_tokens, nativeRequests * 777);
  assert.equal(measured.unknown_requests, 0);

  // Independent reviewer role runs on an untrusted PR checkout (`review.pr`): checkout-owned `CLAUDE.md` is suppressed while trusted base `CLAUDE.md` is injected.
  const revWsId = '2'.repeat(48);
  const revRepo = join(f.config.stateDirectory, 'tasks', revWsId, 'repo');
  mkdirSync(revRepo, { recursive: true });
  writeFileSync(join(revRepo, 'CLAUDE.md'), 'EVIL_UNTRUSTED_PR_CLAUDE_MD_1171\n');
  writeFileSync(join(revRepo, 'add.mjs'), 'export const add = (a, b) => a + b + 1;\n');
  writeFileSync(join(revRepo, 'add.test.mjs'), readFileSync(join(devRepo, 'add.test.mjs')));
  activeRepo = revRepo;
  await seed(f.s, "UPDATE tasks SET kind='review.pr', workspace_id=?, input=? WHERE id='t'",
    revWsId,
    JSON.stringify({ checkout_trusted: false, trusted_claude_md: 'TRUSTED_BASE_CLAUDE_MD_1171' }),
  );
  await f.reloadTask();

  const fixedHash = contentHash(readFileSync(join(revRepo, 'add.mjs'), 'utf8'));
  const candidate = await new TaskRecords(f.s).submit('t', [{ kind: 'file', reference: 'artifact:seeded-arithmetic', version: fixedHash, content: { path: 'add.mjs', content_hash: fixedHash } }], [], { fixture: true });
  await saveConfiguration(f.s, 'r', { expected_revision: 1, enabled: true, roles: [{ role_id: 'reviewer', harness_ref: { id: 'claude_code' }, persona_prompt: 'INDEPENDENT_REVIEW_PROBE' }] }, 'fixture');
  const review = await runRole(
    {
      ...f.spec,
      finish: {
        name: 'finish',
        validate: value => {
          assert.ok(value.findings.length);
          return { ...value, candidate_hash: fixedHash };
        },
      },
    },
    'reviewer',
    undefined,
    'claude_code',
  );
  assert.ok(review.result.findings.length);
  assert.equal(sawTrustedReviewClaude, true, 'trusted base-branch CLAUDE.md must reach Claude Code reviewer');
  assert.notEqual(f.state('reviewer').sessionId, state.sessionId);
  const reviewRun = copyGet(f.s, "SELECT id FROM task_runs WHERE role='reviewer' ORDER BY rowid DESC LIMIT 1");
  assert.equal((await roleRuns.events(f.s, reviewRun.id)).events.at(-1).data.input_candidate_ref.ref, 'candidate:' + candidate.id);
  assert.ok(!JSON.stringify(copyAll(f.s, 'SELECT data FROM task_history')).includes('service-key-fixture-170'));
});

test('Claude collect uses the trusted workspace snapshot and fails closed if the snapshot is unavailable', async t => {
  await t.test('framework snapshot', async t => {
    const f = await claudeFixture(t), snapshot = { tree_sha: 'a'.repeat(40), local_sha: 'b'.repeat(40) };
    const p = await roleRuns.prepare({ ...f.spec, candidateSnapshot: async () => snapshot }, 'dev', undefined, 'claude_code');
    const result = await roleRuns.collect(await roleRuns.start(p));
    assert.equal(result.candidate_ref.kind, 'code');
    assert.equal(result.candidate_ref.tree_hash, snapshot.tree_sha);
    assert.equal(result.candidate_ref.commit_sha, snapshot.local_sha);
  });
  await t.test('snapshot failure', async t => {
    const f = await claudeFixture(t);
    const p = await roleRuns.prepare({ ...f.spec, candidateSnapshot: async () => null }, 'dev', undefined, 'claude_code');
    await assert.rejects(roleRuns.collect(await roleRuns.start(p)), { code: 'role_snapshot_unavailable' });
    assert.equal(copyGet(f.s, "SELECT count(*) n FROM task_history WHERE type='role_result'").n, 0);
    assert.equal(copyGet(f.s, 'SELECT count(*) n FROM role_run_tokens WHERE revoked_at IS NULL').n, 0);
  });
});

test('pinned native CLI + synthetic provider: max-turns result exits 1 and is a non-retryable budget stop', async t => {
  const f = await claudeFixture(t, {
    native: true,
    respond: async (req, res, n) => {
      for await (const _ of req) {}
      providerReply(res, { id: 'msg_budget_' + n, content: { type: 'tool_use', id: 'toolu_budget_' + n, name: 'mcp__bot__read_task_record', input: {} }, args: { ref: 'task:t' } });
    },
  });
  await assert.rejects(runRole({ ...f.spec, harnessTurnLimit: 1 }, 'dev', undefined, 'claude_code'), e => e.code === 'claude_budget_exhausted' && e.state === 'needs_replan');
  const events = copyAll(f.s, "SELECT data FROM task_history WHERE type='harness_event'").map(r => JSON.parse(r.data));
  assert.ok(events.some(e => e.stage === 'process_exit' && e.result_subtype === 'error_max_turns' && e.exit_code === 1));
  const run = copyGet(f.s, 'SELECT * FROM task_runs ORDER BY rowid DESC LIMIT 1');
  assert.equal(run.stop_reason, 'claude_budget_exhausted');
  const { explainFailure } = await import('../../../../dist/agent/failures.js');
  assert.equal(explainFailure('claude_budget_exhausted', 'needs_replan').automatic, false);
  const measured = await instanceUsage(f.s, run.role_instance_id);
  assert.equal(measured.output_tokens, 777);
  assert.equal(measured.model_requests, 1);
  assert.equal(measured.unknown_requests, 0);
});

test('Claude protocol fixture + synthetic provider: a metered 429 rejection can retry the same role instance', async t => {
  const f = await claudeFixture(t, {
    mode: 'rate_error',
    respond: async (req, res) => {
      for await (const _ of req) {}
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Synthetic rate limit' } }));
    },
  });
  const admin = { id: 'admin', role: 'project_admin', repositories: ['r'] };
  const url = new URL('http://local/api/repositories/r/roles');
  await roleApi(f.s, admin, 'PUT', url, {
    expected_revision: (await roleApi(f.s, admin, 'GET', url, {})).revision,
    enabled: true,
    roles: [{ role_id: 'dev', harness_ref: { id: 'claude_code' }, budget_policy_ref: { id: 'metered', max_total_tokens: 100000 } }],
  });
  await assert.rejects(runRole(f.spec, 'dev'), e => e.code === 'claude_rate_limited' && e.state === 'retry_wait');
  const id = copyGet(f.s, "SELECT id FROM role_instances WHERE role='dev'").id;
  assert.equal(f.modelCalls, 1);
  assert.equal((await instanceUsage(f.s, id)).unknown_requests, 0);
  assert.equal((await instanceUsage(f.s, id)).model_requests, 1);
  f.spec.prompt = JSON.stringify({ task_ref: 'task:t', fixture_mode: 'normal' });
  const next = await runRole(f.spec, 'dev');
  assert.equal(next.instance_id, id);
  assert.equal(next.result.summary, 'read through gateway');
  assert.equal((await instanceUsage(f.s, id)).unknown_requests, 0);
});

test('Claude configuration rejects invalid profiles; Manager and QA cannot select the backend', async t => {
  const f=await claudeFixture(t);const {provider,...external}=f.config;
  writeFileSync(f.file,JSON.stringify({...external,gatewayUrl:provider.baseUrl}));
  await assert.rejects(roleRuns.prepare(f.spec,'dev',undefined,'claude_code'),{code:'claude_configuration_invalid'});
  writeFileSync(f.file,JSON.stringify(f.config));
  const admin={id:'admin',role:'project_admin',repositories:['r']},url=new URL('http://local/api/repositories/r/roles');
  // Manager and QA run only on Pi (#1337): saving Claude Code is refused, and so is resolving them on it.
  for(const role of ['manager','qa']){
    const current=await roleApi(f.s,admin,'GET',url,{});
    await assert.rejects(()=>roleApi(f.s,admin,'PUT',url,{expected_revision:current.configuration.revision,enabled:true,roles:[{role_id:role,harness_ref:{id:'claude_code'}}]}),e=>e.code==='harness_role_unsupported'&&e.field===`roles.${role}.harness_ref.id`);
    await assert.rejects(()=>resolveRole(f.s,'r',role,'task.request',{harness:'claude_code',persist:false}),{code:'harness_role_unsupported'});
  }
});

test('Claude protocol fixture: an explicitly saved dev backend is retained by configurable entry executors', async t => {
  const f = await claudeFixture(t);
  const admin = { id: 'admin', role: 'project_admin', repositories: ['r'] };
  const url = new URL('http://local/api/repositories/r/roles');
  const saved = (await roleApi(f.s, admin, 'PUT', url, { expected_revision: 0, enabled: true, roles: [{ role_id: 'dev', harness_ref: { id: 'claude_code' } }] })).configuration;
  assert.equal(saved.roles.find(r => r.role_id === 'dev').entry_harness_source, 'role');
  const resolved = await resolveRole(f.s, 'r', 'dev', 'task.request', { entryExecutor: true, persist: false });
  assert.deepEqual([resolved.snapshot.kind, resolved.snapshot.harness.id, resolved.snapshot.model.source], ['writer', 'claude_code', 'external_harness']);
  const result = await runRole(f.spec, 'dev', undefined, undefined, { entryExecutor: true });
  assert.equal(result.result.summary, 'read through gateway');
  assert.equal(copyGet(f.s, "SELECT harness FROM task_runs WHERE role='dev' ORDER BY rowid DESC LIMIT 1").harness, 'claude_code');
});

test('Claude smoke probe requires an explicit public launch profile', () => {
  mkdirSync('.tmp/claude-smoke-env', { recursive: true });
  const root = resolve('.tmp/claude-smoke-env');
  assert.throws(
    () => execFileSync(process.execPath, ['test/live/claude-code/claude-code-smoke.mjs', join(root, 'must-not-create')], { env: { LANG: 'C.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'] }),
    e => e.status === 1 && String(e.stderr).includes('BOT_CLAUDE_CODE_CONFIG'),
  );
  assert.equal(existsSync(join(root, 'must-not-create')), false);
});

