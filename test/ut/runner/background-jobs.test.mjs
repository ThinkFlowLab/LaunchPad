import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { command } from '../../../runner/command.mjs';
import { resolveWorkspaceCwd } from '../../../runner/paths.mjs';
import { extractCommandToolLog, normalizeNativeToolEvidence, observation } from '../../../dist/tasks/evidence.js';
import { publicText, Redactor } from '../../../runner/credential-redaction.mjs';
import {
  DEFAULT_MAX_BACKGROUND_JOBS,
  MAX_TAIL_BYTES,
  clearBackgroundJobState,
  consumeInterruptedBackgroundNotice,
  createBackgroundJobManager,
  isProcessGroupAlive,
  readLogTail,
} from '../../../runner/background-jobs.mjs';

const GiB = 1024 ** 3;
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('readLogTail respects UTF-8 multibyte boundaries, clamps tail_bytes, and redacts credentials', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-bg-tail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const token = 'ghp_' + 'Z'.repeat(36);
  const redactor = new Redactor();
  redactor.add('custom-secret-value-12345');
  const clean = text => publicText(text, redactor);

  const file = join(dir, 'output.log');
  const content = '前缀🚀'.repeat(40) + ` token=${token} secret=custom-secret-value-12345 结尾中文✅`;
  writeFileSync(file, content, 'utf8');

  // Slice right inside a 4-byte emoji / 3-byte CJK character: never emit U+FFFD replacement chars.
  const sliced = readLogTail(file, 95, clean);
  assert.equal(sliced.available, true);
  assert.equal(sliced.truncated, true);
  assert.ok(!sliced.tail.includes('\uFFFD'), `must not split UTF-8 codepoint: ${JSON.stringify(sliced.tail)}`);
  assert.ok(!sliced.tail.includes(token));
  assert.ok(!sliced.tail.includes('custom-secret-value-12345'));
  assert.match(sliced.tail, /\[REDACTED\]/);
  assert.ok(sliced.tail.endsWith('结尾中文✅'));

  // Trailing incomplete UTF-8 sequence (simulated concurrent mid-write) is trimmed cleanly.
  const partialFile = join(dir, 'partial.log');
  const validBuf = Buffer.from('hello 世界', 'utf8');
  writeFileSync(partialFile, Buffer.concat([validBuf, Buffer.from([0xe4, 0xb8])]));
  const partial = readLogTail(partialFile, 1024, clean);
  assert.equal(partial.tail, 'hello 世界');
  assert.ok(!partial.tail.includes('\uFFFD'));

  // tail_bytes = 0 returns empty tail without error.
  const zero = readLogTail(file, 0, clean);
  assert.equal(zero.tail, '');
  assert.equal(zero.bytes, 0);
  assert.equal(zero.truncated, true);

  // Oversized tail_bytes clamps to MAX_TAIL_BYTES.
  const hugeFile = join(dir, 'huge.log');
  writeFileSync(hugeFile, 'a'.repeat(MAX_TAIL_BYTES + 4096), 'utf8');
  const clamped = readLogTail(hugeFile, MAX_TAIL_BYTES * 4, clean);
  assert.equal(clamped.bytes, MAX_TAIL_BYTES);
  assert.equal(clamped.truncated, true);

  // Missing file degrades cleanly.
  const missing = readLogTail(join(dir, 'missing.log'), 1024, clean);
  assert.equal(missing.available, false);
  assert.equal(missing.tail, '');
});

