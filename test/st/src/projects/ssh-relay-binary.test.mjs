import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ssh2 from 'ssh2';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { sshAccess } from '../../../../dist/projects/ssh-access.js';
import { createWebhookProxy } from '../../../../webhook/main.mjs';
import { SshAgentBroker } from '../../../../runner/ssh-agent.mjs';
import { publicKeyLine, renderSshConfig } from '../../../../runner/ssh-config.mjs';

const runnerDir = fileURLToPath(new URL('../../../../runner', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
const requireRelayBinary = process.env.BOT_REQUIRE_RELAY_BINARY === '1' || process.env.BOT_REQUIRE_RELAY_BINARY === 'true';

function genSshEd25519() {
  for (;;) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519');
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error) && !(ssh2.utils.parseKey(pair.public) instanceof Error)) return pair.private;
  }
}

async function startSshServer(t, { hostKey = genSshEd25519(), users }) {
  const seen = { commands: [], connections: 0 };
  const activeClients = new Set();
  const server = new ssh2.Server({ hostKeys: [hostKey] }, client => {
    seen.connections++;
    activeClients.add(client);
    client.on('close', () => activeClients.delete(client));
    client.on('error', () => {});
    client.on('authentication', ctx => {
      const verifier = users[ctx.username];
      if (verifier && ctx.method === 'publickey' && ctx.key.data.equals(verifier.getPublicSSH())
        && (!ctx.signature || verifier.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true)) {
        return ctx.accept();
      }
      ctx.reject(['publickey']);
    });
    client.on('ready', () => {
      client.on('session', accept => {
        const session = accept();
        session.on('exec', (acceptExec, _reject, info) => {
          seen.commands.push(info.command);
          const stream = acceptExec();
          stream.write(`relayed:${info.command}\n`);
          stream.exit(0);
          stream.end();
        });
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolveClose => {
    for (const c of activeClients) {
      try { c.end(); } catch {}
      try { c._sock?.destroy(); } catch {}
    }
    activeClients.clear();
    const timer = setTimeout(resolveClose, 3_000);
    timer.unref?.();
    server.close(() => { clearTimeout(timer); resolveClose(); });
  }));
  const fingerprint = 'SHA256:' + createHash('sha256').update(ssh2.utils.parseKey(hostKey).getPublicSSH()).digest('base64').replace(/=+$/, '');
  return { port: server.address().port, fingerprint, seen };
}

function runShell(cmd, env, timeoutMs = 30_000) {
  return new Promise(resolveDone => {
    const child = spawn('/bin/sh', ['-c', cmd], { env, detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', settled = false;
    const finish = code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveDone({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      try { child.kill('SIGKILL'); } catch {}
      finish(124);
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', err => { stderr += `${err?.message || err}\n`; finish(127); });
    child.on('close', code => finish(code));
    runShell.last = child;
  });
}

function findGoBinary() {
  for (const candidate of [process.env.GO_BIN, 'go', '/usr/local/go/bin/go']) {
    if (!candidate) continue;
    try {
      execFileSync(candidate, ['version'], { stdio: 'ignore' });
      return candidate;
    } catch {}
  }
  return null;
}

function getGoTestEnv() {
  // The test runner gives every set an ephemeral HOME. Keep only Go's
  // content-addressed compiler cache across runs in this worktree. The test
  // result cache stays disabled (-count=1) and binaries/state are still private.
  const GOCACHE = process.env.GOCACHE || resolve(repoRoot, '.tmp', 'go-relay-build');
  return { ...process.env, CGO_ENABLED: '0', GOCACHE };
}

test('Go relay unit test suite passes when go toolchain is available', { timeout: 120_000 }, t => {
  const goBin = findGoBinary();
  if (!goBin) {
    if (requireRelayBinary) {
      assert.fail('BOT_REQUIRE_RELAY_BINARY=1 requires a go toolchain on PATH');
    }
    t.skip('go compiler is unavailable on this host');
    return;
  }
  const run = spawnSync(goBin, ['test', '-v', '-count=1', './...'], {
    cwd: resolve(repoRoot, 'relay'),
    env: getGoTestEnv(),
    encoding: 'utf8',
    timeout: 90_000,
  });
  assert.equal(run.status, 0, `go test failed (status=${run.status}):\n${run.stdout}\n${run.stderr}`);
});

test('real compiled Go bot-ssh-relay binary pairs, persists policy & metrics, preserves policy across reissue/stale-env reconnect, supports online add/reset round-trip to 127.0.0.1:22, tunnels OpenSSH, and exits on revoke', { timeout: 120_000 }, async t => {
  let relayBin = process.env.BOT_RELAY_TEST_BIN || '';
  let buildDir = null;
  let stateDir = null;
  let stateFile = null;
  const spawnedChildren = [];

  const runRelayCmd = (args, extraEnv = {}, timeoutMs = 30_000) => new Promise(resolveDone => {
    const child = spawn(relayBin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...extraEnv },
    });
    let stdout = '', stderr = '', settled = false;
    const finish = status => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveDone({ status, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(124);
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', err => { stderr += `${err?.message || err}\n`; finish(127); });
    child.on('close', status => finish(status));
  });

  // Register a single ordered cleanup hook FIRST (node:test runs t.after in registration order):
  // stop foreground children and the background daemon BEFORE deleting stateDir or buildDir,
  // and before harness/proxy/SSH server teardown closes sockets.
  t.after(async () => {
    for (const child of spawnedChildren) {
      try { child.kill('SIGKILL'); } catch {}
    }
    if (relayBin && stateFile && existsSync(relayBin) && existsSync(stateFile)) {
      await runRelayCmd(['stop', '--state', stateFile]);
    }
    if (stateDir) {
      try { rmSync(stateDir, { recursive: true, force: true }); } catch {}
    }
    if (buildDir) {
      try { rmSync(buildDir, { recursive: true, force: true }); } catch {}
    }
  });

  if (!relayBin) {
    const goBin = findGoBinary();
    if (!goBin) {
      if (requireRelayBinary) {
        assert.fail('BOT_REQUIRE_RELAY_BINARY=1 requires either BOT_RELAY_TEST_BIN or a go toolchain on PATH');
      }
      t.skip('go compiler and BOT_RELAY_TEST_BIN are unavailable on this host');
      return;
    }
    buildDir = mkdtempSync(join(tmpdir(), 'go-relay-bin-'));
    relayBin = join(buildDir, 'bot-ssh-relay');
    const build = spawnSync(goBin, ['build', '-o', relayBin, '.'], {
      cwd: resolve(repoRoot, 'relay'),
      env: getGoTestEnv(),
      encoding: 'utf8',
      timeout: 90_000,
    });
    assert.equal(build.status, 0, `go build failed (status=${build.status}):\n${build.stdout}\n${build.stderr}`);
  }
  assert.ok(existsSync(relayBin), `relay binary missing: ${relayBin}`);

  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');

  const controlPort = new URL(h.admin).port;
  const { proxy, closeUpgrades } = createWebhookProxy({ upstreamHost: '127.0.0.1', upstreamPort: Number(controlPort) });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise(resolveClose => {
    closeUpgrades();
    proxy.closeAllConnections?.();
    const timer = setTimeout(resolveClose, 3_000);
    timer.unref?.();
    proxy.close(() => { clearTimeout(timer); resolveClose(); });
  }));
  const edgeUrl = `http://127.0.0.1:${proxy.address().port}`;

  const created = await admin('/api/nodes', 'POST', { id: 'real-go-relay', name: 'Real Go Relay', driver: 'relay' });
  assert.equal(created.status, 201);

  const userKey = genSshEd25519();
  const targetSrv = await startSshServer(t, { users: { gopher: ssh2.utils.parseKey(userKey) } });

  stateDir = mkdtempSync(join(tmpdir(), 'go-relay-state-'));
  stateFile = join(stateDir, 'state.json');

  const spawnRelay = args => {
    const child = spawn(relayBin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    spawnedChildren.push(child);
    return { child, get stderr() { return stderr; } };
  };

  const waitConnected = async (expected, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (h.cluster.hub.isNodeWsConnected('real-go-relay') === expected) return true;
      await new Promise(r => setTimeout(r, 50));
    }
    return false;
  };

  const waitNodeMetrics = async (predicate, timeoutMs = 8_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await admin('/api/nodes/real-go-relay');
      if (res.status === 200 && predicate(res.value.node?.metrics || {})) return res.value.node.metrics;
      await new Promise(r => setTimeout(r, 50));
    }
    return (await admin('/api/nodes/real-go-relay')).value?.node?.metrics || {};
  };

  // 1. First launch: pair using one-time token with DEFAULT allowlist (127.0.0.1:22 only).
  const firstRun = spawnRelay(['--center', edgeUrl, '--token', created.value.pairing_token, '--state', stateFile]);
  assert.equal(await waitConnected(true), true, `relay failed to connect: ${firstRun.stderr}`);

  assert.equal(existsSync(stateFile), true);
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);
  const savedStateText = readFileSync(stateFile, 'utf8');
  assert.equal(savedStateText.includes(created.value.pairing_token), false, 'raw pairing token must not be stored in state.json');
  assert.equal(JSON.parse(savedStateText).node_id, 'real-go-relay');

  // Default allowlist MUST refuse non-22 target port with ssh_relay_target_denied.
  const defaultDenied = await admin('/api/repositories/101/ssh-targets/probe', 'POST', {
    address: `gopher@127.0.0.1:${targetSrv.port}`,
    private_key: userKey,
    relay_node: 'real-go-relay',
  });
  assert.deepEqual(defaultDenied.value, { ok: false, error: 'ssh_relay_target_denied' });

  firstRun.child.kill('SIGTERM');
  await once(firstRun.child, 'exit');
  assert.equal(await waitConnected(false), true);

  // 2. Background daemon lifecycle: start with non-default allowlist + custom log file, check status/logs/metrics.
  const logFile = join(stateDir, 'daemon.log');
  const daemonStart = await runRelayCmd([
    'start',
    '--state', stateFile,
    '--log-file', logFile,
    '--allow-target', `127.0.0.1:${targetSrv.port}`,
    '--allow-cidr', '192.168.222.0/24:22',
    '--no-default-loopback',
  ]);
  assert.equal(daemonStart.status, 0, `daemon start failed: ${daemonStart.stdout}\n${daemonStart.stderr}`);
  assert.match(daemonStart.stdout, /started in background/);
  assert.equal(await waitConnected(true), true);

  const initMetrics = await waitNodeMetrics(m => m.relay_no_default_loopback === true && m.relay_log_file === logFile);
  assert.deepEqual(initMetrics.relay_allow_targets, [`127.0.0.1:${targetSrv.port}`]);
  assert.deepEqual(initMetrics.relay_allow_cidrs, ['192.168.222.0/24:22']);
  assert.equal(initMetrics.relay_no_default_loopback, true);
  assert.equal(initMetrics.relay_log_file, logFile);

  const daemonStatus = await runRelayCmd(['status', '--state', stateFile]);
  assert.equal(daemonStatus.status, 0, daemonStatus.stdout);
  assert.match(daemonStatus.stdout, /running/);

  const daemonLogs = await runRelayCmd(['logs', '--state', stateFile, '-n', '20']);
  assert.equal(daemonLogs.status, 0);
  assert.match(daemonLogs.stdout, /connected as real-go-relay/);

  // 3. Reissue token via compute-nodes endpoint (no policy/log flags) and verify persisted policy & custom log survive!
  assert.equal((await runRelayCmd(['stop', '--state', stateFile])).status, 0);
  assert.equal(await waitConnected(false), true);
  const reissued = await admin('/api/nodes/real-go-relay/token', 'POST', {});
  assert.equal(reissued.status, 201);
  assert.equal(reissued.value.relay_commands['linux-amd64'].includes('--log-file'), false);
  assert.equal(reissued.value.relay_commands['linux-amd64'].includes('--allow-target'), false);

  const reissueStart = await runRelayCmd(
    ['start', '--center', edgeUrl, '--state', stateFile],
    { BOT_NODE_PAIRING_TOKEN: reissued.value.pairing_token },
  );
  assert.equal(reissueStart.status, 0, `reissue start failed: ${reissueStart.stdout}\n${reissueStart.stderr}`);
  assert.equal(await waitConnected(true), true);

  const stateAfterReissue = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.deepEqual(stateAfterReissue.allow_targets, [`127.0.0.1:${targetSrv.port}`]);
  assert.deepEqual(stateAfterReissue.allow_cidrs, ['192.168.222.0/24:22']);
  assert.equal(stateAfterReissue.no_default_loopback, true);
  assert.equal(stateAfterReissue.log_file, logFile);

  const postReissueOk = await admin('/api/repositories/101/ssh-targets/probe', 'POST', {
    address: `gopher@127.0.0.1:${targetSrv.port}`,
    private_key: userKey,
    relay_node: 'real-go-relay',
  });
  assert.equal(postReissueOk.value.ok, true, JSON.stringify(postReissueOk.value));
  const postReissueLoopbackDenied = await admin('/api/repositories/101/ssh-targets/probe', 'POST', {
    address: 'gopher@127.0.0.1:22',
    private_key: userKey,
    relay_node: 'real-go-relay',
  });
  assert.deepEqual(postReissueLoopbackDenied.value, { ok: false, error: 'ssh_relay_target_denied' });

  // 4. Offline reconnect (`start --state <state>` without `--center`) under conflicting stale env vars MUST preserve state.json!
  assert.equal((await runRelayCmd(['stop', '--state', stateFile])).status, 0);
  assert.equal(await waitConnected(false), true);
  assert.notEqual((await runRelayCmd(['status', '--state', stateFile])).status, 0);

  const staleEnvReconnect = await runRelayCmd(['start', '--state', stateFile], {
    BOT_CENTER_URL: 'http://127.0.0.1:1',
    BOT_RELAY_ALLOW_TARGETS: '10.255.255.1:1',
    BOT_RELAY_ALLOW_CIDRS: '10.0.0.0/8:22',
    BOT_RELAY_LOG_FILE: join(stateDir, 'stale-env.log'),
  });
  assert.equal(staleEnvReconnect.status, 0, `${staleEnvReconnect.stdout}\n${staleEnvReconnect.stderr}`);
  assert.equal(await waitConnected(true), true);
  const stateAfterStale = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(stateAfterStale.center_url, edgeUrl);
  assert.deepEqual(stateAfterStale.allow_targets, [`127.0.0.1:${targetSrv.port}`]);
  assert.deepEqual(stateAfterStale.allow_cidrs, ['192.168.222.0/24:22']);
  assert.equal(stateAfterStale.no_default_loopback, true);
  assert.equal(stateAfterStale.log_file, logFile);

  // 5. Online policy update (`--add-allow-target` preserves prior targets) + explicit reset round-trip (re-enabling 127.0.0.1:22)!
  const addTargetRestart = await runRelayCmd([
    'restart',
    '--center', edgeUrl,
    '--state', stateFile,
    '--add-allow-target', '127.0.0.1:2299',
  ]);
  assert.equal(addTargetRestart.status, 0, `${addTargetRestart.stdout}\n${addTargetRestart.stderr}`);
  const afterAddMetrics = await waitNodeMetrics(m => Array.isArray(m.relay_allow_targets) && m.relay_allow_targets.length === 2);
  assert.deepEqual(afterAddMetrics.relay_allow_targets, [`127.0.0.1:${targetSrv.port}`, '127.0.0.1:2299']);

  const resetRestart = await runRelayCmd([
    'restart',
    '--center', edgeUrl,
    '--state', stateFile,
    '--no-default-loopback=false',
    '--clear-allow-cidrs',
    '--clear-allow-targets',
    '--default-log-file',
  ]);
  assert.equal(resetRestart.status, 0, `${resetRestart.stdout}\n${resetRestart.stderr}`);
  const afterResetMetrics = await waitNodeMetrics(m => m.relay_no_default_loopback === false && Array.isArray(m.relay_allow_targets) && m.relay_allow_targets.length === 0);
  assert.deepEqual(afterResetMetrics.relay_allow_targets, []);
  assert.deepEqual(afterResetMetrics.relay_allow_cidrs, []);
  assert.equal(afterResetMetrics.relay_no_default_loopback, false);
  assert.match(afterResetMetrics.relay_log_file, /relay\.log$/);

  // After reset: custom port target is denied again, while 127.0.0.1:22 is NO LONGER rejected with ssh_relay_target_denied!
  const afterResetCustomDenied = await admin('/api/repositories/101/ssh-targets/probe', 'POST', {
    address: `gopher@127.0.0.1:${targetSrv.port}`,
    private_key: userKey,
    relay_node: 'real-go-relay',
  });
  assert.deepEqual(afterResetCustomDenied.value, { ok: false, error: 'ssh_relay_target_denied' });
  const afterResetLoopbackAllowed = await admin('/api/repositories/101/ssh-targets/probe', 'POST', {
    address: 'gopher@127.0.0.1:22',
    private_key: userKey,
    relay_node: 'real-go-relay',
  });
  assert.notEqual(afterResetLoopbackAllowed.value.error, 'ssh_relay_target_denied');

  // Stop daemon cleanly, then run foreground reconnect with `--add-allow-target` for real OpenSSH exec + revoke test.
  assert.equal((await runRelayCmd(['stop', '--state', stateFile])).status, 0);
  assert.equal(await waitConnected(false), true);

  const secondRun = spawnRelay(['--state', stateFile, '--allow-target', `127.0.0.1:${targetSrv.port}`]);
  assert.equal(await waitConnected(true), true, `relay failed to reconnect: ${secondRun.stderr}`);

  const probed = await admin('/api/repositories/101/ssh-targets/probe', 'POST', {
    address: `gopher@127.0.0.1:${targetSrv.port}`,
    private_key: userKey,
    relay_node: 'real-go-relay',
  });
  assert.equal(probed.value.ok, true, JSON.stringify(probed.value));
  const saved = await admin('/api/repositories/101/ssh-targets', 'POST', {
    alias: 'go-relayed',
    address: `gopher@127.0.0.1:${targetSrv.port}`,
    private_key: userKey,
    relay_node: 'real-go-relay',
    probe_token: probed.value.probe_token,
  });
  assert.equal(saved.status, 201);

  const gateway = createHttpServer((req, res) => { if (!sshAccess.request(req, res)) { res.statusCode = 404; res.end(); } });
  gateway.on('upgrade', (req, socket, head) => { if (!sshAccess.upgrade(req, socket, head)) socket.destroy(); });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => new Promise(resolveClose => {
    gateway.closeAllConnections?.();
    const timer = setTimeout(resolveClose, 3_000);
    timer.unref?.();
    gateway.close(() => { clearTimeout(timer); resolveClose(); });
  }));

  let sshDir = mkdtempSync(join(tmpdir(), 'go-ssh-'));
  if (Buffer.byteLength(join(sshDir, 'agent.sock')) >= 100) { rmSync(sshDir, { recursive: true, force: true }); sshDir = mkdtempSync(join('/tmp', 'go-ssh-')); }
  t.after(() => rmSync(sshDir, { recursive: true, force: true }));
  const sockPath = join(sshDir, 'agent.sock'), keyDir = join(sshDir, 'keys');
  mkdirSync(keyDir);
  const broker = await new SshAgentBroker({ socketPath: sockPath, upstream: { url: `http://127.0.0.1:${gateway.address().port}` } }).start();
  t.after(() => broker.close());

  const grant = sshAccess.issue({ store: h.store, repository: '101', task: 'task-go-relay', role: 'dev', trusted: true, live: () => true });
  t.after(() => grant.close());
  for (const row of grant.payload.targets) writeFileSync(join(keyDir, row.id + '.pub'), publicKeyLine(row));
  const sshConfigPath = join(sshDir, 'ssh_config');
  writeFileSync(sshConfigPath, renderSshConfig(grant.payload.targets, { node: process.execPath, code: runnerDir, socket: sockPath, keys: keyDir }));

  const env = { PATH: process.env.PATH, HOME: sshDir, LANG: 'C.UTF-8', ...broker.environment(), SSH_CONFIG_FILE: sshConfigPath };
  const pending = runShell('ssh -F "$SSH_CONFIG_FILE" go-relayed from-real-go-binary', env);
  assert.ok(broker.register(runShell.last.pid, grant.payload, 'command'));
  const sshResult = await pending;
  broker.release(runShell.last.pid);
  assert.equal(sshResult.code, 0, sshResult.stderr);
  assert.equal(sshResult.stdout, 'relayed:from-real-go-binary\n');

  // Revoking node causes the real Go binary to exit cleanly with code 3.
  const exitPromise = once(secondRun.child, 'exit');
  const revokeRes = await admin('/api/nodes/real-go-relay/revoke', 'POST', { confirm: true });
  assert.equal(revokeRes.status, 201);
  const [exitCode] = await exitPromise;
  assert.equal(exitCode, 3, `expected exit code 3 on revoke, stderr: ${secondRun.stderr}`);
});
