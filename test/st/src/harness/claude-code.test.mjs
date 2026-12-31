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
import { classifyDispatchPoisonFailure } from '../../../../dist/dispatch/poison.js';
import { LocalRunnerWorker } from '../../../../dist/projects/local-runner-worker.js';
import { claudeBinary } from '../../../../dist/harness/claude-code.js';
import { contentHash } from '../../../../dist/roles/protocol.js';
import { claudeFixture, tool, model } from '../../../fixtures/claude-code-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';

export { claudeFixture };

test('finish rechecks usage when the mailbox request arrives a poll before its stdout', { timeout: 30_000 }, async t => {
  const f = await claudeFixture(t);
  const prepared = await roleRuns.prepare(f.spec, 'dev', undefined, 'claude_code');
  const { wrapped } = prepared;
  const parsed = Promise.withResolvers();
  const { guard, onHarnessEvent, onExternalUsage } = wrapped;
  const { validate } = wrapped.finish;
  const { execute } = LocalRunnerWorker.prototype;
  let held = false, validating = false, observed = false, reported = 0, checked = false;

  // The runner reads stdout before scanning the mailbox. After the first tool reply,
  // hold the cursor until finish validation starts, then read the pending frame.
  t.mock.method(LocalRunnerWorker.prototype, 'execute', async function (input, timeout) {
    if (input.type === 'workspace_agent_tool') held = true;
    const reply = await execute.call(this, input, timeout);
    if (held && !validating && input.type === 'workspace_harness_poll' && reply.ok) {
      return { ...reply, result: { ...reply.result, stdout_base64: '', next_offset: input.offset } };
    }
    return reply;
  });
  wrapped.finish.validate = async (...args) => {
    const result = await validate(...args);
    validating = true;
    await parsed.promise;
    return result;
  };
  wrapped.onHarnessEvent = event => {
    if (event.type === 'tool' && event.phase === 'started' && event.name === 'mcp__bot__finish') {
      assert.ok(validating);
      observed = true;
      parsed.resolve();
    }
    onHarnessEvent(event);
  };
  wrapped.onExternalUsage = usage => {
    reported = usage.model_requests;
    onExternalUsage(usage);
  };
  wrapped.guard = async () => {
    if (observed) {
      assert.equal(reported, 2, 'the final guard must include the newly parsed finish response');
      checked = true;
    }
    await guard();
  };
  const result = await roleRuns.collect(await roleRuns.start(prepared));
  assert.ok(checked);
  assert.equal(result.result.summary, 'read through gateway');
});

