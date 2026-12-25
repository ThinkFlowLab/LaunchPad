#!/usr/bin/env node
// launchpad-personal-executor — the companion process of the personal local harness (#56).
//
// Runs on the user's own machine next to their locally installed and logged-in Codex / Claude Code CLI. Pairs with
// the launchpad control plane through a one-time code printed by the console, then long-polls for web
// management-assistant turns, runs each turn's message through the local CLI, and streams the reply back as turn
// events. Plain Node.js (>= 18), no npm dependencies: only child_process, fs, and global fetch.
//
//   node launchpad-personal-executor.mjs pair  --server https://launchpad.example --token <pairing-code>
//   node launchpad-personal-executor.mjs run
//   node launchpad-personal-executor.mjs unpair
//
// v1 runs text-only turns: the CLI answers the message's text with no platform context, and the companion does not
// call the platform's tool proxy or attachments routes — the protocol reserves them for a later version. Device
// tokens live in ~/.launchpad-personal-executor.json; treat that file like a login.
import { spawn, spawnSync } from 'node:child_process';
import { readFile, writeFile, rename, chmod } from 'node:fs/promises';
import { homedir } from 'node:os';
import { argv, env, exit } from 'node:process';
import { pathToFileURL } from 'node:url';

const configPath = () => `${homedir()}/.launchpad-personal-executor.json`;
const protocolVersion = 1;
// The turn lease is 45s and renewed by events; this keeps one alive while a CLI thinks silently.
const heartbeatMs = 15_000;
// One turn overall: a CLI that cannot finish in this is reported as timed out.
const turnTimeoutMs = 10 * 60_000;

const usage = `launchpad-personal-executor — run your local Codex / Claude Code for the web management assistant.

Commands:
  pair   --server <url> --token <code> [--harness codex|claude_code] [--cli-path <path>]
         Consume the console's one-time pairing code and save the device token.
  run    [--harness codex|claude_code] [--cli-path <path>]
         Poll for turns and run them (loop until stopped; Ctrl-C exits safely).
  unpair Remove the saved device token from this machine (revoke the device in the console too).

Environment: LAUNCHPAD_URL, LAUNCHPAD_TOKEN (the saved token), LAUNCHPAD_HARNESS.`;

const arg = name => {
  const index = argv.indexOf('--' + name);
  return index > 0 && index + 1 < argv.length ? argv[index + 1] : undefined;
};
const log = line => console.log(`[personal-executor] ${line}`);

class ApiError extends Error {
  constructor(status, code) { super(code || `http_${status}`); this.status = status; this.code = code || `http_${status}`; }
}

async function call(server, token, path, { method = 'GET', body, query, timeoutMs = 60_000 } = {}) {
  const url = new URL(path, server);
  for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, String(value));
  const response = await fetch(url, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const value = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, value.error);
  return value;
}

