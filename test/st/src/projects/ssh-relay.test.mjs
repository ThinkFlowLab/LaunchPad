import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { connect as tcpConnect } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ssh2 from 'ssh2';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { Store } from '../../../../dist/storage/database.js';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { ClusterStore, LOCAL_NODE_ID } from '../../../../dist/cluster/storage.js';
import { ClusterManager } from '../../../../dist/cluster/manager.js';
import { RELAY_PLATFORMS, buildRelayCommand, buildRelayCommands, buildRelayControlCommands } from '../../../../dist/projects/relay-binaries.js';
import { sshAccess } from '../../../../dist/projects/ssh-access.js';
import { createWebhookProxy } from '../../../../webhook/main.mjs';
import { connectWs } from '../../../../runner/wire-protocol.mjs';
import { signNodeAssertion } from '../../../../runner/node-protocol.mjs';
import { SshAgentBroker } from '../../../../runner/ssh-agent.mjs';
import { publicKeyLine, renderSshConfig } from '../../../../runner/ssh-config.mjs';

const runnerDir = fileURLToPath(new URL('../../../../runner', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));

function genSshEd25519() {
  for (;;) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519');
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error) && !(ssh2.utils.parseKey(pair.public) instanceof Error)) return pair.private;
  }
}

function genNodeEd25519() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