test('Claude Code protocol fixture: seven RoleRun operations, container stdio MCP + relay, exact resume and cumulative usage', async t => {
  const f = await claudeFixture(t);
  const prepared = await roleRuns.prepare(f.spec, 'dev', undefined, 'claude_code');
  assert.equal(copyGet(f.s, 'SELECT count(*) n FROM task_runs').n, 0, 'prepare never starts the agent');
  // This fixture emits one MCP tool per response. Check the boundary before the guard flushes its
  // queue: a correct final total alone can hide a tool dispatched before the usage was available.
  const { onHarnessEvent, onExternalUsage, guard } = prepared.wrapped;
  let responses = 0, reported = 0;
  prepared.wrapped.onHarnessEvent = event => {
    if (event.type === 'tool' && event.phase === 'started' && event.name.startsWith('mcp__bot__')) responses++;
    onHarnessEvent(event);
  };
  prepared.wrapped.onExternalUsage = usage => {
    reported = usage.model_requests;
    onExternalUsage(usage);
  };
  prepared.wrapped.guard = async () => {
    assert.equal(reported, responses, 'all model responses in the poll must be accounted for before its guard');
    await guard();
  };
  const handle = await roleRuns.start(prepared);
  assert.equal(await roleRuns.start(prepared), handle);
  const result = await roleRuns.collect(handle);
  assert.equal(responses, 2);
  const state = f.state();
  assert.equal(result.result.summary, 'read through gateway');
  const page = await roleRuns.events(f.s, handle.run_id);
  assert.ok(page.ended);
  assert.ok(page.events.some(e => e.type === 'session_bound'));
  assert.equal(page.events.at(-1).data.candidate_ref.kind, 'artifact');

  const first = copyGet(f.s, 'SELECT * FROM task_runs ORDER BY rowid DESC LIMIT 1');
  assert.equal(first.cli_version, claudeCodeRuntime.version);
  const legacyHash = value => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');
  const ctx = JSON.parse(first.run_context);
  assert.match(state.stateWorkspaceId, /^[a-f0-9]{48}$/);
  assert.equal(state.configurationHash, legacyHash({ ...prepared.wrapped.harnessPreparation.config, command: prepared.wrapped.harnessPreparation.command, protocol: claudeCodeRuntime.protocol }));
  assert.equal(state.inputHash, legacyHash({ source: ctx.source_ref, contract: ctx.contract_revision, candidate: ctx.candidate_ref, role: ctx.role_revision, policy: ctx.policy_revision, skills: ctx.skill_revisions, model: ctx.model_revision }));

  const recovered = await roleRuns.recover(f.spec, 'dev', undefined, first.id, null, 'claude_code');
  await roleRuns.collect(recovered.handle);
  assert.equal(f.state().sessionId, state.sessionId);
  assert.equal(f.state().recoveryMode, 'native_resume');
  assert.notEqual(recovered.handle.run_id, first.id);
  assert.ok(recovered.handle.lease_epoch > first.lease_epoch);
  assert.equal(copyGet(f.s, 'SELECT protocol_recovery FROM task_runs WHERE id=?', recovered.handle.run_id).protocol_recovery, 'native_resume');

  const usage = await instanceUsage(f.s, result.instance_id);
  assert.equal(usage.model_requests, 4);
  assert.equal(usage.output_tokens, 28);
  assert.equal(usage.unpriced_requests, 4);
  assert.equal(copyGet(f.s, 'SELECT count(*) n FROM model_requests').n, 0);
  assert.equal(copyGet(f.s, "SELECT status FROM tasks WHERE id='t'").status, 'running');

  const trace = JSON.stringify(copyAll(f.s, 'SELECT * FROM task_history'));
  assert.ok(!trace.includes('PRIVATE_FIXTURE_REASONING'));
  assert.ok(!trace.includes('PRIVATE_RAW_OBSERVATION'));
  assert.ok(!trace.includes('rrt_'));

  const launch = JSON.parse(readFileSync(join(f.cliHome(state), 'launch.json'), 'utf8'));
  assert.ok(launch.args.includes('--tools') && launch.args[launch.args.indexOf('--tools') + 1] === 'default');
  assert.ok(launch.args.includes('--disallowedTools'));
  const disallowed = launch.args[launch.args.indexOf('--disallowedTools') + 1].split(',');
  for (const name of ['EnterWorktree', 'ExitWorktree', 'WebFetch', 'WebSearch', 'CronCreate', 'Monitor']) {
    assert.ok(disallowed.includes(name), name);
  }
  assert.ok(launch.args.includes('--dangerously-skip-permissions'));
  assert.ok(launch.args.includes('--strict-mcp-config'));
  assert.ok(!launch.args.includes('--disable-slash-commands'));
  assert.equal(launch.args[launch.args.indexOf('--setting-sources')+1],'');
  assert.equal(JSON.parse(launch.args[launch.args.indexOf('--settings')+1]).disableAllHooks,true);
  assert.ok(launch.args.includes('--setting-sources'));
  assert.ok(!launch.args.includes('--bare'));
  assert.ok(launch.mcp_config.command);
  assert.ok(launch.mcp_config.args[0].endsWith('/mcp-bridge.mjs'));
  assert.ok(!launch.env_names.includes('NODE_OPTIONS'));
  assert.ok(!launch.env_names.includes('GH_TOKEN'));
  assert.ok(!launch.env_names.includes('GITHUB_TOKEN'));
});

