import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { Redactor, TaskError } from '../../../../dist/agent/common.js';
import { HttpError } from '../../../../dist/core/security.js';
import { Workspace } from '../../../../dist/agent/workspace.js';
import { agentOperation } from '../../../../runner/agent.mjs';
import { RUNNER_TRANSFER_CHUNK_BYTES } from '../../../../runner/command-policy.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { withContainerHarnessSession } from '../../../../dist/harness/container-session.js';
import { prepareClaudeCode, runClaudeCode } from '../../../../dist/harness/claude-code.js';
import { prepareCodex, runCodex } from '../../../../dist/harness/codex.js';
import { saveModelMetadata } from '../../../../dist/models/catalog.js';
import { openModel } from '../../../../dist/agent/model.js';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { roleHarness } from '../../../../dist/roles/harness.js';
import { createToolDispatch } from '../../../../runner/tool-dispatch.mjs';
import { refuseFull } from '../../../../runner/disk.mjs';
import { managerFixture } from '../../../fixtures/project-manager-fixture.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

const hex48 = () => randomBytes(24).toString('hex');
const runnerScript = resolve('runner/runner.mjs');

function makeRunAccess() {
  const token = `rrt_${randomBytes(9).toString('base64url')}.${randomBytes(32).toString('base64url')}`;
  return {
    token,
    check(presented) {
      if (presented !== token) throw new TaskError('run_token_invalid', 'failed');
    },
  };
}

function execLocalRunner(workspaceRoot, input, timeoutMs = 15_000) {
  return new Promise((resolveResult, reject) => {
    const payload = { operation_id: hex48(), ...input };
    const child = spawn(process.execPath, [runnerScript, Buffer.from(JSON.stringify(payload)).toString('base64url')], {
      env: {
        PATH: dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
        LANG: 'C.UTF-8',
        BOT_LOCAL_EXECUTION: 'true',
        BOT_LOCAL_WORKSPACE: workspaceRoot,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('runner_timeout')); }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) {
        resolveResult({ ok: false, error: 'runner_exit_' + code, detail: err });
        return;
      }
      resolveResult(JSON.parse(out));
    });
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
    if (state === 'Z') return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate, timeoutMs = 5000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await predicate();
    if (val) return val;
    if (Date.now() >= deadline) throw new Error('waitFor timed out');
    await delay(stepMs);
  }
}

test('M1: restarting harness in the same workspace reaps prior harness and child group, fences stale instance_id, and verifies PID ownership before signaling', async t => {
  const root = mkdtempSync(join(tmpdir(), 'harness-m1-'));
  const wsId = hex48();
  mkdirSync(join(root, 'tasks', wsId, 'repo'), { recursive: true, mode: 0o700 });
  // The supervisor publishes state from this checkout. Its lock must use the system module.
  writeFileSync(join(root, 'tasks', wsId, 'repo', 'fcntl.py'), 'raise ImportError("checkout module")\n');
  mkdirSync(join(root, 'project-notes'), { recursive: true, mode: 0o700 });

  const cliScript = join(root, 'fake-cli.mjs');
  writeFileSync(
    cliScript,
    `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';
const marker = process.env.FIXTURE_CLI_MARKER_FILE;
const bg = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });
const pendingMarker = marker + '.tmp';
writeFileSync(pendingMarker, JSON.stringify({ cliPid: process.pid, bgPid: bg.pid }));
// The test treats the marker's existence as a signal that its JSON is complete.
renameSync(pendingMarker, marker);
process.stdout.write(JSON.stringify({ ready: process.env.FIXTURE_CLI_TAG, pid: process.pid, bg: bg.pid }) + '\\n');
process.stdin.on('data', chunk => {
  process.stdout.write('ECHO:' + chunk.toString('utf8'));
});
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );

  t.after(async () => {
    await execLocalRunner(root, { type: 'reap', workspace_id: wsId }).catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  const writeConfigAndStart = async (instId, tag, markerFile) => {
    const cfg = {
      instance_id: instId,
      harness: 'codex',
      executable: process.execPath,
      executable_args: [cliScript],
      run_token: 'rrt_' + hex48(),
      model: 'gpt-5-codex',
      system_prompt: '',
      max_turns: 4,
      max_output_tokens: 1024,
      session_id: null,
      resume: false,
      session_key: 'default',
      state_workspace_id: wsId,
      egress: false,
      github_host: 'github.com',
      allow_http_git: false,
      extra_env: { FIXTURE_CLI_TAG: tag, FIXTURE_CLI_MARKER_FILE: markerFile },
      mcp_tools: [],
    };
    const raw = Buffer.from(JSON.stringify(cfg), 'utf8');
    const saved = await execLocalRunner(root, {
      type: 'workspace_harness_config',
      workspace_id: wsId,
      base64: raw.toString('base64'),
      offset: 0,
      final: true,
    });
    assert.equal(saved.ok, true);
    const started = await execLocalRunner(root, {
      type: 'workspace_harness_start',
      workspace_id: wsId,
      instance_id: instId,
    });
    assert.equal(started.ok, true);
    assert.equal(started.result.started, true);
    return started.result;
  };

  const instA = hex48(), markerA = join(root, 'marker-a.json');
  const startA = await writeConfigAndStart(instA, 'session-A', markerA);
  const pidsA = await waitFor(() => existsSync(markerA) ? JSON.parse(readFileSync(markerA, 'utf8')) : null);
  assert.equal(isPidAlive(startA.pid), true);
  assert.equal(isPidAlive(pidsA.cliPid), true);
  assert.equal(isPidAlive(pidsA.bgPid), true);

  // Starting session B in the same workspace must reap session A's harness-entry, CLI child, and process-group grandchild.
  const instB = hex48(), markerB = join(root, 'marker-b.json');
  const startB = await writeConfigAndStart(instB, 'session-B', markerB);
  const pidsB = await waitFor(() => existsSync(markerB) ? JSON.parse(readFileSync(markerB, 'utf8')) : null);

  await waitFor(() => !isPidAlive(startA.pid) && !isPidAlive(pidsA.cliPid) && !isPidAlive(pidsA.bgPid));
  assert.equal(isPidAlive(startB.pid), true);
  assert.equal(isPidAlive(pidsB.cliPid), true);

  // Stale instance_id poll reports 'superseded', and stale stdin / interrupt are ignored without touching session B!
  const stalePoll = await execLocalRunner(root, {
    type: 'workspace_harness_poll',
    workspace_id: wsId,
    offset: 0,
    instance_id: instA,
  });
  assert.equal(stalePoll.ok, true);
  assert.equal(stalePoll.result.state, 'superseded');
  assert.equal(stalePoll.result.instance_id, instB);

  const staleStdin = await execLocalRunner(root, {
    type: 'workspace_harness_stdin',
    workspace_id: wsId,
    instance_id: instA,
    base64: Buffer.from('POISON\n').toString('base64'),
    final: true,
  });
  assert.equal(staleStdin.ok, true);
  assert.equal(staleStdin.result.written, false);
  assert.equal(staleStdin.result.stale_instance, true);

  const staleKill = await execLocalRunner(root, {
    type: 'workspace_harness_interrupt',
    workspace_id: wsId,
    mode: 'kill',
    instance_id: instA,
  });
  assert.equal(staleKill.ok, true);
  assert.equal(staleKill.result.interrupted, false);
  assert.equal(staleKill.result.stale_instance, true);
  assert.equal(isPidAlive(startB.pid), true);
  assert.equal(isPidAlive(pidsB.cliPid), true);

  // Active session B continues receiving its own stdin and emitting stdout undisturbed.
  const okStdin = await execLocalRunner(root, {
    type: 'workspace_harness_stdin',
    workspace_id: wsId,
    instance_id: instB,
    base64: Buffer.from('HELLO_B\n').toString('base64'),
  });
  assert.equal(okStdin.result.written, true);
  const liveOut = await waitFor(async () => {
    const p = await execLocalRunner(root, { type: 'workspace_harness_poll', workspace_id: wsId, offset: 0, instance_id: instB });
    const text = Buffer.from(p.result.stdout_base64 || '', 'base64').toString('utf8');
    return text.includes('ECHO:HELLO_B') ? text : null;
  });
  assert.ok(!liveOut.includes('POISON'));

  // Cleanly kill session B, then verify PID ownership check refuses to signal an unrelated process recorded in harness-state.json!
  await execLocalRunner(root, { type: 'workspace_harness_interrupt', workspace_id: wsId, mode: 'kill', instance_id: instB });
  await waitFor(() => !isPidAlive(startB.pid) && !isPidAlive(pidsB.cliPid));

  const bystander = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });
  t.after(() => { try { bystander.kill('SIGKILL'); } catch {} });
  const statePath = join(root, 'tasks', wsId, 'agent', 'harness-state.json');
  const forgedInst = hex48();
  writeFileSync(statePath, JSON.stringify({
    state: 'running',
    pid: bystander.pid,
    cli_pid: bystander.pid,
    boot: startB.boot,
    instance_id: forgedInst,
  }));
  await execLocalRunner(root, {
    type: 'workspace_harness_interrupt',
    workspace_id: wsId,
    mode: 'kill',
    instance_id: forgedInst,
  });
  assert.equal(isPidAlive(bystander.pid), true, 'unrelated PID without harness-entry cmdline or workspace tag must never be killed');
  bystander.kill('SIGKILL');
});

test('M1: immediate CLI startup failure returns started:false and stops with execution_interrupted (waiting_environment), and superseded session teardown does not reap the active session', async t => {
  const root = mkdtempSync(join(tmpdir(), 'harness-startup-fail-'));
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','org','github_app','1','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('r','org/repo','org','a')");
  const sharedWsId = hex48();
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,workspace_id) VALUES('t1','r','task.request','running','test','{}',1,?)", sharedWsId);

  const baseSpec = () => ({
    store,
    task: copyGet(store, "SELECT * FROM tasks WHERE id='t1'"),
    redactor: new Redactor(),
    guard: async () => {},
    runAccess: makeRunAccess(),
    system: 'test',
    prompt: 'test',
    tools: [],
  });

  // 1. Missing / immediate-error binary reports started:false -> stops with execution_interrupted (waiting_environment).
  await assert.rejects(
    withContainerHarnessSession(
      baseSpec(),
      {
        cli: 'codex',
        model: 'gpt-5-codex',
        localWorkspaceRoot: root,
        executableOverride: { executable: join(root, 'missing-binary-does-not-exist'), version: '0.166.0' },
      },
      new AbortController().signal,
      () => {},
      async session => session.waitExit(),
    ),
    err => err instanceof TaskError && err.code === 'execution_interrupted' && err.state === 'waiting_environment',
  );

  // 2. When session B supersedes session A in the same workspace, session A's finally teardown must NOT kill session B!
  const steadyCli = join(root, 'steady-cli.mjs');
  writeFileSync(
    steadyCli,
    `#!/usr/bin/env node
process.stdout.write('READY:' + (process.env.FIXTURE_SESSION || '') + '\\n');
process.stdin.on('data', chunk => {
  if (chunk.toString().includes('EXIT_NOW')) process.exit(0);
});
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );

  let sessionAReady;
  const readyAPromise = new Promise(r => { sessionAReady = r; });
  const runA = withContainerHarnessSession(
    baseSpec(),
    {
      cli: 'codex',
      model: 'gpt-5-codex',
      localWorkspaceRoot: root,
      pollWaitMs: 25,
      extraEnv: { FIXTURE_SESSION: 'A' },
      executableOverride: { executable: process.execPath, args: [steadyCli], version: '0.166.0' },
    },
    new AbortController().signal,
    chunk => { if (chunk.toString().includes('READY:A')) sessionAReady(); },
    async session => session.waitExit(),
  );

  const runASettled = assert.rejects(runA, err => err instanceof TaskError && err.code === 'execution_interrupted' && err.state === 'waiting_environment');
  await readyAPromise;

  let outB = '';
  const exitB = await withContainerHarnessSession(
    baseSpec(),
    {
      cli: 'codex',
      model: 'gpt-5-codex',
      localWorkspaceRoot: root,
      pollWaitMs: 25,
      extraEnv: { FIXTURE_SESSION: 'B' },
      executableOverride: { executable: process.execPath, args: [steadyCli], version: '0.166.0' },
    },
    new AbortController().signal,
    chunk => { outB += chunk.toString('utf8'); },
    async session => {
      // Wait until session A detects supersession and finishes its finally block while session B is alive!
      await runASettled;
      await session.writeStdin('EXIT_NOW\n', true);
      return session.waitExit();
    },
  );
  assert.equal(exitB.state, 'completed');
  assert.equal(exitB.exit_code, 0);
  assert.ok(outB.includes('READY:B'));
});