async function readConfig() {
  try { return JSON.parse(await readFile(configPath(), 'utf8')); }
  catch { return {}; }
}
async function writeConfig(config) {
  const path = configPath();
  // The file holds a login-equivalent bearer token: it is created 0600, and a temp file an earlier crashed run left
  // behind is tightened before the rename makes it the live token.
  await writeFile(path + '.tmp', JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  await chmod(path + '.tmp', 0o600).catch(() => {});
  await rename(path + '.tmp', path);
}

// ---- The local CLI ---------------------------------------------------------------------------------------------

const cliExecutable = harness => harness === 'claude_code' ? 'claude' : 'codex';

/** Whether the CLI is installed at all; says why not, for the pairing check and turn failures. */
function checkCli(harness, cliPath) {
  const result = spawnSync(cliPath ?? cliExecutable(harness), ['--version'], { stdio: 'ignore', timeout: 15_000 });
  return result.error?.code === 'ENOENT' ? { ok: false, code: 'cli_not_found' } : { ok: true };
}

function cliVersion(harness, cliPath) {
  const out = spawnSync(cliPath ?? cliExecutable(harness), ['--version'], { encoding: 'utf8', timeout: 15_000 });
  return String(out.stdout || '').trim().slice(0, 120) || 'unknown';
}

/**
 * Runs one turn's prompt through the local CLI and reports its answer through `emit(text)`.
 * Codex: `codex exec --json` emits JSONL items; the agent's message is item.completed's agent_message text.
 * Claude Code: `claude -p --output-format stream-json --verbose` emits NDJSON; assistant events carry text and the
 * result event carries the final answer.
 * An `abort` on `signal` kills the child at once: the turn was fenced (stop, delete, reconnect) and the CLI must
 * not keep running to its timeout (#56 review F5).
 */
function runCli(harness, cliPath, prompt, emit, { timeoutMs = turnTimeoutMs, signal } = {}) {
  const command = cliPath ?? cliExecutable(harness);
  const args = harness === 'claude_code'
    ? ['-p', prompt, '--output-format', 'stream-json', '--verbose']
    : ['exec', '--json', '--skip-git-repo-check', prompt];
  return new Promise(resolve => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '', timer = setTimeout(() => { child.kill('SIGKILL'); resolve({ code: 'cli_timeout' }); }, timeoutMs);
    timer.unref?.();
    const onAbort = () => { child.kill('SIGKILL'); };
    const finish = outcome => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(outcome); };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    child.on('error', error => finish(error.code === 'ENOENT' ? { code: 'cli_not_found' } : signal?.aborted ? { code: 'cli_stopped' } : { code: 'cli_error', reason: String(error.message) }));
    child.stderr.on('data', chunk => { stderr += chunk; if (stderr.length > 8_000) stderr = stderr.slice(-8_000); });
    let buffer = '';
    child.stdout.on('data', chunk => {
      buffer += chunk;
      for (;;) {
        const split = buffer.indexOf('\n');
        if (split < 0) break;
        const line = buffer.slice(0, split).trim();
        buffer = buffer.slice(split + 1);
        if (line) emit(parseCliLine(harness, line));
      }
    });
    child.on('close', exitCode => {
      if (signal?.aborted) return finish({ code: 'cli_stopped' });
      const tail = stderr.trim();
      if (exitCode === 0) return finish({ code: 'ok' });
      // Both CLIs refuse to run without a login; their words differ, so does ours.
      if (/login|auth|credential|api key|sign in/i.test(tail)) return finish({ code: 'cli_login_required', reason: tail.slice(-400) });
      if (/not found|command not found|enoent/i.test(tail)) return finish({ code: 'cli_not_found', reason: tail.slice(-400) });
      finish({ code: 'cli_error', reason: tail.slice(-400) });
    });
  });
}

/** One stdout line of either CLI as { text } to stream, { final } when it is the answer, or null. */
function parseCliLine(harness, line) {
  let value;
  try { value = JSON.parse(line); } catch { return null; }
  if (harness === 'claude_code') {
    if (value.type === 'assistant' && Array.isArray(value.message?.content))
      return { text: value.message.content.filter(part => part.type === 'text').map(part => part.text).join('') };
    if (value.type === 'result' && typeof value.result === 'string') return { final: value.result };
    return null;
  }
  if (value.type === 'item.completed' && value.item?.type === 'agent_message' && typeof value.item?.text === 'string')
    return { final: value.item.text };
  if (value.type === 'item.started' && value.item?.type === 'agent_message' && typeof value.item?.text === 'string')
    return { text: value.item.text };
  return null;
}

// ---- The turn loop ---------------------------------------------------------------------------------------------

