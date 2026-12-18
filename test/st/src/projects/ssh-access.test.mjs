import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer as createTcpServer, connect as tcpConnect } from 'node:net';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ssh2 from 'ssh2';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { DEFAULT_SSH_TUNNEL_LIMITS, SshAccess, resolveSshTunnelLimits, sshAccess, sshPublicKey } from '../../../../dist/projects/ssh-access.js';
import { configuredRedactor } from '../../../../dist/core/redaction.js';
import { traceEvent } from '../../../../dist/tasks/trace.js';
import { SshAgentBroker } from '../../../../runner/ssh-agent.mjs';
import { publicKeyLine, renderSshConfig, validSshGrant } from '../../../../runner/ssh-config.mjs';

import { seed } from '../../../fixtures/store.mjs';
import { copyAll, auditAll } from '../../../fixtures/identity-copies.mjs';
// Real OpenSSH (ssh, scp, rsync, -L/-R port forwarding against ssh2 servers on loopback) via the control plane's
// unified tunnel (direct + jump-host forwardOut) and the computer's agent broker (#1379, #1434).
const code = fileURLToPath(new URL('../../../../runner', import.meta.url));
const sftpServerPath = ['/usr/lib/openssh/sftp-server', '/usr/lib/sftp-server', '/usr/libexec/openssh/sftp-server'].find(p => existsSync(p));

function generated(type, options) {
  for (;;) {
    const pair = ssh2.utils.generateKeyPairSync(type, options);
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error) && !(ssh2.utils.parseKey(pair.public) instanceof Error)) return pair;
  }
}
const keyPair = () => generated('ed25519').private;
const rsaKey = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs1' });

function sshServer({ hostKey = keyPair(), users, workdir, allowTcpip = false, allowForwardIn = false }) {
  const seen = { auth: [], commands: [], tcpip: [], connections: 0, active: 0 };
  const clients = new Set();
  const server = new ssh2.Server({ hostKeys: [hostKey] }, client => {
    clients.add(client);
    seen.connections++;
    seen.active++;
    const remoteForwardServers = [];
    client.on('close', () => {
      clients.delete(client);
      seen.active--;
      for (const srv of remoteForwardServers) try { srv.close(); } catch {}
    });
    client.on('error', () => {});
    client.on('authentication', ctx => {
      seen.auth.push(`${ctx.username}:${ctx.method}`);
      const user = users[ctx.username];
      if (user?.key && ctx.method === 'publickey' && ctx.key.data.equals(user.key.getPublicSSH())) {
        if (!ctx.signature) return ctx.accept();
        if (user.key.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) return ctx.accept();
      }
      ctx.reject(['publickey']);
    });
    client.on('ready', () => {
      client.on('session', accept => {
        const session = accept();
        session.on('exec', (acceptExec, _reject, info) => {
          seen.commands.push(info.command);
          const stream = acceptExec();
          if (workdir && /^(?:rsync |scp )/.test(info.command)) {
            const child = spawn('/bin/sh', ['-c', info.command], { cwd: workdir, stdio: ['pipe', 'pipe', 'pipe'] });
            stream.pipe(child.stdin);
            child.stdout.pipe(stream, { end: false });
            child.stderr.pipe(stream.stderr, { end: false });
            child.on('close', exitCode => { stream.exit(exitCode ?? 1); stream.end(); });
            child.on('error', () => { stream.exit(1); stream.end(); });
            stream.on('close', () => { try { child.kill('SIGKILL'); } catch {} });
          } else {
            stream.write(`ran ${info.command}\n`);
            stream.exit(0);
            stream.end();
          }
        });
        if (workdir && sftpServerPath) {
          session.on('subsystem', (acceptSub, rejectSub, info) => {
            if (info.name !== 'sftp') return rejectSub();
            const stream = acceptSub();
            const child = spawn(sftpServerPath, ['-d', workdir], { cwd: workdir, stdio: ['pipe', 'pipe', 'pipe'] });
            stream.pipe(child.stdin);
            child.stdout.pipe(stream, { end: false });
            child.stderr.pipe(stream.stderr, { end: false });
            child.on('close', exitCode => { stream.exit(exitCode ?? 0); stream.end(); });
            child.on('error', () => { stream.exit(1); stream.end(); });
            stream.on('close', () => { try { child.kill('SIGKILL'); } catch {} });
          });
        }
      });
      if (allowTcpip) {
        client.on('tcpip', (accept, reject, info) => {
          seen.tcpip.push(`${info.destIP}:${info.destPort}`);
          const sock = tcpConnect(info.destPort, info.destIP);
          sock.on('error', () => { try { reject(); } catch {} });
          sock.once('connect', () => {
            const stream = accept();
            stream.pipe(sock);
            sock.pipe(stream);
            stream.on('error', () => sock.destroy());
            sock.on('error', () => stream.destroy());
          });
        });
      }
      if (allowForwardIn) {
        client.on('request', (accept, reject, name, info) => {
          if (name !== 'tcpip-forward') return reject?.();
          const listener = createTcpServer(incoming => {
            const addr = listener.address();
            client.forwardOut(info.bindAddr || '127.0.0.1', addr.port, incoming.remoteAddress || '127.0.0.1', incoming.remotePort || 12345, (err, stream) => {
              if (err || !stream) { incoming.destroy(); return; }
              incoming.pipe(stream);
              stream.pipe(incoming);
              incoming.on('error', () => stream.destroy());
              stream.on('error', () => incoming.destroy());
            });
          });
          listener.on('error', () => reject?.());
          listener.listen(info.bindPort, info.bindAddr || '127.0.0.1', () => {
            remoteForwardServers.push(listener);
            seen.remoteForwardPort = listener.address().port;
            accept?.(listener.address().port);
          });
        });
      }
    });
  });
  const close = () => new Promise(resolve => {
    for (const c of clients) try { c.end(); } catch {}
    server.close(resolve);
  });
  return { server, close, seen, fingerprint: 'SHA256:' + createHash('sha256').update(ssh2.utils.parseKey(hostKey).getPublicSSH()).digest('base64').replace(/=+$/, '') };
}