test('M2: workspace_harness_poll returns seen-ID stubs, enforces 1.5 MiB request budget and >2 MiB oversized replies, wakes early from wait_ms, leaves zero .runner-journal files, and exempts stdin/interrupt from disk_full refusal', async t => {
  const root = mkdtempSync(join(tmpdir(), 'harness-m2-'));
  const wsId = hex48();
  const agentDir = join(root, 'tasks', wsId, 'agent');
  mkdirSync(join(root, 'tasks', wsId, 'repo'), { recursive: true, mode: 0o700 });
  mkdirSync(join(agentDir, 'tool-requests'), { recursive: true, mode: 0o700 });
  mkdirSync(join(agentDir, 'token-requests'), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, 'project-notes'), { recursive: true, mode: 0o700 });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.equal(refuseFull({ type: 'workspace_harness_poll' }, () => ({ full: true, free_bytes: 0, total_bytes: 100 })), null);
  assert.equal(refuseFull({ type: 'workspace_harness_stdin' }, () => ({ full: true, free_bytes: 0, total_bytes: 100 })), null);
  assert.equal(refuseFull({ type: 'workspace_harness_interrupt' }, () => ({ full: true, free_bytes: 0, total_bytes: 100 })), null);
  assert.equal(refuseFull({ type: 'workspace_command' }, () => ({ full: true, free_bytes: 0, total_bytes: 100 }))?.error, 'disk_full');

  const tool1 = '1'.repeat(48), tool2 = '2'.repeat(48), tool3 = '3'.repeat(48), toolHuge = '4'.repeat(48);
  const tok1 = '5'.repeat(48);

  // Three ~650 KiB tool requests (~1.95 MiB total) exceed the 1.5 MiB per-poll budget -> 2 delivered, 3rd deferred with has_more=true.
  const bigArg = 'x'.repeat(650 * 1024);
  writeFileSync(join(agentDir, 'tool-requests', `${tool1}.json`), JSON.stringify({ id: tool1, name: 't1', arguments: { data: bigArg } }));
  await delay(10);
  writeFileSync(join(agentDir, 'tool-requests', `${tool2}.json`), JSON.stringify({ id: tool2, name: 't2', arguments: { data: bigArg } }));
  await delay(10);
  writeFileSync(join(agentDir, 'tool-requests', `${tool3}.json`), JSON.stringify({ id: tool3, name: 't3', arguments: { data: bigArg } }));
  writeFileSync(join(agentDir, 'token-requests', `${tok1}.json`), JSON.stringify({ id: tok1, purpose: 'git', token: 'rrt_secret' }));

  const poll1 = await execLocalRunner(root, {
    type: 'workspace_harness_poll',
    workspace_id: wsId,
    offset: 0,
  });
  assert.equal(poll1.ok, true);
  assert.equal(poll1.result.has_more, true, '3rd 650 KiB request deferred past 1.5 MiB budget');
  assert.deepEqual(poll1.result.tool_requests.map(r => r.id), [tool1, tool2]);
  assert.equal(poll1.result.token_requests.length, 1);

  // Zero .runner-journal records written by workspace_harness_poll!
  assert.deepEqual(readdirSync(join(root, '.runner-journal')), []);

  // Poll 2 passes tool1, tool2, tok1 as known IDs -> receives lightweight { id, stub: true } without re-reading bodies, plus full tool3!
  const poll2 = await execLocalRunner(root, {
    type: 'workspace_harness_poll',
    workspace_id: wsId,
    offset: 0,
    known_tool_ids: [tool1, tool2],
    known_token_ids: [tok1],
  });
  assert.equal(poll2.ok, true);
  assert.equal(poll2.result.has_more, false);
  assert.deepEqual(poll2.result.tool_requests[0], { id: tool1, stub: true });
  assert.deepEqual(poll2.result.tool_requests[1], { id: tool2, stub: true });
  assert.equal(poll2.result.tool_requests[2].id, tool3);
  assert.equal(poll2.result.tool_requests[2].arguments.data.length, bigArg.length);
  assert.deepEqual(poll2.result.token_requests, [{ id: tok1, stub: true }]);

  // Oversized (>2 MiB) tool request is flagged with { id, oversized: true } instead of blowing up runner stdout.
  writeFileSync(join(agentDir, 'tool-requests', `${toolHuge}.json`), JSON.stringify({ id: toolHuge, name: 'huge', arguments: { blob: 'z'.repeat(2_200_000) } }));
  const pollHuge = await execLocalRunner(root, {
    type: 'workspace_harness_poll',
    workspace_id: wsId,
    offset: 0,
    known_tool_ids: [tool1, tool2, tool3],
    known_token_ids: [tok1],
  });
  const hugeEntry = pollHuge.result.tool_requests.find(r => r.id === toolHuge);
  assert.equal(hugeEntry.oversized, true);

  // wait_ms blocks quietly when idle and wakes immediately when new stdout arrives!
  const instLive = hex48();
  rmSync(join(agentDir, 'tool-requests'), { recursive: true, force: true });
  rmSync(join(agentDir, 'token-requests'), { recursive: true, force: true });

  const holdCli = join(root, 'hold-cli.mjs');
  writeFileSync(holdCli, `#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
  const cfg = {
    instance_id: instLive,
    harness: 'codex',
    executable: process.execPath,
    executable_args: [holdCli],
    run_token: 'rrt_' + hex48(),
    model: 'gpt-5-codex',
    system_prompt: '',
    max_turns: 2,
    max_output_tokens: 512,
    session_id: null,
    resume: false,
    session_key: 'default',
    state_workspace_id: wsId,
    egress: false,
    github_host: 'github.com',
    allow_http_git: false,
    mcp_tools: [],
  };
  await execLocalRunner(root, {
    type: 'workspace_harness_config',
    workspace_id: wsId,
    base64: Buffer.from(JSON.stringify(cfg)).toString('base64'),
    offset: 0,
    final: true,
  });
  await execLocalRunner(root, { type: 'workspace_harness_start', workspace_id: wsId, instance_id: instLive });
  t.after(async () => {
    await execLocalRunner(root, { type: 'workspace_harness_interrupt', workspace_id: wsId, mode: 'kill', instance_id: instLive }).catch(() => {});
  });

  const t0 = Date.now();
  setTimeout(() => {
    writeFileSync(join(agentDir, 'harness-stdout.bin'), 'WAKE_NOW\n');
  }, 60);
  const woken = await execLocalRunner(root, {
    type: 'workspace_harness_poll',
    workspace_id: wsId,
    offset: 0,
    instance_id: instLive,
    wait_ms: 900,
  });
  const elapsed = Date.now() - t0;
  assert.equal(Buffer.from(woken.result.stdout_base64, 'base64').toString('utf8'), 'WAKE_NOW\n');
  assert.ok(elapsed < 600, `expected early wakeup from wait_ms=900, took ${elapsed}ms`);
});

test('M2: manager executes workspace_harness_poll without SQLite/trajectory writes or 1-slot command contention, and redacts harness secrets in trajectories', async t => {
  const f = await managerFixture(t);
  const project = await f.projects.register('101');
  const generation = project.generation;
  const wsId = hex48();

  let cmdStarted, releaseCmd;
  const startedPromise = new Promise(r => { cmdStarted = r; });
  const releasePromise = new Promise(r => { releaseCmd = r; });

  f.docker.runner = async (_container, req) => {
    if (req.type === 'workspace_command') {
      cmdStarted();
      await releasePromise;
      return { ok: true, result: { exit_code: 0, output: 'done' } };
    }
    if (req.type === 'workspace_harness_poll') {
      return { ok: true, result: { state: 'running', stdout_base64: '', next_offset: 0, stdout_size: 0, has_more: false, token_requests: [], tool_requests: [], model_requests: [] } };
    }
    if (req.type === 'workspace_agent_poll') {
      return { ok: true, result: { state: 'running', offset: 0, events: [] } };
    }
    if (req.type === 'workspace_agent_runtime') {
      return { ok: true, result: { agent: 'pi', version: '1.4.0' } };
    }
    return { ok: true, result: { written: true } };
  };

  // Start a blocking workspace_command occupying the default parallel=1 slot.
  const longCmd = f.projects.operate('101', 'execute', {
    operation_id: hex48(),
    generation,
    request: { type: 'workspace_command', workspace_id: wsId, command: 'sleep 10' },
  });
  await startedPromise;

  // Run 5 workspace_harness_poll calls while the parallel=1 slot is busy: must complete immediately and write 0 operations/trajectories!
  const operations = async () => (await f.db.sql`SELECT count(*) AS n FROM operations`)[0].n, opsBefore = await operations();
  for (let i = 0; i < 5; i++) {
    const res = await f.projects.operate('101', 'execute', {
      operation_id: hex48(),
      generation,
      request: { type: 'workspace_harness_poll', workspace_id: wsId, offset: 0, wait_ms: 50 },
    });
    assert.equal(res.ok, true);
    assert.equal(res.result.state, 'running');
  }
  const opsAfterPolls = await operations();
  assert.equal(opsAfterPolls, opsBefore, 'workspace_harness_poll must not insert rows into manager operations table');
  // #1266: workspace_agent_poll and workspace_agent_runtime also skip manager operations/trajectories and slot contention.
  for (const pollReq of [
    { type: 'workspace_agent_poll', workspace_id: wsId, offset: 0 },
    { type: 'workspace_agent_runtime', workspace_id: wsId },
  ]) {
    const res = await f.projects.operate('101', 'execute', { operation_id: hex48(), generation, request: pollReq });
    assert.equal(res.ok, true);
  }
  assert.equal(await operations(), opsBefore, 'workspace_agent_poll and workspace_agent_runtime must not insert rows into manager operations table');

  releaseCmd();
  await longCmd;

  // Execute workspace_harness_config and workspace_agent_token containing sensitive run tokens and GitHub tokens:
  // verify manager trajectories redact base64 payloads and token fields on disk!
  const secretRunToken = 'rrt_' + '9'.repeat(48);
  const secretGhToken = 'ghs_super_secret_github_token_value';
  const cfgPayload = Buffer.from(JSON.stringify({ run_token: secretRunToken, model: 'claude' })).toString('base64');
  const tokPayload = Buffer.from(JSON.stringify({ token: secretGhToken })).toString('base64');

  await f.projects.operate('101', 'execute', {
    operation_id: hex48(),
    generation,
    request: { type: 'workspace_harness_config', workspace_id: wsId, base64: cfgPayload, offset: 0, final: true },
  });
  await f.projects.operate('101', 'execute', {
    operation_id: hex48(),
    generation,
    request: { type: 'workspace_agent_token', workspace_id: wsId, request_id: hex48(), base64: tokPayload },
  });
  await f.projects.trajectories.settle();

  // The ledger keeps the input's header and refs; the bodies are in the trajectory files checked below.
  const dbDump = JSON.stringify(await f.db.sql`SELECT input, input_ref, result_ref FROM operations`);
  assert.ok(!dbDump.includes(secretRunToken) && !dbDump.includes(cfgPayload));
  assert.ok(!dbDump.includes(secretGhToken) && !dbDump.includes(tokPayload));

  const trajFiles = await f.db.sql`SELECT path FROM trajectory_files`;
  assert.ok(trajFiles.length >= 1);
  for (const row of trajFiles) {
    const content = readFileSync(join(f.root, 'trajectories', row.path), 'utf8');
    assert.ok(!content.includes(secretRunToken), 'run_token must not leak into manager trajectory jsonl');
    assert.ok(!content.includes(cfgPayload), 'workspace_harness_config base64 must be redacted in manager trajectory');
    assert.ok(!content.includes(secretGhToken), 'GitHub token must not leak into manager trajectory jsonl');
    assert.ok(!content.includes(tokPayload), 'workspace_agent_token base64 must be redacted in manager trajectory');
  }
});

test('M5 & oversized tool requests: failed tool handler is never re-executed on subsequent polls, and >2 MiB tool request receives tool_request_too_large error reply', async t => {
  const root = mkdtempSync(join(tmpdir(), 'harness-m5-'));
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','org','github_app','1','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('r','org/repo','org','a')");
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt) VALUES('t1','r','task.request','running','test','{}',1)");

  // Part 1: Oversized (>2 MiB) tool request receives { error: 'tool_request_too_large' } and session continues cleanly!
  const oversizedCli = join(root, 'oversized-cli.mjs');
  writeFileSync(
    oversizedCli,
    `#!/usr/bin/env node
import { mkdirSync, writeFileSync, renameSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
const agentDir = join(process.cwd(), '..', 'agent');
mkdirSync(join(agentDir, 'tool-requests'), { recursive: true });
const id = 'a'.repeat(48);
const reqTmp = join(agentDir, 'tool-requests', id + '.tmp');
const reqJson = join(agentDir, 'tool-requests', id + '.json');
writeFileSync(reqTmp, JSON.stringify({ id, name: 'echo_tool', token: process.env.BOT_RUN_TOKEN, arguments: { huge: 'X'.repeat(2_200_000) } }));
renameSync(reqTmp, reqJson);
const replyPath = join(agentDir, 'tool-replies', id + '.json');
const deadline = Date.now() + 8000;
const timer = setInterval(() => {
  if (existsSync(replyPath)) {
    const reply = JSON.parse(readFileSync(replyPath, 'utf8'));
    process.stdout.write(JSON.stringify(reply) + '\\n');
    clearInterval(timer);
    process.exit(0);
  }
  if (Date.now() > deadline) {
    process.stdout.write('{"error":"timeout"}\\n');
    clearInterval(timer);
    process.exit(1);
  }
}, 25);
`,
    { mode: 0o755 },
  );

  let stdoutText = '';
  await withContainerHarnessSession(
    {
      store,
      task: copyGet(store, "SELECT * FROM tasks WHERE id='t1'"),
      redactor: new Redactor(),
      guard: async () => {},
      runAccess: makeRunAccess(),
      system: 'test',
      prompt: 'test',
      tools: [{ type: 'function', function: { name: 'echo_tool', description: 'echo', parameters: { type: 'object', properties: {} } } }],
      execute: async () => ({ ok: true }),
    },
    {
      cli: 'codex',
      model: 'gpt-5-codex',
      localWorkspaceRoot: root,
      pollWaitMs: 25,
      executableOverride: { executable: process.execPath, args: [oversizedCli], version: '0.166.0' },
    },
    new AbortController().signal,
    chunk => { stdoutText += chunk.toString('utf8'); },
    async session => session.waitExit(),
  );
  assert.deepEqual(JSON.parse(stdoutText.trim()), { error: 'tool_request_too_large' });

  // Part 2: M5 — A tool handler that rejects while its request file remains on disk is invoked ONCE and never re-dispatched!
  const failingCli = join(root, 'failing-cli.mjs');
  writeFileSync(
    failingCli,
    `#!/usr/bin/env node
import { mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
const agentDir = join(process.cwd(), '..', 'agent');
mkdirSync(join(agentDir, 'tool-requests'), { recursive: true });
const id = 'b'.repeat(48);
writeFileSync(join(agentDir, 'tool-requests', id + '.tmp'), JSON.stringify({ id, name: 'boom_tool', token: process.env.BOT_RUN_TOKEN, arguments: {} }));
renameSync(join(agentDir, 'tool-requests', id + '.tmp'), join(agentDir, 'tool-requests', id + '.json'));
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );

  let boomCalls = 0;
  await assert.rejects(
    withContainerHarnessSession(
      {
        store,
        task: copyGet(store, "SELECT * FROM tasks WHERE id='t1'"),
        redactor: new Redactor(),
        guard: async () => {},
        runAccess: makeRunAccess(),
        system: 'test',
        prompt: 'test',
        tools: [{ type: 'function', function: { name: 'boom_tool', description: 'boom', parameters: { type: 'object', properties: {} } } }],
        execute: async () => {
          boomCalls++;
          await delay(40);
          throw new TaskError('fatal_tool_explosion', 'failed', 'boom');
        },
      },
      {
        cli: 'codex',
        model: 'gpt-5-codex',
        localWorkspaceRoot: join(root, 'ws2'),
        pollWaitMs: 10,
        executableOverride: { executable: process.execPath, args: [failingCli], version: '0.166.0' },
      },
      new AbortController().signal,
      () => {},
      async session => session.waitExit(),
    ),
    { code: 'fatal_tool_explosion' },
  );
  assert.equal(boomCalls, 1, 'failing tool must execute at most once even while its request file stays on disk');
});

test('minor lifecycle fixes: createToolDispatch handles JSON null replies, Workspace.deliverCleanup bypasses cancelled guard, piHarness halts on abort, and prepareClaudeCode/prepareCodex pin executableOverride in volume mode', async t => {
  const root = mkdtempSync(join(tmpdir(), 'harness-minor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. createToolDispatch resolves JSON `null` immediately without mistaking it for a missing reply file.
  const dispatchDir = join(root, 'mailbox');
  const dispatch = createToolDispatch(dispatchDir, { pollMs: 10, timeoutMs: 1000 });
  const responder = (async () => {
    const reqDir = join(dispatchDir, 'tool-requests');
    const id = await waitFor(() => {
      if (!existsSync(reqDir)) return null;
      const f = readdirSync(reqDir).find(n => n.endsWith('.json'));
      return f ? f.slice(0, -5) : null;
    });
    mkdirSync(join(dispatchDir, 'tool-replies'), { recursive: true });
    writeFileSync(join(dispatchDir, 'tool-replies', `${id}.json`), 'null');
  })();
  const t0 = Date.now();
  const nullResult = await dispatch('nullable_tool', { a: 1 });
  await responder;
  assert.equal(nullResult, null);
  assert.ok(Date.now() - t0 < 500);

  // 2. Workspace.deliverCleanup delivers interrupt/reap to manager even after task guard throws task_cancelled.
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','org','github_app','1','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('101','org/repo','org','a')");
  const wsId = hex48();
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES('t1','101','task.request','cancelled','test','{}',1,1,?)", wsId);

  const delivered = [];
  const fakeManager = {
    async call(_method, _path, input) {
      delivered.push(input.request);
      return { ok: true, result: { interrupted: true } };
    },
  };
  const workspace = new Workspace(
    store,
    fakeManager,
    copyGet(store, "SELECT * FROM tasks WHERE id='t1'"),
    new Redactor(),
    async () => { throw new TaskError('task_cancelled', 'cancelled'); },
    () => {},
  );
  await assert.rejects(workspace.deliver({ type: 'workspace_harness_interrupt', mode: 'kill' }), { code: 'task_cancelled' });
  assert.equal(delivered.length, 0);
  const cleanupRes = await workspace.deliverCleanup({ type: 'workspace_harness_interrupt', mode: 'kill' });
  assert.equal(cleanupRes.interrupted, true);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].type, 'workspace_harness_interrupt');

  // 3. piHarness wires executionSignal abort directly to dispatcher.halt().
  const cancelAc = new AbortController();
  const piRunAccess = makeRunAccess();
  let polledCount = 0;
  const piWorkspace = new Workspace(
    store,
    {
      async call(_method, _path, input) {
        const type = input.request.type;
        if (type === 'workspace_agent_config') return { ok: true, result: { written: true } };
        if (type === 'workspace_agent_start') return { ok: true, result: { started: true } };
        if (type === 'workspace_agent_poll') {
          polledCount++;
          const toolId = 'f'.repeat(48);
          return {
            ok: true,
            result: {
              state: 'running',
              events: [],
              offset: 0,
              has_more: false,
              token_requests: [],
              model_requests: [],
              tool_requests: polledCount === 1 ? [{ id: toolId, name: 'slow_tool', arguments: {}, token: piRunAccess.token }] : [],
            },
          };
        }
        return { ok: true, result: { written: true } };
      },
    },
    copyGet(store, "SELECT * FROM tasks WHERE id='t1'"),
    new Redactor(),
    async () => {},
    () => {},
  );
  const piSession = roleHarness('pi').createSession(
    {
      store,
      task: copyGet(store, "SELECT * FROM tasks WHERE id='t1'"),
      redactor: new Redactor(),
      guard: async () => {},
      runAccess: piRunAccess,
      cancelSignal: cancelAc.signal,
      pi: { workspace: piWorkspace },
      system: 's',
      prompt: 'p',
      tools: [{ type: 'function', function: { name: 'slow_tool', description: 'slow', parameters: { type: 'object', properties: {} } } }],
      execute: async () => {
        cancelAc.abort(new TaskError('harness_cancelled', 'cancelled'));
        await delay(200);
        return { ok: true };
      },
    },
    { guard: async () => {}, model: { id: 'm1', model: 'test' }, request: async () => ({ value: {} }) },
  );
  await assert.rejects(piSession.run(), { code: 'harness_cancelled' });
  await piSession.close();

  // 4. prepareClaudeCode and prepareCodex pin executableOverride in volume mode so CLI upgrades after prepare do not switch mid-run.
  const toolsVol = join(root, 'agent-tools');
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  mkdirSync(join(toolsVol, 'node', '22.15.0', 'bin'), { recursive: true });
  writeFileSync(join(toolsVol, 'node', '22.15.0', 'bin', 'node'), '#!/bin/sh\necho v22.15.0\n', { mode: 0o755 });
  chmodSync(join(toolsVol, 'node', '22.15.0', 'bin', 'node'), 0o755);
  writeFileSync(join(toolsVol, 'node', '22.15.0', 'manifest.json'), JSON.stringify({
    schema: 'bot.agent-tools-node/1',
    version: '22.15.0',
    arch,
    sha256: 'a'.repeat(64),
  }));
  const writeVolumeCli = (cli, ver) => {
    const binName = cli === 'claude_code' ? 'claude' : 'codex';
    const verDir = join(toolsVol, cli, ver);
    mkdirSync(join(verDir, 'bin'), { recursive: true });
    const binPath = join(verDir, 'bin', binName);
    writeFileSync(binPath, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    chmodSync(binPath, 0o755);
    writeFileSync(join(verDir, 'manifest.json'), JSON.stringify({
      schema: 'bot.agent-tools/1',
      cli,
      version: ver,
      arch,
      libc: 'glibc',
      installed_at: new Date().toISOString(),
      container_executable: `/opt/agent-tools/${cli}/${ver}/bin/${binName}`,
      node_version: cli === 'claude_code' ? '22.15.0' : null,
      container_node_executable: cli === 'claude_code' ? '/opt/agent-tools/node/22.15.0/bin/node' : null,
      artifacts: [{
        role: cli === 'claude_code' ? 'native_binary' : 'static_binary',
        source_url: 'https://example.test/bin',
        sha256: 'a'.repeat(64),
        bytes: 16,
      }],
    }));
  };
  writeVolumeCli('claude_code', '2.1.310');
  writeVolumeCli('codex', '0.166.0');

  const prevToolsDir = process.env.BOT_AGENT_TOOLS_DIR;
  const prevClaudeCfg = process.env.BOT_CLAUDE_CODE_CONFIG;
  const prevCodexCfg = process.env.BOT_CODEX_CONFIG;
  process.env.BOT_AGENT_TOOLS_DIR = toolsVol;
  delete process.env.BOT_CLAUDE_CODE_CONFIG;
  delete process.env.BOT_CODEX_CONFIG;
  t.after(() => {
    if (prevToolsDir === undefined) delete process.env.BOT_AGENT_TOOLS_DIR; else process.env.BOT_AGENT_TOOLS_DIR = prevToolsDir;
    if (prevClaudeCfg !== undefined) process.env.BOT_CLAUDE_CODE_CONFIG = prevClaudeCfg;
    if (prevCodexCfg !== undefined) process.env.BOT_CODEX_CONFIG = prevCodexCfg;
  });

  await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m1','101','http://127.0.0.1:9/v1/messages','claude-sonnet-4-5',?,'now')",
    store.secrets.seal({ value: 'k' }, 'model:m1'));
  await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m2','101','http://127.0.0.1:9/v1/responses','gpt-5-codex',?,'now')",
    store.secrets.seal({ value: 'k' }, 'model:m2'));
  await seed(store, "INSERT INTO policies(repository_id,enabled,model_id) VALUES('101',1,'m1')");
  const baseSpec = {
    store,
    task: copyGet(store, "SELECT * FROM tasks WHERE id='t1'"),
    redactor: new Redactor(),
    guard: async () => {},
    system: 's',
    prompt: 'p',
    tools: [{ type: 'function', function: { name: 'finish', description: 'finish', parameters: { type: 'object', properties: {} } } }],
    finish: { name: 'finish', validate: v => v },
  };

  const prepClaude = await prepareClaudeCode(baseSpec);
  await seed(store, "UPDATE policies SET model_id='m2' WHERE repository_id='101'");
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES('t2','101','task.request','running','test','{}',1,1,?)", wsId);
  const prepCodex = await prepareCodex({ ...baseSpec, task: copyGet(store, "SELECT * FROM tasks WHERE id='t2'") });
  // Install newer compatible versions AFTER prepare:
  writeVolumeCli('claude_code', '2.1.319');
  writeVolumeCli('codex', '0.167.0');

  assert.equal(prepClaude.version, '2.1.310');
  assert.equal(prepClaude.command, '/opt/agent-tools/claude_code/2.1.310/bin/claude');
  assert.equal(prepCodex.version, '0.166.0');
  assert.equal(prepCodex.command, '/opt/agent-tools/codex/0.166.0/bin/codex');
});

