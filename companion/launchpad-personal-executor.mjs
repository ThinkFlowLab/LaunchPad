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
// A poll that answered with nothing waits this long before asking again.
const idleDelayMs = 1_000;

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
  constructor(status, code, detail) { super(code || `http_${status}`); this.status = status; this.code = code || `http_${status}`; this.detail = detail; }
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
  if (!response.ok) throw new ApiError(response.status, value.error, value.detail);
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
 * Kills the CLI's whole process tree, not only the process we spawned. The npm launcher sits between the companion
 * and the native Codex / Claude Code binary on Windows, and on Node builds without `process.execve` (18, 20); it
 * does not forward SIGKILL, so the binary would outlive an aborted turn by minutes. POSIX: the child is spawned
 * detached (its own process group, so the signal reaches every descendant); Windows: `taskkill /T /F` walks the tree.
 */
const killTree = child => {
  if (child.pid == null) return;
  if (process.platform === 'win32') { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); return; }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
};

/**
 * Runs one turn's prompt through the local CLI and reports its answer through `emit(text)`.
 * Codex: `codex exec --json` emits JSONL items; the agent's message is item.completed's agent_message text.
 * Claude Code: `claude -p --output-format stream-json --verbose` emits NDJSON; assistant events carry text and the
 * result event carries the final answer.
 * The prompt follows a `--` separator after every option: a turn that starts with `-` (a Markdown list, a dash)
 * is the prompt, not an option for the CLI to refuse. An `abort` on `signal` or the turn deadline kills the CLI's
 * whole process tree, so a fenced turn (stop, delete, reconnect) or a timeout never leaves the local CLI running.
 */
