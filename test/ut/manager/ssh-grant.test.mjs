import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { Docker } from '../../../manager/docker.mjs';
import { Projects } from '../../../manager/projects.mjs';
import { AssistantComputers } from '../../../manager/assistant-computers.mjs';
import { createManagerServer } from '../../../manager/server.mjs';
import { DockerComputeDriver } from '../../../manager/compute-driver.mjs';
import { RunnerClient } from '../../../manager/runner-client.mjs';
import { sshString } from '../../../runner/ssh-agent.mjs';
import { FakeDocker } from '../../fixtures/fake-docker.mjs';
import { managerDatabase } from '../../fixtures/manager-database.mjs';

const opId = () => randomBytes(24).toString('hex');
const gate = fileURLToPath(new URL('../../../runner/ssh-gate.mjs', import.meta.url));
const key = Buffer.concat([sshString('ssh-ed25519'), sshString(Buffer.alloc(32, 7))]).toString('base64');
const key2 = Buffer.concat([sshString('ssh-ed25519'), sshString(Buffer.alloc(32, 9))]).toString('base64');
const target = {
  id: 'a'.repeat(48),
  alias: 'build-box',
  username: 'deploy',
  host_key_sha256: 'SHA256:' + 'A'.repeat(43),
  public_key: key,
};
const labBoard = {
  id: 'b'.repeat(48),
  alias: 'lab-board',
  username: 'tester',
  host_key_sha256: 'SHA256:' + 'B'.repeat(43),
  public_key: key2,
};