test('login shells keep the CLI PATH after a Debian-style /etc/profile resets it (#1024)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'harness-login-path-'));
  const wsId = hex48();
  mkdirSync(join(root, 'tasks', wsId, 'repo'), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, 'project-notes'), { recursive: true, mode: 0o700 });
  t.after(async () => {
    await execLocalRunner(root, { type: 'reap', workspace_id: wsId }).catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  // Tools installed by the computer user (local mode: HOME is <workspace>/home), one in each user-level directory.
  const tools = { '.local/bin': 'pip-tool-1024', '.cargo/bin': 'cargo-tool-1024', '.npm-global/bin': 'npm-tool-1024' };
  for (const [dir, name] of Object.entries(tools)) {
    mkdirSync(join(root, 'home', dir), { recursive: true });
    writeFileSync(join(root, 'home', dir, name), `#!/bin/sh\nprintf ${name}-ran\n`, { mode: 0o755 });
  }
  // Stands in for Debian's /etc/profile, which a login shell reads before $HOME/.profile; the host's own is never used.
  const etcProfile = join(root, 'etc-profile');
  writeFileSync(etcProfile, 'PATH="/usr/local/bin:/usr/bin:/bin:/usr/local/games:/usr/games"\nexport PATH\n');
  const probe = `printf '%s\\n' "$PATH"; ${Object.values(tools).join('; ')}; echo; command -v gh; command -v node`;
  const cliScript = join(root, 'login-cli.mjs');
  writeFileSync(cliScript, `import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const login = (shell, script) => {
  try { return execFileSync(shell, ['-c', script + '; ' + ${JSON.stringify(probe)}, shell, process.env.FIXTURE_ETC_PROFILE], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\\n'); }
  catch (error) { return { error: String(error.stderr || error.message) }; }
};
writeFileSync(process.env.FIXTURE_LOGIN_MARKER, JSON.stringify({
  cliPath: process.env.PATH,
  sh: login('/bin/sh', '. "$1"; . "$HOME/.profile"'),
  bash: login('/bin/bash', '. "$1"; . "$HOME/.bash_profile"'),
  nested: login('/bin/sh', '. "$1"; . "$HOME/.profile"; . "$1"; . "$HOME/.profile"'),
}));
`);

  const instanceId = hex48(), marker = join(root, 'login.json');
  const config = {
    instance_id: instanceId, harness: 'codex', executable: process.execPath, executable_args: [cliScript],
    run_token: 'rrt_' + hex48(), model: 'gpt-5-codex', system_prompt: '', max_turns: 1, max_output_tokens: 1024,
    session_id: null, resume: false, session_key: 'default', state_workspace_id: wsId, egress: false,
    github_host: 'github.com', allow_http_git: false, mcp_tools: [],
    extra_env: { FIXTURE_ETC_PROFILE: etcProfile, FIXTURE_LOGIN_MARKER: marker },
  };
  const saved = await execLocalRunner(root, { type: 'workspace_harness_config', workspace_id: wsId,
    base64: Buffer.from(JSON.stringify(config)).toString('base64'), offset: 0, final: true });
  assert.equal(saved.ok, true);
  const started = await execLocalRunner(root, { type: 'workspace_harness_start', workspace_id: wsId, instance_id: instanceId });
  assert.equal(started.result?.started, true, JSON.stringify(started));
  const result = await waitFor(() => existsSync(marker) ? JSON.parse(readFileSync(marker, 'utf8')) : null, 10_000);

  const wrapperGh = join(root, 'tasks', wsId, 'agent', 'bin', 'gh');
  const cliPath = result.cliPath.split(':');
  // The CLI PATH itself: wrapper first, then Node (local mode adds the runner's own Node), then the user's tool directories.
  assert.equal(cliPath[0], dirname(wrapperGh));
  assert.ok(cliPath.includes(dirname(process.execPath)));
  // The user's tool directories come before the system directories. When Node itself lives in a system directory
  // (/usr/bin/node on #1024's host), the deduplicated CLI PATH has that one entry serve as the Node directory ahead
  // of the tools, so compare against the first system directory that is not the Node directory.
  const nodeBinDir = dirname(process.execPath);
  const systemDirIndex = Math.min(...['/usr/local/bin', '/usr/bin', '/bin'].filter(dir => dir !== nodeBinDir).map(dir => cliPath.indexOf(dir)));
  assert.ok(Object.keys(tools).every(dir => cliPath.indexOf(join(root, 'home', dir)) < systemDirIndex));
  for (const shell of ['sh', 'bash', 'nested']) {
    const lines = result[shell];
    assert.ok(Array.isArray(lines), `${shell}: ${lines?.error}`);
    // Same order as the CLI PATH; only the directories the system profile added follow it.
    assert.equal(lines[0], `${result.cliPath}:/usr/local/games:/usr/games`, shell);
    assert.equal(lines[1], Object.values(tools).map(name => `${name}-ran`).join(''), shell);
    assert.equal(lines[2], wrapperGh, shell);
    assert.equal(lines[3], process.execPath, shell);
  }
});

