import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, mkdirSync, openSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { maskedStream } from './command-output.mjs';
import { INLINE_ARGV_COMMAND_LIMIT } from './command-policy.mjs';

function openScriptFd(command) {
  const dir = process.env.TMPDIR || '/tmp';
  mkdirSync(dir, { recursive: true });
  const scriptPath = join(dir, `.bot-bg-cmd-${randomBytes(12).toString('hex')}.sh`);
  const wfd = openSync(scriptPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(wfd, command, 'utf8');
  } finally {
    closeSync(wfd);
  }
  try {
    return openSync(scriptPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } finally {
    try { unlinkSync(scriptPath); } catch {}
  }
}

// The detached logger must keep draining both streams even when the owning session disconnects.
let activeChild = null;
process.on('SIGTERM', () => {
  // Stay alive while the child finishes draining shutdown output on SIGTERM; a follow-up SIGKILL terminates the group.
  if (!activeChild) { process.exit(143); return; }
  setTimeout(() => {
    try {
      if (activeChild && activeChild.exitCode === null && activeChild.signalCode === null) activeChild.kill('SIGTERM');
    } catch {}
  }, 50).unref();
});

process.once('message', ({ command, secrets, notify, deadline }) => {
  const send = message => { if (process.connected) process.send(message, () => {}); };
  let child;
  if (Buffer.byteLength(command, 'utf8') <= INLINE_ARGV_COMMAND_LIMIT) {
    child = spawn('/bin/sh', ['-c', command], { env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } else {
    let scriptFd;
    try {
      scriptFd = openScriptFd(command);
      child = spawn('/bin/sh', ['/dev/fd/3'], { env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', scriptFd] });
    } catch (error) {
      writeSync(2, String(error?.message || error));
      send({ type: 'exit', code: 127, signal: null });
      if (process.connected) process.disconnect();
      return;
    } finally {
      if (scriptFd !== undefined) closeSync(scriptFd);
    }
  }
  activeChild = child;
  let tail = '', warned = false, reported = false;
  const report = (code, signal) => {
    if (reported) return;
    reported = true;
    send({ type: 'exit', code, signal, tail });
  };
  // Only an explicit timeout on a monitored command limits the lifetime of its process group.
  const timer = deadline ? setTimeout(() => {
    if (reported) return;
    reported = true;
    const killGroup = () => { try { process.kill(-process.pid, 'SIGKILL'); } catch {} };
    if (process.connected) process.send({ type: 'timeout', tail }, killGroup);
    else killGroup();
  }, Math.max(1, deadline - Date.now())) : null;
  for (const stream of [child.stdout, child.stderr]) {
    let prefix = '';
    const masked = maskedStream(secrets, text => {
      writeSync(1, text);
      if (!notify || reported) return;
      tail = (tail + text).slice(-2000);
      if (warned) return;
      const sample = prefix + text;
      prefix = sample.slice(-16);
      const match = /\b(?:error|fatal|panic|failed)\b/i.exec(sample);
      if (match) {
        warned = true;
        const start = Math.max(0, match.index - 200);
        send({ type: 'keyword', tail: sample.slice(start, start + 2000) });
      }
    });
    stream.on('data', masked.data); stream.on('end', masked.end);
  }
  child.on('exit', (code, signal) => {
    clearTimeout(timer);
    // Allow pipes to drain, but do not wait indefinitely for descendants holding a descriptor.
    if (notify) setTimeout(() => report(code, signal), 100).unref();
    else report(code, signal);
  });
  child.on('error', error => { writeSync(2, String(error.message)); report(127, null); });
  child.on('close', (code, signal) => {
    clearTimeout(timer);
    report(code, signal);
    if (process.connected) process.disconnect();
  });
});