test('command() merges env overrides safely and honors AbortSignal in foreground and background startup window', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-cmd-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const wsId = 'a'.repeat(48);
  const res = await command('printf "%s|%s|%s" "$CUSTOM_VAR" "$BOT_WORKSPACE_ID" "$GIT_TERMINAL_PROMPT"', dir, 10_000, {
    env: { CUSTOM_VAR: 'hello-env', UNDEF_VAR: undefined },
    workspaceId: wsId,
  });
  assert.equal(res.exit_code, 0);
  assert.equal(res.output, `hello-env|${wsId}|0`);

  // Already-aborted signal rejects without spawning.
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    command('echo never', dir, 10_000, { signal: preAborted.signal }),
    err => err.code === 'ABORT_ERR' || err.message === 'command_aborted',
  );

  // Foreground abort kills child process group promptly.
  const fgController = new AbortController();
  let spawnedPid = null;
  setTimeout(() => fgController.abort(), 120);
  await assert.rejects(
    command('sleep 30', dir, 10_000, { signal: fgController.signal, onSpawn: pid => { spawnedPid = pid; } }),
    err => err.code === 'ABORT_ERR' || err.message === 'command_aborted',
  );
  assert.ok(spawnedPid > 1);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(alive(spawnedPid), false, 'aborted foreground process must be killed');

  // Background startup-window abort kills process group before returning running.
  const bgController = new AbortController();
  let bgPid = null;
  setTimeout(() => bgController.abort(), 120);
  await assert.rejects(
    command('sleep 30', dir, 10_000, { keepBackground: true, backgroundDirectory: join(dir, 'logs'), signal: bgController.signal, onSpawn: pid => { bgPid = pid; } }),
    err => err.code === 'ABORT_ERR' || err.message === 'command_aborted',
  );
  assert.ok(bgPid > 1);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(alive(bgPid), false, 'aborted background process during startup window must be killed');
});