test('Claude Code protocol fixture: each worker role keeps its own session; QA cannot run on it; missing native session rebuilds honestly', async t => {
  const f = await claudeFixture(t);
  await runRole(f.spec, 'dev', undefined, 'claude_code');
  const dev = f.state();
  await runRole(f.spec, 'reviewer', undefined, 'claude_code');
  // QA runs only on Pi (#1337), even when an entry names another backend.
  await assert.rejects(runRole(f.spec, 'qa', undefined, 'claude_code'), { code: 'harness_role_unsupported' });
  const sessions = copyAll(f.s, 'SELECT role,harness_state FROM role_instances').map(r => ({ role: r.role, state: JSON.parse(r.harness_state) }));
  assert.deepEqual(sessions.map(r => r.role).sort(), ['dev', 'reviewer']);
  assert.equal(new Set(sessions.map(r => r.state.sessionId)).size, 2);
  rmSync(join(f.cliHome(dev), '.claude', 'projects'), { recursive: true, force: true });
  await runRole(f.spec, 'dev');
  assert.equal(f.state().recoveryMode, 'rebuilt_from_task_records');
  assert.notEqual(f.state().sessionId, dev.sessionId);
});

test('Claude Code protocol fixture: cross-task session binding is refused before resuming; changed contract rebuilds', async t => {
  const f = await claudeFixture(t);
  await runRole(f.spec, 'dev', undefined, 'claude_code');
  const state = f.state();
  await seed(f.s, "UPDATE role_instances SET harness_state=? WHERE role='dev'", JSON.stringify({ ...state, scope: { ...state.scope, task_id: 'o' } }));
  await assert.rejects(runRole(f.spec, 'dev'), { code: 'claude_session_scope_mismatch' });
  await seed(f.s, "UPDATE role_instances SET harness_state=? WHERE role='dev'", JSON.stringify(state));
  await seed(f.s, "UPDATE task_records SET revision=revision+1 WHERE task_id='t'");
  await runRole(f.spec, 'dev');
  assert.equal(f.state().recoveryMode, 'rebuilt_from_task_records');
  const prior = f.state().sessionId;
  await seed(f.s, "UPDATE tasks SET head_sha=? WHERE id='t'", 'a'.repeat(40));
  f.spec.task.head_sha = 'a'.repeat(40);
  await runRole(f.spec, 'dev');
  assert.equal(f.state().recoveryMode, 'rebuilt_from_task_records');
  assert.notEqual(f.state().sessionId, prior);
  const legacy = f.state();
  delete legacy.scope;
  legacy.version = 'other-backend';
  await seed(f.s, "UPDATE role_instances SET harness_state=? WHERE role='dev'", JSON.stringify(legacy));
  await runRole(f.spec, 'dev');
  assert.equal(f.state().recoveryMode, 'rebuilt_from_task_records');
  assert.notEqual(f.state().sessionId, legacy.sessionId);
});

for (const [mode, code] of Object.entries({
  malformed: 'claude_protocol_incompatible',
  invalid_utf8: 'claude_protocol_incompatible',
  truncated: 'claude_stream_truncated',
  exit: 'claude_process_exit',
  no_result: 'claude_result_missing',
  no_submit: 'claude_submission_required',
  bad_report: 'claude_submission_required',
  extra_tool: 'claude_capability_mismatch',
  budget: 'claude_budget_exhausted',
  after_result: 'claude_protocol_incompatible',
  auth_error: 'claude_authentication_failed',
  model_error: 'claude_model_unavailable',
  rate_error: 'claude_rate_limited',
  transport_error: 'claude_transport_error',
})) {
  test('Claude Code protocol fixture refuses ' + mode, async t => {
    const f = await claudeFixture(t, { mode });
    await assert.rejects(runRole(f.spec, 'dev', undefined, 'claude_code'), { code });
    assert.equal(copyGet(f.s, "SELECT count(*) n FROM task_history WHERE type='role_result'").n, 0);
    assert.equal(copyGet(f.s, "SELECT status FROM tasks WHERE id='t'").status, 'running');
  });
}

