import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, runCli, parseCliLine, turnPrompt, checkCli, ApiError } from '../../../companion/launchpad-personal-executor.mjs';

// The companion process (#56) is a zero-dependency Node script the user runs next to their local Codex / Claude Code
// CLI. These tests hold its two adapters: the CLI output formats it parses into turn events, and the HTTP protocol it
// speaks with the control plane. The fake CLIs are executable shell scripts, so no real codex or claude is needed.

// An executable that behaves like one CLI for the arguments the companion passes it.
const fakeCli = (directory, name, script) => {
  const path = join(directory, name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
};

const directory = () => mkdtempSync(join(tmpdir(), 'personal-executor-cli-'));

test('one stdout line of either CLI becomes a stream event, a final answer, or nothing', () => {
  // Codex `exec --json`: the agent message starts streaming and completes as the answer.
  assert.deepEqual(parseCliLine('codex', '{"type":"item.started","item":{"type":"agent_message","text":"思考中"}}'), { text: '思考中' });
  assert.deepEqual(parseCliLine('codex', '{"type":"item.completed","item":{"type":"agent_message","text":"最终答案"}}'), { final: '最终答案' });
  assert.equal(parseCliLine('codex', '{"type":"item.completed","item":{"type":"reasoning","text":"内部"}}'), null);
  // Claude Code `-p --output-format stream-json`: assistant blocks stream, the result event is the answer.
  assert.deepEqual(parseCliLine('claude_code', '{"type":"assistant","message":{"content":[{"type":"text","text":"第一段"},{"type":"text","text":"第二段"}]}}'), { text: '第一段第二段' });
  assert.deepEqual(parseCliLine('claude_code', '{"type":"result","result":"回答完成"}'), { final: '回答完成' });
  // Anything else — tool events, progress, non-JSON noise — is not a turn event.
  assert.equal(parseCliLine('claude_code', '{"type":"system","subtype":"init"}'), null);
  assert.equal(parseCliLine('codex', 'not json at all'), null);
  assert.equal(parseCliLine('claude_code', ''), null);
});

test('a turn becomes a prompt: plain text stays itself, structured input is shown as what it is', () => {
  assert.equal(turnPrompt({ content: '  看看任务状态  ' }), '  看看任务状态  ');
  assert.ok(turnPrompt({ query: { operation: 'get_task' } }).includes('management query'));
  assert.ok(turnPrompt({ query: { operation: 'get_task' } }).includes('"operation":"get_task"'));
  assert.ok(turnPrompt({ command: { operation: 'task.pause' } }).includes('Describe what it would do'));
  assert.ok(turnPrompt({}).includes('empty message'));
});

test('a successful CLI run streams its lines and reports ok; its failures name their own cause', async () => {
  const dir = directory();
  try {
    const ok = fakeCli(dir, 'codex-ok', [
      'if [ "$1" = "--version" ]; then echo "codex-cli fake 1.0"; exit 0; fi',
      'echo \'{"type":"item.started","item":{"type":"agent_message","text":"正在读取"}}\'',
      'echo \'{"type":"item.completed","item":{"type":"agent_message","text":"任务在等待环境"}}\'',
    ].join('\n'));
    assert.deepEqual(checkCli('codex', ok), { ok: true });
    const events = [];
    const outcome = await runCli('codex', ok, '看看任务', event => events.push(event));
    assert.deepEqual(outcome, { code: 'ok' });
    assert.deepEqual(events, [{ text: '正在读取' }, { final: '任务在等待环境' }]);

    // A CLI that refuses without a login names the fix the user can make.
    const login = fakeCli(dir, 'codex-login', 'echo "please run codex login first" >&2\nexit 1');
    assert.deepEqual(await runCli('codex', login, 'x', () => {}), { code: 'cli_login_required', reason: 'please run codex login first' });
    // Any other nonzero exit is a plain CLI error with its stderr tail.
    const broken = fakeCli(dir, 'codex-broken', 'echo "boom" >&2\nexit 3');
    assert.deepEqual(await runCli('codex', broken, 'x', () => {}), { code: 'cli_error', reason: 'boom' });
    // A missing executable is its own case, the one pairing checks for up front.
    assert.deepEqual(await runCli('codex', join(dir, 'missing'), 'x', () => {}), { code: 'cli_not_found' });
    assert.deepEqual(checkCli('codex', join(dir, 'missing')), { ok: false, code: 'cli_not_found' });
    // A CLI that never finishes is killed at the turn's deadline instead of hanging the device.
    const stuck = fakeCli(dir, 'codex-stuck', 'sleep 30');
    assert.deepEqual(await runCli('codex', stuck, 'x', () => {}, { timeoutMs: 200 }), { code: 'cli_timeout' });

    // The prompt follows a `--` separator in both CLIs: a turn that starts with `-` (a Markdown list) is a prompt,
    // not an option, and the stand-ins record exactly the argument list each CLI received.
    const argsFile = join(dir, 'cli-args.txt');
    const record = script => fakeCli(dir, script.name, [
      'if [ "$1" = "--version" ]; then echo "codex-cli fake 1.0"; exit 0; fi',
      `printf '%s\\n' "$@" > "${argsFile}"`,
      script.answer,
    ].join('\n'));
    await runCli('codex', record({ name: 'codex-args', answer: 'echo \'{"type":"item.completed","item":{"type":"agent_message","text":"完成"}}\'' }), '- 看看任务列表', () => {});
    assert.deepEqual(readFileSync(argsFile, 'utf8').trim().split('\n'), ['exec', '--json', '--skip-git-repo-check', '--', '- 看看任务列表']);
    await runCli('claude_code', record({ name: 'claude-args', answer: 'echo \'{"type":"result","result":"完成"}\'' }), '- 看看任务列表', () => {});
    assert.deepEqual(readFileSync(argsFile, 'utf8').trim().split('\n'), ['-p', '--output-format', 'stream-json', '--verbose', '--', '- 看看任务列表']);

    // An npm-launcher stand-in: the process the companion spawns only waits, while a grandchild does the real work.
    // A kill that reaches only the direct child leaves the grandchild holding the pipes open — the run below would
    // sit at the launcher's `wait` for the whole `sleep 30` instead of settling at once, and the worker would stay
    // alive. That is the shape Windows and execve-less Node see with the real launcher every time.
    const pidFile = join(dir, 'grandchild.pid');
    const worker = fakeCli(dir, 'codex-worker', 'sleep 30');
    const launcher = fakeCli(dir, 'codex-launcher', [
      'if [ "$1" = "--version" ]; then echo "codex-cli fake 1.0"; exit 0; fi',
      `"${worker}" &`,
      `echo $! > "${pidFile}"`,
      'wait',
    ].join('\n'));
    const waitDead = pid => new Promise((resolve, reject) => {
      const started = Date.now();
      const probe = () => {
        try { process.kill(pid, 0); } catch { return resolve(); }
        if (Date.now() - started > 5_000) return reject(new Error(`grandchild ${pid} is still alive`));
        setTimeout(probe, 50);
      };
      probe();
    });
    const readPid = async () => {
      for (let i = 0; i < 100; i++) {
        try { const pid = Number(readFileSync(pidFile, 'utf8').trim()); if (pid > 0) return pid; } catch { /* not written yet */ }
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      throw new Error('grandchild pid never appeared');
    };

    // A fenced turn (stop, delete, reconnect) kills the CLI tree at once: the device does not keep a child running
    // to its timeout after the server already answered the turn is gone.
    const cancelled = new AbortController();
    const run = runCli('codex', launcher, 'x', () => {}, { signal: cancelled.signal });
    const workerPid = await readPid();
    const started = Date.now();
    await new Promise(resolve => setTimeout(resolve, 150));
    cancelled.abort();
    assert.deepEqual(await run, { code: 'cli_stopped' });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 3_000, `abort should settle at once, took ${elapsed}ms`);
    await waitDead(workerPid);
    // The timeout path kills the tree too: it must not report cli_timeout while the CLI keeps running.
    const timed = runCli('codex', launcher, 'x', () => {}, { timeoutMs: 250 });
    const workerPid2 = await readPid();
    assert.deepEqual(await timed, { code: 'cli_timeout' });
    await waitDead(workerPid2);
    // An already-aborted signal never lets the child start working.
    const dead = new AbortController(); dead.abort();
    assert.deepEqual(await runCli('codex', launcher, 'x', () => {}, { signal: dead.signal }), { code: 'cli_stopped' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a character split across two stdout chunks arrives whole: the CLI output is decoded as one stream', async () => {
  const dir = directory();
  try {
    // One JSONL line whose answer holds a three-byte character, written so that the boundary between the two writes
    // falls inside that character — the case a per-chunk decode replaces with replacement characters.
    const text = '前面的' + '长' + '后面的';
    const line = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } });
    const cut = Buffer.byteLength(line.slice(0, line.indexOf('长')), 'utf8') + 1;
    const path = join(dir, 'codex-split');
    writeFileSync(path, `#!/usr/bin/env node
const bytes = Buffer.from(${JSON.stringify(line + '\n')}, 'utf8');
process.stdout.write(bytes.subarray(0, ${cut}));
setTimeout(() => process.stdout.write(bytes.subarray(${cut})), 120);
`, { mode: 0o755 });
    chmodSync(path, 0o755);
    const events = [];
    assert.deepEqual(await runCli('codex', path, 'x', event => events.push(event)), { code: 'ok' });
    assert.deepEqual(events, [{ final: text }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the protocol client maps the control plane answers: values through, errors with their code', async () => {
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      if (req.url === '/personal-executors/turns/turn-1/events' && req.method === 'POST') {
        // What the device sent is what the server saw: bearer, content type, and the JSON body.
        assert.equal(req.headers.authorization, 'Bearer device-token');
        assert.equal(req.headers['content-type'], 'application/json');
        assert.equal(JSON.parse(raw).seq, 7);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ expected_seq: 8 }));
        return;
      }
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'executor_epoch_stale' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.deepEqual(await call(base, 'device-token', '/personal-executors/turns/turn-1/events', { method: 'POST', body: { epoch: 3, seq: 7, type: 'text', delta: 'hi' } }), { expected_seq: 8 });
    // A control-plane refusal arrives as its own error object, code and status intact.
    await assert.rejects(() => call(base, 'device-token', '/personal-executors/hello', { method: 'POST', body: {} }),
      error => error instanceof ApiError && error.status === 409 && error.code === 'executor_epoch_stale');
  } finally { server.close(); server.closeAllConnections(); }
});