test('createBackgroundJobManager enforces concurrency limit 4, event-driven wait, graceful/forced stop, and resume notice', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-bg-mgr-'));
  const logsDir = join(dir, 'logs');
  const statePath = join(dir, 'state', 'background-jobs.json');
  const pidsPath = join(dir, 'agent', 'bg-pids.json');
  mkdirSync(logsDir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const redactor = new Redactor();
  const secret = 'ghp_' + 'S'.repeat(36);
  const mgr = createBackgroundJobManager({
    statePath,
    pidsPath,
    sessionId: 'sess-1',
    cleanText: text => publicText(text, redactor),
    stopGraceMs: 400,
  });
  assert.equal(mgr.maxActive, DEFAULT_MAX_BACKGROUND_JOBS);

  const startedPids = [];
  t.after(() => {
    for (const pid of startedPids) {
      try { process.kill(-pid, 'SIGKILL'); } catch {}
    }
  });

  const startBg = async (cmd, extra = {}) => {
    const acquired = mgr.acquireSlot();
    assert.ok(!acquired.error, JSON.stringify(acquired));
    const early = [];
    let jobId = null;
    let registered = false;
    const res = await command(cmd, dir, extra.timeoutMs ?? null, {
      keepBackground: true,
      backgroundDirectory: logsDir,
      backgroundDeadline: Boolean(extra.timeoutMs),
      onBackground: ev => {
        if (!registered) early.push(ev);
        else mgr.onBackgroundEvent(jobId, ev);
      },
    });
    assert.equal(res.running, true);
    startedPids.push(res.pid);
    const entry = mgr.register({ slot: acquired.slot, pid: res.pid, command: cmd, log_path: res.log_path });
    jobId = entry.job_id;
    registered = true;
    for (const ev of early) mgr.onBackgroundEvent(jobId, ev);
    return { job_id: jobId, ...res };
  };

  // Job 1: handles SIGTERM gracefully and prints shutdown line + secret that must be redacted.
  const j1 = await startBg(`trap 'echo "graceful-done ${secret}"; exit 0' TERM; echo "j1-started ${secret}"; while :; do sleep 0.1; done`);
  assert.equal(j1.job_id, 'bg_1');
  // Job 2: ignores SIGTERM (must escalate to SIGKILL after grace window).
  const j2 = await startBg(`trap '' TERM; echo "j2-stubborn"; sleep 30`);
  assert.equal(j2.job_id, 'bg_2');
  // Job 3: long sleep (tests wait timeout without killing + concurrency limit).
  const j4 = await startBg(`echo "j4-up"; sleep 30`);
  assert.equal(j4.job_id, 'bg_3');
  // Job 4: exits on its own in ~1.2s (started last so all 4 are guaranteed alive when checking limit 4).
  const j3 = await startBg(`echo "j3-working"; sleep 1.2; echo "j3-finished"`);
  assert.equal(j3.job_id, 'bg_4');

  // 5th concurrent job is rejected with active_jobs list.
  const denied = mgr.acquireSlot();
  assert.equal(denied.error.error, 'background_job_limit_reached');
  assert.equal(denied.error.limit, 4);
  assert.equal(denied.error.active_count, 4);
  assert.equal(denied.error.active_jobs.length, 4);

  // status redacts token in command and log tail.
  const st1 = mgr.status('bg_1');
  assert.equal(st1.running, true);
  assert.ok(!st1.command.includes(secret));
  assert.ok(!st1.tail.includes(secret));
  assert.match(st1.tail, /j1-started \[REDACTED\]/);

  // Persistence files exist with all 4 active jobs.
  const persistedState = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(persistedState.session_id, 'sess-1');
  assert.equal(persistedState.jobs.length, 4);
  const persistedPids = JSON.parse(readFileSync(pidsPath, 'utf8'));
  assert.equal(persistedPids.pids.length, 4);

  // wait with short timeout on bg_3 (j4) returns wait_timed_out=true and does NOT kill it.
  const wt4 = await mgr.wait(j4.job_id, { timeoutSeconds: 0.15 });
  assert.equal(wt4.running, true);
  assert.equal(wt4.wait_timed_out, true);
  assert.equal(isProcessGroupAlive(j4.pid), true);

  // Event-driven wait on bg_4 (j3) wakes up promptly when j3 exits (~1.2s, well below 10s).
  const waitStart = Date.now();
  const wt3 = await mgr.wait(j3.job_id, { timeoutSeconds: 10 });
  assert.ok(Date.now() - waitStart < 5000, 'wait must wake on IPC exit instead of waiting full timeout');
  assert.equal(wt3.running, false);
  assert.equal(wt3.status, 'exited');
  assert.equal(wt3.exit_code, 0);
  assert.match(wt3.tail, /j3-finished/);

  // Stopping bg_1 gracefully drains its trap output and returns forced=false.
  const stop1 = await mgr.stop(j1.job_id);
  assert.equal(stop1.stopped, true);
  assert.equal(stop1.forced, false);
  assert.equal(stop1.status, 'stopped');
  assert.match(stop1.tail, /graceful-done \[REDACTED\]/);
  assert.ok(!stop1.tail.includes(secret));
  assert.equal(isProcessGroupAlive(j1.pid), false);

  // Idempotent second stop returns already_stopped=true.
  const stop1Again = await mgr.stop(j1.job_id);
  assert.equal(stop1Again.already_stopped, true);
  assert.equal(stop1Again.status, 'stopped');

  // Stopping stubborn bg_2 escalates to SIGKILL and kills the process group.
  const stop2 = await mgr.stop(j2.job_id);
  assert.equal(stop2.stopped, true);
  assert.equal(stop2.forced, true);
  assert.equal(stop2.signal, 'SIGKILL');
  assert.equal(isProcessGroupAlive(j2.pid), false);

  // Snapshot before stopping j4 to test consumeInterruptedBackgroundNotice on resume.
  const stateBeforeResume = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.deepEqual(stateBeforeResume.jobs.map(j => j.job_id), [j4.job_id]);

  // Consume interrupted notice for mismatched session returns null and cleans up.
  writeFileSync(statePath, JSON.stringify({ ...stateBeforeResume, session_id: 'other-session' }));
  assert.equal(consumeInterruptedBackgroundNotice(statePath, pidsPath, 'sess-1'), null);

  // Consume interrupted notice for matching session returns English notice once, then null.
  writeFileSync(statePath, JSON.stringify(stateBeforeResume));
  const notice = consumeInterruptedBackgroundNotice(statePath, pidsPath, 'sess-1', text => publicText(text, redactor));
  assert.ok(notice);
  assert.match(notice.notice, new RegExp(j4.job_id));
  assert.match(notice.notice, /bash\(background: true\)/);
  assert.equal(consumeInterruptedBackgroundNotice(statePath, pidsPath, 'sess-1'), null, 'resume notice is consumed once');

  // wait aborted with 'maintenance_paused' wakes immediately with wait_interrupted=true and does NOT kill the job.
  const pauseAbort = new AbortController();
  setTimeout(() => pauseAbort.abort('maintenance_paused'), 80);
  const pauseWaitStart = Date.now();
  const pausedWait = await mgr.wait(j4.job_id, { timeoutSeconds: 60, signal: pauseAbort.signal });
  assert.ok(Date.now() - pauseWaitStart < 3000, 'maintenance_paused must wake wait immediately');
  assert.equal(pausedWait.running, true);
  assert.equal(pausedWait.wait_timed_out, false);
  assert.equal(pausedWait.wait_interrupted, true);
  assert.equal(pausedWait.interrupt_reason, 'maintenance_paused');
  assert.equal(isProcessGroupAlive(j4.pid), true, 'maintenance_paused interrupt must not kill the background job');

  // Clean up remaining j4.
  await mgr.stop(j4.job_id);
  assert.equal(mgr.list().active_count, 0);
  clearBackgroundJobState(statePath, pidsPath);
});