for (const [options, code] of [
  [{ gatewayStatus: 401 }, 'claude_authentication_failed'],
  [{ gatewayStatus: 429 }, 'claude_rate_limited'],
  [{ wrongModel: true }, 'claude_model_unavailable'],
]) {
  test('Claude Code pre-start gateway validation: ' + code, async t => {
    const f = await claudeFixture(t, options);
    await assert.rejects(runRole(f.spec, 'dev', undefined, 'claude_code'), { code });
    assert.equal(copyGet(f.s, "SELECT count(*) n FROM task_history WHERE type='harness_event' AND json_extract(data,'$.type')='session_bound'").n, 0);
  });
}

test('Claude Code protocol fixture: bounded text, fragmented UTF-8, denied prompts and foreign task refs', async t => {
  for (const mode of ['fragmented', 'long_text', 'permission', 'wrong_ref']) {
    await t.test(mode, async t => {
      const f = await claudeFixture(t, { mode });
      await runRole(f.spec, 'dev', undefined, 'claude_code');
      const trace = JSON.stringify(copyAll(f.s, 'SELECT data FROM task_history'));
      assert.ok(!trace.includes('Secret other task'));
      if (mode === 'fragmented') assert.ok(trace.includes('核对通过'));
      if (mode === 'long_text') assert.ok(trace.includes('output_truncated'));
      if (mode === 'permission') assert.ok(copyAll(f.s, "SELECT data FROM task_history WHERE type='harness_event'").map(r => JSON.parse(r.data)).some(e => e.type === 'permission' && e.decision === 'deny'));
      if (mode === 'wrong_ref') assert.ok(trace.includes('task_record_not_found'));
    });
  }
});

