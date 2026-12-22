import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer as createTcpServer, connect as tcpConnect } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ssh2 from 'ssh2';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { assistantManager } from '../../../fixtures/assistant-computer-fixture.mjs';
import { channelFixture, bindFixture, boundGroup, envelope, finished, inGroup, post, shareAssistantModel, until } from '../../../fixtures/channel-fixture.mjs';
import { settled } from '../../../fixtures/management-fixture.mjs';
import { knowledgeActor } from '../../../fixtures/knowledge-fixture.mjs';
import { scriptedGroup } from '../../../fixtures/scripted-roles.mjs';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import {
  normalizeAssistantSshProjectPrefix,
  resolveAssistantSshTargets,
  SshAccess,
  sshAccess,
  sshPublicKey,
} from '../../../../dist/projects/ssh-access.js';
import { SshAgentBroker } from '../../../../runner/ssh-agent.mjs';
import { publicKeyLine, renderSshConfig } from '../../../../runner/ssh-config.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';
import { channelGet } from '../../../../dist/channels/repo.js';

const runnerCode = fileURLToPath(new URL('../../../../runner', import.meta.url));
const sftpServerPath = ['/usr/lib/openssh/sftp-server', '/usr/lib/sftp-server', '/usr/libexec/openssh/sftp-server'].find(p => existsSync(p));

function generatedKey(type, options) {
  for (;;) {
    const pair = ssh2.utils.generateKeyPairSync(type, options);
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error) && !(ssh2.utils.parseKey(pair.public) instanceof Error)) return pair;
  }
}
const ed25519Key = () => generatedKey('ed25519').private;
const rsaKey = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs1' });

async function seedVerifiedSshTarget(store, {
  id = randomBytes(24).toString('hex'),
  ownerProject = null,
  alias,
  host = '198.51.100.10',
  port = 2222,
  username = 'deploy',
  privateKey = ed25519Key(),
  hostKeySha256 = 'SHA256:' + 'A'.repeat(43),
  jumpHost = null,
  jumpPort = null,
  jumpUsername = null,
  jumpHostKeySha256 = null,
  jumpPrivateKey = null,
  verified = 1,
  auth = 'key',
}) {
  const publicKey = auth === 'key' ? sshPublicKey(privateKey) : null;
  const sealed = store.secrets.seal(
    auth === 'key'
      ? { private_key: privateKey, ...(jumpPrivateKey ? { jump_private_key: jumpPrivateKey } : {}) }
      : { password: 'legacy-password' },
    'ssh-target:' + id,
  );
  await seed(store,
    `INSERT INTO ssh_targets(id,owner_project,alias,host,port,username,host_key_sha256,auth,sealed,route,jump_id,allowed_roles,allow_untrusted_pr,public_key,relay_node,jump_host,jump_port,jump_username,jump_host_key_sha256,verified,verified_at)
     VALUES(?,?,?,?,?,?,?,?,?,'tunnel',NULL,'[]',0,?,NULL,?,?,?,?,?,?)`,
    id, ownerProject, alias, host, port, username, hostKeySha256, auth, sealed, publicKey,
    jumpHost, jumpPort, jumpUsername, jumpHostKeySha256, verified, verified ? new Date().toISOString() : null,
  );
  return { id, alias, privateKey, publicKey };
}

async function bindGlobalTarget(store, targetId, repositoryId) {
  await seed(store, 'INSERT OR IGNORE INTO ssh_target_projects(repository_id,target_id) VALUES(?,?)', repositoryId, targetId);
}

function sshServer({ hostKey = ed25519Key(), users, workdir, allowTcpip = false, allowForwardIn = false }) {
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

function runProcess(file, args, env) {
  return new Promise(resolve => {
    const child = spawn(file, args, { env, detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('close', exitCode => resolve({ code: exitCode, stdout, stderr }));
    runProcess.last = child;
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

async function sshCheck(port, grantSecret, targetId) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/v1/ssh/check',
      method: 'POST',
      headers: { authorization: 'Bearer ' + grantSecret, 'content-type': 'application/json' },
    }, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body || '{}') }));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ target: targetId }));
  });
}

async function openRawTunnel(port, grantSecret, targetId) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/v1/ssh/tunnel/' + targetId,
      method: 'GET',
      headers: { authorization: 'Bearer ' + grantSecret, connection: 'Upgrade', upgrade: 'bot-ssh-tunnel' },
    });
    req.on('upgrade', (_res, socket) => resolve({ status: 101, socket }));
    req.on('response', res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body || '{}') }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function assistantChannelFixture(t) {
  const assistant = await assistantManager(t);
  const manager = {
    call: (method, path, input, timeout) => path.startsWith('/v1/assistant-computers')
      ? assistant.manager.call(method, path, input, timeout)
      : Promise.resolve(method === 'GET' ? { generation: 1, state: 'ready' } : { ok: true, result: {} }),
  };
  const f = await channelFixture(t, store => ({ engine: new TaskEngine(store, manager), assistantHomes: assistant.homes }));
  await shareAssistantModel(f);
  f.groupModelId = f.assistantModel.id;
  const service = f.service.management.service.assistants;
  await until(() => service.reconciled);
  return { ...f, assistant, service };
}

const replyJson = (res, message) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 12, completion_tokens: 4 } }));
};
const toolCallJson = (res, name, args, id = 'call-' + name) =>
  replyJson(res, { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const toolObs = body => body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));