test('resolveWorkspaceCwd creates valid /workspace subdirectories and rejects traversal or symlinks', async t => {
  const base = mkdtempSync(join(tmpdir(), 'bot-cwd-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const outside = mkdtempSync(join(tmpdir(), 'bot-cwd-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));

  const resolvedRoot = await resolveWorkspaceCwd('/workspace', base);
  assert.equal(resolvedRoot, await resolveWorkspaceCwd(base, base));
  const sessionDir = await resolveWorkspaceCwd('/workspace/sessions/0123456789abcdef', base);
  assert.equal(sessionDir, join(resolvedRoot, 'sessions', '0123456789abcdef'));

  symlinkSync(outside, join(base, 'escape'));
  for (const bad of ['/etc', '/tmp', '/workspace/../etc', '/workspace/.runner-journal', '/workspace/.bot-bg', '/workspace/escape/sub']) {
    await assert.rejects(resolveWorkspaceCwd(bad, base), /invalid_path/, `must reject ${bad}`);
  }
});

test('normalizeNativeToolEvidence, extractCommandToolLog, and observation handle Pi native bash and file events accurately', () => {
  const bashOk = normalizeNativeToolEvidence({
    type: 'tool', phase: 'completed', name: 'bash',
    arguments: { command: 'npm test' },
    result: { content: [{ type: 'text', text: 'ok' }], details: { exit_code: 0, signal: null, timed_out: false, truncated: false } },
    isError: false,
  }, 'a'.repeat(40));
  assert.equal(bashOk.name, 'bash');
  assert.equal(bashOk.version, 'a'.repeat(40));
  assert.equal(bashOk.result.exit_code, 0);
  assert.equal(bashOk.result.output, 'ok');
  assert.equal(observation('task_history:1', bashOk.version, JSON.stringify(bashOk)).verified, true);

  const bashFail = normalizeNativeToolEvidence({
    type: 'tool', phase: 'completed', name: 'bash',
    arguments: { command: 'exit 2' },
    result: { content: [{ type: 'text', text: 'Command exited with code 2' }], details: { exit_code: 2, signal: null, timed_out: false } },
    isError: true,
  }, 'a'.repeat(40));
  assert.equal(observation('task_history:2', bashFail.version, JSON.stringify(bashFail)).verified, false);
  assert.equal(observation('task_log:3', 'v', JSON.stringify({
    type: 'tool', phase: 'completed', name: 'bash', arguments: { command: 'exit 2' },
    result: { content: [{ type: 'text', text: 'fail' }], details: { exit_code: 2 } }, isError: true,
  })).verified, false);

  // Unfinished, signal-killed, stopped, and timed-out commands must never be marked verified.
  assert.equal(observation('task_history:4', 'v', JSON.stringify({
    name: 'run_command', arguments: { command: 'kill -9 $$' },
    result: { exit_code: null, signal: 'SIGKILL', output: '' },
  })).verified, false, 'run_command killed by SIGKILL must not be verified');
  assert.equal(observation('task_history:5', 'v', JSON.stringify({
    name: 'run_command', arguments: { command: 'kill -9 $$' },
    result: { exit_code: null, output: '' },
  })).verified, false, 'run_command with exit_code null must not be verified');
  assert.equal(observation('task_history:6', 'v', JSON.stringify({
    name: 'run_command', arguments: { command: 'sleep 60', keep_background: true },
    result: { running: true, pid: 12345, log_path: '/tmp/bg.log', output: 'started' },
  })).verified, false, 'run_command keep_background still running must not be verified');
  const nativeBgRunning = normalizeNativeToolEvidence({
    type: 'tool', phase: 'completed', name: 'bash',
    arguments: { command: 'npm test', background: true },
    result: { content: [{ type: 'text', text: 'running' }], details: { job_id: 'bg_1', pid: 12345, running: true, log_path: '/tmp/bg_1.log', output: '' } },
    isError: false,
  }, 'a'.repeat(40));
  assert.equal(observation('task_history:7', nativeBgRunning.version, JSON.stringify(nativeBgRunning)).verified, false, 'native bash(background: true) still running must not be verified');
  const manageRunning = normalizeNativeToolEvidence({
    type: 'tool', phase: 'completed', name: 'manage_background',
    arguments: { action: 'status', job_id: 'bg_1' },
    result: { content: [{ type: 'text', text: 'running' }], details: { job_id: 'bg_1', status: 'running', running: true, exit_code: null, signal: null, timed_out: false } },
    isError: false,
  }, 'a'.repeat(40));
  assert.equal(observation('task_history:8', manageRunning.version, JSON.stringify(manageRunning)).verified, false, 'manage_background status still running must not be verified');
  const manageStoppedSigkill = normalizeNativeToolEvidence({
    type: 'tool', phase: 'completed', name: 'manage_background',
    arguments: { action: 'stop', job_id: 'bg_1' },
    result: { content: [{ type: 'text', text: 'stopped' }], details: { job_id: 'bg_1', status: 'stopped', running: false, stopped: true, exit_code: null, signal: 'SIGKILL', timed_out: false } },
    isError: false,
  }, 'a'.repeat(40));
  assert.equal(observation('task_history:9', manageStoppedSigkill.version, JSON.stringify(manageStoppedSigkill)).verified, false, 'manage_background stopped with SIGKILL must not be verified');
  const manageTimedOut = normalizeNativeToolEvidence({
    type: 'tool', phase: 'completed', name: 'manage_background',
    arguments: { action: 'status', job_id: 'bg_1' },
    result: { content: [{ type: 'text', text: 'timed out' }], details: { job_id: 'bg_1', status: 'timed_out', running: false, exit_code: null, signal: null, timed_out: true } },
    isError: false,
  }, 'a'.repeat(40));
  assert.equal(observation('task_history:10', manageTimedOut.version, JSON.stringify(manageTimedOut)).verified, false, 'manage_background timed_out must not be verified');
  const manageExitedOk = normalizeNativeToolEvidence({
    type: 'tool', phase: 'completed', name: 'manage_background',
    arguments: { action: 'wait', job_id: 'bg_1' },
    result: { content: [{ type: 'text', text: 'done' }], details: { job_id: 'bg_1', status: 'exited', running: false, exit_code: 0, signal: null, timed_out: false } },
    isError: false,
  }, 'a'.repeat(40));
  assert.equal(observation('task_history:11', manageExitedOk.version, JSON.stringify(manageExitedOk)).verified, true, 'manage_background exited 0 must be verified');

  // Results without exit semantics (file reads/writes) keep verified=true unless errored.
  const nativeRead = normalizeNativeToolEvidence({
    type: 'tool', phase: 'completed', name: 'read',
    arguments: { path: 'src/index.ts' },
    result: { content: [{ type: 'text', text: 'export const x = 1;' }] },
    isError: false,
  }, 'a'.repeat(40));
  assert.equal(observation('task_history:12', nativeRead.version, JSON.stringify(nativeRead)).verified, true, 'native read without exit_code remains verified');
  const nativeReadErr = normalizeNativeToolEvidence({
    type: 'tool', phase: 'completed', name: 'read',
    arguments: { path: 'missing.ts' },
    result: { content: [{ type: 'text', text: 'ENOENT' }] },
    isError: true,
  }, 'a'.repeat(40));
  assert.equal(observation('task_history:13', nativeReadErr.version, JSON.stringify(nativeReadErr)).verified, false, 'errored native read must not be verified');

  const startedIgnored = normalizeNativeToolEvidence({ type: 'tool', phase: 'started', name: 'bash', arguments: { command: 'echo hi' } });
  assert.equal(startedIgnored, null);

  assert.equal(extractCommandToolLog({ type: 'tool', phase: 'started', name: 'bash', arguments: { command: 'echo hi' } }), null);
  const cmdLog = extractCommandToolLog({
    type: 'tool', phase: 'completed', name: 'bash',
    arguments: { command: 'echo hi' },
    result: { content: [{ type: 'text', text: 'hi' }], details: { exit_code: 0, timed_out: false } },
    isError: false,
  });
  assert.deepEqual({ command: cmdLog.command, exit_code: cmdLog.exit_code, timed_out: cmdLog.timed_out, error: cmdLog.error }, {
    command: 'echo hi', exit_code: 0, timed_out: false, error: null,
  });
});