async function pair() {
  const server = arg('server') ?? env.LAUNCHPAD_URL;
  const token = arg('token') ?? env.LAUNCHPAD_PAIRING_TOKEN;
  if (!server || !token) { console.error(usage); exit(2); }
  let host;
  try { host = new URL(server).origin; } catch { console.error(`--server is not a URL: ${server}`); exit(2); }
  const harness = arg('harness') ?? env.LAUNCHPAD_HARNESS ?? 'codex';
  if (!['codex', 'claude_code'].includes(harness)) { console.error(`unknown harness: ${harness}`); exit(2); }
  const cli = checkCli(harness, arg('cli-path'));
  if (!cli.ok) { console.error(`the ${harness} CLI is not installed on this machine (${cli.code}); install and log in to it first`); exit(1); }
  const result = await call(host, null, '/personal-executors/pair', {
    method: 'POST',
    // The harness the device actually runs is stated at pairing, so the server row and every later turn payload
    // carry it; a mismatch between the console's guess and this machine's real CLI is corrected here.
    body: { pairing_token: token, harness, cli_version: cliVersion(harness, arg('cli-path')), protocol_version: protocolVersion },
  });
  await writeConfig({ server: host, token: result.token, device_id: result.device_id, harness });
  log(`paired as device ${result.device_id}; token saved to ${configPath()}`);
}

async function run() {
  const config = await readConfig();
  const server = arg('server') ?? env.LAUNCHPAD_URL ?? config.server;
  const token = env.LAUNCHPAD_TOKEN ?? config.token;
  const harness = arg('harness') ?? env.LAUNCHPAD_HARNESS ?? config.harness ?? 'codex';
  const cliPath = arg('cli-path');
  if (!server || !token) { console.error('no saved device token: run the pair command first'); exit(2); }
  const cli = checkCli(harness, cliPath);
  if (!cli.ok) { console.error(`the ${harness} CLI is not installed (${cli.code})`); exit(1); }

  let epoch = 0, stopped = false;
  process.on('SIGINT', () => { stopped = true; log('stopping after this poll; no turn is interrupted'); });
  process.on('SIGTERM', () => { stopped = true; });

  for (;;) {
    if (stopped) return;
    try {
      if (!epoch) {
        const hello = await call(server, token, '/personal-executors/hello', {
          method: 'POST', body: { cli_version: cliVersion(harness, cliPath), protocol_version: protocolVersion },
        });
        epoch = hello.epoch;
        log(`connected (device ${config.device_id ?? ''}, epoch ${epoch}, tools documented: ${(hello.tools ?? []).join(', ')})`);
      }
      const poll = await call(server, token, '/personal-executors/turns', { query: { epoch }, timeoutMs: 40_000 });
      if (poll.turn) {
        await runTurn(server, token, harness, cliPath, poll.turn, epoch);
        continue; // Ask for the next turn at once; the server holds this poll open when none is queued.
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.code === 'executor_epoch_stale') { epoch = 0; continue; }
      if (error instanceof ApiError && error.status === 401) { console.error('the device token no longer works (revoked or re-paired): run pair again'); exit(1); }
      log(`poll failed (${error.code ?? error.message}); retrying in 5s`);
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }
}

/** Codes the server answers when the turn is gone (fenced, stopped, deleted, revoked) and the CLI must stop. */
const FENCED = new Set(['executor_lease_lost', 'executor_epoch_stale', 'executor_turn_not_active', 'executor_turn_not_found', 'executor_unauthorized']);

/** One claimed turn: run the CLI, stream text, keep the lease alive, report the outcome. */
async function runTurn(server, token, harness, cliPath, turn, epoch) {
  const { id, lease_token: lease, input } = turn;
  // Events are serialized: each logical event takes its seq when it is created and keeps the exact same body across
  // retries, and no two posts are ever in flight at once. A lost response therefore replays the same seq — the
  // server's idempotent ack — instead of renumbering the stream, and streamed text cannot race on the counter
  // (#56 review F2).
  let nextSeq = 1, chain = Promise.resolve(), fenced = false;
  const cancel = new AbortController();
  const stop = () => { if (!cancel.signal.aborted) cancel.abort(); };
  const send = (type, fields = {}) => {
    const seq = nextSeq++;
    const body = { epoch, lease_token: lease, seq, type, ...fields };
    const deliver = async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await call(server, token, `/personal-executors/turns/${id}/events`, { method: 'POST', body });
        } catch (error) {
          if (error instanceof ApiError && FENCED.has(error.code)) { fenced = true; stop(); throw error; }
          if (attempt >= 3) throw error;
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
      }
    };
    const result = chain.then(deliver);
    chain = result.catch(() => {}); // a fenced event ends its own delivery, never the queue behind it
    return result;
  };
  log(`turn ${id}: message received`);
  const prompt = turnPrompt(input);
  let heartbeat;
  let latest = '';
  try {
    await send('started');
    // The heartbeat is the cancellation path (#56 review F5): a stop or a conversation delete on the platform
    // answers it with a fencing 409, which kills the local CLI instead of holding it to the timeout.
    heartbeat = setInterval(() => {
      void call(server, token, '/personal-executors/heartbeat', { method: 'POST', body: { epoch, lease_token: lease } })
        .catch(error => {
          if (error instanceof ApiError && FENCED.has(error.code)) { fenced = true; stop(); }
        });
    }, heartbeatMs);
    heartbeat.unref?.();
    const outcome = await runCli(harness, cliPath, prompt, event => {
      if (!event) return;
      if (typeof event.final === 'string') latest = event.final;
      else if (typeof event.text === 'string' && event.text) { latest = event.text; void send('text', { delta: event.text }).catch(() => {}); }
    }, { signal: cancel.signal });
    if (fenced) { log(`turn ${id}: fenced by the server; the CLI stopped (${outcome.code})`); return; }
    if (outcome.code !== 'ok') {
      await send('failed', { code: outcome.code, ...(outcome.reason ? { reason: outcome.reason } : {}) });
      log(`turn ${id}: CLI failed (${outcome.code})`);
      return;
    }
    await send('completed', { text: latest });
    log(`turn ${id}: answered (${latest.length} chars)`);
  } catch (error) {
    // The lease or epoch was lost mid-turn: the server already fenced the turn; say so and let the loop re-hello.
    if (error instanceof ApiError && FENCED.has(error.code)) {
      log(`turn ${id}: fenced by the server (${error.code})`);
      return;
    }
    if (fenced) { log(`turn ${id}: fenced by the server`); return; }
    try { await send('failed', { code: 'device_error', reason: String(error.message).slice(0, 400) }); } catch { /* fenced already */ }
    log(`turn ${id}: failed (${error.code ?? error.message})`);
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    stop(); // release the abort listener even on the success path
  }
}