test('assistant SSH alias prefixing avoids collisions across global and multiple projects and excludes unverified/password hosts', async t => {
  const h = await harness(t), { admin } = await setup(h), acc = await account(admin);
  await repository(admin, acc.id, '101');
  await repository(admin, acc.id, '102');
  await seed(h.store, "UPDATE repositories SET full_name='Acme-Org/Web_App' WHERE id='101'");
  await seed(h.store, "UPDATE repositories SET full_name='Beta/Web_App' WHERE id='102'");

  assert.equal(normalizeAssistantSshProjectPrefix('Acme-Org/Web_App', '101'), 'acme-org__web_app');
  assert.equal(normalizeAssistantSshProjectPrefix('Org/Repo.Name', '102'), 'org__repo.name');

  const globalShared = await seedVerifiedSshTarget(h.store, { alias: 'prod-1', ownerProject: null });
  const globalUnbound = await seedVerifiedSshTarget(h.store, { alias: 'ops-bastion', ownerProject: null });
  const proj101 = await seedVerifiedSshTarget(h.store, { alias: 'prod-1', ownerProject: '101', jumpHost: '198.51.100.2', jumpPort: 22, jumpUsername: 'jump', jumpHostKeySha256: 'SHA256:' + 'J'.repeat(43) });
  const proj102 = await seedVerifiedSshTarget(h.store, { alias: 'prod-1', ownerProject: '102' });
  await seedVerifiedSshTarget(h.store, { alias: 'unverified-box', ownerProject: '101', verified: 0 });
  await seedVerifiedSshTarget(h.store, { alias: 'legacy-pass', ownerProject: '101', auth: 'password', verified: 0 });
  await bindGlobalTarget(h.store, globalShared.id, '101');

  // Unconfined super admin sees both global hosts (raw alias) + both project-owned hosts (prefixed), zero collisions.
  const all = resolveAssistantSshTargets(h.store, { projectIds: ['101', '102'], includeAllGlobal: true });
  assert.deepEqual(
    all.map(e => ({ alias: e.effectiveAlias, scope: e.scope, owner: e.ownerProjectName })),
    [
      { alias: 'acme-org__web_app--prod-1', scope: 'project', owner: 'Acme-Org/Web_App' },
      { alias: 'beta__web_app--prod-1', scope: 'project', owner: 'Beta/Web_App' },
      { alias: 'ops-bastion', scope: 'global', owner: null },
      { alias: 'prod-1', scope: 'global', owner: null },
    ],
  );
  // Scoped to project 101 without includeAllGlobal: only bound global + 101's project host.
  const scoped101 = resolveAssistantSshTargets(h.store, { projectIds: ['101'], includeAllGlobal: false });
  assert.deepEqual(scoped101.map(e => e.effectiveAlias), ['acme-org__web_app--prod-1', 'prod-1']);
  assert.ok(!scoped101.some(e => e.row.id === globalUnbound.id || e.row.id === proj102.id));

  // Allowlist filters strictly.
  const allowOnlyProj = resolveAssistantSshTargets(h.store, { projectIds: ['101', '102'], includeAllGlobal: false, allowIds: [proj101.id] });
  assert.deepEqual(allowOnlyProj.map(e => e.effectiveAlias), ['acme-org__web_app--prod-1']);
});

