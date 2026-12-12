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

test('platform Claude Code uniformly uses the passthrough gateway and rejects non-Anthropic provider protocols upfront', async t => {
  const f = await claudeFixture(t, {
    mode: 'native_workspace',
    respond: async (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_gw_1', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 7, output_tokens: 3 } }));
    },
  });
  const out = await runRole(f.spec, 'dev', undefined, 'claude_code');
  assert.equal(out.result.summary, 'native container tools verified');
  assert.equal(out.result.shellOut, 'written natively by claude_code');
  assert.equal(f.modelCalls, 1);
  assert.equal(copyGet(f.s, "SELECT count(*) n FROM model_requests WHERE accounting_source NOT IN ('codex_events','provider_requests') AND state='received'").n, 1);
  assert.ok(copyGet(f.s, "SELECT count(*) n FROM task_history WHERE type='harness_event' AND json_extract(data,'$.usage')='gateway'").n > 0);
  // Incompatible non-Anthropic provider protocol fails upfront before launch.
  writeFileSync(f.file, JSON.stringify({ ...f.config, provider: { ...f.config.provider, interfaceType: 'openai-chat-completions' } }));
  await assert.rejects(runRole(f.spec, 'dev', undefined, 'claude_code'), e => e.code === 'harness_model_api_unsupported' && e.state === 'waiting_configuration');
});

test('operator extra env cannot inject runtime loaders, model routing or credentials',async t=>{
 const {claudeConfiguration}=await import('../../../../dist/harness/claude-code.js');
 const f=await claudeFixture(t),original=JSON.parse(readFileSync(process.env.BOT_CLAUDE_CODE_CONFIG,'utf8'));
 for(const name of ['NODE_OPTIONS','LD_PRELOAD','PYTHONPATH','GH_TOKEN','ANTHROPIC_API_KEY','ANTHROPIC_BASE_URL','OPENAI_API_KEY']){
  writeFileSync(process.env.BOT_CLAUDE_CODE_CONFIG,JSON.stringify({...original,env:{[name]:'fixture-injected'}}));
  assert.throws(()=>claudeConfiguration(),{code:'claude_configuration_invalid'},name);
 }
});

test('#1171 Claude Code explicitly strips inherited CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD on untrusted checkouts', async t => {
  const prevKeys = process.env.BOT_PROJECT_ENV_KEYS;
  const prevFlag = process.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD;
  process.env.BOT_PROJECT_ENV_KEYS = 'CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD';
  process.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD = '1';
  t.after(() => {
    if (prevKeys === undefined) delete process.env.BOT_PROJECT_ENV_KEYS;
    else process.env.BOT_PROJECT_ENV_KEYS = prevKeys;
    if (prevFlag === undefined) delete process.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD;
    else process.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD = prevFlag;
  });

  const f = await claudeFixture(t);
  await runRole(f.spec, 'dev', undefined, 'claude_code');
  const trustedLaunch = JSON.parse(readFileSync(join(f.cliHome(f.state('dev')), 'launch.json'), 'utf8'));
  assert.ok(trustedLaunch.env_names.includes('CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD'));

  await seed(f.s, "UPDATE tasks SET kind='review.pr', input=? WHERE id='t'", JSON.stringify({ checkout_trusted: false }));
  f.spec.task = copyGet(f.s, "SELECT * FROM tasks WHERE id='t'");
  await runRole(f.spec, 'reviewer', undefined, 'claude_code');
  const untrustedLaunch = JSON.parse(readFileSync(join(f.cliHome(f.state('reviewer')), 'launch.json'), 'utf8'));
  assert.ok(
    !untrustedLaunch.env_names.includes('CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD'),
    'untrusted checkout must delete inherited CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD from childEnv',
  );
});