test('Claude Code protocol fixture: native container tools, loopback relay, gh wrapper token exchange and quiet per-command logging', async t => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  const ghServer = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url === '/app') {
      res.writeHead(200);
      res.end(JSON.stringify({ slug: 'fixture-bot' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/repos/fixture/OpenToday/installation') {
      res.writeHead(200);
      res.end(JSON.stringify({
        id: 1,
        account: { id: 'o', login: 'fixture' },
        events: ['issues', 'pull_request'],
        permissions: { contents: 'read', metadata: 'read', issues: 'read', pull_requests: 'read', actions: 'read', checks: 'read', statuses: 'read' },
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/app/installations/1/access_tokens') {
      res.writeHead(201);
      res.end(JSON.stringify({
        token: 'ghs_short_lived_claude_ro_token_705',
        expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        permissions: { contents: 'read', metadata: 'read', issues: 'read', pull_requests: 'read', actions: 'read', checks: 'read', statuses: 'read' },
      }));
      return;
    }
    if (req.method === 'GET' && req.url === '/users/fixture-bot%5Bbot%5D') {
      res.writeHead(200);
      res.end(JSON.stringify({ id: 99, login: 'fixture-bot[bot]' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/repositories/r') {
      res.writeHead(200);
      res.end(JSON.stringify({ id: 'r', full_name: 'fixture/OpenToday', default_branch: 'main', owner: { id: 'o' } }));
      return;
    }
    if (req.method === 'DELETE' && req.url === '/installation/token') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  ghServer.listen(0, '127.0.0.1');
  await once(ghServer, 'listening');
  t.after(() => ghServer.close());

  const f = await claudeFixture(t, {
    mode: 'native_workspace',
    extraEnv: { FIXTURE_TEST_GH: 'true' },
    respond: async (req, res) => {
      for await (const _ of req) {}
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'msg_relay_705',
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: 'relay ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 12, output_tokens: 8 },
      }));
    },
  });

  // Configure GitHub App credentials + fake gh binary to verify short-lived read-only token injection and masking end-to-end.
  await seed(f.s, "UPDATE accounts SET credentials=? WHERE id='a'", f.s.secrets.seal({ private_key: pem }, 'account:a'));
  const fakeGh = join(f.root, 'fake-gh');
  writeFileSync(
    fakeGh,
    `#!${process.execPath}\nconsole.log('gh-ok:' + Boolean(process.env.GH_TOKEN) + ':' + Boolean(process.env.GH_ENTERPRISE_TOKEN) + ':' + process.env.GH_HOST + ':' + process.env.GH_TOKEN);\n`,
    { mode: 0o755 },
  );
  chmodSync(fakeGh, 0o755);
  const prevRealGh = process.env.BOT_REAL_GH_BIN;
  process.env.BOT_REAL_GH_BIN = fakeGh;
  t.after(() => {
    if (prevRealGh === undefined) delete process.env.BOT_REAL_GH_BIN;
    else process.env.BOT_REAL_GH_BIN = prevRealGh;
  });

  f.spec.containerOptions = { githubApiUrl: `http://127.0.0.1:${ghServer.address().port}` };
  const out = await runRole(f.spec, 'dev', undefined, 'claude_code');
  assert.equal(out.result.summary, 'native container tools verified');
  assert.equal(out.result.fileContent, 'written natively by claude_code');
  assert.equal(out.result.ghOut, `gh-ok:true:true:127.0.0.1:${ghServer.address().port}:[REDACTED]`);
  const launchState = f.state();
  const launchInfo = JSON.parse(readFileSync(join(f.cliHome(launchState), 'launch.json'), 'utf8'));
  assert.ok(launchInfo.env_names.includes('CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT'));

  // Native Bash execution is NOT logged one-by-one as tool_started/tool_observation; only MCP tools and gateway model_requests are recorded.
  const toolEvents = copyAll(f.s, "SELECT data FROM task_history WHERE type='harness_event' AND json_extract(data,'$.type')='tool'").map(r => JSON.parse(r.data));
  assert.ok(toolEvents.some(e => e.name === 'Bash'));
  assert.ok(toolEvents.some(e => e.name.startsWith('mcp__bot__')));
  assert.equal(copyGet(f.s, 'SELECT count(*) n FROM model_requests').n, 1);
  const allTrace = JSON.stringify(copyAll(f.s, 'SELECT data FROM task_history'));
  assert.equal(allTrace.includes('ghs_short_lived_claude_ro_token_705'), false);
});

test('Claude Code protocol fixture: checkpoint, cancellation reaps descendants and rejects late submission', async t => {
  const f = await claudeFixture(t, { mode: 'wait' });
  const p = await roleRuns.prepare(f.spec, 'dev', undefined, 'claude_code');
  const h = await roleRuns.start(p);
  let cancelled = false;
  try {
    let state;
    const deadline = Date.now() + f.config.timeoutMs;
    while (Date.now() < deadline) {
      state = f.state();
      if (state.stateWorkspaceId && existsSync(join(f.cliHome(state), 'child.pid'))) break;
      await new Promise(r => setTimeout(r, 20));
    }
    assert.ok(state?.stateWorkspaceId && existsSync(join(f.cliHome(state), 'child.pid')), 'fixture child must be ready before checkpoint and cancellation');
    const checkpoint = await roleRuns.checkpoint(h);
    assert.equal(checkpoint.session.external_session.session_id, state.sessionId);
    assert.ok(checkpoint.session.external_session.sha256);
    const pid = Number(readFileSync(join(f.cliHome(state), 'child.pid'), 'utf8'));
    const receipt = await roleRuns.cancel(h, 'test');
    cancelled = true;
    assert.ok(receipt.settled);
    await assert.rejects(roleRuns.collect(h), { code: 'harness_cancelled' });
    for (let i = 0; i < 40; i++) {
      try { process.kill(pid, 0); } catch { break; }
      await new Promise(r => setTimeout(r, 20));
    }
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal(copyGet(f.s, "SELECT count(*) n FROM task_history WHERE type='role_result'").n, 0);
  } finally {
    if (!cancelled) await roleRuns.cancel(h, 'test_cleanup');
  }
});

test('Claude Code protocol fixture: revoke a live lease and the driver stops without collecting', async t => {
  const f = await claudeFixture(t, { mode: 'late' });
  const p = await roleRuns.prepare(f.spec, 'dev', undefined, 'claude_code');
  const h = await roleRuns.start(p);
  await revokeRunTokens(f.s, h.run_id, 'test');
  await assert.rejects(roleRuns.collect(h), e => ['run_token_revoked', 'claude_authentication_failed'].includes(e.code));
});

test('Claude Code rejects invalid config, downgrades legacy isolated-workspace profile safely, and reserves subscription mode explicitly', async t => {
  const f = await claudeFixture(t);
  for (const change of [{ version: 'latest' }, { model: 'sonnet' }, { gatewayUrl: 'https://api.anthropic.com' }]) {
    writeFileSync(f.file, JSON.stringify({ ...f.config, ...change }));
    await assert.rejects(roleRuns.prepare(f.spec, 'dev', undefined, 'claude_code'), e => ['claude_configuration_invalid', 'claude_restricted_gateway_required'].includes(e.code));
  }
  writeFileSync(f.file, JSON.stringify(f.config));

  const admin = { id: 'admin', role: 'project_admin', repositories: ['r'] };
  const url = new URL('http://local/api/repositories/r/roles');
  const savedIsolated = await roleApi(f.s, admin, 'PUT', url, {
    expected_revision: (await roleApi(f.s, admin, 'GET', url, {})).revision,
    enabled: true,
    roles: [{ role_id: 'dev', harness_ref: { id: 'claude_code' }, environment_profile_ref: { id: 'isolated-workspace' } }],
  });
  assert.equal(savedIsolated.configuration.roles.find(r => r.role_id === 'dev').environment_profile_ref.id, 'task-workspace');

  // Local config mode (#1260): saving legacy 'subscription' normalizes to 'local_config' and resolves without platform model.
  const savedSub = await roleApi(f.s, admin, 'PUT', url, {
    expected_revision: savedIsolated.configuration.revision,
    enabled: true,
    roles: [{ role_id: 'dev', harness_ref: { id: 'claude_code', model_source: 'subscription' } }],
  });
  assert.equal(savedSub.configuration.roles.find(r => r.role_id === 'dev').harness_ref.model_source, 'local_config');
  const viewSub = await roleApi(f.s, admin, 'GET', url, {});
  assert.equal(viewSub.preview.find(p => p.role === 'dev').model.source, 'local_config');
  // With no config files in /workspace/home, running in local_config mode fails closed with claude_local_config_missing!
  await assert.rejects(runRole(f.spec, 'dev'), { code: 'claude_local_config_missing' });
});

test('wire parser rejects oversized and unterminated records without retaining private fields', () => {
  assert.throws(() => new ClaudeJsonStream(() => {}, 8).push(Buffer.from('xxxxxxxxx')), { code: 'claude_output_limit' });
  const stream = new ClaudeJsonStream(() => {});
  stream.push(Buffer.from('{"type":'));
  assert.throws(() => stream.end(), { code: 'claude_stream_truncated' });
});

test('Claude Code surfaces deterministic upstream HTTP 400 via api_error_status and gateway fallback for poison classification', async t => {
  for (const mode of ['http_400_unknown', 'http_400_transport_fallback']) {
    await t.test(mode, async t => {
      const f = await claudeFixture(t, {
        mode,
        respond: async (_req, res) => {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Bad Request' } }));
        },
      });
      let caught;
      try {
        await runRole(f.spec, 'dev', undefined, 'claude_code');
      } catch (err) {
        caught = err;
      }
      assert.ok(caught, 'expected runRole to reject');
      assert.equal(caught.code, 'claude_execution_failed');
      assert.match(String(caught.detail), /\(HTTP 400\)/);
      const cls = classifyDispatchPoisonFailure(caught.code, caught.detail, caught.state);
      assert.equal(cls.tier, 'fast');
      assert.equal(cls.reason, 'permanent_model_4xx');
    });
  }
});