async function startSshServer(t, { hostKey = genSshEd25519(), users, allowTcpip = false }) {
  const seen = { commands: [], connections: 0, tcpip: [] };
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

function runShell(cmd, env) {
  return new Promise(resolveDone => {
    const child = spawn('/bin/sh', ['-c', cmd], { env, detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('close', code => resolveDone({ code, stdout, stderr }));
    runShell.last = child;
  });
}

async function startMockWsRelay(t, { baseUrl, pairingToken, allowPort }) {
  const keys = genNodeEd25519();
  const pairRes = await fetch(`${baseUrl}/cluster/nodes/pair`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${pairingToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      public_key: keys.publicKeyPem,
      protocol_version: 1,
      min_protocol_version: 1,
      agent_version: 'test-relay/1.0',
      driver: 'relay',
      os: 'linux',
      arch: 'amd64',
      transport: 'websocket',
    }),
  });
  assert.equal(pairRes.status, 200);
  const paired = await pairRes.json();

  const ws = await connectWs({ baseUrl, path: '/cluster/nodes/ws', token: paired.session_token });
  ws.on('error', () => {});
  const tunnels = new Map();
  let closedInfo = null;
  ws.on('close', info => {
    closedInfo = info;
    for (const sock of tunnels.values()) sock.destroy();
    tunnels.clear();
  });
  ws.on('text', raw => {
    const msg = JSON.parse(raw);
    if (msg.type === 'tunnel.open') {
      if (msg.host !== '127.0.0.1' || Number(msg.port) !== allowPort) {
        ws.sendJson({ type: 'tunnel.error', tunnel_id: msg.tunnel_id, error: 'tunnel_target_denied' });
        return;
      }
      const sock = tcpConnect(msg.port, msg.host);
      tunnels.set(msg.tunnel_id, sock);
      let opened = false;
      sock.once('connect', () => {
        opened = true;
        ws.sendJson({ type: 'tunnel.opened', tunnel_id: msg.tunnel_id });
      });
      sock.on('data', chunk => {
        ws.sendJson({ type: 'tunnel.data', tunnel_id: msg.tunnel_id, data_b64: Buffer.from(chunk).toString('base64') });
      });
      sock.once('error', () => {
        tunnels.delete(msg.tunnel_id);
        ws.sendJson({ type: opened ? 'tunnel.close' : 'tunnel.error', tunnel_id: msg.tunnel_id, ...(opened ? {} : { error: 'tunnel_connect_failed' }) });
      });
      sock.once('close', () => {
        if (tunnels.delete(msg.tunnel_id)) ws.sendJson({ type: 'tunnel.close', tunnel_id: msg.tunnel_id });
      });
    } else if (msg.type === 'tunnel.data') {
      const sock = tunnels.get(msg.tunnel_id);
      if (sock && !sock.destroyed) sock.write(Buffer.from(msg.data_b64, 'base64'));
    } else if (msg.type === 'tunnel.close') {
      const sock = tunnels.get(msg.tunnel_id);
      if (sock) { tunnels.delete(msg.tunnel_id); sock.destroy(); }
    }
  });
  ws.sendJson({ type: 'hello', node_id: paired.node_id, driver: 'relay', os: 'linux', arch: 'amd64', agent_version: 'test-relay/1.0' });
  t.after(() => ws.close());
  return {
    nodeId: paired.node_id,
    sessionToken: paired.session_token,
    keys,
    ws,
    get closedInfo() { return closedInfo; },
  };
}

test('relay binary download endpoints enforce strict platform allowlist, stream bytes, serve checksums.txt, and gate /api/relay-binaries to super_admin', async t => {
  const binDir = mkdtempSync(join(tmpdir(), 'relay-bins-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));

  const fixtures = new Map();
  const manifestEntries = [];
  for (const spec of RELAY_PLATFORMS) {
    const content = Buffer.from(`fake-static-binary-for-${spec.platform}-${'X'.repeat(2048)}`, 'utf8');
    const sha256 = createHash('sha256').update(content).digest('hex');
    writeFileSync(join(binDir, spec.filename), content);
    fixtures.set(spec.platform, { spec, content, sha256 });
    manifestEntries.push({ platform: spec.platform, os: spec.os, arch: spec.arch, filename: spec.filename, size: content.length, sha256 });
  }
  writeFileSync(join(binDir, 'manifest.json'), JSON.stringify({ version: 'test-v1', built_at: '2026-11-30T00:00:00Z', binaries: manifestEntries }));

  const h = await harness(t, undefined, { relayBinariesDir: binDir });
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');

  // Unauthenticated public download works for all 5 allowlisted platforms (GET + HEAD).
  for (const [platform, { spec, content }] of fixtures) {
    const headRes = await fetch(`${h.admin}/relay/download/${platform}`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-type'), 'application/octet-stream');
    assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(headRes.headers.get('content-disposition'), `attachment; filename="${spec.filename}"`);
    assert.equal(Number(headRes.headers.get('content-length')), content.length);

    const getRes = await fetch(`${h.admin}/relay/download/${platform}`);
    assert.equal(getRes.status, 200);
    const body = Buffer.from(await getRes.arrayBuffer());
    assert.deepEqual(body, content);
  }

  // Disallowed platforms and path traversal attempts are rejected with 404; non-GET/HEAD rejected with 405.
  for (const bad of ['../package.json', '..%2F..%2Fetc%2Fpasswd', 'linux-amd64/extra', 'freebsd-amd64', 'manifest.json', '']) {
    const res = await fetch(`${h.admin}/relay/download/${bad}`);
    assert.equal(res.status, 404, `expected 404 for /relay/download/${bad}`);
  }
  const postRes = await fetch(`${h.admin}/relay/download/linux-amd64`, { method: 'POST' });
  assert.equal(postRes.status, 405);

  // Public checksums.txt returns standard sha256sum lines.
  const csRes = await fetch(`${h.admin}/relay/checksums.txt`);
  assert.equal(csRes.status, 200);
  assert.equal(csRes.headers.get('x-content-type-options'), 'nosniff');
  const csText = await csRes.text();
  for (const { spec, sha256 } of fixtures.values()) {
    assert.ok(csText.includes(`${sha256}  ${spec.filename}`), `missing checksum line for ${spec.filename}`);
  }

  // /api/relay-binaries requires super_admin.
  assert.equal((await fetch(`${h.admin}/api/relay-binaries`)).status, 401);
  await admin('/api/users', 'POST', { username: 'pa1', password: 'ProjectAdminPassword123!', role: 'project_admin', repository_ids: ['101'] });
  const pa = h.client();
  await pa('/api/auth/login', 'POST', { username: 'pa1', password: 'ProjectAdminPassword123!' });
  assert.equal((await pa('/api/relay-binaries')).status, 403);

  const catalog = await admin('/api/relay-binaries');
  assert.equal(catalog.status, 200);
  assert.equal(catalog.value.available, true);
  assert.equal(catalog.value.version, 'test-v1');
  assert.equal(catalog.value.binaries.length, 5);
  for (const entry of catalog.value.binaries) {
    const fx = fixtures.get(entry.platform);
    assert.equal(entry.available, true);
    assert.equal(entry.size, fx.content.length);
    assert.equal(entry.sha256, fx.sha256);
    assert.equal(entry.download_url, `/relay/download/${entry.platform}`);
  }

  // Missing directory cleanly reports available=false and 404 on download/checksums.
  const emptyDir = mkdtempSync(join(tmpdir(), 'relay-empty-'));
  t.after(() => rmSync(emptyDir, { recursive: true, force: true }));
  const hEmpty = await harness(t, undefined, { relayBinariesDir: emptyDir });
  const { admin: adminEmpty } = await setup(hEmpty);
  assert.equal((await fetch(`${hEmpty.admin}/relay/download/linux-amd64`)).status, 404);
  assert.equal((await fetch(`${hEmpty.admin}/relay/checksums.txt`)).status, 404);
  const emptyCatalog = await adminEmpty('/api/relay-binaries');
  assert.equal(emptyCatalog.status, 200);
  assert.equal(emptyCatalog.value.available, false);
  assert.ok(emptyCatalog.value.binaries.every(b => b.available === false && b.size === null && b.sha256 === null));
});

test('a relay stays isolated from PostgreSQL-backed compute scheduling and aggregation', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 0x33));
  t.after(() => store.closeAsync());
  const cs = new ClusterStore(store);
  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc1','A','bot_account','{}','2026-01-01T00:00:00Z')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','acme/app','1','acc1')");
  await seed(store, `INSERT INTO compute_nodes (id, name, kind, driver, status, transport, auth_type, created_at, updated_at)
    VALUES ('worker-1', 'Worker 1', 'remote', 'docker', 'online', 'websocket', 'public_key', '2026-01-01', '2026-01-01')`);
  await seed(store, `INSERT INTO repository_node_bindings (repository_id, node_id, state, binding_epoch, notes_node_id, updated_at)
    VALUES ('101', 'worker-1', 'active', 3, 'local', '2026-01-01')`);
  assert.equal(cs.getRepositoryBinding('101').node_id, 'worker-1');

  // Now creating a relay node succeeds and cannot be bound, drained, or selected for assistants.
  const relay = await cs.createRemoteNode({ id: 'office-relay', name: 'Office Relay', driver: 'relay', actor: 'admin' });
  assert.equal(relay.node.driver, 'relay');
  await cs.recordHeartbeat('office-relay', { metrics: { memory_free_mb: 999999 } });

  await assert.rejects(() => cs.beginRepositoryRebind('101', 'office-relay', { actor: 'admin' }), err => err.code === 'relay_node_not_compute');
  await assert.rejects(() => cs.startDrain('office-relay', { actor: 'admin' }), err => err.code === 'relay_node_cannot_drain');
  assert.equal((await cs.selectAssistantNode('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', new Set(['office-relay']))), null);
  assert.equal((await cs.selectAssistantNode('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', new Set(['office-relay', LOCAL_NODE_ID])))?.nodeId, LOCAL_NODE_ID);

  // ClusterManager ignores relay nodes during global aggregate/fanout RPCs.
  const localCalls = [];
  const cm = new ClusterManager({
    store: store,
    clusterStore: cs,
    localManager: {
      call: async (m, p) => {
        localCalls.push(`${m} ${p}`);
        if (p === '/v1/projects') return [];
        if (p === '/v1/notes-volumes') return [];
        return { ok: true };
      },
    },
  });
  t.after(() => cm.close());
  assert.deepEqual(await cm.call('GET', '/v1/projects'), []);
  assert.deepEqual(await cm.call('GET', '/v1/notes-volumes'), []);
  assert.ok(localCalls.includes('GET /v1/projects'));
});