test('management assistant gates SSH by config.write, scopes global hosts to unconfined super admin, revokes before completed, and inherits into start_own_task', async t => {
  const f = await assistantChannelFixture(t);
  await seed(f.h.store, "UPDATE repositories SET full_name='Acme/Alpha' WHERE id='101'");
  await seed(f.h.store, "UPDATE repositories SET full_name='Acme/Beta' WHERE id='102'");

  const globalBound101 = await seedVerifiedSshTarget(f.h.store, { alias: 'shared-lab', ownerProject: null });
  const globalUnbound = await seedVerifiedSshTarget(f.h.store, { alias: 'platform-bastion', ownerProject: null });
  const proj101Host = await seedVerifiedSshTarget(f.h.store, { alias: 'app-box', ownerProject: '101' });
  const proj102Host = await seedVerifiedSshTarget(f.h.store, { alias: 'app-box', ownerProject: '102' });
  await seedVerifiedSshTarget(f.h.store, { alias: 'unverified-host', ownerProject: '101', verified: 0 });
  await bindGlobalTarget(f.h.store, globalBound101.id, '101');

  // Local HTTP server exposing global sshAccess so we can verify grant liveness/revocation live.
  const sshSrv = createHttpServer((req, res) => { if (!sshAccess.request(req, res)) { res.statusCode = 404; res.end(); } });
  sshSrv.on('upgrade', (req, sock, head) => { if (!sshAccess.upgrade(req, sock, head)) sock.destroy(); });
  sshSrv.listen(0, '127.0.0.1'); await once(sshSrv, 'listening');
  t.after(() => new Promise(resolve => { sshSrv.closeAllConnections(); sshSrv.close(resolve); }));
  const sshPort = sshSrv.address().port;

  // 1) Unconfined super admin (platform scope): gets unbound global + bound global + both project hosts,
  //    runs run_command with SSH grant, and grant is revoked BEFORE management_messages.state = 'completed'.
  const seenPrompts = [];
  let superGrantPayload = null;
  let grantCheckDuringTurn = null;
  f.modelState.respond = async (body, res) => {
    const sys = body.messages[0].content;
    if (/Generate a short conversation title/.test(sys)) return replyJson(res, { role: 'assistant', content: 'SSH Check' });
    const ctx = JSON.parse(body.messages[1].content);
    const obs = toolObs(body);
    if (!obs.length) {
      seenPrompts.push({ who: 'super_platform', sys, ctx });
      return toolCallJson(res, 'run_command', { command: 'echo ssh-turn-ok' });
    }
    // Check that the SSH grant sent to assistant computer is STILL live during the turn.
    const cmdRun = f.assistant.docker.runs.filter(r => r.type === 'command').at(-1);
    superGrantPayload = cmdRun?.ssh ?? null;
    if (superGrantPayload) grantCheckDuringTurn = await sshCheck(sshPort, superGrantPayload.grant, globalUnbound.id);
    return replyJson(res, { role: 'assistant', content: '完成检查。' });
  };
  const convSuper = (await f.admin('/api/management/conversations', 'POST', { scope: 'platform' })).value.conversation.id;
  const msgSuper = (await f.admin(`/api/management/conversations/${convSuper}/messages`, 'POST', { source_message: 'm-super-1', content: '检查 SSH' })).value;
  const histSuper = await settled(f.admin, convSuper, msgSuper.id);
  assert.equal(histSuper.messages.at(-1).state, 'completed');
  assert.deepEqual(
    seenPrompts[0].ctx.ssh_targets.map(item => item.effective_alias),
    ['acme__alpha--app-box', 'acme__beta--app-box', 'platform-bastion', 'shared-lab'],
  );
  assert.match(seenPrompts[0].sys, /Controlled SSH hosts authorized for this turn \(also listed in ssh_targets\)/);
  assert.ok(superGrantPayload, 'assistant run_command received SSH grant');
  assert.equal(grantCheckDuringTurn?.status, 200);
  // Immediately after settled('completed'), the grant MUST already be revoked (401).
  assert.equal((await sshCheck(sshPort, superGrantPayload.grant, globalUnbound.id)).status, 401);

  // 2) Super admin in single-project scope (project:101): confined to 101's hosts ONLY (no unbound global, no 102 host).
  seenPrompts.length = 0;
  f.modelState.respond = async (body, res) => {
    const sys = body.messages[0].content;
    if (/Generate a short conversation title/.test(sys)) return replyJson(res, { role: 'assistant', content: 'Project 101' });
    seenPrompts.push({ who: 'super_project_101', sys, ctx: JSON.parse(body.messages[1].content) });
    return replyJson(res, { role: 'assistant', content: '已核对。' });
  };
  const convScoped = (await f.admin('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;
  const msgScoped = (await f.admin(`/api/management/conversations/${convScoped}/messages`, 'POST', { source_message: 'm-scoped-1', content: '看下 101 主机' })).value;
  await settled(f.admin, convScoped, msgScoped.id);
  assert.deepEqual(seenPrompts[0].ctx.ssh_targets.map(i => i.effective_alias), ['acme__alpha--app-box', 'shared-lab']);

  // 3) Project admin with config.write on 101 ONLY (and tasks.write on 102 without config.write): gets ONLY 101's hosts!
  const projAdmin = await f.member('ssh-proj-admin', { repository_ids: ['101'] });
  await knowledgeActor(f.h.store, projAdmin.id, '102', ['tasks.read', 'tasks.write']);
  seenPrompts.length = 0;
  f.modelState.respond = async (body, res) => {
    const sys = body.messages[0].content;
    if (/Generate a short conversation title/.test(sys)) return replyJson(res, { role: 'assistant', content: 'Proj Admin' });
    seenPrompts.push({ who: 'proj_admin', sys, ctx: JSON.parse(body.messages[1].content) });
    return replyJson(res, { role: 'assistant', content: '已核对。' });
  };
  const convPA = (await projAdmin.client('/api/management/conversations', 'POST', { scope: 'platform' })).value.conversation.id;
  const msgPA = (await projAdmin.client(`/api/management/conversations/${convPA}/messages`, 'POST', { source_message: 'm-pa-1', content: '检查主机' })).value;
  await settled(projAdmin.client, convPA, msgPA.id);
  assert.deepEqual(seenPrompts[0].ctx.ssh_targets.map(i => i.effective_alias), ['acme__alpha--app-box', 'shared-lab']);
  assert.match(seenPrompts[0].sys, /allow_untrusted_pr.*pre-inspect/i);

  // 4) Collaborator with ONLY tasks.write (no config.write): gets assistant computer, but ZERO SSH targets and NO SSH grant!
  const collab = await f.member('ssh-collab', { repository_ids: [] });
  await knowledgeActor(f.h.store, collab.id, '101', ['tasks.read', 'tasks.write']);
  const runsBeforeCollab = f.assistant.docker.runs.length;
  seenPrompts.length = 0;
  f.modelState.respond = async (body, res) => {
    const sys = body.messages[0].content;
    if (/Generate a short conversation title/.test(sys)) return replyJson(res, { role: 'assistant', content: 'Collab' });
    const obs = toolObs(body);
    if (!obs.length) {
      seenPrompts.push({ who: 'collab', sys, ctx: JSON.parse(body.messages[1].content) });
      return toolCallJson(res, 'run_command', { command: 'echo no-ssh-here' });
    }
    return replyJson(res, { role: 'assistant', content: '已完成。' });
  };
  const convCollab = (await collab.client('/api/management/conversations', 'POST', { scope: 'platform' })).value.conversation.id;
  const msgCollab = (await collab.client(`/api/management/conversations/${convCollab}/messages`, 'POST', { source_message: 'm-collab-1', content: '执行命令' })).value;
  await settled(collab.client, convCollab, msgCollab.id);
  assert.equal(seenPrompts[0].ctx.ssh_targets, undefined);
  assert.doesNotMatch(seenPrompts[0].sys, /Controlled SSH hosts authorized/);
  assert.match(seenPrompts[0].sys, /external pull request or untrusted branch\/ref.*pre-inspect/i);
  const collabCmdRun = f.assistant.docker.runs.slice(runsBeforeCollab).find(r => r.type === 'command');
  assert.ok(collabCmdRun, 'collaborator with tasks.write still ran command on assistant computer');
  assert.equal(collabCmdRun.ssh, undefined, 'collaborator without config.write never receives an SSH grant');

  // 5) start_own_task inherits the authorized SSH targets into its isolated run (and system prompt carries external PR pre-inspection guard).
  let ownTaskCmdRun = null;
  const runsBeforeOwn = f.assistant.docker.runs.length;
  f.modelState.respond = async (body, res) => {
    const sys = body.messages[0].content;
    if (/Generate a short conversation title/.test(sys)) return replyJson(res, { role: 'assistant', content: 'Own Task' });
    const obs = toolObs(body);
    if (/independent tasks, separate from the main conversation/.test(sys)) {
      if (!obs.length) return toolCallJson(res, 'run_command', { command: 'echo own-task-ssh' });
      ownTaskCmdRun = f.assistant.docker.runs.slice(runsBeforeOwn).find(r => r.type === 'command');
      return replyJson(res, { role: 'assistant', content: '独立任务已完成 SSH 检查。' });
    }
    if (!obs.length) return toolCallJson(res, 'start_own_task', { title: '独立 SSH 排查', instruction: '运行检查命令' });
    return replyJson(res, { role: 'assistant', content: '主会话收到结论：' + obs[0].conclusion });
  };
  const convOwn = (await projAdmin.client('/api/management/conversations', 'POST', { scope: 'platform' })).value.conversation.id;
  const msgOwn = (await projAdmin.client(`/api/management/conversations/${convOwn}/messages`, 'POST', { source_message: 'm-own-1', content: '起个独立任务排查' })).value;
  await settled(projAdmin.client, convOwn, msgOwn.id);
  assert.deepEqual(ownTaskCmdRun?.ssh?.allowed?.sort(), [globalBound101.id, proj101Host.id].sort());
  assert.equal((await sshCheck(sshPort, ownTaskCmdRun.ssh.grant, proj101Host.id)).status, 401);
});

test('Feishu group bindings enforce SSH toggle (default off), strict allowlist validation, upgrade fence preservation, and live revocation', async t => {
  const f = await assistantChannelFixture(t);
  await seed(f.h.store, "UPDATE repositories SET full_name='Acme/One' WHERE id='101'");
  await seed(f.h.store, "UPDATE repositories SET full_name='Acme/Two' WHERE id='102'");

  const globalBound101 = await seedVerifiedSshTarget(f.h.store, { alias: 'shared-box', ownerProject: null, host: '198.51.100.77', port: 2299 });
  const globalUnbound = await seedVerifiedSshTarget(f.h.store, { alias: 'secret-global', ownerProject: null, host: '198.51.100.88', port: 2288 });
  const proj101 = await seedVerifiedSshTarget(f.h.store, { alias: 'web-1', ownerProject: '101', host: '198.51.100.11', port: 2211 });
  const proj102 = await seedVerifiedSshTarget(f.h.store, {
    id: '2222'.padEnd(48, 'a'), alias: 'web-1', ownerProject: '102', host: '198.51.100.22', port: 2222,
  });
  const unverified101 = await seedVerifiedSshTarget(f.h.store, { alias: 'unverified-1', ownerProject: '101', verified: 0 });
  await bindGlobalTarget(f.h.store, globalBound101.id, '101');

  // Create group chat and bind with defaults (no ssh fields).
  const chat = await boundGroup(f, ['101', '102'], 'oc_ssh_group');
  const initialList = (await f.admin('/api/channels/service-bindings')).value;
  const initialBinding = initialList.bindings.find(b => b.chat_id === chat.id);
  assert.equal(initialBinding.ssh_enabled, false);
  assert.deepEqual(initialBinding.ssh_target_ids, []);
  assert.deepEqual(initialBinding.ssh_targets, []);
  assert.equal(initialBinding.ssh_unavailable_count, 0);

  // The opaque target ID can contain the port digits. Compare the exact public
  // metadata so extra fields or leaked values still fail the assertion.
  assert.deepEqual(initialList.ssh_targets, [
    {
      id: proj101.id,
      alias: 'web-1',
      effective_alias: 'acme__one--web-1',
      scope: 'project',
      owner_project: '101',
      owner_project_name: 'Acme/One',
      has_jump: false,
      project_ids: ['101'],
      project_names: ['Acme/One'],
    },
    {
      id: proj102.id,
      alias: 'web-1',
      effective_alias: 'acme__two--web-1',
      scope: 'project',
      owner_project: '102',
      owner_project_name: 'Acme/Two',
      has_jump: false,
      project_ids: ['102'],
      project_names: ['Acme/Two'],
    },
    {
      id: globalBound101.id,
      alias: 'shared-box',
      effective_alias: 'shared-box',
      scope: 'global',
      owner_project: null,
      owner_project_name: null,
      has_jump: false,
      project_ids: ['101'],
      project_names: ['Acme/One'],
    },
  ]);

  // Verify upgrade fence byte-compatibility using an independent pre-#1436 digest computed from raw SQLite rows.
  const rawChat = (await channelGet(f.h.store, 'SELECT context_revision FROM channel_chats WHERE id=?', chat.id));
  const rawBinding = (await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', chat.id));
  const rawPrincipalRev = copyGet(f.h.store, 'SELECT authorization_revision FROM principals WHERE id=?', rawBinding.principal_id)?.authorization_revision;
  const rawGrants = copyAll(f.h.store, "SELECT id,grantor_id FROM scoped_grants WHERE principal_id=? AND policy='channel_service_binding' AND revoked_at IS NULL ORDER BY scope,tenant_id,project_id", rawBinding.principal_id);
  const expectedPreUpgradeFence = createHash('sha256').update(JSON.stringify({
    context: rawChat.context_revision,
    binding: [rawBinding.id, rawBinding.revision, rawBinding.enabled, rawPrincipalRev],
    role: [rawBinding.service_role_id, 1, rawBinding.permissions],
    grants: rawGrants.map(g => [g.id, copyGet(f.h.store, 'SELECT authorization_revision FROM principals WHERE id=?', g.grantor_id)?.authorization_revision]),
  })).digest('hex');
  assert.equal((await f.h.channels.serviceBindings.fence(chat.id)), expectedPreUpgradeFence);

  // Validation checks on PUT /api/channels/chats/:id/service-binding:
  const saveBinding = (patch, rev, client = f.admin) => client(`/api/channels/chats/${chat.id}/service-binding`, 'PUT', {
    scope: { kind: 'repositories', repositories: ['101', '102'] },
    model_id: f.assistantModel.id,
    participation: 'mentions',
    enabled: true,
    expected_revision: rev,
    ...patch,
  });

  // Malformed & duplicate IDs -> 400 channel_service_ssh_target_invalid
  assert.equal((await saveBinding({ ssh_enabled: true, ssh_target_ids: ['not-an-id'] }, initialBinding.revision)).value.error, 'channel_service_ssh_target_invalid');
  assert.equal((await saveBinding({ ssh_enabled: true, ssh_target_ids: [proj101.id, proj101.id] }, initialBinding.revision)).value.error, 'channel_service_ssh_target_invalid');
  // Unbound global host & nonexistent host -> 403 channel_service_ssh_target_forbidden
  assert.equal((await saveBinding({ ssh_enabled: true, ssh_target_ids: [globalUnbound.id] }, initialBinding.revision)).status, 403);
  assert.equal((await saveBinding({ ssh_enabled: true, ssh_target_ids: [globalUnbound.id] }, initialBinding.revision)).value.error, 'channel_service_ssh_target_forbidden');
  assert.equal((await saveBinding({ ssh_enabled: true, ssh_target_ids: ['f'.repeat(48)] }, initialBinding.revision)).value.error, 'channel_service_ssh_target_forbidden');
  // Out-of-scope host (102 when scope is only [101]) -> 403 channel_service_ssh_target_forbidden
  assert.equal((await saveBinding({ scope: { kind: 'repositories', repositories: ['101'] }, ssh_enabled: true, ssh_target_ids: [proj102.id] }, initialBinding.revision)).value.error, 'channel_service_ssh_target_forbidden');
  // In-scope unverified host -> 400 channel_service_ssh_target_unverified
  const unverifiedRes = await saveBinding({ ssh_enabled: true, ssh_target_ids: [unverified101.id] }, initialBinding.revision);
  assert.equal(unverifiedRes.status, 400);
  assert.equal(unverifiedRes.value.error, 'channel_service_ssh_target_unverified');

  // With ssh_enabled=false, group turn receives NO SSH targets and NO SSH grant.
  let capturedGroupTurn = null;
  const runsBeforeOff = f.assistant.docker.runs.length;
  f.modelState.respond = async (body, res) => {
    const obs = toolObs(body);
    if (!obs.length) {
      capturedGroupTurn = { sys: body.messages[0].content, ctx: JSON.parse(body.messages[1].content) };
      return toolCallJson(res, 'run_command', { command: 'echo group-no-ssh' });
    }
    return replyJson(res, { role: 'assistant', content: '已完成。' });
  };
  const evOff = inGroup('检查机器', 'ou_bob'); evOff.event.message.chat_id = 'oc_ssh_group';
  assert.equal((await finished(f.h, (await post(f.h, f.id, evOff)).value.operation_id)).state, 'completed');
  assert.equal(capturedGroupTurn.ctx.context?.scope?.ssh_targets, undefined);
  assert.doesNotMatch(capturedGroupTurn.sys, /Controlled SSH hosts authorized/);
  assert.equal(f.assistant.docker.runs.slice(runsBeforeOff).find(r => r.type === 'command')?.ssh, undefined);

  // Enable SSH and explicitly allowlist [globalBound101, proj101] (leaving proj102 unchecked!).
  const enabledRes = await saveBinding({ ssh_enabled: true, ssh_target_ids: [globalBound101.id, proj101.id] }, initialBinding.revision);
  assert.equal(enabledRes.status, 200, JSON.stringify(enabledRes.value));
  await scriptedGroup(f.h.store, chat.id);
  assert.equal(enabledRes.value.ssh_enabled, true);
  assert.deepEqual(enabledRes.value.ssh_targets.map(item => item.effective_alias), ['acme__one--web-1', 'shared-box']);

  // Omitting ssh_enabled / ssh_target_ids on a subsequent edit preserves them (and prunes targets outside narrowed scope).
  const editPromptRes = await saveBinding({ prompt: '更新提示词但不改 SSH' }, enabledRes.value.revision);
  assert.equal(editPromptRes.status, 200);
  await scriptedGroup(f.h.store, chat.id);
  assert.equal(editPromptRes.value.ssh_enabled, true);
  assert.deepEqual(editPromptRes.value.ssh_target_ids.sort(), [globalBound101.id, proj101.id].sort());

  // Group turn now gets ONLY the checked hosts (globalBound101 + proj101, NOT proj102), and real-time revocation tears down tunnels!
  const echoSrv = createTcpServer(sock => { sock.on('data', d => sock.write(d)); });
  echoSrv.listen(0, '127.0.0.1'); await once(echoSrv, 'listening');
  t.after(() => new Promise(resolve => echoSrv.close(resolve)));
  const origConnect = sshAccess.connect;
  sshAccess.connect = () => tcpConnect({ host: '127.0.0.1', port: echoSrv.address().port });
  t.after(() => { sshAccess.connect = origConnect; });

  const sshSrv = createHttpServer((req, res) => { if (!sshAccess.request(req, res)) { res.statusCode = 404; res.end(); } });
  sshSrv.on('upgrade', (req, sock, head) => { if (!sshAccess.upgrade(req, sock, head)) sock.destroy(); });
  sshSrv.listen(0, '127.0.0.1'); await once(sshSrv, 'listening');
  t.after(() => new Promise(resolve => { sshSrv.closeAllConnections(); sshSrv.close(resolve); }));
  const sshPort = sshSrv.address().port;

  const runsBeforeOn = f.assistant.docker.runs.length;
  let capturedGroupGrant = null;
  let checkAllowed = null, checkUnchecked = null, tunnelClosedOnUnbind = false;
  f.modelState.respond = async (body, res) => {
    const obs = toolObs(body);
    if (!obs.length) {
      capturedGroupTurn = { sys: body.messages[0].content, ctx: JSON.parse(body.messages[1].content) };
      return toolCallJson(res, 'run_command', { command: 'echo group-with-ssh' });
    }
    capturedGroupGrant = f.assistant.docker.runs.slice(runsBeforeOn).find(r => r.type === 'command')?.ssh ?? null;
    if (capturedGroupGrant) {
      checkAllowed = await sshCheck(sshPort, capturedGroupGrant.grant, globalBound101.id);
      checkUnchecked = await sshCheck(sshPort, capturedGroupGrant.grant, proj102.id);
      // Open a live tunnel for globalBound101, then unbind globalBound101 from project 101 via API -> tunnel MUST close immediately!
      const opened = await openRawTunnel(sshPort, capturedGroupGrant.grant, globalBound101.id);
      assert.equal(opened.status, 101);
      const closedPromise = new Promise(resolve => opened.socket.once('close', () => resolve(true)));
      const unbound = await f.admin(`/api/repositories/101/ssh-targets/${globalBound101.id}/binding`, 'DELETE', {});
      assert.equal(unbound.status, 200);
      tunnelClosedOnUnbind = await Promise.race([closedPromise, new Promise(resolve => setTimeout(() => resolve(false), 1500))]);
      // Subsequent check for unbound globalBound101 fails 403 while proj101 stays allowed!
      assert.equal((await sshCheck(sshPort, capturedGroupGrant.grant, globalBound101.id)).status, 403);
      assert.equal((await sshCheck(sshPort, capturedGroupGrant.grant, proj101.id)).status, 200);
    }
    return replyJson(res, { role: 'assistant', content: '已完成核验。' });
  };
  const evOn = inGroup('连接授权主机', 'ou_bob'); evOn.event.message.chat_id = 'oc_ssh_group';
  assert.equal((await finished(f.h, (await post(f.h, f.id, evOn)).value.operation_id)).state, 'completed');
  assert.match(capturedGroupTurn.sys, /acme__one--web-1/);
  assert.match(capturedGroupTurn.sys, /shared-box/);
  assert.match(capturedGroupTurn.sys, /allow_untrusted_pr.*pre-inspect/i);
  assert.doesNotMatch(capturedGroupTurn.sys, /acme__two--web-1/);
  assert.equal(checkAllowed?.status, 200);
  assert.equal(checkUnchecked?.status, 403);
  assert.equal(tunnelClosedOnUnbind, true, 'unbinding global host immediately closed active group assistant tunnel');
  // Grant revoked before completed state!
  assert.equal((await sshCheck(sshPort, capturedGroupGrant.grant, proj101.id)).status, 401);

  // Because globalBound101 was unbound, view() reports ssh_unavailable_count = 1 and omits it from active ssh_targets.
  const afterUnbind = (await f.admin('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === chat.id);
  assert.equal(afterUnbind.ssh_unavailable_count, 1);
  assert.deepEqual(afterUnbind.ssh_targets.map(item => item.effective_alias), ['acme__one--web-1']);

  // Narrowing scope to [102] without passing ssh_target_ids prunes 101's targets automatically.
  const narrowed = await saveBinding({ scope: { kind: 'repositories', repositories: ['102'] } }, afterUnbind.revision);
  assert.equal(narrowed.status, 200);
  assert.equal(narrowed.value.ssh_enabled, true);
  assert.deepEqual(narrowed.value.ssh_target_ids, []);
  assert.deepEqual(narrowed.value.ssh_targets, []);

  // Demoting a project_admin grantor from config.write to read-only collaborator (tasks.read only) immediately revokes
  // group SSH via reconcile(), rejects check with 403, and marks the host unavailable in GET /api/channels/service-bindings.
  const paGrantor = await f.member('group_pa_grantor', { repository_ids: ['102'] });
  await bindFixture(f.h, f.id, paGrantor.id, 'ou_pa_grantor');
  f.wire.state.members.push({ member_id_type: 'open_id', member_id: 'ou_pa_grantor', tenant_key: 'actor-tenant' });
  const seedMsg = inGroup('初始化群聊', 'ou_pa_grantor');
  seedMsg.event.message.chat_id = 'oc_ssh_pa_demote';
  seedMsg.event.message.mentions = [];
  await post(f.h, f.id, seedMsg);
  const paChat = (await channelGet(f.h.store, "SELECT id FROM channel_chats WHERE chat_id='oc_ssh_pa_demote'"));
  assert.ok(paChat);
  const paSaved = await paGrantor.client(`/api/channels/chats/${paChat.id}/service-binding`, 'PUT', {
    scope: { kind: 'repositories', repositories: ['102'] },
    model_id: f.assistantModel.id,
    participation: 'mentions',
    ssh_enabled: true,
    ssh_target_ids: [proj102.id],
    enabled: true,
    expected_revision: 0,
  });
  assert.equal(paSaved.status, 200, JSON.stringify(paSaved.value));
  const paBindingRow = (await f.h.channels.serviceBindings.get(paChat.id));
  const paGrant = sshAccess.issueAssistant({
    store: f.h.store,
    computerKey: 'assistant:pa-demote-test',
    subject: 'channel:pa-demote',
    repository: '102',
    // The binding row stays as saved; demotion changes the grantor's grants, which sshTargets re-reads through reach().
    resolve: () => f.h.channels.serviceBindings.sshTargets(paBindingRow),
    live: () => true,
  });
  assert.ok(paGrant);
  t.after(() => paGrant.close());
  assert.equal((await sshCheck(sshPort, paGrant.payload.grant, proj102.id)).status, 200);
  const paTunnel = await openRawTunnel(sshPort, paGrant.payload.grant, proj102.id);
  assert.equal(paTunnel.status, 101);
  const paClosed = new Promise(resolve => paTunnel.socket.once('close', () => resolve(true)));
  // Demote paGrantor: remove project_admin assignment & revoke grant, leaving only read-only tasks.read collaborator grant (no config.write).
  await seed(f.h.store, 'DELETE FROM project_admin_assignments WHERE user_id=?', paGrantor.id);
  await seed(f.h.store, 'UPDATE scoped_grants SET revoked_at=? WHERE principal_id=? AND revoked_at IS NULL', Date.now(), paGrantor.id);
  await seed(f.h.store, `INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at)
     VALUES(?,?,(SELECT tenant_id FROM identity_projects WHERE project_id='102'),'102','project','collaborator',?,'explicit_delegation',?,'independent','test',?)`,
    randomBytes(16).toString('hex'), paGrantor.id, JSON.stringify(['tasks.read']), paBindingRow.owner_id, Date.now(),
  );
  await seed(f.h.store, 'UPDATE principals SET authorization_revision=authorization_revision+1 WHERE id=?', paGrantor.id);
  sshAccess.reconcile();
  assert.equal(await Promise.race([paClosed, new Promise(resolve => setTimeout(() => resolve(false), 1500))]), true,
    'demoting grantor from config.write to tasks.read must immediately close active group SSH tunnel');
  assert.equal((await sshCheck(sshPort, paGrant.payload.grant, proj102.id)).status, 403);
  const paAfterDemote = (await f.admin('/api/channels/service-bindings')).value.bindings.find(b => b.chat_id === paChat.id);
  assert.deepEqual(paAfterDemote.ssh_targets, []);
  assert.equal(paAfterDemote.ssh_unavailable_count, 1);
  // Demoted user (still owner_id, but no config.write) trying to save SSH for project 102 is refused 403.
  const deniedEdit = await paGrantor.client(`/api/channels/chats/${paChat.id}/service-binding`, 'PUT', {
    scope: { kind: 'repositories', repositories: ['102'] },
    model_id: f.assistantModel.id,
    participation: 'mentions',
    ssh_enabled: true,
    ssh_target_ids: [proj102.id],
    enabled: true,
    expected_revision: paAfterDemote.revision,
  });
  assert.equal(deniedEdit.status, 403);
});

test('real OpenSSH ssh/scp/rsync/-L/-R and jump host work with prefixed assistant aliases, hide real addresses, revoke live tunnels, and leave zero residue', { timeout: 120_000 }, async t => {
  const h = await harness(t), { admin } = await setup(h), acc = await account(admin);
  await repository(admin, acc.id, '101');
  await seed(h.store, "UPDATE repositories SET full_name='Acme/Web' WHERE id='101'");

  const remoteDir = mkdtempSync(join(tmpdir(), 'ac-ssh-remote-'));
  const localDir = mkdtempSync(join(tmpdir(), 'ac-ssh-local-'));
  const work = mkdtempSync(join(tmpdir(), 'ac-ssh-work-'));
  const sockDir = Buffer.byteLength(join(work, 'ssh-agent.sock')) < 100 ? work : mkdtempSync(join('/tmp', 'ac-ssh-'));
  t.after(() => {
    for (const d of [remoteDir, localDir, work, sockDir]) rmSync(d, { recursive: true, force: true });
  });

  const keys = {
    globalDirect: ed25519Key(),
    projJumped: generatedKey('rsa', { bits: 2048 }).private,
    jumpKey: ed25519Key(),
  };
  const parsed = Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, ssh2.utils.parseKey(v)]));

  const targetSrv = sshServer({
    hostKey: ed25519Key(),
    users: {
      ops: { key: parsed.globalDirect },
      deploy: { key: parsed.projJumped },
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

  const backendEcho = createTcpServer({ allowHalfOpen: true }, socket => {
    socket.on('data', data => socket.write(Buffer.concat([Buffer.from('echo:'), data])));
    socket.on('end', () => socket.end());
  });
  backendEcho.listen(0, '127.0.0.1'); await once(backendEcho, 'listening');
  t.after(() => new Promise(resolve => backendEcho.close(resolve)));

  const localService = createTcpServer(socket => {
    socket.on('data', data => { socket.write(Buffer.concat([Buffer.from('local:'), data])); socket.end(); });
  });
  localService.listen(0, '127.0.0.1'); await once(localService, 'listening');
  t.after(() => new Promise(resolve => localService.close(resolve)));

  const targetPort = targetSrv.server.address().port;
  const jumpPort = jumpSrv.server.address().port;

  const globalRow = await seedVerifiedSshTarget(h.store, {
    alias: 'shared-lab',
    ownerProject: null,
    host: '127.0.0.1',
    port: targetPort,
    username: 'ops',
    privateKey: keys.globalDirect,
    hostKeySha256: targetSrv.fingerprint,
  });
  await bindGlobalTarget(h.store, globalRow.id, '101');
  const projRow = await seedVerifiedSshTarget(h.store, {
    alias: 'prod-box',
    ownerProject: '101',
    host: '127.0.0.1',
    port: targetPort,
    username: 'deploy',
    privateKey: keys.projJumped,
    hostKeySha256: targetSrv.fingerprint,
    jumpHost: '127.0.0.1',
    jumpPort,
    jumpUsername: 'bastion',
    jumpHostKeySha256: jumpSrv.fingerprint,
    jumpPrivateKey: keys.jumpKey,
  });

  const access = new SshAccess();
  const controlPlane = createHttpServer((req, res) => { if (!access.request(req, res)) { res.statusCode = 404; res.end(); } });
  controlPlane.on('upgrade', (req, sock, head) => { if (!access.upgrade(req, sock, head)) sock.destroy(); });
  controlPlane.listen(0, '127.0.0.1'); await once(controlPlane, 'listening');
  t.after(() => new Promise(resolve => { controlPlane.closeAllConnections(); controlPlane.close(resolve); }));

  const socket = join(sockDir, 'ssh-agent.sock');
  const broker = await new SshAgentBroker({ socketPath: socket, upstream: { url: `http://127.0.0.1:${controlPlane.address().port}` } }).start();
  t.after(() => broker.close());

  let live = true;
  let allowedIds = [globalRow.id, projRow.id];
  const grant = access.issueAssistant({
    store: h.store,
    computerKey: 'assistant:test-owner',
    subject: 'assistant-e2e',
    repository: '101',
    resolve: () => resolveAssistantSshTargets(h.store, { projectIds: ['101'], includeAllGlobal: false, allowIds: allowedIds }),
    live: () => live,
  });
  assert.ok(grant);
  t.after(() => grant.close());

  const keysDir = join(work, 'ssh-keys'), configPath = join(work, 'ssh_config');
  mkdirSync(keysDir, { recursive: true });
  for (const row of grant.payload.targets) writeFileSync(join(keysDir, `${row.id}.pub`), publicKeyLine(row), { mode: 0o640 });
  const configText = renderSshConfig(grant.payload.targets, {
    socket, keys: keysDir, node: process.execPath, code: runnerCode,
  });
  writeFileSync(configPath, configText, { mode: 0o640 });

  // Verify hidden real addresses & jump topology in generated ssh_config.
  assert.doesNotMatch(configText, /127\.0\.0\.1/);
  assert.doesNotMatch(configText, new RegExp(`\\b${targetPort}\\b|\\b${jumpPort}\\b`));
  assert.doesNotMatch(configText, /bastion|ProxyJump/i);
  assert.match(configText, /HostName acme__web--prod-box\.ssh\.bot\.invalid/);
  assert.match(configText, /HostName shared-lab\.ssh\.bot\.invalid/);

  const sshEnv = { PATH: process.env.PATH, HOME: work, ...broker.environment() };
  const execSsh = async (file, args) => {
    const p = runProcess(file, args, sshEnv);
    assert.ok(broker.register(runProcess.last.pid, grant.payload, 'command'));
    try { return await p; } finally { broker.release(runProcess.last.pid); }
  };

  // 1) Direct global alias + jumped prefixed project alias (real OpenSSH ssh -v).
  const directRes = await execSsh('ssh', ['-F', configPath, 'shared-lab', 'echo global-ok']);
  assert.equal(directRes.code, 0, directRes.stderr);
  assert.equal(directRes.stdout.trim(), 'ran echo global-ok');

  const jumpRes = await execSsh('ssh', ['-v', '-F', configPath, 'acme__web--prod-box', 'echo jumped-ok']);
  assert.equal(jumpRes.code, 0, jumpRes.stderr);
  assert.equal(jumpRes.stdout.trim(), 'ran echo jumped-ok');
  assert.ok(jumpSrv.seen.tcpip.includes(`127.0.0.1:${targetPort}`), 'control plane forwarded through jump host');
  assert.doesNotMatch(jumpRes.stderr, /127\.0\.0\.1/);
  assert.doesNotMatch(jumpRes.stderr, new RegExp(`\\b${targetPort}\\b|\\b${jumpPort}\\b`));
  assert.doesNotMatch(jumpRes.stderr, /bastion/);

  // 2) Real scp & rsync over prefixed project alias.
  writeFileSync(join(localDir, 'upload.txt'), 'assistant-ssh-payload\n');
  const scpRes = await execSsh('scp', ['-O', '-F', configPath, join(localDir, 'upload.txt'), 'acme__web--prod-box:uploaded.txt']);
  assert.equal(scpRes.code, 0, scpRes.stderr);
  assert.equal(readFileSync(join(remoteDir, 'uploaded.txt'), 'utf8'), 'assistant-ssh-payload\n');

  writeFileSync(join(localDir, 'sync.txt'), 'assistant-rsync-payload\n');
  const rsyncRes = await execSsh('rsync', ['-e', `ssh -F ${configPath}`, join(localDir, 'sync.txt'), 'acme__web--prod-box:synced.txt']);
  assert.equal(rsyncRes.code, 0, rsyncRes.stderr);
  assert.equal(readFileSync(join(remoteDir, 'synced.txt'), 'utf8'), 'assistant-rsync-payload\n');

  // 3) Real -L local port forwarding & -R remote port forwarding, then live revocation tears down the tunnel!
  // freePort() closes its probe before ssh (-L) and the target server (-R) bind the ports, so a parallel test can take
  // either one in between. ssh then exits (ExitOnForwardFailure), and the forward is retried on fresh ports (#253).
  // The echo backend answers once the client ends its side; the local service answers and ends by itself.
  const ping = (port, message, endAfterWrite) => new Promise(resolve => {
    const s = tcpConnect({ host: '127.0.0.1', port });
    let data = '';
    s.on('error', () => resolve(null));
    s.on('connect', () => { s.write(message); if (endAfterWrite) s.end(); });
    s.on('data', chunk => { data += chunk; });
    s.on('end', () => resolve(data));
  });
  let fwdProc;
  for (let attempt = 1; !fwdProc; attempt++) {
    const localFwdPort = await freePort(), remoteFwdPort = await freePort();
    const proc = spawn('ssh', [
      '-F', configPath, '-N', '-o', 'ExitOnForwardFailure=yes',
      '-L', `127.0.0.1:${localFwdPort}:127.0.0.1:${backendEcho.address().port}`,
      '-R', `127.0.0.1:${remoteFwdPort}:127.0.0.1:${localService.address().port}`,
      'acme__web--prod-box',
    ], { env: sshEnv, detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { try { process.kill(-proc.pid, 'SIGKILL'); } catch {} });
    assert.ok(broker.register(proc.pid, grant.payload, 'command'));
    let stderr = '';
    proc.stderr.on('data', chunk => { stderr += chunk; });
    // Both directions answer, or ssh gave up on a forward.
    const state = await until(async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) return 'exited';
      if (await ping(localFwdPort, 'ping-L', true) !== 'echo:ping-L') return null;
      return await ping(remoteFwdPort, 'ping-R', false) === 'local:ping-R' ? 'up' : null;
    }, Boolean, 10_000).catch(() => 'timeout');
    if (state === 'up') { fwdProc = proc; break; }
    broker.release(proc.pid);
    try { process.kill(-proc.pid, 'SIGKILL'); } catch {}
    assert.ok(state === 'exited' && attempt < 3, `ssh -L/-R forward ${state} on attempt ${attempt}: ${stderr.trim()}`);
  }

  // Removing projRow from allowIds and calling access.reconcile() terminates the active -L/-R tunnel immediately!
  const fwdClosed = new Promise(resolve => fwdProc.once('close', code => resolve(code)));
  allowedIds = [globalRow.id];
  access.reconcile();
  const exitCode = await Promise.race([fwdClosed, new Promise(resolve => setTimeout(() => resolve('timeout'), 5000))]);
  assert.notEqual(exitCode, 'timeout', 'active assistant SSH port-forward process exited immediately on revoke');

  // 4) Zero cross-turn residue after broker.clear() (simulating turn release on a reused container).
  broker.clear();
  const afterClear = await runProcess('ssh', ['-F', configPath, 'shared-lab', 'echo should-fail'], sshEnv);
  assert.notEqual(afterClear.code, 0);
  assert.match(afterClear.stderr, /ssh_target_denied/);
});