test('claude_code and codex preserve model capabilities.max_output_tokens when spec.maxOutputTokens is unset', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bot-harness-cap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const seenRequests = [];
  const upstream = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    seenRequests.push({ path: req.url, body });
    if (req.url.endsWith('/messages')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'resp_1', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 10, output_tokens: 5 } }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections(); }));

  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/cap','o','a')");
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt) VALUES('t1','101','task.request','running','cap test','{}',1)");
  await seed(store,
    'INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,?,?,?,?,?,?)',
    'm-claude', '101', `http://127.0.0.1:${upstream.address().port}/v1`, 'claude-sonnet-4-5-20250929', store.secrets.seal({ value: 'sk-claude-64k' }, 'model:m-claude'), 1, 'now',
  );
  await saveModelMetadata(store, 'm-claude', { interface_type: 'anthropic-messages', capabilities: { context_window: 200000, max_output_tokens: 65536, reasoning: true } });
  await seed(store,
    'INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,?,?,?,?,?,?)',
    'm-codex', '101', `http://127.0.0.1:${upstream.address().port}/v1`, 'gpt-5-codex-64k', store.secrets.seal({ value: 'sk-codex-64k' }, 'model:m-codex'), 1, 'now',
  );
  await saveModelMetadata(store, 'm-codex', { interface_type: 'openai-responses', capabilities: { context_window: 200000, max_output_tokens: 65536, reasoning: true } });
  const manager = new LocalManager('101', join(root, 'ws'));
  t.after(() => manager.recover());
  const env = await manager.call('PUT', '/v1/projects/101');
  const wsId = hex48();
  await seed(store, 'UPDATE tasks SET workspace_id=?,generation=? WHERE id=?', wsId, env.generation, 't1');
  const task = copyGet(store, "SELECT * FROM tasks WHERE id='t1'");
  const workspace = new Workspace(store, manager, task, new Redactor(), async () => {}, () => {});
  assert.equal((await workspace.call('init', { type: 'workspace_init' })).initialized, true);
  const finishTool = { type: 'function', function: { name: 'finish', description: 'finish', parameters: { type: 'object', properties: { ok: { type: 'boolean' } } } } };

  // 1. Claude Code (production platform-model path): verify CLAUDE_CODE_MAX_OUTPUT_TOKENS and gateway max_tokens both preserve 65536.
  const claudeMarker = join(root, 'claude-cap.json');
  const claudeCli = join(root, 'claude-cap-cli.mjs');
  writeFileSync(claudeCli, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
if (process.argv.includes('--version')) { console.log('2.1.319 (Claude Code)'); process.exit(0); }
const arg = k => process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : undefined;
const sid = arg('--resume') ?? arg('--session-id') ?? 's1';
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const m = JSON.parse(line);
  if (m.type !== 'user') continue;
  const r = await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ model: arg('--model'), max_tokens: Number(process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS), messages: [{ role: 'user', content: 'hi' }] }),
  });
  await r.text();
  writeFileSync(process.env.FIXTURE_CAP_MARKER, JSON.stringify({ envMax: process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, status: r.status }));
  process.stdout.write(JSON.stringify({ session_id: sid, type: 'system', subtype: 'init', model: arg('--model'), tools: ['mcp__bot__finish'], mcp_servers: [{ name: 'bot', status: 'connected' }] }) + '\\n');
  process.stdout.write(JSON.stringify({ session_id: sid, type: 'result', subtype: 'success', is_error: false, result: 'done', num_turns: 1 }) + '\\n');
  process.exit(0);
}
`, { mode: 0o755 });

  const claudeModel = openModel(store, copyGet(store, "SELECT * FROM models WHERE id='m-claude'"));
  const claudeSpec = {
    store, task, model: claudeModel, redactor: new Redactor(), guard: async () => {},
    runAccess: makeRunAccess(),
    roleWorkspace: workspace,
    containerOptions: {
      executableOverride: { executable: claudeCli, version: '2.1.319' },
      extraEnv: { FIXTURE_CAP_MARKER: claudeMarker },
    },
    runContext: () => ({ run_id: 'run-cap-claude', execution_context: { kind: 'writer', role: 'dev' } }),
    system: 'probe', prompt: 'probe', tools: [finishTool],
    finish: { name: 'finish', validate: v => v },
  };
  claudeSpec.harnessPreparation = await prepareClaudeCode(claudeSpec);
  await runClaudeCode(claudeSpec, new AbortController().signal, () => {}).catch(err => {
    if (!['claude_result_missing', 'claude_submission_missing', 'role_submission_required', 'claude_process_exited'].includes(err?.code)) throw err;
  });
  const claudeObserved = JSON.parse(readFileSync(claudeMarker, 'utf8'));
  assert.equal(claudeObserved.envMax, '65536', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS preserves model capability 65536');
  assert.equal(claudeObserved.status, 200);
  const claudeUpstream = seenRequests.find(r => r.path.endsWith('/messages'));
  assert.equal(claudeUpstream?.body?.max_tokens, 65536, 'gateway forwards max_tokens=65536 without clamping to 8192/32768');

  // 2. Codex (production platform-model path): verify gateway forwards max_output_tokens=65536 without clamping when spec.maxOutputTokens is unset.
  const codexCli = join(root, 'codex-cap-cli.mjs');
  writeFileSync(codexCli, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
if (process.argv.includes('--version')) { console.log('codex-cli 0.166.0'); process.exit(0); }
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    const r = await fetch(process.env.OPENAI_BASE_URL + '/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + process.env.OPENAI_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5-codex-64k', input: 'hi', max_output_tokens: 65536 }),
    });
    await r.text();
    process.exit(0);
  }
}
`, { mode: 0o755 });

  const codexModel = openModel(store, copyGet(store, "SELECT * FROM models WHERE id='m-codex'"));
  const codexSpec = {
    store, task, model: codexModel, redactor: new Redactor(), guard: async () => {},
    runAccess: makeRunAccess(),
    roleWorkspace: workspace,
    containerOptions: {
      executableOverride: { executable: codexCli, version: '0.166.0' },
    },
    runContext: () => ({ run_id: 'run-cap-codex', execution_context: { kind: 'writer', role: 'dev' } }),
    system: 'probe', prompt: 'probe', tools: [finishTool],
    finish: { name: 'finish', validate: v => v },
  };
  codexSpec.harnessPreparation = await prepareCodex(codexSpec);
  await runCodex(codexSpec, new AbortController().signal, () => {}).catch(err => {
    if (!['codex_result_missing', 'codex_submission_missing', 'role_submission_required', 'codex_connection_lost'].includes(err?.code)) throw err;
  });
  const codexUpstream = seenRequests.find(r => r.path.endsWith('/responses'));
  assert.equal(codexUpstream?.body?.max_output_tokens, 65536, 'Codex gateway forwards max_output_tokens=65536 without clamping');
});