test('#1260 Claude Code local_config mode injects zero platform model config, stages /workspace/home allowlist, cleans up copies, and fails closed when missing', async t => {
  const f = await claudeFixture(t);
  const admin = { id: 'admin', role: 'project_admin', repositories: ['r'] };
  const url = new URL('http://local/api/repositories/r/roles');
  await roleApi(f.s, admin, 'PUT', url, {
    expected_revision: (await roleApi(f.s, admin, 'GET', url, {})).revision,
    enabled: true,
    roles: [{ role_id: 'dev', harness_ref: { id: 'claude_code', model_source: 'local_config' } }],
  });
  // Even with no platform model configured on the project, local_config resolves without error.
  await seed(f.s, "UPDATE policies SET model_id=NULL WHERE repository_id='r'");

  // 1. Without /workspace/home/.claude config files -> fails closed with claude_local_config_missing, never falls back to platform model!
  await assert.rejects(runRole(f.spec, 'dev'), e => e.code === 'claude_local_config_missing' && e.state === 'waiting_configuration');
  assert.equal(f.modelCalls, 0);

  // 2. Write allowlisted config files to project computer persistent HOME (<stateDirectory>/home/.claude).
  const homeClaudeDir = join(f.config.stateDirectory, 'home', '.claude');
  mkdirSync(homeClaudeDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(homeClaudeDir, 'settings.json'), JSON.stringify({ model: 'claude-custom-local-4-5' }), { mode: 0o600 });
  writeFileSync(join(homeClaudeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'local-only-secret-token' } }), { mode: 0o600 });

  const out = await runRole(f.spec, 'dev');
  assert.equal(out.result.summary, 'read through gateway');
  assert.equal(f.modelCalls, 0, 'platform model gateway was never called');

  const st = f.state('dev');
  const launch = JSON.parse(readFileSync(join(f.cliHome(st), 'launch.json'), 'utf8'));
  // Zero platform model env vars or --model flags injected.
  for (const forbidden of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'BOT_NATIVE_MODEL_KEY']) {
    assert.equal(launch.env_names.includes(forbidden), false, `must not inject ${forbidden}`);
  }
  assert.equal(launch.args.includes('--model'), false, 'must not inject --model');
  const tokenRow = copyGet(f.s, 'SELECT capabilities FROM role_run_tokens ORDER BY rowid DESC LIMIT 1');
  assert.ok(tokenRow && !JSON.parse(tokenRow.capabilities).includes('model:invoke'), 'local_config must omit model:invoke capability from run token');
  assert.equal(launch.args[launch.args.indexOf('--setting-sources') + 1], 'user', 'passes --setting-sources user in local_config mode');
  // Staged copies were present with 0600 permissions during launch.
  assert.equal(launch.staged_files.settings.exists, true);
  assert.equal(launch.staged_files.settings.mode, 0o600);
  assert.equal(launch.staged_files.credentials.exists, true);
  assert.equal(launch.staged_files.credentials.mode, 0o600);

  // After shutdown, staged copies in session CLAUDE_CONFIG_DIR are deleted while transcript persists, and source files stay intact.
  const sessionClaudeDir = join(f.cliHome(st), '.claude');
  assert.equal(existsSync(join(sessionClaudeDir, 'settings.json')), false, 'staged settings.json cleaned up on exit');
  assert.equal(existsSync(join(sessionClaudeDir, '.credentials.json')), false, 'staged .credentials.json cleaned up on exit');
  assert.equal(existsSync(join(sessionClaudeDir, 'projects', 'fixture')), true, 'session transcript preserved');
  assert.equal(existsSync(join(homeClaudeDir, 'settings.json')), true, 'source file in /workspace/home preserved');
  assert.equal(st.model, 'claude-custom-local-4-5');
  assert.equal(JSON.stringify(copyAll(f.s, 'SELECT data FROM task_history')).includes('local-only-secret-token'), false);
});