test('the manager forwards a run\'s SSH grant only to the daemon, writes address-hidden ssh_config and never records the grant', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mgr-ssh-')), work = join(dir, 'work'), sockets = join(dir, 'sockets');
  // Runner and agent sockets stay below the 107-byte sun_path limit, also inside deep worktree TMPDIRs.
  const sockDir = Buffer.byteLength(join(dir, 'sock', 'ssh-agent.sock')) < 100 ? join(dir, 'sock') : mkdtempSync(join('/tmp', 'mgr-ssh-'));
  for (const path of [work, sockets, sockDir]) mkdirSync(path, { recursive: true, mode: 0o770 });
  // Undone in reverse order once the test ends, also when it fails halfway: the directories go last.
  const undo = [];
  t.after(async () => { for (const step of undo.reverse()) await step(); });
  undo.push(() => { rmSync(dir, { recursive: true, force: true }); rmSync(sockDir, { recursive: true, force: true }); });
  const previous = { local: process.env.BOT_LOCAL_EXECUTION, work: process.env.BOT_LOCAL_WORKSPACE };
  process.env.BOT_LOCAL_EXECUTION = 'true'; process.env.BOT_LOCAL_WORKSPACE = work;
  undo.push(() => {
    for (const [name, value] of [['BOT_LOCAL_EXECUTION', previous.local], ['BOT_LOCAL_WORKSPACE', previous.work]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  const checks = [];
  const controlPlane = createServer((req, res) => {
    let body = ''; req.on('data', data => { body += data; });
    req.on('end', () => { checks.push({ path: req.url, authorization: req.headers.authorization, body: JSON.parse(body) }); res.end(JSON.stringify({ ok: true })); });
  });
  controlPlane.listen(0, '127.0.0.1'); await once(controlPlane, 'listening');
  undo.push(() => new Promise(resolve => { controlPlane.closeAllConnections(); controlPlane.close(resolve); }));
  const { startRunnerDaemon } = await import('../../../runner/daemon.mjs');
  const token = randomBytes(32).toString('hex'), socketPath = join(sockDir, 'r.sock');
  const daemon = await startRunnerDaemon({ socketPath, token, ssh: { upstream: { url: `http://127.0.0.1:${controlPlane.address().port}` } } });
  undo.push(() => daemon.close());
  assert.ok(daemon.ssh, 'the daemon serves the agent socket');
  const client = new RunnerClient({ socketPath, token });
  undo.push(() => client.close());
  const docker = new FakeDocker();
  docker.volumeName = async () => null;
  docker.runnerClient = () => client;
  docker.runner = async (_container, input, timeout) => { docker.runs.push(input); return client.execute(input, { timeoutMs: timeout }); };
  const projects = new Projects({ db: await managerDatabase(t), data: dir, docker, deployment: 'ssh1434', image: 'approved', runnerSockets: sockets });
  undo.push(() => projects.shutdown());
  // Calls go through the manager's own HTTP routing (manager/server.mjs), which checks the body's fields.
  const managerToken = randomBytes(32);
  const { server, recovered } = createManagerServer({ projects, token: managerToken });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  undo.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  await recovered;
  const call = async (action, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/projects/101/${action}`, { method: 'POST',
      headers: { authorization: 'Bearer ' + managerToken.toString('base64'), 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const value = await res.json();
    if (res.status !== 200) throw Object.assign(new Error(value.error), { status: res.status });
    return value.result;
  };
  const execute = body => call('execute', body);
  await projects.register('101');

  const grant = 'rsg_' + randomBytes(32).toString('base64url');
  const ssh = { grant, targets: [target, labBoard], allowed: [target.id] };
  const command = `env | grep -E '^(SSH_|BOT_SSH)' | sort; ${process.execPath} ${gate} check ${daemon.ssh.socketPath} ${target.id} && echo allowed`;
  const operation = opId();
  const result = await execute({ operation_id: operation, generation: 1, request: { type: 'command', command, timeout_ms: 20_000 }, ssh });
  assert.equal(result.ok, true, JSON.stringify(result));
  const output = result.result.output;
  assert.match(output, new RegExp(`^SSH_AUTH_SOCK=${daemon.ssh.socketPath}$`, 'm'));
  assert.doesNotMatch(output, /SSH_ASKPASS/);
  assert.match(output, /^allowed$/m);
  assert.deepEqual(checks.map(row => [row.path, row.authorization, row.body.target]), [['/v1/ssh/check', 'Bearer ' + grant, target.id]]);
  // The same command without a grant has no SSH context and is refused.
  const bare = await execute({ operation_id: opId(), generation: 1, request: { type: 'command', command, timeout_ms: 20_000 } });
  assert.doesNotMatch(bare.result.output, /SSH_AUTH_SOCK|allowed/);

  // The computer's ssh_config and public keys, written by the manager into the runner directory it owns.
  const computer = join(sockets, createHash('sha256').update(projects.names('101', 1).container).digest('hex').slice(0, 24));
  const config = readFileSync(join(computer, 'ssh_config'), 'utf8');
  assert.match(config, /^Match originalhost build-box exec /m);
  assert.match(config, /^ {2}HostName build-box\.ssh\.bot\.invalid$/m);
  assert.match(config, /^ {2}Port 22$/m);
  assert.match(config, /^Host lab-board$/m);
  assert.doesNotMatch(config, /ClearAllForwardings/i);
  assert.equal(statSync(computer).mode & 0o777, 0o750);
  assert.equal(statSync(join(computer, 'ssh_config')).mode & 0o777, 0o640);
  assert.equal(statSync(join(computer, 'ssh-keys')).mode & 0o777, 0o750);
  assert.deepEqual(readdirSync(join(computer, 'ssh-keys')).sort(), [target.id + '.pub', labBoard.id + '.pub'].sort());
  for (const id of [target.id, labBoard.id]) assert.equal(statSync(join(computer, 'ssh-keys', id + '.pub')).mode & 0o777, 0o640);
  assert.equal(readFileSync(join(computer, 'ssh-keys', target.id + '.pub'), 'utf8'), `ssh-ed25519 ${key} build-box\n`);

  // Neither the ledger, its trajectory files nor the runner journal keep the grant; a replay answers without it.
  assert.ok(!JSON.stringify(await projects.db.sql`SELECT * FROM operations`).includes(grant));
  const files = [];
  const walk = path => { for (const entry of readdirSync(path, { withFileTypes: true })) entry.isDirectory() ? walk(join(path, entry.name)) : files.push(join(path, entry.name)); };
  walk(dir);
  for (const file of files.filter(path => !path.endsWith('.sock'))) assert.ok(!readFileSync(file).includes(grant), file);
  const replay = await execute({ operation_id: operation, generation: 1, request: { type: 'command', command, timeout_ms: 20_000 } });
  assert.equal(replay.result.output, output);

  // An agent start registers the agent process: the groups of its direct children use the grant (runner/agent.mjs).
  const workspace = opId();
  assert.equal((await execute({ operation_id: opId(), generation: 1, request: { type: 'workspace_init', workspace_id: workspace } })).ok, true);
  mkdirSync(join(work, 'tasks', workspace, 'agent'), { recursive: true });
  writeFileSync(join(work, 'tasks', workspace, 'agent', 'input.json'), '{}');
  assert.equal(daemon.ssh.agents.size, 0);
  undo.push(() => execute({ operation_id: opId(), generation: 1, request: { type: 'reap', workspace_id: workspace } }).catch(() => {}));
  const started = await execute({ operation_id: opId(), generation: 1, request: { type: 'workspace_agent_start', workspace_id: workspace }, ssh });
  assert.equal(started.result?.started, true, JSON.stringify(started));
  assert.equal(daemon.ssh.agents.size, 1);
  const [agentPid] = daemon.ssh.agents.keys();
  assert.equal(daemon.ssh.groups.get(agentPid)?.kind, 'agent');
  assert.equal(daemon.ssh.groups.get(agentPid)?.workspace, workspace);
  await execute({ operation_id: opId(), generation: 1, request: { type: 'reap', workspace_id: workspace } });

  // A session's pid comes from its task's agent/state.json, which every task can write. Task B's file names task A's
  // running agent: B's continue must not move A's agent to B's grant; A's own continue does.
  const [taskA, taskB] = [opId(), opId()];
  for (const task of [taskA, taskB]) {
    assert.equal((await execute({ operation_id: opId(), generation: 1, request: { type: 'workspace_init', workspace_id: task } })).ok, true);
    mkdirSync(join(work, 'tasks', task, 'agent'), { recursive: true });
  }
  const agentA = spawn('sleep', ['30'], { detached: true, windowsHide: true, stdio: 'ignore' });
  undo.push(() => { try { process.kill(-agentA.pid, 'SIGKILL'); } catch {} });
  assert.ok(daemon.ssh.register(agentA.pid, ssh, 'agent', taskA));
  for (const task of [taskA, taskB]) writeFileSync(join(work, 'tasks', task, 'agent', 'state.json'), JSON.stringify({ state: 'running', pid: agentA.pid }));
  const grantB = { ...ssh, grant: 'rsg_' + randomBytes(32).toString('base64url') }, grantA2 = { ...ssh, grant: 'rsg_' + randomBytes(32).toString('base64url') };
  assert.equal((await execute({ operation_id: opId(), generation: 1, request: { type: 'workspace_agent_continue', workspace_id: taskB }, ssh: grantB })).ok, true);
  assert.equal(daemon.ssh.agents.get(agentA.pid).grant.secret, ssh.grant);
  assert.equal((await execute({ operation_id: opId(), generation: 1, request: { type: 'workspace_agent_continue', workspace_id: taskA }, ssh: grantA2 })).ok, true);
  assert.equal(daemon.ssh.agents.get(agentA.pid).grant.secret, grantA2.grant);
  try { process.kill(-agentA.pid, 'SIGKILL'); } catch {}

  // Daemon-level regression (#1379/#1434): manager/projects.mjs sends `{ type: 'reap', workspace_id, keep_agent: true }`
  // after every non-background workspace_command. That reap must keep the live agent's broker registration intact so a
  // second ssh-gate check still succeeds, while releasing non-agent command registrations; a full reap without keep_agent revokes it.
  const keepWs = opId();
  assert.equal((await execute({ operation_id: opId(), generation: 1, request: { type: 'workspace_init', workspace_id: keepWs } })).ok, true);
  const agentRunner = spawn(process.execPath, ['--input-type=module', '-e', `
    import { spawnSync } from 'node:child_process';
    import readline from 'node:readline';
    for await (const _ of readline.createInterface({ input: process.stdin })) {
      const r = spawnSync(process.execPath, [process.env.GATE, 'check', process.env.SOCK, process.env.TARGET], { stdio: 'ignore' });
      console.log(String(r.status));
    }
  `], { detached: true, windowsHide: true, env: { ...process.env, GATE: gate, SOCK: daemon.ssh.socketPath, TARGET: target.id }, stdio: ['pipe', 'pipe', 'inherit'] });
  undo.push(() => { try { process.kill(-agentRunner.pid, 'SIGKILL'); } catch {} });
  const keepGrant = { ...ssh, grant: 'rsg_' + randomBytes(32).toString('base64url') };
  assert.ok(daemon.ssh.register(agentRunner.pid, keepGrant, 'agent', keepWs));
  const bgCmd = spawn('sleep', ['30'], { detached: true, windowsHide: true, stdio: 'ignore' });
  undo.push(() => { try { process.kill(-bgCmd.pid, 'SIGKILL'); } catch {} });
  assert.ok(daemon.ssh.register(bgCmd.pid, keepGrant, 'command', keepWs));
  const askAgentCheck = () => new Promise(resolve => {
    agentRunner.stdout.once('data', d => resolve(Number(String(d).trim())));
    agentRunner.stdin.write('go\n');
  });
  const checksBeforeKeepReap = checks.length;
  assert.equal(await askAgentCheck(), 0);
  // Running a non-background workspace_command triggers manager/projects.mjs's real post-command reap with keep_agent: true.
  const runsBeforeWsCmd = docker.runs.length;
  assert.equal((await execute({ operation_id: opId(), generation: 1, request: { type: 'workspace_command', workspace_id: keepWs, command: 'echo ok', timeout_ms: 20_000 } })).ok, true);
  assert.ok(docker.runs.slice(runsBeforeWsCmd).some(r => r.type === 'reap' && r.workspace_id === keepWs && r.keep_agent === true),
    'manager sent real post-command reap with keep_agent: true');
  assert.equal(daemon.ssh.groups.has(bgCmd.pid), false, 'keep_agent reap still releases command registrations in that workspace');
  assert.equal(daemon.ssh.agents.get(agentRunner.pid)?.grant.secret, keepGrant.grant, 'keep_agent reap preserves live agent registration');
  assert.equal(await askAgentCheck(), 0, 'live agent still passes ssh-gate check after keep_agent reap');
  assert.equal(checks.slice(checksBeforeKeepReap).filter(r => r.authorization === 'Bearer ' + keepGrant.grant).length, 2);
  // Full workspace reap (without keep_agent) revokes the agent registration so subsequent checks fail.
  assert.equal((await execute({ operation_id: opId(), generation: 1, request: { type: 'reap', workspace_id: keepWs } })).ok, true);
  assert.equal(daemon.ssh.agents.get(agentRunner.pid), undefined);
  assert.notEqual(await askAgentCheck(), 0);
  agentRunner.stdin.end();

  // A compute node (#1380) routes an execute to the same Projects; its driver accepts the grant beside the cluster fields.
  const driver = new DockerComputeDriver({ dataDir: join(dir, 'node'), docker });
  driver.projects = projects; driver.ready = true;
  const relayed = await driver.dispatchLocalManagerRequest('POST', '/v1/projects/101/execute', { operation_id: opId(), generation: 1,
    request: { type: 'command', command: 'echo "$SSH_AUTH_SOCK"', timeout_ms: 20_000 }, ssh, node_id: 'lab-node-1', binding_epoch: 1 });
  assert.equal(relayed.result.output.trim(), daemon.ssh.socketPath);

  // A grant rides only with a call that starts processes, and only in its validated shape.
  await assert.rejects(execute({ operation_id: opId(), generation: 1, request: { type: 'read', path: 'x' }, ssh }), /invalid_ssh_grant/);
  await assert.rejects(execute({ operation_id: opId(), generation: 1, request: { type: 'command', command: 'true' },
    ssh: { ...ssh, targets: [{ ...target, alias: 'x\nHost *' }] } }), /invalid_ssh_grant/);
  await assert.rejects(call('stop', { operation_id: opId(), generation: 1, ssh }), /invalid_input/);
  await assert.rejects(projects.operate('101', 'stop', { operation_id: opId(), generation: 1, ssh }), /invalid_ssh_grant/);
});

test('a one-shot exec of the runner never carries an SSH grant', async () => {
  const docker = new Docker('/nonexistent.sock');
  let sent;
  docker.execRunner = async (_container, input) => { sent = input; return { ok: true }; };
  await docker.runner('computer', { operation_id: opId(), type: 'command', command: 'true', ssh: { grant: 'rsg_x' } });
  assert.equal(Object.hasOwn(sent, 'ssh'), false);
});

test('assistant computers seal /run/bot-runner, forward validated SSH grants, clear ssh_config & broker state on release/reuse, and fail closed on clear error', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mgr-ac-ssh-')), work = join(dir, 'work'), sockets = join(dir, 'sockets'), homes = join(dir, 'homes');
  const sockDir = Buffer.byteLength(join(dir, 'sock', 'ssh-agent.sock')) < 100 ? join(dir, 'sock') : mkdtempSync(join('/tmp', 'mgr-ac-ssh-'));
  for (const path of [work, sockets, homes, sockDir]) mkdirSync(path, { recursive: true, mode: 0o770 });
  const undo = [];
  t.after(async () => { for (const step of undo.reverse()) await step(); });
  undo.push(() => { rmSync(dir, { recursive: true, force: true }); rmSync(sockDir, { recursive: true, force: true }); });
  const previous = { local: process.env.BOT_LOCAL_EXECUTION, work: process.env.BOT_LOCAL_WORKSPACE };
  process.env.BOT_LOCAL_EXECUTION = 'true'; process.env.BOT_LOCAL_WORKSPACE = work;
  undo.push(() => {
    for (const [name, value] of [['BOT_LOCAL_EXECUTION', previous.local], ['BOT_LOCAL_WORKSPACE', previous.work]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });

  const checks = [];
  const controlPlane = createServer((req, res) => {
    let body = ''; req.on('data', data => { body += data; });
    req.on('end', () => { checks.push({ path: req.url, authorization: req.headers.authorization, body: JSON.parse(body) }); res.end(JSON.stringify({ ok: true })); });
  });
  controlPlane.listen(0, '127.0.0.1'); await once(controlPlane, 'listening');
  undo.push(() => new Promise(resolve => { controlPlane.closeAllConnections(); controlPlane.close(resolve); }));

  const { startRunnerDaemon } = await import('../../../runner/daemon.mjs');
  const token = randomBytes(32).toString('hex'), socketPath = join(sockDir, 'r.sock');
  const daemon = await startRunnerDaemon({ socketPath, token, ssh: { upstream: { url: `http://127.0.0.1:${controlPlane.address().port}` } } });
  undo.push(() => daemon.close());
  const client = new RunnerClient({ socketPath, token });
  undo.push(() => client.close());

  const docker = new FakeDocker();
  docker.homesMount = homes;
  docker.info = { NCPU: 8, MemTotal: 32 * 1024 ** 3 };
  await docker.request('POST', '/volumes/create', { Name: 'bot_runner-sockets', Labels: { 'department.bot.kind': 'runner-sockets' } });
  docker.volumeName = async mount => mount === homes ? 'assistant-homes-vol' : mount === sockets ? 'bot_runner-sockets' : null;
  docker.runnerClient = () => client;
  let containerModeReap = false;
  docker.runner = async (_container, input, timeout) => {
    docker.runs.push(input);
    const res = await client.execute(input, { timeoutMs: timeout });
    // In host-mode unit tests, runner/executor.mjs refuses container-wide kill (`reap_failed`) to protect host PIDs;
    // daemon releaseSsh (`sshBroker.clear()`) still runs before returning. Toggle containerModeReap to test BOTH the
    // real fail-closed discard path on reap_failed AND the normal container-mode idle/reuse lifecycle.
    if (containerModeReap && input.type === 'reap' && !input.workspace_id && !res.ok && res.error === 'reap_failed') {
      return { ok: true, result: { killed: 0, remaining: 0 } };
    }
    return res;
  };

  const projects = new Projects({ db: await managerDatabase(t), data: dir, docker, deployment: 'acssh1436', image: 'approved', runnerSockets: sockets });
  undo.push(() => projects.shutdown());
  const assistants = new AssistantComputers({
    docker,
    db: projects.db,
    deployment: projects.deployment,
    image: 'approved',
    homes,
    runnerSocket: {
      prepare: cname => projects.prepareRunnerSocket(cname),
      seal: info => projects.sealRunnerSocketDir(info),
      writeSshConfig: (cname, targets) => projects.writeSshConfig(cname, targets),
      clearSshConfig: cname => projects.clearSshConfig(cname),
      cleanup: cname => projects.cleanupRunnerSocket(cname),
    },
  });
  undo.push(() => assistants.shutdown());

  const owner = '1'.repeat(32), fence = 'f'.repeat(64);
  mkdirSync(join(homes, owner, 'home-1'), { recursive: true, mode: 0o700 });
  const managerToken = randomBytes(32);
  const { server, recovered } = createManagerServer({ projects, token: managerToken, assistants });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  undo.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  await recovered;

  const acCall = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: { authorization: 'Bearer ' + managerToken.toString('base64'), 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const value = await res.json();
    if (res.status !== 200) throw Object.assign(new Error(value.error), { status: res.status });
    return value.result;
  };

  // Acquire creates the assistant container and seals /run/bot-runner to 0750 after health succeeds.
  const acquired = await acCall('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-1', fence, home_generation: 1, home_mode: 'rw', harness: true });
  assert.equal(acquired.state, 'ready');
  const containerName = assistants.name(owner);
  const runnerDir = join(sockets, createHash('sha256').update(containerName).digest('hex').slice(0, 24));
  assert.equal(statSync(runnerDir).mode & 0o777, 0o750);

  // A live background command returns a startup snapshot. Its success line can arrive later in the same log.
  async function assertBackgroundCheck(result, marker) {
    let output = result.output;
    for (let i = 0; result.running && !marker.test(output) && i < 200; i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
      output = readFileSync(result.log_path, 'utf8');
    }
    assert.match(output, marker);
  }

  // Execute forwards validated SSH grant with normalized project prefix and writes ssh_config + ssh-keys/.
  const prefixedTarget = { ...target, alias: 'acme__web--build-box' };
  const grant = 'rsg_' + randomBytes(32).toString('base64url');
  const ssh = { grant, targets: [prefixedTarget, labBoard], allowed: [prefixedTarget.id] };
  const cmd = `env | grep -E '^(SSH_|BOT_SSH)' | sort; ${process.execPath} ${gate} check ${daemon.ssh.socketPath} ${prefixedTarget.id} && echo allowed`;
  const ran = await acCall('POST', `/v1/assistant-computers/${owner}/execute`, {
    turn: 'turn-1', operation_id: opId(), request: { type: 'command', command: cmd, timeout_ms: 20_000, keep_background: true }, ssh,
  });
  assert.equal(ran.ok, true, JSON.stringify(ran));
  await assertBackgroundCheck(ran.result, /^allowed$/m);
  assert.deepEqual(checks.map(row => [row.path, row.authorization, row.body.target]), [['/v1/ssh/check', 'Bearer ' + grant, prefixedTarget.id]]);
  const config = readFileSync(join(runnerDir, 'ssh_config'), 'utf8');
  assert.match(config, /^Match originalhost acme__web--build-box exec /m);
  assert.match(config, /^ {2}HostName acme__web--build-box\.ssh\.bot\.invalid$/m);
  assert.equal(statSync(join(runnerDir, 'ssh_config')).mode & 0o777, 0o640);
  assert.equal(statSync(join(runnerDir, 'ssh-keys')).mode & 0o777, 0o750);
  assert.deepEqual(readdirSync(join(runnerDir, 'ssh-keys')).sort(), [prefixedTarget.id + '.pub', labBoard.id + '.pub'].sort());
  for (const id of [prefixedTarget.id, labBoard.id]) assert.equal(statSync(join(runnerDir, 'ssh-keys', id + '.pub')).mode & 0o777, 0o640);
  // Because keep_background=true, the broker still holds the command group until turn release reaps it.
  assert.ok(daemon.ssh.groups.size >= 1);

  // Compute node driver routes /v1/assistant-computers/:owner/execute with SSH grants identically.
  const driver = new DockerComputeDriver({ dataDir: join(dir, 'node'), docker });
  driver.projects = projects; driver.assistants = assistants; driver.ready = true;
  const relayed = await driver.dispatchLocalManagerRequest('POST', `/v1/assistant-computers/${owner}/execute`, {
    turn: 'turn-1', operation_id: opId(), request: { type: 'command', command: 'echo "$SSH_AUTH_SOCK"', timeout_ms: 20_000 }, ssh,
  });
  assert.equal(relayed.result.output.trim(), daemon.ssh.socketPath);

  // Invalid SSH grant shapes or non-process calls fail closed with invalid_ssh_grant.
  await assert.rejects(acCall('POST', `/v1/assistant-computers/${owner}/execute`, {
    turn: 'turn-1', operation_id: opId(), request: { type: 'assistant_read', path: '/workspace/a' }, ssh,
  }), /invalid_ssh_grant/);
  await assert.rejects(acCall('POST', `/v1/assistant-computers/${owner}/execute`, {
    turn: 'turn-1', operation_id: opId(), request: { type: 'command', command: 'true' }, ssh: { ...ssh, targets: [{ ...prefixedTarget, host: '10.0.0.1' }] },
  }), /invalid_ssh_grant/);

  // First verify real fail-closed release when reap returns reap_failed (not masked): container is discarded and broker is cleared.
  const reapFailedRelease = await acCall('POST', `/v1/assistant-computers/${owner}/release`, { turn: 'turn-1', remove: false });
  assert.equal(reapFailedRelease.state, 'removed');
  assert.equal(daemon.ssh.groups.size, 0);
  assert.equal(daemon.ssh.agents.size, 0);

  // Now exercise container-mode idle release + reuse with zero residue.
  containerModeReap = true;
  const acquired2 = await acCall('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-1b', fence, home_generation: 1, home_mode: 'rw', harness: true });
  assert.equal(acquired2.state, 'ready');
  const ran2 = await acCall('POST', `/v1/assistant-computers/${owner}/execute`, {
    turn: 'turn-1b', operation_id: opId(), request: { type: 'command', command: cmd, timeout_ms: 20_000, keep_background: true }, ssh,
  });
  assert.equal(ran2.ok, true, JSON.stringify(ran2));
  await assertBackgroundCheck(ran2.result, /^allowed$/m);
  assert.ok(daemon.ssh.groups.size >= 1);
  const released = await acCall('POST', `/v1/assistant-computers/${owner}/release`, { turn: 'turn-1b', remove: false });
  assert.equal(released.state, 'idle');
  assert.equal(daemon.ssh.groups.size, 0);
  assert.equal(daemon.ssh.agents.size, 0);
  assert.equal(existsSync(join(runnerDir, 'ssh_config')), false);
  assert.equal(existsSync(join(runnerDir, 'ssh-keys')), false);

  // Reusing the idle container for a turn without SSH starts clean (and clears any stray ssh_config).
  await projects.writeSshConfig(containerName, [prefixedTarget]);
  assert.equal(existsSync(join(runnerDir, 'ssh_config')), true);
  const reused = await acCall('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-2', fence, home_generation: 1, home_mode: 'rw', harness: true });
  assert.equal(reused.reused, true);
  assert.equal(existsSync(join(runnerDir, 'ssh_config')), false);
  const bare = await acCall('POST', `/v1/assistant-computers/${owner}/execute`, {
    turn: 'turn-2', operation_id: opId(), request: { type: 'command', command: cmd, timeout_ms: 20_000 },
  });
  assert.doesNotMatch(bare.result.output, /SSH_AUTH_SOCK|allowed/);

  // If clearing ssh_config fails on release, the manager fails closed by discarding the container.
  const origClear = assistants.runnerSocket.clearSshConfig;
  assistants.runnerSocket.clearSshConfig = async () => { throw new Error('EACCES'); };
  const failedRelease = await acCall('POST', `/v1/assistant-computers/${owner}/release`, { turn: 'turn-2', remove: false });
  assert.equal(failedRelease.state, 'removed');
  assistants.runnerSocket.clearSshConfig = origClear;

  // Concurrent multi-holder SSH union: turn-a (target A) and turn-b (target B) share ssh_config union;
  // releasing turn-a reaps only turn-a's workspace broker grant and shrinks ssh_config to target B only.
  const wsA = opId(), wsB = opId();
  const grantA = 'rsg_' + randomBytes(32).toString('base64url');
  const grantB = 'rsg_' + randomBytes(32).toString('base64url');
  const sshA = { grant: grantA, targets: [prefixedTarget], allowed: [prefixedTarget.id] };
  const sshB = { grant: grantB, targets: [labBoard], allowed: [labBoard.id] };
  const acqA = await acCall('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-a', workspace_id: wsA, fence, home_generation: 1, home_mode: 'rw', harness: true });
  const acqB = await acCall('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-b', workspace_id: wsB, fence, home_generation: 1, home_mode: 'rw', harness: true });
  assert.deepEqual([acqA.state, acqB.state, acqB.reused], ['ready', 'ready', true]);
  const runA = await acCall('POST', `/v1/assistant-computers/${owner}/execute`, {
    turn: 'turn-a', operation_id: opId(), request: { type: 'command', command: `${process.execPath} ${gate} check ${daemon.ssh.socketPath} ${prefixedTarget.id} && echo ok-a`, timeout_ms: 20_000, keep_background: true }, ssh: sshA,
  });
  await assertBackgroundCheck(runA.result, /^ok-a$/m);
  // Keep turn-b's command leader process actively running while turn-a releases so broker sweep sees a live sibling group.
  const bReadyFile = join(dir, 'turn-b-ready');
  const bStopFile = join(dir, 'turn-b-stop');
  undo.push(async () => {
    try { writeFileSync(bStopFile, 'go'); } catch {}
    await client.execute({ operation_id: opId(), type: 'reap', workspace_id: wsA }).catch(() => {});
    await client.execute({ operation_id: opId(), type: 'reap', workspace_id: wsB }).catch(() => {});
  });
  const runBPromise = acCall('POST', `/v1/assistant-computers/${owner}/execute`, {
    turn: 'turn-b',
    operation_id: opId(),
    request: {
      type: 'command',
      command: `${process.execPath} ${gate} check ${daemon.ssh.socketPath} ${labBoard.id} && touch ${JSON.stringify(bReadyFile)} && while [ ! -f ${JSON.stringify(bStopFile)} ]; do sleep 0.05; done && ${process.execPath} ${gate} check ${daemon.ssh.socketPath} ${labBoard.id} && echo ok-b`,
      timeout_ms: 20_000,
    },
    ssh: sshB,
  });
  for (let i = 0; i < 200 && !existsSync(bReadyFile); i++) await new Promise(r => setTimeout(r, 25));
  assert.equal(existsSync(bReadyFile), true, 'turn-b should start and pass initial ssh check');
  const unionConfig = readFileSync(join(runnerDir, 'ssh_config'), 'utf8');
  assert.match(unionConfig, /Match originalhost acme__web--build-box exec /);
  assert.match(unionConfig, /Match originalhost lab-board exec /);
  assert.deepEqual(readdirSync(join(runnerDir, 'ssh-keys')).sort(), [prefixedTarget.id + '.pub', labBoard.id + '.pub'].sort());
  assert.equal(daemon.ssh.groups.size, 2);

  // Release turn-a while turn-b stays active: scoped reap clears only wsA, ssh_config shrinks to labBoard only,
  // and turn-b's live command still passes its second ssh check and finishes cleanly.
  const relA = await acCall('POST', `/v1/assistant-computers/${owner}/release`, { turn: 'turn-a', remove: false });
  assert.deepEqual(relA, { state: 'busy', released: true });
  assert.equal(daemon.ssh.groups.size, 1);
  const narrowedConfig = readFileSync(join(runnerDir, 'ssh_config'), 'utf8');
  assert.doesNotMatch(narrowedConfig, /acme__web--build-box/);
  assert.match(narrowedConfig, /Match originalhost lab-board exec /);
  assert.deepEqual(readdirSync(join(runnerDir, 'ssh-keys')), [labBoard.id + '.pub']);

  writeFileSync(bStopFile, 'go');
  const runB = await runBPromise;
  assert.equal(runB.ok, true, JSON.stringify(runB));
  assert.match(runB.result.output, /^ok-b$/m);

  // Register a kept background group on turn-b and join a non-SSH turn-c; releasing turn-b clears both wsB and ssh_config.
  const bgReadyFile = join(dir, 'bg-b.ready');
  const bgB = await acCall('POST', `/v1/assistant-computers/${owner}/execute`, {
    turn: 'turn-b',
    operation_id: opId(),
    request: {
      type: 'command',
      command: `${process.execPath} ${gate} check ${daemon.ssh.socketPath} ${labBoard.id} && touch ${JSON.stringify(bgReadyFile)} && sleep 30`,
      timeout_ms: 20_000,
      keep_background: true,
    },
    ssh: sshB,
  });
  assert.equal(bgB.ok, true, JSON.stringify(bgB));
  for (let i = 0; i < 200 && !existsSync(bgReadyFile); i++) await new Promise(r => setTimeout(r, 25));
  assert.equal(existsSync(bgReadyFile), true, 'turn-b background command should pass ssh check and stay alive');
  assert.ok(daemon.ssh.groups.size >= 1);

  // Join a third non-SSH turn-c, then release turn-b: remaining union is empty so ssh_config is cleared immediately.
  const acqC = await acCall('PUT', `/v1/assistant-computers/${owner}`, { turn: 'turn-c', fence, home_generation: 1, home_mode: 'rw', harness: true });
  assert.equal(acqC.state, 'ready');
  const relB = await acCall('POST', `/v1/assistant-computers/${owner}/release`, { turn: 'turn-b', remove: false });
  assert.deepEqual(relB, { state: 'busy', released: true });
  assert.equal(daemon.ssh.groups.size, 0);
  assert.equal(existsSync(join(runnerDir, 'ssh_config')), false);
  assert.equal(existsSync(join(runnerDir, 'ssh-keys')), false);

  // Releasing final turn-c transitions to idle cleanly.
  const relC = await acCall('POST', `/v1/assistant-computers/${owner}/release`, { turn: 'turn-c', remove: false });
  assert.deepEqual(relC, { state: 'idle', released: true });
});