test('task tool dispatch forwards the harness tool-call id beside the generated mailbox request id', async t => {
  const root = mkdtempSync(join(tmpdir(), 'harness-dispatch-call-id-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dispatch = createToolDispatch(root, { pollMs: 10, timeoutMs: 1000 });
  let observed = null;
  const responder = (async () => {
    const reqDir = join(root, 'tool-requests');
    for (let i = 0; i < 200 && !observed; i++) {
      if (existsSync(reqDir)) {
        const file = readdirSync(reqDir).find(name => name.endsWith('.json'));
        if (file) observed = JSON.parse(readFileSync(join(reqDir, file), 'utf8'));
      }
      if (!observed) await delay(5);
    }
    mkdirSync(join(root, 'tool-replies'), { recursive: true });
    writeFileSync(join(root, 'tool-replies', `${observed.id}.json`), JSON.stringify({ ok: true }));
  })();
  const result = await dispatch('delegate_role', { role: 'dev' }, { callId: 'pi-call-42' });
  await responder;
  assert.deepEqual(result, { ok: true });
  assert.match(observed.id, /^[a-f0-9]{48}$/);
  assert.equal(observed.call_id, 'pi-call-42');
  assert.notEqual(observed.id, observed.call_id);
});

test('withContainerHarnessSession retries transient manager_unavailable for workspace_agent_tool (single, multi-chunk, oversized) and workspace_agent_token, and stops on window expiry or abort/guard', async t => {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','org','github_app','1','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('r','org/repo','org','a')");
  const wsId = hex48();
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,workspace_id) VALUES('t-retry','r','task.request','running','retry test','{}',1,?)", wsId);

  const quickRetry = { windowMs: 60_000, delaysMs: [5, 10] };
  const makeFixture = (onRequest, extraSpec = {}) => {
    const logs = [];
    const task = { ...copyGet(store, "SELECT * FROM tasks WHERE id='t-retry'"), generation: 1 };
    const manager = {
      async call(_method, _path, input) {
        return onRequest(input.request, input.operation_id);
      },
    };
    const workspace = new Workspace(store, manager, task, new Redactor(), async () => {}, entry => logs.push(entry));
    const runAccess = makeRunAccess();
    const spec = {
      store,
      task,
      redactor: new Redactor(),
      guard: async () => {},
      runAccess,
      roleWorkspace: workspace,
      system: 'test',
      prompt: 'test',
      tools: [{ type: 'function', function: { name: 'big_tool', description: 'big', parameters: { type: 'object', properties: {} } } }],
      ...extraSpec,
    };
    return { spec, logs, runAccess };
  };

  // 1. Recovery: multi-chunk tool reply (fails at offset > 0 after runner wrote .tmp), oversized tool reply, and token reply.
  const root = mkdtempSync(join(tmpdir(), 'harness-mailbox-retry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const toolReqDir = join(root, 'agent', 'tool-requests');
  const tokReqDir = join(root, 'agent', 'token-requests');
  mkdirSync(toolReqDir, { recursive: true });
  mkdirSync(tokReqDir, { recursive: true });

  const bigToolId = '1'.repeat(48), oversizedId = '2'.repeat(48), tokId = '3'.repeat(48);
  for (const id of [bigToolId, oversizedId]) writeFileSync(join(toolReqDir, `${id}.json`), JSON.stringify({ id }));
  writeFileSync(join(tokReqDir, `${tokId}.json`), JSON.stringify({ id: tokId }));

  const bigImage = { type: 'image', mimeType: 'image/png', data: 'H'.repeat(RUNNER_TRANSFER_CHUNK_BYTES + 64 * 1024) };
  let instanceId = null;
  let droppedBigChunk1 = false, droppedOversized = false, droppedTok = 0;
  let completedAll = false;
  const toolChunkOffsets = [];

  const f1 = makeFixture(async req => {
    if (req.type === 'workspace_harness_config') return { ok: true, result: { written: true } };
    if (req.type === 'workspace_harness_start') { instanceId = req.instance_id; return { ok: true, result: { started: true, state: 'running', pid: 1234, instance_id: instanceId } }; }
    if (req.type === 'workspace_harness_poll') {
      const toolDone = [bigToolId, oversizedId].every(id => (req.known_tool_ids ?? []).includes(id));
      const tokDone = (req.known_token_ids ?? []).includes(tokId);
      if (completedAll && toolDone && tokDone) {
        return { ok: true, result: { state: 'completed', exit_code: 0, instance_id: instanceId, pid: 1234, stdout_base64: '', next_offset: 0, stdout_size: 0, has_more: false, tool_requests: [], token_requests: [] } };
      }
      return {
        ok: true,
        result: {
          state: 'running',
          instance_id: instanceId,
          pid: 1234,
          stdout_base64: '',
          next_offset: 0,
          stdout_size: 0,
          has_more: false,
          token_requests: tokDone ? [{ id: tokId, stub: true }] : [{ id: tokId, purpose: 'gh', token: f1.runAccess.token }],
          tool_requests: [
            toolDone ? { id: bigToolId, stub: true } : { id: bigToolId, name: 'big_tool', arguments: {}, token: f1.runAccess.token },
            toolDone ? { id: oversizedId, stub: true } : { id: oversizedId, oversized: true },
          ],
        },
      };
    }
    if (req.type === 'workspace_agent_tool') {
      const res = await agentOperation(req, root);
      if (req.request_id === bigToolId) {
        toolChunkOffsets.push([req.offset, req.final]);
        if (req.offset > 0 && !droppedBigChunk1) { droppedBigChunk1 = true; throw new HttpError(503, 'manager_unavailable'); }
        if (req.final) completedAll = true;
      }
      if (req.request_id === oversizedId && !droppedOversized) {
        droppedOversized = true;
        throw new HttpError(503, 'manager_unavailable');
      }
      return { ok: true, result: res };
    }
    if (req.type === 'workspace_agent_token') {
      const res = await agentOperation(req, root);
      if (droppedTok < 2) { droppedTok++; throw new HttpError(503, 'manager_unavailable'); }
      return { ok: true, result: res };
    }
    return { ok: true, result: { written: true } };
  }, {
    execute: async () => ({ ok: true }),
    takeToolImages: () => [bigImage],
    containerOptions: { githubReadScopes: () => [] },
  });

  const exit = await withContainerHarnessSession(
    f1.spec,
    { cli: 'codex', model: 'gpt-5-codex', pollWaitMs: 5, managerReadRetry: quickRetry, executableOverride: { executable: '/bin/true', version: '0.166.0' } },
    new AbortController().signal,
    () => {},
    session => session.waitExit(),
  );
  assert.equal(exit.state, 'completed');
  assert.deepEqual(toolChunkOffsets, [
    [0, false],
    [RUNNER_TRANSFER_CHUNK_BYTES, true],
    [0, false],
    [RUNNER_TRANSFER_CHUNK_BYTES, true],
  ]);
  const savedBig = JSON.parse(readFileSync(join(root, 'agent', 'tool-replies', `${bigToolId}.json`), 'utf8'));
  assert.equal(savedBig.__bot_tool_content, true);
  assert.deepEqual(savedBig.observation, { ok: true });
  assert.equal(savedBig.content[1].data, bigImage.data);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'agent', 'tool-replies', `${oversizedId}.json`), 'utf8')), { error: 'tool_request_too_large' });
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'agent', 'token-replies', `${tokId}.json`), 'utf8')), { error: 'github_read_token_not_allowed' });
  const retryLogs = f1.logs.filter(e => e.type === 'manager_retry');
  assert.equal(retryLogs.filter(e => e.operation === 'workspace_agent_tool').length, 2);
  assert.equal(retryLogs.filter(e => e.operation === 'workspace_agent_token').length, 2);

  // 2. Exceeding windowMs on workspace_agent_tool fails the session with execution_interrupted (waiting_environment).
  const failToolId = '4'.repeat(48);
  let inst2 = null;
  const f2 = makeFixture(async req => {
    if (req.type === 'workspace_harness_config') return { ok: true, result: { written: true } };
    if (req.type === 'workspace_harness_start') { inst2 = req.instance_id; return { ok: true, result: { started: true, state: 'running', pid: 2234, instance_id: inst2 } }; }
    if (req.type === 'workspace_harness_poll') {
      const seen = (req.known_tool_ids ?? []).includes(failToolId);
      return {
        ok: true,
        result: {
          state: 'running', instance_id: inst2, pid: 2234, stdout_base64: '', next_offset: 0, stdout_size: 0, has_more: false,
          token_requests: [],
          tool_requests: [seen ? { id: failToolId, stub: true } : { id: failToolId, name: 'big_tool', arguments: {}, token: f2.runAccess.token }],
        },
      };
    }
    if (req.type === 'workspace_agent_tool') throw new HttpError(503, 'manager_unavailable');
    return { ok: true, result: { written: true } };
  }, { execute: async () => ({ ok: true }) });

  await assert.rejects(
    withContainerHarnessSession(
      f2.spec,
      { cli: 'codex', model: 'gpt-5-codex', pollWaitMs: 5, managerReadRetry: { windowMs: 80, delaysMs: [10, 15] }, executableOverride: { executable: '/bin/true', version: '0.166.0' } },
      new AbortController().signal,
      () => {},
      session => session.waitExit(),
    ),
    err => err instanceof TaskError && err.code === 'execution_interrupted' && err.state === 'waiting_environment',
  );

  // 3. Aborting signal during a long backoff ends immediately without waiting out windowMs.
  const cancelToolId = '5'.repeat(48);
  const ac = new AbortController();
  const cancelErr = new TaskError('harness_cancelled', 'cancelled');
  let inst3 = null, cancelAttempts = 0;
  const f3 = makeFixture(async req => {
    if (req.type === 'workspace_harness_config') return { ok: true, result: { written: true } };
    if (req.type === 'workspace_harness_start') { inst3 = req.instance_id; return { ok: true, result: { started: true, state: 'running', pid: 3234, instance_id: inst3 } }; }
    if (req.type === 'workspace_harness_poll') {
      const seen = (req.known_tool_ids ?? []).includes(cancelToolId);
      return {
        ok: true,
        result: {
          state: 'running', instance_id: inst3, pid: 3234, stdout_base64: '', next_offset: 0, stdout_size: 0, has_more: false,
          token_requests: [],
          tool_requests: [seen ? { id: cancelToolId, stub: true } : { id: cancelToolId, name: 'big_tool', arguments: {}, token: f3.runAccess.token }],
        },
      };
    }
    if (req.type === 'workspace_agent_tool') {
      cancelAttempts++;
      setTimeout(() => ac.abort(cancelErr), 25);
      throw new HttpError(503, 'manager_unavailable');
    }
    return { ok: true, result: { written: true } };
  }, { execute: async () => ({ ok: true }) });

  const startCancel = Date.now();
  await assert.rejects(
    withContainerHarnessSession(
      f3.spec,
      { cli: 'codex', model: 'gpt-5-codex', pollWaitMs: 5, managerReadRetry: { windowMs: 60_000, delaysMs: [10_000] }, executableOverride: { executable: '/bin/true', version: '0.166.0' } },
      ac.signal,
      () => {},
      session => session.waitExit(),
    ),
    err => err === cancelErr,
  );
  assert.equal(cancelAttempts, 1);
  assert.ok(Date.now() - startCancel < 2000, `cancel waited ${Date.now() - startCancel} ms`);

  // 4. Failing spec.guard() during backoff stops retry immediately, and token agent_request_changed finishes cleanly.
  const guardToolId = '6'.repeat(48);
  let inst4 = null, guardAlive = true, guardAttempts = 0;
  const f4 = makeFixture(async req => {
    if (req.type === 'workspace_harness_config') return { ok: true, result: { written: true } };
    if (req.type === 'workspace_harness_start') { inst4 = req.instance_id; return { ok: true, result: { started: true, state: 'running', pid: 4234, instance_id: inst4 } }; }
    if (req.type === 'workspace_harness_poll') {
      const seen = (req.known_tool_ids ?? []).includes(guardToolId);
      return {
        ok: true,
        result: {
          state: 'running', instance_id: inst4, pid: 4234, stdout_base64: '', next_offset: 0, stdout_size: 0, has_more: false,
          token_requests: [],
          tool_requests: [seen ? { id: guardToolId, stub: true } : { id: guardToolId, name: 'big_tool', arguments: {}, token: f4.runAccess.token }],
        },
      };
    }
    if (req.type === 'workspace_agent_tool') {
      guardAttempts++;
      guardAlive = false;
      throw new HttpError(503, 'manager_unavailable');
    }
    return { ok: true, result: { written: true } };
  }, {
    execute: async () => ({ ok: true }),
    guard: async () => { if (!guardAlive) throw new TaskError('task_cancelled', 'cancelled'); },
  });

  const startGuard = Date.now();
  await assert.rejects(
    withContainerHarnessSession(
      f4.spec,
      { cli: 'codex', model: 'gpt-5-codex', pollWaitMs: 5, managerReadRetry: { windowMs: 60_000, delaysMs: [10_000] }, executableOverride: { executable: '/bin/true', version: '0.166.0' } },
      new AbortController().signal,
      () => {},
      session => session.waitExit(),
    ),
    err => err instanceof TaskError && err.code === 'task_cancelled',
  );
  assert.equal(guardAttempts, 1);
  assert.ok(Date.now() - startGuard < 2000, `guard failure waited ${Date.now() - startGuard} ms`);
});