function run(file, args, env) {
  return new Promise(resolve => {
    const child = spawn(file, args, { env, detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('close', code => resolve({ code, stdout, stderr }));
    run.last = child;
  });
}

async function freePort() {
  const probe = createTcpServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

test('verified key-only targets hide real addresses, work for all roles, support jump forwardOut, scp, rsync, and -L/-R port forwarding', { timeout: 120_000 }, async t => {
  const h = await harness(t), { admin } = await setup(h), acc = await account(admin);
  await repository(admin, acc.id, '101');

  const remoteDir = mkdtempSync(join(tmpdir(), 'ssh-remote-'));
  const localDir = mkdtempSync(join(tmpdir(), 'ssh-local-'));
  t.after(() => { rmSync(remoteDir, { recursive: true, force: true }); rmSync(localDir, { recursive: true, force: true }); });

  const keys = {
    direct: keyPair(),
    jumped: generated('rsa', { bits: 2048 }).private,
    jumpKey: keyPair(),
    untrustedAllowed: keyPair(),
    unverified: keyPair(),
    relayed: keyPair(),
  };
  const parsed = Object.fromEntries(Object.entries(keys).map(([name, key]) => [name, ssh2.utils.parseKey(key)]));

  const targetSrv = sshServer({
    hostKey: keyPair(),
    users: {
      deploy: { key: parsed.direct },
      behind: { key: parsed.jumped },
      open: { key: parsed.untrustedAllowed },
      relay: { key: parsed.relayed },
    },
    workdir: remoteDir,
    allowTcpip: true,
    allowForwardIn: true,
  });
  targetSrv.server.listen(0, '127.0.0.1'); await once(targetSrv.server, 'listening');
  t.after(() => targetSrv.close());

  const jumpSrv = sshServer({
    hostKey: rsaKey(),
    users: { bastion: { key: parsed.jumpKey } },
    allowTcpip: true,
  });
  jumpSrv.server.listen(0, '127.0.0.1'); await once(jumpSrv.server, 'listening');
  t.after(() => jumpSrv.close());

  // Backend TCP echo service for -L local port forwarding & half-close verification.
  const backendEcho = createTcpServer({ allowHalfOpen: true }, socket => {
    socket.on('data', data => socket.write(Buffer.concat([Buffer.from('echo:'), data])));
    socket.on('end', () => socket.end());
  });
  backendEcho.listen(0, '127.0.0.1'); await once(backendEcho, 'listening');
  t.after(() => new Promise(resolve => backendEcho.close(resolve)));

  // Local TCP service exposed remotely via -R remote port forwarding.
  const localService = createTcpServer(socket => {
    socket.on('data', data => { socket.write(Buffer.concat([Buffer.from('local:'), data])); socket.end(); });
  });
  localService.listen(0, '127.0.0.1'); await once(localService, 'listening');
  t.after(() => new Promise(resolve => localService.close(resolve)));

  // A decoy listener the caller might pass as extra args to ssh-gate: it must never receive a connection.
  let decoyHits = 0;
  const decoy = createTcpServer(socket => { decoyHits++; socket.destroy(); });
  decoy.listen(0, '127.0.0.1'); await once(decoy, 'listening');
  t.after(() => new Promise(resolve => decoy.close(resolve)));

  const targetPort = targetSrv.server.address().port;
  const jumpPort = jumpSrv.server.address().port;
  const project = '/api/repositories/101/ssh-targets';

  const probeAndCreate = async ({ alias, address, private_key, jump_address = null, jump_private_key, allow_untrusted_pr = false, relay_node }) => {
    const p = await admin(`${project}/probe`, 'POST', {
      address, private_key, jump_address, ...(jump_private_key ? { jump_private_key } : {}),
    });
    assert.equal(p.value.ok, true, JSON.stringify(p.value));
    const created = await admin(project, 'POST', {
      alias, address, private_key, jump_address,
      ...(jump_private_key ? { jump_private_key } : {}),
      allow_untrusted_pr,
      ...(relay_node ? { relay_node } : {}),
      probe_token: p.value.probe_token,
    });
    assert.equal(created.status, 201, JSON.stringify(created.value));
    return created.value.id;
  };

  const ids = {
    direct: await probeAndCreate({ alias: 'build-box', address: `deploy@127.0.0.1:${targetPort}`, private_key: keys.direct }),
    jumped: await probeAndCreate({
      alias: 'lab-behind',
      address: `behind@127.0.0.1:${targetPort}`,
      private_key: keys.jumped,
      jump_address: `bastion@127.0.0.1:${jumpPort}`,
      jump_private_key: keys.jumpKey,
    }),
    untrustedAllowed: await probeAndCreate({
      alias: 'pr-box',
      address: `open@127.0.0.1:${targetPort}`,
      private_key: keys.untrustedAllowed,
      allow_untrusted_pr: true,
    }),
  };

  // Register an offline relay node and insert a verified target bound to it: must refuse with ssh_relay_offline, never fall back to direct.
  await admin('/api/nodes', 'POST', { id: 'lab-node-1', name: 'Offline Relay Node', driver: 'relay' });
  // Force a collision: the digits of both ports are legal inside an opaque target ID.
  ids.relayed = `c${targetPort}c${jumpPort}`.padEnd(48, 'c');
  await seed(h.store, `INSERT INTO ssh_targets(id,owner_project,alias,host,port,username,host_key_sha256,auth,sealed,route,jump_id,relay_node,allowed_roles,allow_untrusted_pr,public_key,verified,verified_at)
    VALUES(?,'101','relay-box','127.0.0.1',?,'relay',?,'key',?,'tunnel',NULL,'lab-node-1','[]',0,?,1,'2026-11-30T00:00:00Z')`,
    ids.relayed, targetPort, targetSrv.fingerprint, h.store.secrets.seal({ private_key: keys.relayed }, 'ssh-target:' + ids.relayed), sshPublicKey(keys.relayed));

  // Insert an unverified key host and a legacy password host directly into SQLite: both must be strictly refused!
  const unverifiedId = 'e'.repeat(48);
  const legacyPwId = 'f'.repeat(48);
  await seed(h.store, `INSERT INTO ssh_targets(id,owner_project,alias,host,port,username,host_key_sha256,auth,sealed,route,jump_id,allowed_roles,allow_untrusted_pr,public_key,verified)
    VALUES(?,'101','unverified-box','127.0.0.1',?,'deploy',?,'key',?,'tunnel',NULL,'[]',0,?,0)`,
    unverifiedId, targetPort, targetSrv.fingerprint, h.store.secrets.seal({ private_key: keys.unverified }, 'ssh-target:' + unverifiedId), sshPublicKey(keys.unverified));
  await seed(h.store, `INSERT INTO ssh_targets(id,owner_project,alias,host,port,username,host_key_sha256,auth,sealed,route,jump_id,allowed_roles,allow_untrusted_pr,public_key,verified)
    VALUES(?,'101','legacy-pw-box','127.0.0.1',?,'root',?,'password',?,'tunnel',NULL,'[]',0,NULL,0)`,
    legacyPwId, targetPort, targetSrv.fingerprint, h.store.secrets.seal({ password: 'p!4z' }, 'ssh-target:' + legacyPwId));

  const gateway = createHttpServer((req, res) => { if (!sshAccess.request(req, res)) { res.statusCode = 404; res.end(); } });
  gateway.on('upgrade', (req, socket, head) => { if (!sshAccess.upgrade(req, socket, head)) socket.destroy(); });
  gateway.listen(0, '127.0.0.1'); await once(gateway, 'listening');
  t.after(() => new Promise(resolve => { gateway.closeAllConnections(); gateway.close(resolve); }));
  const gatewayUrl = `http://127.0.0.1:${gateway.address().port}`;

  let dir = mkdtempSync(join(tmpdir(), 'ssh-'));
  if (Buffer.byteLength(join(dir, 'agent.sock')) >= 100) { rmSync(dir, { recursive: true, force: true }); dir = mkdtempSync(join('/tmp', 'ssh-')); }
  const socket = join(dir, 'agent.sock'), keyDir = join(dir, 'keys');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const broker = await new SshAgentBroker({ socketPath: socket, upstream: { url: gatewayUrl } }).start();
  t.after(() => broker.close());

  // 1. All roles (dev, qa, reviewer, release) receive the exact same verified key-only targets!
  const expectedTargets = [
    ['direct', 'build-box', 'deploy'],
    ['jumped', 'lab-behind', 'behind'],
    ['untrustedAllowed', 'pr-box', 'open'],
    ['relayed', 'relay-box', 'relay'],
  ].map(([name, alias, username]) => ({
    id: ids[name], alias, username, host_key_sha256: targetSrv.fingerprint, public_key: sshPublicKey(keys[name]),
  }));
  const { perGrant, perComputer, idleMs, lifetimeMs } = sshAccess.limits;
  for (const role of ['dev', 'qa', 'reviewer', 'release']) {
    const roleGrant = sshAccess.issue({ store: h.store, repository: '101', task: `task-${role}`, role, trusted: true, live: () => true });
    assert.ok(roleGrant, `role ${role} should receive grant`);
    assert.deepEqual(new Set(roleGrant.payload.allowed), new Set([ids.direct, ids.jumped, ids.untrustedAllowed, ids.relayed]));
    assert.equal(roleGrant.payload.targets.some(item => item.id === unverifiedId || item.id === legacyPwId), false);
    // Reject unknown fields and check every public value, without searching random tokens for decimal substrings.
    validSshGrant(roleGrant.payload);
    assert.deepEqual(new Set(roleGrant.payload.targets), new Set(expectedTargets));
    assert.deepEqual(roleGrant.payload.limits, { perGrant, perComputer, idleMs, lifetimeMs });
    const serialized = JSON.stringify(roleGrant.payload);
    assert.ok(!serialized.includes('127.0.0.1'), 'grant payload leaked IP');
    assert.ok(!serialized.includes('bastion'), 'grant payload leaked jump username');
    assert.ok(!serialized.includes('PRIVATE KEY'), 'grant payload leaked private key');
    assert.equal(Object.hasOwn(roleGrant.payload, 'password'), false);
    roleGrant.close();
  }

  // 2. Untrusted PR only gets targets with allow_untrusted_pr = true.
  const untrustedGrant = sshAccess.issue({ store: h.store, repository: '101', task: 'task-pr', role: 'qa', trusted: false, live: () => true });
  assert.deepEqual(untrustedGrant.payload.allowed, [ids.untrustedAllowed]);
  untrustedGrant.close();

  // 3. /v1/ssh/password endpoint is completely removed (404 not_found).
  let running = true;
  const grant = sshAccess.issue({ store: h.store, repository: '101', task: 'task-main', role: 'qa', trusted: true, live: () => running });
  t.after(() => grant.close());
  const pwResp = await fetch(`${gatewayUrl}/v1/ssh/password`, {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.payload.grant}`, 'content-type': 'application/json' },
    body: JSON.stringify({ target: legacyPwId }),
  });
  assert.equal(pwResp.status, 404);

  mkdirSync(keyDir);
  for (const row of grant.payload.targets) writeFileSync(join(keyDir, row.id + '.pub'), publicKeyLine(row));
  const config = join(dir, 'ssh_config');
  const renderedConfig = renderSshConfig(grant.payload.targets, { node: process.execPath, code, socket, keys: keyDir });
  writeFileSync(config, renderedConfig);

  // Verify generated ssh_config hides all real addresses/ports/jump hosts and allows port forwarding.
  // Strip only known fixture values. Keep the rest of each command, including any endpoint arguments.
  const fixtureValues = [...Object.values(ids), targetSrv.fingerprint, keyDir, socket, process.execPath, code];
  const withoutFixtureValues = text => fixtureValues.reduce((value, field) => value.replaceAll(field, '<fixture>'), text);
  const configEndpoints = withoutFixtureValues(renderedConfig);
  assert.ok(!renderedConfig.includes('127.0.0.1'), 'ssh_config leaked real IP');
  assert.ok(!configEndpoints.includes(String(targetPort)), 'ssh_config leaked target port');
  assert.ok(!configEndpoints.includes(String(jumpPort)), 'ssh_config leaked jump port');
  assert.deepEqual(renderedConfig.match(/^\s*Port\s+.*$/gm)?.map(line => line.trim()), expectedTargets.map(() => 'Port 22'));
  assert.ok(!renderedConfig.includes('bastion'), 'ssh_config leaked jump user');
  assert.doesNotMatch(renderedConfig, /ClearAllForwardings/i);
  assert.match(renderedConfig, /^ {2}ServerAliveInterval 60$/m);
  assert.match(renderedConfig, /^ {2}ServerAliveCountMax 3$/m);
  assert.match(renderedConfig, /HostName build-box\.ssh\.bot\.invalid/);
  assert.match(renderedConfig, /HostName lab-behind\.ssh\.bot\.invalid/);

  const env = {
    PATH: process.env.PATH, HOME: dir, LANG: 'C.UTF-8', ...broker.environment(),
    SSH_CONFIG_FILE: config, NODE: process.execPath, GATE: join(code, 'ssh-gate.mjs'), AGENT_SOCKET: socket,
    LOCAL_DIR: localDir,
  };
  assert.equal(env.SSH_ASKPASS, undefined);
  assert.equal(env.SSH_ASKPASS_REQUIRE, undefined);

  const registered = async (script, payload = grant.payload) => {
    const pending = run('/bin/sh', ['-c', script], env);
    assert.ok(broker.register(run.last.pid, payload, 'command'));
    const result = await pending;
    broker.release(run.last.pid);
    return result;
  };

  const hasLeakedPort = (stderr, port) => {
    const portToken = new RegExp(`(?<!\\d)${port}(?!\\d)`);
    const explicitPort = new RegExp(`(?:\\bport\\s+|:\\s*)${port}\\b`, 'i');
    return withoutFixtureValues(stderr).split(/\r?\n/).some(line => {
      if (/SHA256:|MD5:|host key|identity file/i.test(line)) return false;
      return explicitPort.test(line)
        || (/(?:Executing proxy command|Connecting to|forward|127\.0\.0\.1|localhost)/i.test(line) && portToken.test(line));
    });
  };

  // 4. Real `ssh -v` direct target: works and hides real IP/port in verbose output!
  const direct = await registered('ssh -v -F "$SSH_CONFIG_FILE" build-box hello');
  assert.equal(direct.code, 0, direct.stderr);
  assert.equal(direct.stdout, 'ran hello\n');
  assert.match(direct.stderr, /build-box\.ssh\.bot\.invalid/);
  assert.ok(!direct.stderr.includes('127.0.0.1'), 'ssh -v leaked real IP');
  assert.ok(!hasLeakedPort(direct.stderr, targetPort), 'ssh -v leaked real port');

  // 5. Real `ssh -v` through control-plane jump host (ssh2 forwardOut): works, hides jump + target IP/port, and closes jump connection cleanly!
  const jumped = await registered('ssh -v -F "$SSH_CONFIG_FILE" lab-behind jump-check');
  assert.equal(jumped.code, 0, jumped.stderr);
  assert.equal(jumped.stdout, 'ran jump-check\n');
  assert.match(jumped.stderr, /lab-behind\.ssh\.bot\.invalid/);
  assert.ok(!jumped.stderr.includes('127.0.0.1'), 'ssh -v leaked real IP');
  assert.ok(!hasLeakedPort(jumped.stderr, targetPort), 'ssh -v leaked target port');
  assert.ok(!hasLeakedPort(jumped.stderr, jumpPort), 'ssh -v leaked jump port');
  assert.ok(!jumped.stderr.includes('bastion'), 'ssh -v leaked jump user');
  // Wait briefly for TCP teardown and confirm zero leaked jump connections.
  for (let i = 0; i < 30 && jumpSrv.seen.active > 0; i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(jumpSrv.seen.active, 0, 'jumpClient connection must close cleanly after ssh exits');
  assert.ok(jumpSrv.seen.tcpip.includes(`127.0.0.1:${targetPort}`));

  // Extra decoy args to ssh-gate tunnel are ignored; decoy never receives a connection.
  env.TARGET_ID = ids.direct; env.DECOY_PORT = String(decoy.address().port);
  await registered('"$NODE" "$GATE" tunnel "$AGENT_SOCKET" "$TARGET_ID" 127.0.0.1 "$DECOY_PORT" </dev/null >/dev/null');
  assert.equal(decoyHits, 0);

  // 6. Real `scp` file copy (both upload & download) through the unified tunnel.
  const uploadSrc = join(localDir, 'upload.txt');
  writeFileSync(uploadSrc, 'hello-via-scp-1434\n');
  const scpFlag = sftpServerPath ? '' : '-O';
  const scpUp = await registered(`scp ${scpFlag} -F "$SSH_CONFIG_FILE" "$LOCAL_DIR/upload.txt" build-box:uploaded.txt`);
  assert.equal(scpUp.code, 0, scpUp.stderr);
  assert.equal(readFileSync(join(remoteDir, 'uploaded.txt'), 'utf8'), 'hello-via-scp-1434\n');
  const scpDown = await registered(`scp ${scpFlag} -F "$SSH_CONFIG_FILE" build-box:uploaded.txt "$LOCAL_DIR/downloaded.txt"`);
  assert.equal(scpDown.code, 0, scpDown.stderr);
  assert.equal(readFileSync(join(localDir, 'downloaded.txt'), 'utf8'), 'hello-via-scp-1434\n');

  // 7. Real `rsync` sync through the unified tunnel (including through the jump-host target!).
  writeFileSync(join(localDir, 'sync.txt'), 'hello-via-rsync-1434\n');
  const rsyncRes = await registered('rsync -e "ssh -F $SSH_CONFIG_FILE" "$LOCAL_DIR/sync.txt" lab-behind:synced.txt');
  assert.equal(rsyncRes.code, 0, rsyncRes.stderr);
  assert.equal(readFileSync(join(remoteDir, 'synced.txt'), 'utf8'), 'hello-via-rsync-1434\n');

  // 8. Real `ssh -L` local port forwarding through the unified tunnel.
  // OpenSSH needs a port number for -L. Another process may take the probe's port during authentication.
  // Only send the probe once OpenSSH owns the listener, and reselect only on an explicit bind collision.
  let fwdStderr = '', replyL = '';
  for (let remaining = 40; remaining > 0;) {
    const localForwardPort = await freePort();
    const fwdChild = spawn('/bin/sh', ['-c', `exec ssh -v -F "$SSH_CONFIG_FILE" -o ExitOnForwardFailure=yes -L 127.0.0.1:${localForwardPort}:127.0.0.1:${backendEcho.address().port} -N build-box`], {
      env, detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    fwdChild.stderr.on('data', d => { stderr += d; });
    assert.ok(broker.register(fwdChild.pid, grant.payload, 'command'));
    try {
      const listening = () => stderr.includes('new port-listener') || stderr.includes('Entering interactive session');
      while (remaining > 0 && !listening() && fwdChild.exitCode === null) {
        remaining--;
        await new Promise(r => setTimeout(r, 100));
      }
      fwdStderr = stderr;
      if (stderr.includes(`bind [127.0.0.1]:${localForwardPort}: Address already in use`)) continue;
      if (!listening()) break;
      replyL = await new Promise((resolve, reject) => {
        const s = tcpConnect(localForwardPort, '127.0.0.1');
        let out = '';
        s.on('error', reject);
        s.on('data', d => { out += d; });
        s.on('end', () => resolve(out));
        s.on('connect', () => { s.write('ping-L'); s.end(); });
      });
      break;
    } finally {
      if (fwdChild.exitCode === null) try { process.kill(-fwdChild.pid, 'SIGKILL'); } catch {}
      broker.release(fwdChild.pid);
    }
  }
  assert.equal(replyL, 'echo:ping-L', `ssh -L failed: ${fwdStderr}`);

  // 9. Real `ssh -R` remote port forwarding through the jump-host tunnel, and verify grant.close() kills jump tunnel cleanly!
  // For -R the test server can ask the OS to allocate the port at bind time.
  const revChild = spawn('/bin/sh', ['-c', `exec ssh -F "$SSH_CONFIG_FILE" -o ExitOnForwardFailure=yes -R 127.0.0.1:0:127.0.0.1:${localService.address().port} -N lab-behind`], {
    env, detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let revStderr = '';
  revChild.stderr.on('data', d => { revStderr += d; });
  assert.ok(broker.register(revChild.pid, grant.payload, 'command'));
  try {
    let replyR = '';
    for (let attempt = 0; attempt < 40; attempt++) {
      const remoteForwardPort = targetSrv.seen.remoteForwardPort;
      if (!remoteForwardPort) { await new Promise(r => setTimeout(r, 100)); continue; }
      try {
        replyR = await new Promise((resolve, reject) => {
          const s = tcpConnect(remoteForwardPort, '127.0.0.1');
          let out = '';
          s.on('error', reject);
          s.on('data', d => { out += d; });
          s.on('end', () => resolve(out));
          s.on('connect', () => s.write('ping-R'));
        });
        break;
      } catch {
        await new Promise(r => setTimeout(r, 100));
      }
    }
    assert.equal(replyR, 'local:ping-R', `ssh -R failed: ${revStderr}`);
    assert.ok(jumpSrv.seen.active >= 1, 'jump tunnel should be active while ssh -R runs');
  } finally {
    try { process.kill(-revChild.pid, 'SIGKILL'); } catch {}
    broker.release(revChild.pid);
  }
  for (let i = 0; i < 30 && jumpSrv.seen.active > 0; i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(jumpSrv.seen.active, 0, 'jumpClient must close when client ssh process is killed');

  // 10. Offline relay node returns ssh_relay_offline (never falls back to direct); unregistered/escaped callers get ssh_target_denied.
  const relayed = await registered('ssh -F "$SSH_CONFIG_FILE" relay-box hello');
  assert.equal(relayed.code, 255); assert.match(relayed.stderr, /ssh_relay_offline/);
  const outsider = await run('/bin/sh', ['-c', 'ssh -F "$SSH_CONFIG_FILE" build-box hello'], env);
  assert.equal(outsider.code, 255); assert.match(outsider.stderr, /ssh_target_denied: build-box/);
  const escaped = await registered('setsid ssh -F "$SSH_CONFIG_FILE" build-box hello');
  assert.equal(escaped.code, 255); assert.match(escaped.stderr, /ssh_target_denied/);

  // 11. Unregistered hosts (e.g. git@github.com) keep their own settings.
  const github = await run('ssh', ['-F', config, '-G', 'git@github.com'], env);
  assert.doesNotMatch(github.stdout, /ssh-gate|proxycommand \/|identityagent/i);

  // 12. Jump host MITM detection during tunnel upgrade blocks connection before targetServer sees anything.
  const targetConnBeforeMitm = targetSrv.seen.connections;
  await seed(h.store, 'UPDATE ssh_targets SET jump_host_key_sha256=? WHERE id=?', 'SHA256:' + 'M'.repeat(43), ids.jumped);
  const mitmGrant = sshAccess.issue({ store: h.store, repository: '101', task: 'task-mitm', role: 'dev', trusted: true, live: () => true });
  const mitmRes = await registered('ssh -F "$SSH_CONFIG_FILE" lab-behind hello', mitmGrant.payload);
  mitmGrant.close();
  assert.equal(mitmRes.code, 255);
  assert.match(mitmRes.stderr, /ssh_jump_host_key_mismatch/);
  assert.equal(targetSrv.seen.connections, targetConnBeforeMitm, 'target server must never be contacted on jump MITM');

  // 13. Setting verified=0 mid-run or ending the run immediately revokes access.
  await seed(h.store, 'UPDATE ssh_targets SET verified=0 WHERE id=?', ids.direct);
  const unverifiedMidRun = await registered('ssh -F "$SSH_CONFIG_FILE" build-box hello');
  assert.equal(unverifiedMidRun.code, 255); assert.match(unverifiedMidRun.stderr, /ssh_target_denied/);
  running = false;
  const ended = await registered('ssh -F "$SSH_CONFIG_FILE" pr-box hello');
  assert.equal(ended.code, 255); assert.match(ended.stderr, /ssh_target_denied/);
  grant.close();

  const audit = (await auditAll(h.store, "SELECT action,resource_id,user_id FROM audit WHERE action LIKE 'ssh_target.%'"));
  for (const action of ['ssh_target.sign.ok', 'ssh_target.tunnel.opened', 'ssh_target.check.denied']) {
    assert.ok(audit.some(row => row.action === action), action);
  }
  assert.equal(audit.some(row => row.action === 'ssh_target.password.released'), false);
});

test('registered private keys and jump private keys are redacted from trace events', async t => {
  const h = await harness(t), { admin } = await setup(h), acc = await account(admin);
  await repository(admin, acc.id, '101');
  const k1 = keyPair(), k2 = keyPair();
  const id = 'd'.repeat(48);
  await seed(h.store, `INSERT INTO ssh_targets(id,owner_project,alias,host,port,username,host_key_sha256,auth,sealed,route,jump_id,allowed_roles,allow_untrusted_pr,public_key,verified)
    VALUES(?,'101','box','10.0.0.1',22,'root',?,'key',?,'tunnel',NULL,'[]',0,?,1)`,
    id, 'SHA256:' + 'A'.repeat(43), h.store.secrets.seal({ private_key: k1.trim(), jump_private_key: k2.trim() }, 'ssh-target:' + id), sshPublicKey(k1));
  assert.equal(configuredRedactor(h.store, '101').text(`a ${k1.trim()} b ${k2.trim()} c`), 'a [REDACTED] b [REDACTED] c');
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('ssh-task','101','task.request','running','ssh fixture','{}')");
  await traceEvent(h.store, 'ssh-task', 'command', { output: `leak ${k2.trim()}` });
  const stored = JSON.stringify(copyAll(h.store, "SELECT * FROM task_history WHERE task_id='ssh-task'"));
  assert.ok(stored.length > 2 && !stored.includes(k2.trim()), stored);
});

test('tunnel limits default above legacy caps, support env overrides/zero timers, and allow >16 concurrent tunnels per run', async t => {
  // 1. Default & env override resolution (with clamping and 0 to disable idle/lifetime timers).
  assert.deepEqual(resolveSshTunnelLimits({}), {
    perGrant: 32,
    perComputer: 64,
    idleMs: 60 * 60_000,
    lifetimeMs: 8 * 3600_000,
    connectMs: 15_000,
  });
  assert.deepEqual(resolveSshTunnelLimits({
    BOT_SSH_TUNNEL_PER_GRANT: '48',
    BOT_SSH_TUNNEL_PER_COMPUTER: '20',
    BOT_SSH_TUNNEL_IDLE_MS: '0',
    BOT_SSH_TUNNEL_LIFETIME_MS: '0',
    BOT_SSH_TUNNEL_CONNECT_MS: '30000',
  }), {
    perGrant: 48,
    perComputer: 48,
    idleMs: 0,
    lifetimeMs: 0,
    connectMs: 30_000,
  });
  assert.deepEqual(resolveSshTunnelLimits({
    BOT_SSH_TUNNEL_PER_GRANT: 'not-a-number',
    BOT_SSH_TUNNEL_PER_COMPUTER: '999999',
    BOT_SSH_TUNNEL_IDLE_MS: '100',
    BOT_SSH_TUNNEL_LIFETIME_MS: '9999999999',
    BOT_SSH_TUNNEL_CONNECT_MS: '-5',
  }), {
    perGrant: DEFAULT_SSH_TUNNEL_LIMITS.perGrant,
    perComputer: 1024,
    idleMs: 5_000,
    lifetimeMs: 7 * 24 * 3600_000,
    connectMs: DEFAULT_SSH_TUNNEL_LIMITS.connectMs,
  });

  // 2. Real concurrency test exceeding the old perGrant=16 cap (20 simultaneous open tunnels in one grant).
  const h = await harness(t), { admin } = await setup(h), acc = await account(admin);
  await repository(admin, acc.id, '101');
  const activeSockets = new Set();
  const echoSrv = createTcpServer(sock => {
    activeSockets.add(sock);
    sock.on('close', () => activeSockets.delete(sock));
    sock.on('data', d => sock.write(d));
  });
  echoSrv.listen(0, '127.0.0.1');
  await once(echoSrv, 'listening');
  t.after(() => new Promise(resolve => { for (const s of activeSockets) s.destroy(); echoSrv.close(resolve); }));

  const targetId = '9'.repeat(48);
  const key = keyPair();
  await seed(h.store, `INSERT INTO ssh_targets(id,owner_project,alias,host,port,username,host_key_sha256,auth,sealed,route,jump_id,allowed_roles,allow_untrusted_pr,public_key,verified,verified_at)
    VALUES(?,'101','many-box','127.0.0.1',?,'deploy',?,'key',?,'tunnel',NULL,'[]',0,?,1,'2026-11-29T00:00:00Z')`,
    targetId, echoSrv.address().port, 'SHA256:' + 'A'.repeat(43),
    h.store.secrets.seal({ private_key: key }, 'ssh-target:' + targetId), sshPublicKey(key));

  const customAccess = new SshAccess();
  const gw = createHttpServer((req, res) => { if (!customAccess.request(req, res)) { res.statusCode = 404; res.end(); } });
  gw.on('upgrade', (req, socket, head) => { if (!customAccess.upgrade(req, socket, head)) socket.destroy(); });
  gw.listen(0, '127.0.0.1');
  await once(gw, 'listening');
  t.after(() => new Promise(resolve => { gw.closeAllConnections(); gw.close(resolve); }));

  const grant = customAccess.issue({ store: h.store, repository: '101', task: 't-many', role: 'dev', trusted: true, live: () => true });
  assert.ok(grant);
  t.after(() => grant.close());
  assert.deepEqual(grant.payload.limits, {
    perGrant: customAccess.limits.perGrant,
    perComputer: customAccess.limits.perComputer,
    idleMs: customAccess.limits.idleMs,
    lifetimeMs: customAccess.limits.lifetimeMs,
  });

  const openTunnel = () => new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port: gw.address().port,
      path: `/v1/ssh/tunnel/${targetId}`,
      method: 'GET',
      headers: { authorization: `Bearer ${grant.payload.grant}`, connection: 'Upgrade', upgrade: 'bot-ssh-tunnel' },
    });
    req.on('upgrade', (res, socket) => resolve({ status: res.statusCode, socket }));
    req.on('response', res => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body || '{}') }));
    });
    req.on('error', reject);
    req.end();
  });

  // Open 20 concurrent tunnels simultaneously (exceeds legacy limit of 16) and verify data round-trip on #20.
  const opened = await Promise.all(Array.from({ length: 20 }, () => openTunnel()));
  for (const item of opened) assert.equal(item.status, 101);
  const lastEcho = await new Promise((resolve, reject) => {
    const s = opened[19].socket;
    s.once('data', d => resolve(d.toString('utf8')));
    s.once('error', reject);
    s.write('tunnel-20-ok');
  });
  assert.equal(lastEcho, 'tunnel-20-ok');

  // Verify perGrant cap still returns 429 ssh_tunnel_limit when exceeded.
  customAccess.limits.perGrant = 20;
  const limited = await openTunnel();
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error, 'ssh_tunnel_limit');
  for (const item of opened) item.socket.destroy();
  grant.close();
});