test('writeSshConfig and prepareRunnerSocketDir keep group-readable modes (0640/0750) under manager umask 0077', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mgr-ssh-umask-')), sockets = join(dir, 'sockets');
  mkdirSync(sockets, { recursive: true, mode: 0o770 });
  const docker = new FakeDocker();
  const projects = new Projects({ db: await managerDatabase(t), data: dir, docker, deployment: 'sshumask', image: 'approved', runnerSockets: sockets });
  const previousUmask = process.umask(0o077);
  projects.db.beforeClose(async () => {
    process.umask(previousUmask);
    await projects.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  const cname = 'bot-assistant-umask-check';
  const runnerDir = join(sockets, projects.runnerSocketKey(cname));
  const keysDir = join(runnerDir, 'ssh-keys');
  const configPath = join(runnerDir, 'ssh_config');

  // Fresh write under process.umask(0o077) (production umask in manager/main.mjs & manager/node-agent.mjs):
  // ssh_config and *.pub must be 0640 and ssh-keys + runnerDir must be 0750 so container uid 10001 (gid 10001) can read them.
  await projects.writeSshConfig(cname, [target, labBoard]);
  assert.equal(statSync(runnerDir).mode & 0o777, 0o750);
  assert.equal(statSync(keysDir).mode & 0o777, 0o750);
  assert.equal(statSync(configPath).mode & 0o777, 0o640);
  for (const row of [target, labBoard]) {
    assert.equal(statSync(join(keysDir, `${row.id}.pub`)).mode & 0o777, 0o640);
  }

  // Simulate pre-existing restrictive permissions left by an older manager run (0700 dirs, 0600 files), plus an in-flight .tmp file.
  chmodSync(configPath, 0o600);
  chmodSync(join(keysDir, `${target.id}.pub`), 0o600);
  chmodSync(keysDir, 0o700);
  chmodSync(runnerDir, 0o700);
  writeFileSync(join(keysDir, 'inflight.pub.deadbeef.tmp'), 'tmp', { mode: 0o600 });

  // Re-writing heals runnerDir, ssh-keys, ssh_config and remaining *.pub, removes stale labBoard.pub, and leaves concurrent .tmp intact.
  await projects.writeSshConfig(cname, [target]);
  assert.equal(statSync(runnerDir).mode & 0o777, 0o750);
  assert.equal(statSync(keysDir).mode & 0o777, 0o750);
  assert.equal(statSync(configPath).mode & 0o777, 0o640);
  assert.equal(statSync(join(keysDir, `${target.id}.pub`)).mode & 0o777, 0o640);
  assert.equal(existsSync(join(keysDir, `${labBoard.id}.pub`)), false);
  assert.equal(existsSync(join(keysDir, 'inflight.pub.deadbeef.tmp')), true);

  // prepareRunnerSocketDir on container start/restart clears stale ssh_config & ssh-keys even if they were 0600/0700.
  chmodSync(configPath, 0o600);
  chmodSync(keysDir, 0o700);
  const prepared = await projects.prepareRunnerSocketDir({ dir: runnerDir, socketPath: join(runnerDir, 'runner.sock') });
  assert.equal(statSync(runnerDir).mode & 0o777, 0o770);
  assert.equal(statSync(join(runnerDir, '.token')).mode & 0o777, 0o640);
  assert.equal(existsSync(configPath), false);
  assert.equal(existsSync(keysDir), false);
  await projects.sealRunnerSocketDir(prepared);
  assert.equal(statSync(runnerDir).mode & 0o777, 0o750);
});