test('pi-entry native bash triggers disk_full failure and terminates session when volume runs full', async t => {
  const base = mkdtempSync(join(tmpdir(), 'bot-pi-bash-diskfull-'));
  const root = join(base, 'tasks', 'a'.repeat(48));
  const dir = join(root, 'agent');
  mkdirSync(join(root, 'repo'), { recursive: true });
  mkdirSync(dir, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const entryUrl = pathToFileURL(resolve('runner/pi-entry.mjs')).href;
  const fixtureUrl = pathToFileURL(resolve('test/fixtures/pi-session.mjs')).href;
  const diskRealUrl = pathToFileURL(resolve('runner/disk.mjs')).href;

  // Stub disk.mjs so watchVolume reports a full work volume on the failed bash command,
  // while keeping real runner/command.mjs and runner/pi-entry.mjs native bash execution!
  const fakeDisk = join(base, 'fake-disk.mjs');
  writeFileSync(fakeDisk, `
    export * from ${JSON.stringify(diskRealUrl)};
    export function volume() { return { free_bytes: 0, total_bytes: ${100 * GiB}, full: true, low: true }; }
    export function watchedVolume() { return { free_bytes: 0, total_bytes: ${100 * GiB}, full: true, low: true }; }
    export function watchVolume() {
      const s = { free_bytes: 0, total_bytes: ${100 * GiB}, full: true, low: true };
      return {
        stop() {},
        mark(result) {
          if (!result.running && result.exit_code !== 0) return { ...result, disk_full: { free_bytes: 0, lowest_free_bytes: 0, total_bytes: s.total_bytes } };
          return result;
        },
      };
    }
  `);
  const fakePi = join(base, 'fake-pi.mjs');
  writeFileSync(fakePi, `
    export * from ${JSON.stringify(fixtureUrl)};
    export class DefaultResourceLoader {
      async reload() {}
      getExtensions() { return { extensions: [], errors: [], runtime: {} }; }
      getSkills() { return { skills: [], diagnostics: [] }; }
      getPrompts() { return { prompts: [], diagnostics: [] }; }
      getThemes() { return { themes: [], diagnostics: [] }; }
      getAgentsFiles() { return { agentsFiles: [] }; }
    }
    export function createCodingTools() { return []; }
    export async function createAgentSession({ customTools }) {
      const messages = [];
      let subscriber;
      return {
        session: {
          messages,
          isStreaming: false,
          agent: { state: { model: {}, tools: customTools }, convertToLlm: async v => v },
          subscribe(cb) { subscriber = cb; },
          abort() {},
          dispose() {},
          getLastAssistantText: () => '{"summary":"should not finish"}',
          async prompt(input) {
            const calls = JSON.parse(input);
            for (const [i, c] of calls.entries()) {
              const tool = customTools.find(item => item.name === c.name);
              const res = await tool.execute(String(i), c.args);
              if (res?.terminate) return;
            }
          },
        },
      };
    }
  `);
  const hooks = join(base, 'hooks.mjs');
  writeFileSync(hooks, `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === '@earendil-works/pi-coding-agent') return { url: ${JSON.stringify(pathToFileURL(fakePi).href)}, shortCircuit: true };
        if (specifier === './disk.mjs' && (context.parentURL === ${JSON.stringify(entryUrl)} || context.parentURL.endsWith('/runner/command.mjs'))) {
          return { url: ${JSON.stringify(pathToFileURL(fakeDisk).href)}, shortCircuit: true };
        }
        return next(specifier, context);
      },
    });
  `);

  // Answer ensure_workspace tool-request in background loop so native bash proceeds immediately.
  const reqDir = join(dir, 'tool-requests');
  const repDir = join(dir, 'tool-replies');
  const responder = setInterval(() => {
    try {
      mkdirSync(repDir, { recursive: true });
      for (const name of readdirSync(reqDir)) {
        if (!name.endsWith('.json')) continue;
        const id = name.slice(0, -5);
        const replyPath = join(repDir, id + '.json');
        if (!existsSync(replyPath)) writeFileSync(replyPath, JSON.stringify({ ready: true }));
      }
    } catch {}
  }, 20);
  t.after(() => clearInterval(responder));

  const config = {
    system: 'test',
    prompt: JSON.stringify([{ name: 'bash', args: { command: 'exit 1' } }]),
    tools: [],
    control_tools: [],
    workspace_id: 'a'.repeat(48),
    native_workspace_id: 'a'.repeat(48),
    native_access: { workspace: 'write', fileTools: 'none', commands: true, network: false, github: { repository: null, scopes: [] } },
    model_gateway_url: 'http://127.0.0.1:1',
    run_token: 'test-token-123456',
  };
  writeFileSync(join(dir, 'input.json'), JSON.stringify(config));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ state: 'running', pid: process.pid, boot: 'test' }));

  await new Promise((resolveDone, rejectDone) => {
    execFile(process.execPath, ['--import', hooks, resolve('runner/pi-entry.mjs'), root], {
      env: { PATH: process.env.PATH, HOME: base, BOT_LOCAL_EXECUTION: 'true', BOT_LOCAL_WORKSPACE: base, BOT_RUNNER_TEST_ROOT: base },
      timeout: 15_000,
    }, err => {
      if (err) rejectDone(err);
      else resolveDone();
    });
  });

  const finalState = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
  assert.equal(finalState.state, 'failed');
  assert.equal(finalState.error, 'disk_full');
  assert.match(finalState.detail, /^bash exit 1:.*volume ran full/);
});