function runCli(harness, cliPath, prompt, emit, { timeoutMs = turnTimeoutMs, signal } = {}) {
  const command = cliPath ?? cliExecutable(harness);
  const args = harness === 'claude_code'
    ? ['-p', '--output-format', 'stream-json', '--verbose', '--', prompt]
    : ['exec', '--json', '--skip-git-repo-check', '--', prompt];
  return new Promise(resolve => {
    // detached (POSIX) puts the CLI in its own process group so killTree can take the whole tree down; windowsHide is
    // ignored on POSIX and required on Windows, where a detached child would otherwise open a console window per child.
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
    let stderr = '', timer = setTimeout(() => { killTree(child); resolve({ code: 'cli_timeout' }); }, timeoutMs);
    timer.unref?.();
    const onAbort = () => { killTree(child); };
    const finish = outcome => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(outcome); };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    child.on('error', error => finish(error.code === 'ENOENT' ? { code: 'cli_not_found' } : signal?.aborted ? { code: 'cli_stopped' } : { code: 'cli_error', reason: String(error.message) }));
    // Both pipes decode as one stream of text: a chunk boundary that falls inside a multi-byte character would
    // otherwise replace it with replacement characters, and an answer written in Chinese would arrive corrupted
    // (#56 review).
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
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

// One event carries one bounded piece of text: the server refuses an empty `delta`/`text`, caps them at 8,000 and
// 32,000 characters, and caps the whole request body at 64 KiB. A CLI answer is routinely longer than that, so what
// the device sends is split to fit instead of being refused. The byte budget is measured on the JSON-escaped text
// (a quote or a control character costs more than its own byte), which keeps every chunk inside the body cap while
// an ordinary answer still travels as one event.
const MAX_DELTA_CHARS = 8_000, MAX_TEXT_CHARS = 32_000, MAX_CHUNK_BYTES = 48_000;

const escapedSize = point => {
  const code = point.codePointAt(0);
  if (code === 0x22 || code === 0x5c) return 2; // " and \
  if (code < 0x20) return 6;                     // \u0000XX
  return Buffer.byteLength(point, 'utf8');
};

/** `value` as pieces that each fit one event: at most `maxChars` UTF-16 code units and `maxBytes` escaped bytes, never
 *  splitting a surrogate pair, and never producing an empty piece. The server measures `value.length`, which counts
 *  code units: an emoji is one code point and two units, so a piece counted in code points would be over the limit
 *  and the whole answer would be refused. */
function chunks(value, maxChars = MAX_TEXT_CHARS, maxBytes = MAX_CHUNK_BYTES) {
  const parts = [];
  let current = '', chars = 0, bytes = 0;
  for (const point of value) {
    const size = escapedSize(point);
    if (current && (chars + point.length > maxChars || bytes + size > maxBytes)) { parts.push(current); current = ''; chars = 0; bytes = 0; }
    current += point; chars += point.length; bytes += size;
  }
  if (current) parts.push(current);
  return parts;
}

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
      // Nothing to run. The server holds an idle poll — and a busy one, while this device's turn is still running —
      // open for its own timeout, so this delay only keeps a server that answers at once from being polled in a loop.
      await new Promise(resolve => setTimeout(resolve, idleDelayMs));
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
  let nextSeq = 1, chain = Promise.resolve(), fenced = false, rejected = null;
  const cancel = new AbortController();
  const stop = () => { if (!cancel.signal.aborted) cancel.abort(); };
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  /** `seq` is given only to settle a turn whose stream the server refused, at the seq it still expects. */
  const send = (type, fields = {}, seq) => {
    if (rejected && seq === undefined) return Promise.reject(new Error('turn rejected'));
    const at = seq ?? nextSeq++;
    const body = { epoch, lease_token: lease, seq: at, type, ...fields };
    const deliver = async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await call(server, token, `/personal-executors/turns/${id}/events`, { method: 'POST', body });
        } catch (error) {
          if (error instanceof ApiError && FENCED.has(error.code)) { fenced = true; stop(); throw error; }
          // A refused event never advanced the counter, so this one and every event after it can only conflict again.
          // Nothing is retried: the CLI is stopped and the turn is settled as failed at the seq the server still
          // expects (a 409 names it), instead of replaying a stream that can never be accepted (#56 review).
          if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
            const expected = Number(error.detail?.expected_seq);
            rejected = { code: error.code, seq: Number.isSafeInteger(expected) && expected > 0 ? expected : at };
            stop();
            throw error;
          }
          if (attempt >= 3) throw error;
          await pause(1000);
        }
      }
    };
    const result = chain.then(deliver);
    chain = result.catch(() => {}); // a fenced event ends its own delivery, never the queue behind it
    return result;
  };
  /** Ends the turn as failed, at the seq the server still expects when it refused this turn's stream. */
  const fail = async (code, reason) => {
    try { await send('failed', { code, ...(reason ? { reason: String(reason).slice(0, 400) } : {}) }, rejected ? rejected.seq : undefined); }
    catch { /* the turn is already fenced, refused or gone */ }
  };
  log(`turn ${id}: message received`);
  let heartbeat;
  let latest = '';
  try {
    // v1 turns are text-only. The console refuses a message that binds attachments before it is queued; a device that
    // still receives one says so instead of answering the words alone (#56 review).
    if (Array.isArray(input?.attachments) && input.attachments.length) {
      await fail('device_error', 'this turn carries console attachments, which a personal executor cannot read');
      log(`turn ${id}: refused (attachments)`);
      return;
    }
    const prompt = turnPrompt(input);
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
      else if (typeof event.text === 'string' && event.text) {
        latest = event.text;
        // What the CLI streams is split to fit one event; a piece that does not fit is never sent as one.
        for (const delta of chunks(event.text, MAX_DELTA_CHARS)) void send('text', { delta }).catch(() => {});
      }
    }, { signal: cancel.signal });
    if (fenced) { log(`turn ${id}: fenced by the server; the CLI stopped (${outcome.code})`); return; }
    if (rejected) { await fail('device_error', `the server refused an event of this turn (${rejected.code})`); log(`turn ${id}: refused (${rejected.code})`); return; }
    if (outcome.code !== 'ok') {
      await send('failed', { code: outcome.code, ...(outcome.reason ? { reason: outcome.reason } : {}) });
      log(`turn ${id}: CLI failed (${outcome.code})`);
      return;
    }
    // An answer the CLI never produced is a failed turn, not an empty reply (#56 review).
    const answer = typeof latest === 'string' ? latest : '';
    if (!answer.trim()) { await fail('cli_empty_answer', 'the CLI finished without an answer'); log(`turn ${id}: empty answer`); return; }
    // An answer that fits travels as one `completed`; a longer one as `answer` parts the server assembles.
    const parts = chunks(answer);
    if (parts.length === 1) await send('completed', { text: answer });
    else { for (const part of parts) await send('answer', { text: part }); await send('completed'); }
    log(`turn ${id}: answered (${answer.length} chars in ${parts.length} event${parts.length === 1 ? '' : 's'})`);
  } catch (error) {
    // The lease or epoch was lost mid-turn: the server already fenced the turn; say so and let the loop re-hello.
    if (error instanceof ApiError && FENCED.has(error.code)) {
      log(`turn ${id}: fenced by the server (${error.code})`);
      return;
    }
    if (fenced) { log(`turn ${id}: fenced by the server`); return; }
    if (rejected) { await fail('device_error', `the server refused an event of this turn (${rejected.code})`); log(`turn ${id}: refused (${rejected.code})`); return; }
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
export { call, runCli, parseCliLine, turnPrompt, checkCli, cliExecutable, cliVersion, ApiError, protocolVersion, runTurn, chunks };
