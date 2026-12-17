import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const moduleUrl = pathToFileURL(resolve('runner/workswarm.mjs')).href;

function within(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function runChild(t, script) {
  const root = mkdtempSync(join(tmpdir(), 'acp-ports-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, BOT_LOCAL_EXECUTION: 'true', BOT_LOCAL_WORKSPACE: root },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  return root;
}

test('generic ACP port reservations are non-ephemeral, exclusive across runs and released per owner', t => {
  runChild(t, `
    import assert from 'node:assert/strict';
    import { readdir, readlink } from 'node:fs/promises';
    import { join } from 'node:path';
    import { releaseAcpPorts, releaseWorkSwarmPorts, reserveAcpPorts, reserveWorkSwarmPorts } from ${JSON.stringify(moduleUrl)};
    const dev = 'a'.repeat(48), reviewer = 'b'.repeat(48);
    const [devPorts, reviewerPorts] = await Promise.all([
      reserveAcpPorts(dev, ['fixture', 'sidecar']),
      reserveAcpPorts(reviewer, ['fixture', 'sidecar']),
    ]);
    const all = [...Object.values(devPorts), ...Object.values(reviewerPorts)];
    assert.equal(new Set(all).size, 4);
    for (const port of all) assert.ok(Number.isInteger(port) && port >= 18_000 && port < 28_000, String(port));
    const directory = join(process.env.BOT_LOCAL_WORKSPACE, '.workswarm-ports');
    assert.equal((await readdir(directory)).length, 4);
    for (const port of Object.values(devPorts)) assert.equal(await readlink(join(directory, String(port))), dev);
    for (const port of Object.values(reviewerPorts)) assert.equal(await readlink(join(directory, String(port))), reviewer);
    await releaseAcpPorts(dev);
    assert.deepEqual((await readdir(directory)).sort(), Object.values(reviewerPorts).map(String).sort());
    await releaseAcpPorts(reviewer);
    assert.deepEqual(await readdir(directory), []);
    const swarm = await reserveWorkSwarmPorts(dev);
    assert.deepEqual(Object.keys(swarm).sort(), ['agent-server', 'gateway', 'web']);
    assert.equal(new Set(Object.values(swarm)).size, 3);
    for (const port of Object.values(swarm)) assert.ok(port >= 18_000 && port < 28_000);
    await releaseWorkSwarmPorts(dev);
    assert.deepEqual(await readdir(directory), []);
    await assert.rejects(reserveAcpPorts('short', ['fixture']), /acp_instance_required/);
    await assert.rejects(reserveAcpPorts(dev, ['fixture', 'fixture']), /acp_port_names_invalid/);
  `);
});

test('generic ACP port reservation skips an occupied candidate without leaving its reservation link', t => {
  runChild(t, `
    import assert from 'node:assert/strict';
    import { readdir, readlink } from 'node:fs/promises';
    import { createServer } from 'node:net';
    import { join } from 'node:path';
    import { releaseAcpPorts, reserveAcpPorts } from ${JSON.stringify(moduleUrl)};
    const listen = port => new Promise((resolve, reject) => {
      const server = createServer();
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve(server));
    });
    const close = server => new Promise(resolve => server.close(resolve));
    let holder, busy;
    for (let port = 18_000; port < 28_000; port++) {
      try { holder = await listen(port); busy = port; break; } catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
    }
    assert.ok(holder, 'expected a free port below the ephemeral range');
    let free;
    for (let port = 18_000; port < 28_000; port++) {
      if (port === busy) continue;
      try { const server = await listen(port); free = port; await close(server); break; } catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
    }
    assert.ok(free, 'expected a second free port below the ephemeral range');
    const dev = 'a'.repeat(48), queued = [busy, free];
    const ports = await reserveAcpPorts(dev, ['fixture'], () => queued.shift() ?? free);
    assert.equal(ports.fixture, free);
    const directory = join(process.env.BOT_LOCAL_WORKSPACE, '.workswarm-ports');
    assert.deepEqual(await readdir(directory), [String(free)]);
    assert.equal(await readlink(join(directory, String(busy))).catch(() => null), null);
    assert.equal(await readlink(join(directory, String(free))), dev);
    await releaseAcpPorts(dev);
    assert.deepEqual(await readdir(directory), []);
    await close(holder);
  `);
});

test('ACP entry reserves a non-ephemeral sidecar port and releases the reservation once healthy', async t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-entry-ports-'));
  const instanceId = randomBytes(24).toString('hex');
  const agentDir = join(root, 'agent');
  const versionDir = join(root, 'tools', 'acp', 'fixture', '1.0.0');
  const sourceDir = join(versionDir, 'source');
  const binDir = join(versionDir, 'venv', 'bin');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(sourceDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  symlinkSync(realpathSync(process.execPath), join(binDir, 'node'));
  writeFileSync(join(sourceDir, 'fixture.mjs'), `
    import { writeFileSync } from 'node:fs';
    import { createServer } from 'node:http';
    import { join } from 'node:path';
    import { createInterface } from 'node:readline';
    if (process.argv[2] === 'sidecar') {
      const port = Number(process.argv[3]);
      const server = createServer((request, response) => {
        response.writeHead(request.url === '/ready' ? 200 : 404);
        response.end();
      });
      server.listen(port, '127.0.0.1', () => {
        writeFileSync(join(process.env.FIXTURE_RUN, 'sidecar.json'), JSON.stringify({ pid: process.pid, port }));
      });
      process.on('SIGTERM', () => process.exit(0));
    } else {
      const input = createInterface({ input: process.stdin });
      const out = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
      input.on('line', line => {
        const frame = JSON.parse(line);
        if (frame.method === 'initialize') out({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });
        else if (frame.method === 'session/new') out({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'fixture-session' } });
        else if (frame.method === 'session/close') out({ jsonrpc: '2.0', id: frame.id, result: {} });
      });
      input.on('close', () => process.exit(0));
    }
  `);
  writeFileSync(join(agentDir, 'harness.json'), JSON.stringify({
    acp_product: {
      id: 'fixture',
      launch: {
        args: ['{product}/fixture.mjs', 'agent'], mcp: 'http', access: 'native', untrustedCheckout: false,
        env: { FIXTURE_RUN: '{run}' }, answers: {},
        sidecars: [{ name: 'fixture', args: ['{product}/fixture.mjs', 'sidecar', '{port:fixture}'], healthPath: '/ready' }],
      },
    },
    instance_id: instanceId, model: 'fixture',
  }));
  const detached = process.platform !== 'win32';
  const child = spawn(process.execPath, [resolve('runner/acp-entry.mjs'), agentDir, join(binDir, 'node')], {
    cwd: root,
    env: {
      ...process.env, BOT_LOCAL_EXECUTION: 'true', BOT_LOCAL_WORKSPACE: root,
      HOME: join(root, 'home'), BOT_RUN_TOKEN: 'fixture-run-token', BOT_ACP_RELAY_URL: 'http://127.0.0.1:9',
    },
    detached, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let closed;
  const closedPromise = new Promise(done => child.once('close', (code, signal) => { closed = { code, signal }; done(); }));
  t.after(async () => {
    try { detached ? process.kill(-child.pid, 'SIGKILL') : child.kill('SIGKILL'); } catch {}
    await within(closedPromise, 2000, 'acp-entry did not exit after SIGKILL').catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const ready = (async () => {
    for await (const line of createInterface({ input: child.stdout })) {
      const frame = JSON.parse(line);
      if (frame.type === 'ready') return frame;
      if (frame.type === 'fault') throw new Error(`${frame.code}: ${frame.message}`);
    }
    throw new Error(`acp-entry exited before ready (${JSON.stringify(closed)}): ${stderr}`);
  })();
  const frame = await within(ready, 15_000, 'acp-entry did not become ready');
  assert.equal(frame.type, 'ready');
  const runDir = join(agentDir, 'acp-' + instanceId);
  const sidecar = JSON.parse(readFileSync(join(runDir, 'sidecar.json'), 'utf8'));
  assert.ok(Number.isInteger(sidecar.port) && sidecar.port >= 18_000 && sidecar.port < 28_000,
    `sidecar port ${sidecar.port} must be reserved below the ephemeral range`);
  assert.deepEqual(readdirSync(join(root, '.workswarm-ports')), []);
  child.stdin.end();
  await within(closedPromise, 3000, 'acp-entry did not exit after stdin close').catch(() => {});
});

test('generic ACP port reservations roll back links created before a failure', t => {
  runChild(t, `
    import assert from 'node:assert/strict';
    import { readdir } from 'node:fs/promises';
    import { createServer } from 'node:net';
    import { join } from 'node:path';
    import { reserveAcpPorts } from ${JSON.stringify(moduleUrl)};
    const listen = port => new Promise((resolve, reject) => {
      const server = createServer();
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve(server));
    });
    const close = server => new Promise(resolve => server.close(resolve));
    let free;
    for (let port = 18_000; port < 28_000; port++) {
      try { const server = await listen(port); free = port; await close(server); break; } catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
    }
    assert.ok(free, 'expected a free port below the ephemeral range');
    const dev = 'a'.repeat(48);
    let calls = 0;
    await assert.rejects(reserveAcpPorts(dev, ['first', 'second'], () => {
      if (calls++ === 0) return free;
      throw new Error('candidate_failed');
    }), /candidate_failed/);
    const directory = join(process.env.BOT_LOCAL_WORKSPACE, '.workswarm-ports');
    assert.deepEqual(await readdir(directory), []);
    calls = 0;
    await assert.rejects(reserveAcpPorts(dev, ['first', 'second'], () => calls++ === 0 ? free : 0), /acp_port_candidate_invalid/);
    assert.deepEqual(await readdir(directory), []);
  `);
});

test('harness-entry ACP startup failure releases reservations and records failed state', t => {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'harness-entry-cleanup-'));
  t.after(() => rmSync(workspaceRoot, { recursive: true, force: true }));
  const workspaceId = randomBytes(24).toString('hex');
  const root = join(workspaceRoot, 'tasks', workspaceId);
  const agentDir = join(root, 'agent');
  mkdirSync(join(root, 'repo'), { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  const instanceId = randomBytes(24).toString('hex');
  const otherInstance = 'b'.repeat(48);
  const reservations = join(workspaceRoot, '.workswarm-ports');
  mkdirSync(reservations, { recursive: true });
  symlinkSync(instanceId, join(reservations, '19001'));
  symlinkSync(otherInstance, join(reservations, '19002'));
  writeFileSync(join(agentDir, 'harness.json'), JSON.stringify({
    harness: 'acp',
    acp_product: {
      id: 'fixture',
      launch: { args: [], mcp: 'http', access: 'native', untrustedCheckout: false, env: {}, answers: {}, sidecars: [] },
    },
    instance_id: instanceId,
    run_token: 'fixture-run-token',
    executable: 'relative/path',
    state_workspace_id: workspaceId,
  }));
  const result = spawnSync(process.execPath, [resolve('runner/harness-entry.mjs'), root], {
    env: { ...process.env, BOT_LOCAL_EXECUTION: 'true', BOT_LOCAL_WORKSPACE: workspaceRoot },
    encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.signal, null);
  const state = JSON.parse(readFileSync(join(agentDir, 'harness-state.json'), 'utf8'));
  assert.equal(state.state, 'failed');
  assert.equal(state.error, 'harness_executable_invalid');
  assert.deepEqual(readdirSync(reservations), ['19002']);
});