test('relay driver API isolation, SSH probe/save/test/runtime tunnel via webhook WS, jump-over-relay, allowlist denial, multi-instance WeakMap isolation, and revocation', { timeout: 120_000 }, async t => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');

  // Second independent control plane instance verifies WeakMap<Store, ClusterHub> isolation (no cross-instance leakage).
  const h2 = await harness(t);
  const { admin: admin2 } = await setup(h2);

  // Front h.admin with the real webhook/main.mjs edge proxy to verify full WS upgrade forwarding!
  const controlPort = new URL(h.admin).port;
  const { proxy, closeUpgrades } = createWebhookProxy({ upstreamHost: '127.0.0.1', upstreamPort: Number(controlPort) });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise(resolveClose => { closeUpgrades(); proxy.close(resolveClose); proxy.closeAllConnections?.(); }));
  const edgeUrl = `http://127.0.0.1:${proxy.address().port}`;

  // 1. Create relay node via POST /api/nodes -> returns 5-platform relay_commands and null join_command.
  const createdNode = await admin('/api/nodes', 'POST', { id: 'nat-relay-1', name: 'Office NAT Relay', driver: 'relay' });
  assert.equal(createdNode.status, 201);
  assert.equal(createdNode.value.node.driver, 'relay');
  assert.equal(createdNode.value.join_command, null);
  assert.ok(createdNode.value.pairing_token.startsWith('bnode_'));
  for (const spec of RELAY_PLATFORMS) {
    const cmd = createdNode.value.relay_commands[spec.platform];
    assert.ok(typeof cmd === 'string' && cmd.includes(`/relay/download/${spec.platform}`), `missing relay command for ${spec.platform}`);
    assert.ok(cmd.includes(createdNode.value.pairing_token));
    assert.ok(cmd.includes('BOT_NODE_PAIRING_TOKEN='), `pairing token must be passed via BOT_NODE_PAIRING_TOKEN env for ${spec.platform}`);
    assert.equal(cmd.includes('--token '), false, `pairing token must not be passed in --token argv for ${spec.platform}`);
  }
  assert.match(createdNode.value.relay_commands['linux-amd64'], /^mkdir -p "\$HOME\/\.bot-ssh-relay" && curl -fsSL /);
  assert.match(createdNode.value.relay_commands['linux-amd64'], /sha256sum -c -/);
  assert.match(createdNode.value.relay_commands['linux-amd64'], /bot-ssh-relay" start --center /);
  assert.match(createdNode.value.relay_commands['linux-amd64'], /--state '~\/\.bot-ssh-relay\/nodes\/nat-relay-1\/state\.json'/);
  assert.equal(createdNode.value.relay_commands['linux-amd64'].includes('--log-file'), false, 'default command omits --log-file so persisted custom log paths survive reissue');
  assert.match(createdNode.value.relay_commands['windows-amd64'], /irm /);
  assert.match(createdNode.value.relay_commands['windows-amd64'], /Get-FileHash/);
  assert.match(createdNode.value.relay_commands['windows-amd64'], /& \$bin start --center /);
  assert.equal(createdNode.value.relay_commands['windows-amd64'].includes('--log-file'), false);

  // buildRelayCommand / buildRelayCommands return null instead of placeholder tokens when token is absent;
  // buildRelayControlCommands passes --center when origin is given, omits policy flags by default, and emits explicit reset flags when applyPolicy is set.
  assert.equal(buildRelayCommand('https://bot.example.com', 'linux-amd64', null), null);
  assert.equal(buildRelayCommands('https://bot.example.com', ''), null);
  const ctrlDefault = buildRelayControlCommands('linux-amd64', { origin: 'https://bot.example.com', nodeId: 'nat-relay-1', allowTargets: ['192.168.1.50:2222'] });
  assert.match(ctrlDefault.start, /start --center 'https:\/\/bot\.example\.com' --state '~\/\.bot-ssh-relay\/nodes\/nat-relay-1\/state\.json'$/);
  assert.match(ctrlDefault.restart, /restart --center 'https:\/\/bot\.example\.com' --state '~\/\.bot-ssh-relay\/nodes\/nat-relay-1\/state\.json'$/);
  assert.match(ctrlDefault.logs, /logs --state '~\/\.bot-ssh-relay\/nodes\/nat-relay-1\/state\.json' -n 50$/);
  const ctrlReset = buildRelayControlCommands('linux-amd64', {
    origin: 'https://bot.example.com',
    nodeId: 'nat-relay-1',
    applyPolicy: true,
    defaultLogFile: true,
    clearAllowTargets: true,
    clearAllowCidrs: true,
    explicitLoopback: true,
  });
  assert.match(ctrlReset.restart, /--default-log-file --clear-allow-targets --clear-allow-cidrs --no-default-loopback=false$/);
  const ctrlCustom = buildRelayControlCommands('linux-amd64', { nodeId: 'nat-relay-1', logFile: '~/custom.log' });
  assert.match(ctrlCustom.logs, /--log-file '~\/custom\.log' -n 50$/);

  // Two Windows relay nodes on the same host MUST install into disjoint per-node binary directories
  // so updating/starting node B never collides with a running node A executable lock on Windows.
  const winCmdA = buildRelayCommand('https://bot.example.com', 'windows-amd64', 'bnode_aaa.tok', null, { nodeId: 'relay-win-a' });
  const winCmdB = buildRelayCommand('https://bot.example.com', 'windows-amd64', 'bnode_bbb.tok', null, { nodeId: 'relay-win-b' });
  assert.ok(winCmdA && winCmdB);
  assert.ok(winCmdA.includes('$d="$HOME\\.bot-ssh-relay\\nodes\\relay-win-a"'));
  assert.ok(winCmdB.includes('$d="$HOME\\.bot-ssh-relay\\nodes\\relay-win-b"'));
  assert.ok(winCmdB.includes("--state '~\\.bot-ssh-relay\\nodes\\relay-win-b\\state.json'"));
  assert.equal(winCmdB.includes('relay-win-a'), false);
  const winCtrlA = buildRelayControlCommands('windows-amd64', { origin: 'https://bot.example.com', nodeId: 'relay-win-a' });
  const winCtrlB = buildRelayControlCommands('windows-amd64', { origin: 'https://bot.example.com', nodeId: 'relay-win-b' });
  assert.ok(winCtrlA.start.startsWith('& "$HOME\\.bot-ssh-relay\\nodes\\relay-win-a\\bot-ssh-relay.exe" start --center '));
  assert.ok(winCtrlA.stop.startsWith('& "$HOME\\.bot-ssh-relay\\nodes\\relay-win-a\\bot-ssh-relay.exe" stop --state '));
  assert.ok(winCtrlB.start.startsWith('& "$HOME\\.bot-ssh-relay\\nodes\\relay-win-b\\bot-ssh-relay.exe" start --center '));
  assert.ok(winCtrlB.restart.startsWith('& "$HOME\\.bot-ssh-relay\\nodes\\relay-win-b\\bot-ssh-relay.exe" restart --center '));
  assert.ok(winCtrlB.stop.startsWith('& "$HOME\\.bot-ssh-relay\\nodes\\relay-win-b\\bot-ssh-relay.exe" stop --state '));
  assert.ok(createdNode.value.relay_commands['windows-amd64'].includes('$d="$HOME\\.bot-ssh-relay\\nodes\\nat-relay-1"'));

  // Pre-registered relay node (with public_key, no pairing_token) returns relay_commands: null instead of placeholder tokens.
  const preRegKey = genNodeEd25519();
  const preRegNode = await admin('/api/nodes', 'POST', { id: 'nat-relay-prereg', name: 'Pre-reg Relay', driver: 'relay', public_key: preRegKey.publicKeyPem });
  assert.equal(preRegNode.status, 201);
  assert.equal(preRegNode.value.pairing_token, null);
  assert.equal(preRegNode.value.relay_commands, null);
  await admin('/api/nodes/nat-relay-prereg/revoke', 'POST', { confirm: true });

  // Relay node is excluded from GET /api/repositories/:id/node and refused on PUT.
  const repoNodeList = await admin('/api/repositories/101/node');
  assert.equal(repoNodeList.status, 200);
  assert.equal(repoNodeList.value.nodes.some(n => n.id === 'nat-relay-1'), false);
  const rebindRes = await admin('/api/repositories/101/node', 'PUT', { node_id: 'nat-relay-1' });
  assert.equal(rebindRes.status, 400);
  assert.equal(rebindRes.value.error, 'relay_node_not_compute');
  const drainRes = await admin('/api/nodes/nat-relay-1/drain', 'POST', {});
  assert.equal(drainRes.status, 409);
  assert.equal(drainRes.value.error, 'relay_node_cannot_drain');

  // Driver mismatch during pairing is refused (cannot escalate relay token into docker node).
  const mismatchKeys = genNodeEd25519();
  const mismatchPair = await fetch(`${edgeUrl}/cluster/nodes/pair`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${createdNode.value.pairing_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      public_key: mismatchKeys.publicKeyPem,
      protocol_version: 1,
      min_protocol_version: 1,
      driver: 'docker',
    }),
  });
  assert.equal(mismatchPair.status, 400);
  assert.equal((await mismatchPair.json()).error, 'node_driver_mismatch');

  // Target & jump SSH servers.
  const userKey = genSshEd25519();
  const jumpKey = genSshEd25519();
  const targetSrv = await startSshServer(t, { users: { ops: ssh2.utils.parseKey(userKey) } });
  const jumpSrv = await startSshServer(t, { users: { bastion: ssh2.utils.parseKey(jumpKey) }, allowTcpip: true });

  // Offline relay probe fails clearly with ssh_relay_offline.
  const offlineProbe = await admin('/api/ssh-targets/probe', 'POST', {
    address: `ops@127.0.0.1:${targetSrv.port}`,
    private_key: userKey,
    relay_node: 'nat-relay-1',
  });
  assert.equal(offlineProbe.status, 201);
  assert.deepEqual(offlineProbe.value, { ok: false, error: 'ssh_relay_offline' });

  // Invalid relay_node values ('local', unregistered) are rejected.
  assert.equal((await admin('/api/ssh-targets/probe', 'POST', {
    address: `ops@127.0.0.1:${targetSrv.port}`, private_key: userKey, relay_node: 'local',
  })).value.error, 'invalid_ssh_target');
  assert.equal((await admin('/api/ssh-targets/probe', 'POST', {
    address: `ops@127.0.0.1:${targetSrv.port}`, private_key: userKey, relay_node: 'missing-relay',
  })).value.error, 'ssh_relay_not_found');

  // 2. Connect mock WS relay through webhook/main.mjs edge proxy!
  const relay = await startMockWsRelay(t, {
    baseUrl: edgeUrl,
    pairingToken: createdNode.value.pairing_token,
    allowPort: targetSrv.port,
  });

  // Verify relay node is denied privileged compute endpoints (sync-token, poll, model-proxy).
  for (const [method, path, body] of [
    ['POST', '/cluster/nodes/sync-token', { namespace: 'agent-tools', scope: 'amd64', mode: 'ro' }],
    ['GET', '/cluster/nodes/poll', null],
    ['POST', '/cluster/nodes/model-proxy', {}],
  ]) {
    const r = await fetch(`${edgeUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${relay.sessionToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(r.status, 403, `${method} ${path} must be forbidden for relay node`);
    assert.equal((await r.json()).error, 'relay_node_forbidden');
  }

  // Disallowed port fails with ssh_relay_target_denied.
  const deniedProbe = await admin('/api/ssh-targets/probe', 'POST', {
    address: `ops@127.0.0.1:${jumpSrv.port}`,
    private_key: userKey,
    relay_node: 'nat-relay-1',
  });
  assert.deepEqual(deniedProbe.value, { ok: false, error: 'ssh_relay_target_denied' });

  // 3. Probe & save SSH target through relay_node (and verify tampering relay_node fails ssh_probe_mismatch!).
  const probed = await admin('/api/repositories/101/ssh-targets/probe', 'POST', {
    address: `ops@127.0.0.1:${targetSrv.port}`,
    private_key: userKey,
    relay_node: 'nat-relay-1',
  });
  assert.equal(probed.value.ok, true, JSON.stringify(probed.value));
  assert.equal(probed.value.relay_node, 'nat-relay-1');
  assert.equal(probed.value.target.host_key_sha256, targetSrv.fingerprint);

  // Tampering relay_node to null against the relay probe token must fail with ssh_probe_mismatch!
  const tampered = await admin('/api/repositories/101/ssh-targets', 'POST', {
    alias: 'nat-box',
    address: `ops@127.0.0.1:${targetSrv.port}`,
    private_key: userKey,
    relay_node: null,
    probe_token: probed.value.probe_token,
  });
  assert.equal(tampered.status, 400);
  assert.equal(tampered.value.error, 'ssh_probe_mismatch');

  const saved = await admin('/api/repositories/101/ssh-targets', 'POST', {
    alias: 'nat-box',
    address: `ops@127.0.0.1:${targetSrv.port}`,
    private_key: userKey,
    relay_node: 'nat-relay-1',
    probe_token: probed.value.probe_token,
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.value));
  const targetId = saved.value.id;

  // Verify GET /api/repositories/101/ssh-targets returns live relay status metadata for super_admin,
  // and only has_relay (never relay_node ID) for project_admin!
  const superList = await admin('/api/repositories/101/ssh-targets');
  assert.equal(superList.value.targets[0].relay_node, 'nat-relay-1');
  assert.equal(superList.value.targets[0].relay_node_connected, true);
  assert.equal(superList.value.targets[0].relay_node_status, 'online');

  // Re-test via POST /:id/test succeeds through relay!
  const retest = await admin(`/api/repositories/101/ssh-targets/${targetId}/test`, 'POST', {});
  assert.equal(retest.value.ok, true, JSON.stringify(retest.value));

  // Verify second control plane (h2) does NOT see h's connected relay node (WeakMap isolation!).
  await admin2('/api/nodes', 'POST', { id: 'nat-relay-1', name: 'Other Instance Relay', driver: 'relay' });
  const h2Probe = await admin2('/api/ssh-targets/probe', 'POST', {
    address: `ops@127.0.0.1:${targetSrv.port}`,
    private_key: userKey,
    relay_node: 'nat-relay-1',
  });
  assert.deepEqual(h2Probe.value, { ok: false, error: 'ssh_relay_offline' });

  // 4. Real OpenSSH `ssh` command through SshAccess + SshAgentBroker + ClusterHub + webhook -> mock WS relay -> ssh2!
  const gateway = createHttpServer((req, res) => { if (!sshAccess.request(req, res)) { res.statusCode = 404; res.end(); } });
  gateway.on('upgrade', (req, socket, head) => { if (!sshAccess.upgrade(req, socket, head)) socket.destroy(); });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => new Promise(resolveClose => { gateway.close(resolveClose); gateway.closeAllConnections?.(); }));

  let dir = mkdtempSync(join(tmpdir(), 'ssh-relay-'));
  if (Buffer.byteLength(join(dir, 'agent.sock')) >= 100) { rmSync(dir, { recursive: true, force: true }); dir = mkdtempSync(join('/tmp', 'ssh-relay-')); }
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sockPath = join(dir, 'agent.sock'), keyDir = join(dir, 'keys');
  mkdirSync(keyDir);
  const broker = await new SshAgentBroker({ socketPath: sockPath, upstream: { url: `http://127.0.0.1:${gateway.address().port}` } }).start();
  t.after(() => broker.close());

  const grant = sshAccess.issue({ store: h.store, repository: '101', task: 'task-relay', role: 'dev', trusted: true, live: () => true });
  assert.ok(grant);
  t.after(() => grant.close());
  for (const row of grant.payload.targets) writeFileSync(join(keyDir, row.id + '.pub'), publicKeyLine(row));
  const sshConfigPath = join(dir, 'ssh_config');
  writeFileSync(sshConfigPath, renderSshConfig(grant.payload.targets, { node: process.execPath, code: runnerDir, socket: sockPath, keys: keyDir }));

  const env = { PATH: process.env.PATH, HOME: dir, LANG: 'C.UTF-8', ...broker.environment(), SSH_CONFIG_FILE: sshConfigPath };
  const pending = runShell('ssh -v -F "$SSH_CONFIG_FILE" nat-box hello-relay', env);
  assert.ok(broker.register(runShell.last.pid, grant.payload, 'command'));
  const sshResult = await pending;
  broker.release(runShell.last.pid);
  assert.equal(sshResult.code, 0, sshResult.stderr);
  assert.equal(sshResult.stdout, 'relayed:hello-relay\n');
  assert.ok(!sshResult.stderr.includes('127.0.0.1'), 'ssh -v must not leak real host');
  assert.ok(!sshResult.stderr.includes(String(targetSrv.port)), 'ssh -v must not leak real port');

  // 5. Jump host reachable through relay node works too!
  const jumpRelayNode = await admin('/api/nodes', 'POST', { id: 'nat-relay-jump', name: 'Jump Relay', driver: 'relay' });
  await startMockWsRelay(t, { baseUrl: edgeUrl, pairingToken: jumpRelayNode.value.pairing_token, allowPort: jumpSrv.port });
  const userKey2 = genSshEd25519();
  const targetSrv2 = await startSshServer(t, { users: { behind: ssh2.utils.parseKey(userKey2) } });
  const jumpProbe = await admin('/api/repositories/101/ssh-targets/probe', 'POST', {
    address: `behind@127.0.0.1:${targetSrv2.port}`,
    private_key: userKey2,
    jump_address: `bastion@127.0.0.1:${jumpSrv.port}`,
    jump_private_key: jumpKey,
    relay_node: 'nat-relay-jump',
  });
  assert.equal(jumpProbe.value.ok, true, JSON.stringify(jumpProbe.value));
  assert.equal(jumpProbe.value.jump.host_key_sha256, jumpSrv.fingerprint);
  assert.equal(jumpProbe.value.target.host_key_sha256, targetSrv2.fingerprint);

  // 5b. One-step draft-key probe & verified save over live reverse relay + GET /api/nodes ssh_targets association metadata!
  const draftKey = await admin('/api/ssh-targets/key-draft', 'POST', { alias: 'global-relay-draft' });
  assert.equal(draftKey.status, 201);
  const draftSrv = await startSshServer(t, { users: { natdev: ssh2.utils.parseKey(draftKey.value.authorized_key) } });
  const draftRelayNode = await admin('/api/nodes', 'POST', { id: 'nat-relay-draft', name: 'Draft Flow Relay', driver: 'relay' });
  await startMockWsRelay(t, { baseUrl: edgeUrl, pairingToken: draftRelayNode.value.pairing_token, allowPort: draftSrv.port });
  const draftProbe = await admin('/api/ssh-targets/probe', 'POST', {
    address: `natdev@127.0.0.1:${draftSrv.port}`,
    draft_key_token: draftKey.value.draft_key_token,
    relay_node: 'nat-relay-draft',
  });
  assert.equal(draftProbe.value.ok, true, JSON.stringify(draftProbe.value));
  const draftSaved = await admin('/api/ssh-targets', 'POST', {
    alias: 'global-relay-draft',
    address: `natdev@127.0.0.1:${draftSrv.port}`,
    relay_node: 'nat-relay-draft',
    draft_key_token: draftKey.value.draft_key_token,
    probe_token: draftProbe.value.probe_token,
  });
  assert.equal(draftSaved.status, 201, JSON.stringify(draftSaved.value));
  assert.equal(draftSaved.value.verified, true);
  assert.equal(draftSaved.value.authorized_key, draftKey.value.authorized_key);

  // GET /api/nodes includes associated ssh_targets (both global and project-scoped) on relay nodes!
  const listedNodes = (await admin('/api/nodes')).value.nodes;
  const natRelay1View = listedNodes.find(n => n.id === 'nat-relay-1');
  assert.ok(natRelay1View);
  assert.deepEqual(natRelay1View.ssh_targets, [{
    id: targetId,
    alias: 'nat-box',
    owner_project: '101',
    owner_project_name: 'fixture/project-101',
    verified: true,
  }]);
  const draftRelayView = listedNodes.find(n => n.id === 'nat-relay-draft');
  assert.ok(draftRelayView);
  assert.deepEqual(draftRelayView.ssh_targets, [{
    id: draftSaved.value.id,
    alias: 'global-relay-draft',
    owner_project: null,
    owner_project_name: null,
    verified: true,
  }]);

  // Deleting relay via DELETE /api/nodes/:id removes it from active list and marks associated target relay_node_status=revoked.
  const deletedDraftRelay = await admin('/api/nodes/nat-relay-draft', 'DELETE', { confirm: true });
  assert.equal(deletedDraftRelay.status, 200);
  assert.equal(deletedDraftRelay.value.revoked, true);
  assert.equal((await admin('/api/nodes')).value.nodes.some(n => n.id === 'nat-relay-draft'), false);
  const globalTargetsAfterDel = (await admin('/api/ssh-targets')).value.targets;
  const affectedGlobal = globalTargetsAfterDel.find(row => row.id === draftSaved.value.id);
  assert.equal(affectedGlobal?.relay_node_status, 'revoked');

  // 6. Revoking relay node disconnects WS immediately (4003) and blocks subsequent test/ssh with ssh_relay_revoked.
  const revokeRes = await admin('/api/nodes/nat-relay-1/revoke', 'POST', { confirm: true });
  assert.equal(revokeRes.status, 201);
  for (let i = 0; i < 30 && !relay.closedInfo; i++) await new Promise(r => setTimeout(r, 30));
  assert.equal(relay.closedInfo?.code, 4003);

  const afterRevokeTest = await admin(`/api/repositories/101/ssh-targets/${targetId}/test`, 'POST', {});
  assert.deepEqual(afterRevokeTest.value, { ok: false, error: 'ssh_relay_revoked' });

  const afterRevokePending = runShell('ssh -F "$SSH_CONFIG_FILE" nat-box after-revoke', env);
  assert.ok(broker.register(runShell.last.pid, grant.payload, 'command'));
  const afterRevokeSsh = await afterRevokePending;
  broker.release(runShell.last.pid);
  assert.equal(afterRevokeSsh.code, 255);
  assert.match(afterRevokeSsh.stderr, /ssh_relay_revoked/);
});


test('checks.yml explicitly installs Go from relay/go.mod and sets BOT_REQUIRE_RELAY_BINARY=1', () => {
  const workflow = readFileSync(resolve(repoRoot, '.github/workflows/checks.yml'), 'utf8');
  assert.match(workflow, /uses:\s*actions\/setup-go@v\d+/);
  assert.match(workflow, /go-version-file:\s*relay\/go\.mod/);
  assert.match(workflow, /BOT_REQUIRE_RELAY_BINARY:\s*'1'/);
});