/** The message as a prompt: plain text as-is; a structured query or command is shown as JSON for the CLI to read. */
function turnPrompt(input) {
  if (typeof input?.content === 'string' && input.content.trim()) return input.content;
  if (input?.query !== undefined) return `The user submitted a structured management query. Answer it from what you know, or say what you would need:\n${JSON.stringify(input.query)}`;
  if (input?.command !== undefined) return `The user submitted a structured management command. Describe what it would do and any risks, but do not claim to have run it:\n${JSON.stringify(input.command)}`;
  return 'The user sent an empty message. Ask what they meant to ask.';
}

async function unpair() {
  await writeConfig({});
  log(`removed ${configPath()}; revoke the device in the console too`);
}

const command = argv[2];
// Tests import this module for its pure pieces (the CLI line parser, the prompt builder, the protocol client); the
// command dispatch runs only when this file is the program Node started.
if (import.meta.url === pathToFileURL(argv[1] ?? '').href) {
  if (command === 'pair') await pair();
  else if (command === 'run') await run();
  else if (command === 'unpair') await unpair();
  else { console.error(usage); exit(command ? 2 : 0); }
}

// The units the companion's own tests drive: the CLI protocol adapters and the HTTP client they speak through.
export { call, runCli, parseCliLine, turnPrompt, checkCli, cliExecutable, cliVersion, ApiError, protocolVersion };