test('#1359 Claude Code loads pinned skills via --plugin-dir from skill-store and reports skills in session_bound', async t => {
  const f = await claudeFixture(t);
  const admin = { id: 'admin', role: 'project_admin', repositories: ['r'] };
  const url = new URL('http://local/api/repositories/r/roles');
  await roleApi(f.s, admin, 'PUT', url, {
    expected_revision: (await roleApi(f.s, admin, 'GET', url, {})).revision,
    enabled: true,
    skills: [{ id: 'team-kit', source: { type: 'inline', files: [{ path: 'SKILL.md', content: '---\nname: team-kit\ndescription: Team conventions.\n---\nFollow conventions.' }] } }],
    roles: [{ role_id: 'dev', harness_ref: { id: 'claude_code' }, skill_bundle_ref: { id: 'team-kit' } }],
  });
  const out = await runRole(f.spec, 'dev');
  assert.equal(out.result.summary, 'read through gateway');
  const st = f.state('dev');
  const launch = JSON.parse(readFileSync(join(f.cliHome(st), 'launch.json'), 'utf8'));
  assert.ok(!launch.args.includes('--disable-slash-commands'), 'must not pass --disable-slash-commands so plugin skills can load');
  const pluginIdx = launch.args.indexOf('--plugin-dir');
  assert.ok(pluginIdx >= 0, 'must pass --plugin-dir for materialized skill set');
  const pluginDir = launch.args[pluginIdx + 1];
  assert.ok(existsSync(join(pluginDir, '.claude-plugin', 'plugin.json')), 'plugin manifest must exist');
  assert.ok(existsSync(join(pluginDir, 'skills', 'team-kit', 'SKILL.md')), '1-level skill directory must exist');
  const bound = copyAll(f.s, "SELECT data FROM task_history WHERE type='harness_event'").map(r => JSON.parse(r.data)).find(e => e.type === 'session_bound');
  assert.deepEqual(bound.skills, ['bot:team-kit']);
});

// Safe shutdown (#1463): the CLI's tool call runs, its next model request is held at the gateway and never forwarded,
// the CLI is killed with its session kept, and the next run resumes that session (`--resume`) with the continue message.
test('a Claude Code run paused at its next model request resumes its native session with the continue message', async t => {
  const { safeShutdown, maintenanceResumeMessage } = await import('../../../../dist/maintenance/safe-shutdown.js');
  t.after(() => safeShutdown.reset());
  const f = await claudeFixture(t, { mode: 'pause', respond: async (_req, res) => { res.writeHead(500); res.end('{}'); } });
  const reads = () => copyGet(f.s, "SELECT count(*) n FROM task_history WHERE type='tool_started' AND json_extract(data,'$.name')='read_task_record'").n;
  safeShutdown.begin({ waitMs: 60_000, by: 'test' });
  await assert.rejects(runRole(f.spec, 'dev', undefined, 'claude_code'), error => error.code === 'maintenance_paused');
  const state = f.state(), run = copyGet(f.s, "SELECT status,stop_reason FROM task_runs WHERE role='dev'");
  assert.deepEqual([run.status, run.stop_reason], ['stopped', 'maintenance_paused']);
  assert.equal(f.modelCalls, 0, 'the held request was never forwarded');
  assert.equal(reads(), 1);
  assert.ok(state.sessionId, 'the native session binding is kept');
  assert.ok(!existsSync(join(f.cliHome(state), 'held-answer.txt')), 'the CLI was stopped before it saw any answer');

  safeShutdown.reset();
  const resumed = await runRole(f.spec, 'dev', undefined, 'claude_code');
  assert.equal(resumed.result.summary, 'finished after the update');
  assert.equal(f.state().sessionId, state.sessionId);
  assert.equal(JSON.parse(readFileSync(join(f.cliHome(f.state()), 'launch.json'), 'utf8')).resumed, true);
  assert.equal(readFileSync(join(f.cliHome(f.state()), 'resume-message.txt'), 'utf8'), maintenanceResumeMessage);
  assert.equal(reads(), 1, 'no tool ran twice');
  assert.equal(copyGet(f.s, "SELECT recovery_mode FROM task_runs WHERE role='dev' ORDER BY rowid DESC LIMIT 1").recovery_mode, 'native_resume');
});
