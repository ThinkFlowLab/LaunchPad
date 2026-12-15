import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testPassword } from '../../../fixtures/helpers.mjs';
import { managementFixture, query } from '../../../fixtures/management-fixture.mjs';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { Redactor } from '../../../../dist/agent/common.js';
import { githubWrite } from '../../../../dist/github/write.js';
import { setGrant } from '../../../../dist/tasks/grants.js';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { GitCache } from '../../../../dist/agent/git-cache.js';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { git, gitServer } from '../../../fixtures/git-server.mjs';
import { scriptedRoles } from '../../../fixtures/scripted-roles.mjs';
import { authorizeKnowledgeTask } from '../../../fixtures/knowledge-fixture.mjs';
import { createRealGitHubFixture } from '../../../fixtures/controlled-git-push-pr-fixture.mjs';
import { copyGet, copyAll, auditAll, auditGet } from '../../../fixtures/identity-copies.mjs';

// CI changes are bot pull requests that people review and merge (#931, #1269): any PR-capable development task may
// modify `.github/workflows/` and requests `workflows: write` on demand when pushing its bot branch; `github_write`
// still never modifies workflows.

// A GitHub App installation that grants `granted`, and a GitHub that records every request. `extra` is added to every
// token GitHub returns, as if it granted more than was asked for.
async function appFixture(t, granted, extra = {}) {
  const requests = [], tokens = [], revokedTokens = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const path = new URL(req.url, 'http://fixture').pathname, send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    requests.push(`${req.method} ${path}`);
    if (path === '/repos/fixture/r/installation') return send({ id: 55, account: { id: 1 }, permissions: { metadata: 'read', ...granted } });
    if (path === '/app/installations/55/access_tokens') {
      const body = JSON.parse(raw); tokens.push(body.permissions);
      return send({ token: 'ghs_' + randomBytes(12).toString('hex'), expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { ...body.permissions, ...extra } }, 201);
    }
    if (path === '/installation/token' && req.method === 'DELETE') {
      revokedTokens.push(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
      res.writeHead(204); return res.end();
    }
    if (path === '/repositories/r') return send({ id: 'r', owner: { id: 1 }, full_name: 'fixture/r', default_branch: 'main' });
    if (path === '/app') return send({ slug: 'fixture-bot' });
    if (path === '/users/fixture-bot%5Bbot%5D') return send({ id: 901, login: 'fixture-bot[bot]' });
    if (path === '/repos/fixture/r/git/refs' && req.method === 'POST') {
      const body = JSON.parse(raw);
      return send({ ref: body.ref, object: { sha: body.sha || 'a'.repeat(40), type: 'commit' } }, 201);
    }
    if (path.startsWith('/repos/fixture/r/git/ref/heads/') && req.method === 'GET') {
      return send({ ref: 'refs/heads/' + path.slice('/repos/fixture/r/git/ref/heads/'.length), object: { sha: 'c'.repeat(40), type: 'commit' } });
    }
    if (path === '/repos/fixture/r/pulls' && req.method === 'POST') {
      const body = JSON.parse(raw);
      return send({
        id: 701,
        number: 12,
        html_url: 'https://github.invalid/fixture/r/pull/12',
        title: body.title,
        body: body.body,
        user: { id: 901 },
        head: { ref: body.head, sha: 'c'.repeat(40), repo: { id: 'r' } },
      }, 201);
    }
    return send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const store = await openStore(':memory:', Buffer.alloc(32, 7)); t.after(() => store.close());
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','github_app','123',?,'now')", store.secrets.seal({ private_key: privateKey }, 'account:a'));
  await seed(store, "INSERT INTO repositories VALUES('r','fixture/r','1','a')"); await seed(store, "INSERT INTO policies(repository_id,enabled,capability_ceiling,direct_branch_writes) VALUES('r',1,'merge',1)");
  const repository = copyGet(store, "SELECT * FROM repositories WHERE id='r'"), apiUrl = 'http://127.0.0.1:' + server.address().port;
  // The caller's own permission allows every write: only the rules under test refuse.
  const write = args => githubWrite({ store, repository, redactor: new Redactor(), guard: async () => {}, apiUrl, scope: 'test', actor: { kind: 'manager', role: 'manager' }, tier: () => 'merge' }, args);
  return { store, repository, apiUrl, requests, tokens, revokedTokens, write };
}

test('github_write refuses .github/workflows/ before anything reaches GitHub, and never asks for Workflows', async t => {
  const f = await appFixture(t, { contents: 'write', pull_requests: 'write', issues: 'write', workflows: 'write' });
  const file = { message: 'ci', content: Buffer.from('on: push\n').toString('base64') };
  // A file write, a deletion, and the same path encoded or in other case: each is the workflow directory GitHub sees.
  for (const [method, path] of [['PUT', '/contents/.github/workflows/ci.yml'], ['DELETE', '/contents/.github/workflows/ci.yml'], ['PUT', '/contents/.github/workflows'],
    ['PUT', '/contents/%2Egithub/workflows/ci.yml'], ['PUT', '/contents/.github/%77orkflows/ci.yml'], ['PUT', '/contents/.GitHub/Workflows/ci.yml']]) {
    const result = await f.write({ method, path, key: method + path, ...(method === 'PUT' ? { body: file } : { body: { message: 'ci', sha: 'b'.repeat(40) } }) });
    assert.equal(result.error, 'github_workflow_write_forbidden', `${method} ${path}`); assert.match(result.detail, /bot pull request/);
  }
  assert.deepEqual(f.requests, [], 'nothing reached GitHub, not even a token request');
  // Other files under .github/ are ordinary Contents writes.
  assert.notEqual((await f.write({ method: 'PUT', path: '/contents/.github/CODEOWNERS', key: 'owners', body: file })).error, 'github_workflow_write_forbidden');

  // A ref update is the other way to change a workflow: its token has Contents only, though the installation grants
  // Workflows, so GitHub itself refuses a commit that changes .github/workflows/.
  f.tokens.length = 0;
  const ref = await f.write({ method: 'POST', path: '/git/refs', key: 'ref', body: { ref: 'refs/heads/ci', sha: 'a'.repeat(40) } });
  assert.equal(ref.status, 201, JSON.stringify(ref));
  assert.deepEqual(f.tokens, [{ contents: 'write', metadata: 'read' }]);
  assert.ok((await auditAll(f.store, "SELECT action FROM audit WHERE action LIKE 'github.write.%'")).length > 0);
  assert.deepEqual(copyAll(f.store, "SELECT state,error FROM github_writes WHERE error='github_workflow_write_forbidden'").length, 6);
});

test('github_write refuses a token GitHub returns with Workflows', async t => {
  const f = await appFixture(t, { contents: 'write', workflows: 'write' }, { workflows: 'write' });
  const ref = await f.write({ method: 'POST', path: '/git/refs', key: 'ref', body: { ref: 'refs/heads/ci', sha: 'a'.repeat(40) } });
  assert.equal(ref.error, 'github_write_token_scope_invalid');
  assert.ok(!f.requests.includes('POST /repos/fixture/r/git/refs'), 'nothing was sent with that token');
});

test('task creation requires no workflow_changes confirmation and smoothly ignores legacy boolean workflow_changes', async t => {
  const { h, admin } = await managementFixture(t);
  await seed(h.store, "UPDATE policies SET capability_ceiling='develop',development_enabled=1 WHERE repository_id='101'");
  const contract = endpoint => ({ goal: 'Run the tests on Node 22', scope: ['.github/workflows/ci.yml'], criteria: ['CI runs on Node 22'], endpoint });
  const create = (client, body) => client('/api/tasks', 'POST', { repository_id: '101', request: 'Move CI to Node 22', ...body });

  // Legacy boolean workflow_changes is accepted and ignored without persisting confirmation or extra audit rows.
  const legacy = await create(admin, { intent: 'development', contract: contract('reviewable_pull_request'), workflow_changes: true });
  assert.equal(legacy.status, 201, JSON.stringify(legacy.value));
  const input = JSON.parse(copyGet(h.store, 'SELECT input FROM tasks WHERE id=?', legacy.value.id).input);
  assert.equal(input.workflow_changes, undefined);
  assert.equal((await auditGet(h.store, "SELECT count(*) n FROM audit WHERE action='task.workflow_changes' AND resource_id=?", legacy.value.id)).n, 0);
  assert.equal((await create(admin, { intent: 'development', contract: contract('reviewable_pull_request'), workflow_changes: 'yes' })).status, 400);

  // Project member with tasks.write (no config.write) can create CI development tasks directly.
  const password = testPassword(), user = (await admin('/api/users', 'POST', { username: 'member', password, repository_ids: [] })).value.user;
  const principal = copyGet(h.store, 'SELECT id FROM principals WHERE user_id=?', user.id).id, tenant = copyGet(h.store, "SELECT tenant_id FROM identity_projects WHERE project_id='101'").tenant_id;
  assert.equal((await admin('/api/identity/grants', 'POST', { principal_id: principal, tenant_id: tenant, project_id: '101', capabilities: ['tasks.read', 'tasks.write'] })).status, 201);
  const member = h.client(); await member('/api/auth/login', 'POST', { username: 'member', password });
  assert.equal((await create(member, { intent: 'development', contract: contract('reviewable_pull_request'), workflow_changes: true })).status, 201);
  assert.equal((await create(member, { intent: 'development', contract: contract('reviewable_pull_request') })).status, 201);

  // get_effective_config no longer exposes task_creation.workflow_changes.
  assert.deepEqual((await query(admin, 'get_effective_config', { project_id: '101' })).value.task_creation, { allowed: true, reason: null });
  assert.deepEqual((await query(member, 'get_effective_config', { project_id: '101' })).value.task_creation, { allowed: true, reason: null });

  // Management commands from non-console conversations (such as assistant or group chat) also succeed directly.
  const command = async (source, key, extra = {}) => admin('/api/management/commands', 'POST', { operation: 'task.create', target: { project_id: '101' },
    arguments: { request: 'Move CI to Node 22', contract: contract('reviewable_pull_request'), intent: 'development', ...extra },
    expected_revision: (await query(admin, 'get_effective_config', { project_id: '101' })).value.revision, idempotency_key: key, source_conversation: source, source_message: key });
  const fromAssistant = await command('assistant-conversation', 'assistant', { workflow_changes: true });
  assert.equal(fromAssistant.value.state, 'succeeded', JSON.stringify(fromAssistant.value));
  assert.equal(JSON.parse(copyGet(h.store, 'SELECT input FROM tasks WHERE id=?', fromAssistant.value.result.id).input).workflow_changes, undefined);
  const fromConsole = await command('console:new-task', 'console');
  assert.equal(fromConsole.value.state, 'succeeded', JSON.stringify(fromConsole.value));
});

test('the gate onboarding addresses answer 410 with what replaces them', async t => {
  const { admin } = await managementFixture(t);
  for (const [method, path] of [['GET', '/api/projects/101/gate-onboarding'], ['POST', '/api/projects/101/gate-onboarding'], ['GET', '/api/gate-onboarding/abc/messages'], ['POST', '/api/gate-onboarding/abc/confirm']]) {
    const result = await admin(path, method, method === 'POST' ? {} : undefined);
    assert.equal(result.status, 410, `${method} ${path}`); assert.equal(result.value.error, 'gate_onboarding_removed'); assert.match(result.value.detail, /开发任务/);
  }
});

test('ordinary development task (push_bot_branch + github_write) modifies .github/workflows/ and publishes PR normally', async t => {
  const fx = await createRealGitHubFixture(t, {
    app: true,
    installationPermissions: { contents: 'write', issues: 'write', pull_requests: 'write', workflows: 'write', metadata: 'read' },
  });

  let qaCalls = 0;
  const call = (name, args) => ({ role: 'assistant', content: null, tool_calls: [{ id: 'call_' + randomBytes(6).toString('hex'), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  const model = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw), messages = body.messages;
    const tools = (body.tools ?? []).map(tool => tool.function.name);
    const names = messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? []).map(c => c.function.name);
    const toolMsgs = messages.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return {}; } });
    let message;
    if (messages[0].content.includes('independent delivery acceptance evaluator')) {
      qaCalls++;
      message = { role: 'assistant', content: JSON.stringify({ outcome: 'pass', reason: 'ok', gaps: [], residuals: [], core_complete: true, required_evidence_complete: true, acceptable_risk: true }) };
    } else if (tools.includes('delegate_role')) {
      const devResult = toolMsgs.find(r => typeof r.result_ref === 'string');
      message = devResult
        ? call('nominate_delivery', { result_ref: devResult.result_ref, checks_note: 'CI workflow change ready.' })
        : call('delegate_role', { role: 'dev', purpose: 'Add .github/workflows/ci.yml and submit PR.', refs: [] });
    } else if (tools.includes('push_bot_branch')) {
      if (!names.includes('run_command')) {
        message = call('run_command', { command: 'mkdir -p .github/workflows && printf "name: CI\\non: push\\n" > .github/workflows/ci.yml && git add .github/workflows/ci.yml && git commit -m "ci: add workflow"' });
      } else if (!names.includes('push_bot_branch')) {
        message = call('push_bot_branch', { summary: 'Add CI workflow', test_command: 'true' });
      } else if (!names.includes('github_write')) {
        const pushed = toolMsgs.find(r => r?.branch && r?.remote_sha);
        message = call('github_write', {
          method: 'POST',
          path: '/pulls',
          body: { title: 'ci: add workflow', head: pushed.branch, base: pushed.base_branch, body: `Add CI workflow at \`${pushed.remote_sha}\`.` },
          key: 'open-ci-pr',
        });
      } else {
        message = call('submit_report', { summary: 'Add CI workflow', artifacts: [{ path: '.github/workflows/ci.yml', description: 'CI' }] });
      }
    } else {
      throw new Error('unexpected model tools: ' + tools.join(','));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 8, completion_tokens: 4 } }));
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  t.after(() => new Promise(r => { model.close(r); model.closeAllConnections(); }));
  await seed(fx.store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', 'http://127.0.0.1:' + model.address().port + '/v1', 'fixture', fx.store.secrets.seal({ value: 'wf-model-token' }, 'model:m'), 'now');
  await seed(fx.store, "UPDATE policies SET model_id='m' WHERE repository_id='101'");

  const engine = new TaskEngine(fx.store, fx.computer, fx.apiUrl, fx.gitCache);
  t.after(() => engine.close());

  const commands = new TaskCommands(fx.store);
  const operator = { id: 'u1', role: 'project_admin', repositories: ['101'] };
  const id = (await commands.api(operator, 'POST', new URL('http://local/api/tasks'), {
    repository_id: '101',
    request: 'Add CI workflow',
    intent: 'development',
    executor_role: 'dev',
    contract: { goal: 'Add CI', scope: ['.github/workflows/ci.yml'], criteria: ['CI added'], endpoint: 'reviewable_pull_request' },
  })).id;
  await seed(fx.store, "UPDATE tasks SET status='running',claim_token='claim' WHERE id=?", id);
  await seed(fx.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','claim','now')", id);
  await authorizeKnowledgeTask(fx.store, id);

  await engine.run(id, 'claim');
  assert.equal(qaCalls, 1, 'QA must run and approve the workflow change');
  const task = copyGet(fx.store, 'SELECT status, error_code, result FROM tasks WHERE id=?', id);
  assert.equal(task.status, 'pr_opened', JSON.stringify(task));
  assert.equal(task.error_code, null);
  assert.ok(JSON.parse(task.result).pr_number, JSON.stringify(task.result));
  assert.equal(fx.state.treeCreates, 0);
  assert.ok(fx.state.mintedTokens.some(tok => tok.requested?.workflows === 'write'), 'must mint workflows: write on demand');
  assert.ok(fx.state.revokedTokens.length >= 1, 'must revoke short-lived workflows: write token');
});

test('Manager-dispatched PR revision updates .github/workflows/ with on-demand workflows: write token, and reports missing App permission cleanly', async t => {
  const runRevision = async (grantedPermissions) => {
    const root = mkdtempSync(join(tmpdir(), 'bot-wf-pr-rev-'));
    const gitRoot = join(root, 'git-root');
    const bareDir = join(gitRoot, 'fixture', 'project-101.git');
    const seedDir = join(root, 'seed');
    mkdirSync(bareDir, { recursive: true });
    mkdirSync(seedDir, { recursive: true });
    git(bareDir, 'init', '--bare', '--initial-branch=main');
    git(bareDir, 'config', 'http.receivepack', 'true');

    git(seedDir, 'init', '--initial-branch=main');
    mkdirSync(join(seedDir, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(seedDir, 'README.md'), '# Repo\n');
    writeFileSync(join(seedDir, '.github', 'workflows', 'ci.yml'), 'name: CI\non: push\n');
    git(seedDir, 'add', '--all');
    git(seedDir, 'commit', '-m', 'base');
    const baseCommitSha = git(seedDir, 'rev-parse', 'HEAD');
    git(seedDir, 'checkout', '-b', 'bot/issue-1-src');
    writeFileSync(join(seedDir, 'README.md'), '# Repo v1\n');
    git(seedDir, 'add', 'README.md');
    git(seedDir, 'commit', '-m', 'initial pr commit');
    const prHeadSha = git(seedDir, 'rev-parse', 'HEAD');
    git(seedDir, 'remote', 'add', 'origin', bareDir);
    git(seedDir, 'push', 'origin', 'main', 'bot/issue-1-src');

    const validTokens = new Set();
    const gitHttp = await gitServer(t, gitRoot, tok => validTokens.has(tok));
    const cloneUrl = `${gitHttp.url}/fixture/project-101.git`;

    const store = await openStore(':memory:', randomBytes(32));
    const computer = new LocalManager('101', join(root, 'computer'));
    const gitCache = new GitCache(join(root, 'git-cache'));
    const tokens = [], revoked = [];
    const readHead = () => git(bareDir, 'rev-parse', 'refs/heads/bot/issue-1-src');

    const ghServer = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const url = new URL(req.url, 'http://fixture'), path = url.pathname;
      const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (path === '/app') return send({ slug: 'fixture-bot' });
      if (path === '/users/fixture-bot%5Bbot%5D') return send({ id: 901, login: 'fixture-bot[bot]' });
      if (path === '/repos/fixture/project-101/installation') return send({ id: 55, account: { id: 10 }, permissions: { metadata: 'read', ...grantedPermissions } });
      if (path === '/app/installations/55/access_tokens') {
        const body = JSON.parse(raw);
        tokens.push(body.permissions);
        const granted = Object.fromEntries(Object.entries(body.permissions || {}).filter(([k]) => grantedPermissions[k]));
        const token = 'ghs_' + randomBytes(8).toString('hex');
        validTokens.add(token);
        return send({ token, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: granted }, 201);
      }
      if (path === '/installation/token' && req.method === 'DELETE') {
        const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        validTokens.delete(tok);
        revoked.push(tok);
        res.writeHead(204); return res.end();
      }
      if (path === '/repositories/101') return send({ id: '101', owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main', clone_url: cloneUrl });
      if (path === '/repos/fixture/project-101/pulls/201' && req.method === 'GET') {
        return send({
          id: 2010, number: 201, state: 'open', draft: false, title: 'ci: initial', body: 'Initial CI PR',
          html_url: 'https://github.invalid/fixture/project-101/pull/201',
          user: { id: 901, login: 'fixture-bot[bot]' }, labels: [],
          base: { ref: 'main', sha: baseCommitSha },
          head: { ref: 'bot/issue-1-src', sha: readHead(), repo: { id: '101' } },
        });
      }
      if (path === '/repos/fixture/project-101/pulls/201' && req.method === 'PATCH') {
        const body = JSON.parse(raw);
        return send({
          id: 2010, number: 201, state: 'open', draft: false, title: body.title ?? 'ci: initial', body: body.body ?? 'Initial CI PR',
          html_url: 'https://github.invalid/fixture/project-101/pull/201',
          user: { id: 901, login: 'fixture-bot[bot]' }, labels: [],
          base: { ref: 'main', sha: baseCommitSha },
          head: { ref: 'bot/issue-1-src', sha: readHead(), repo: { id: '101' } },
        });
      }
      if (path === '/repos/fixture/project-101/pulls/201/files') return send([{ filename: '.github/workflows/ci.yml', status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new' }]);
      if (path === '/repos/fixture/project-101/pulls/201/reviews') return send([]);
      if (path === '/repos/fixture/project-101/pulls/201/comments') return send([]);
      if (path === '/repos/fixture/project-101/issues/201/comments' && req.method === 'GET') return send([]);
      if (path === '/repos/fixture/project-101/issues/201/comments' && req.method === 'POST') return send({ id: 5001, html_url: 'https://github.invalid/fixture/project-101/pull/201#issuecomment-5001', body: JSON.parse(raw).body, user: { id: 901 } }, 201);
      if (path === '/repos/fixture/project-101/labels') return send([]);
      if (path === '/repos/fixture/project-101/git/ref/heads/main') return send({ ref: 'refs/heads/main', object: { sha: baseCommitSha, type: 'commit' } });
      if (path === '/repos/fixture/project-101/git/ref/heads/bot%2Fissue-1-src') return send({ ref: 'refs/heads/bot/issue-1-src', object: { sha: readHead(), type: 'commit' } });
      return send({ message: `Not Found: ${req.method} ${path}` }, 404);
    });
    ghServer.listen(0, '127.0.0.1'); await once(ghServer, 'listening');

    const call = (name, args) => ({ role: 'assistant', content: null, tool_calls: [{ id: 'call_' + randomBytes(6).toString('hex'), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    const latestResult = messages => messages.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return null; } }).filter(r => r?.result_ref).at(-1)?.result_ref;
    const model = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw), messages = body.messages;
      const tools = (body.tools ?? []).map(tool => tool.function.name);
      const names = messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? []).map(c => c.function.name);
      const toolMsgs = messages.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return {}; } });
      let message;
      if (messages[0].content.includes('independent delivery acceptance evaluator')) {
        message = { role: 'assistant', content: JSON.stringify({ outcome: 'pass', reason: 'ok', gaps: [], residuals: [], core_complete: true, required_evidence_complete: true, acceptable_risk: true }) };
      } else if (tools.includes('delegate_role')) {
        const prompt = JSON.parse(messages[1].content);
        if (!names.includes('delegate_role')) message = call('delegate_role', { role: 'dev', purpose: 'Fix workflow per review feedback', refs: [prompt.task_ref] });
        else message = call('nominate_delivery', { result_ref: latestResult(messages) });
      } else if (tools.includes('push_bot_branch')) {
        if (!names.includes('run_command')) {
          message = call('run_command', { command: 'printf "name: CI\\non: [push, pull_request]\\n" > .github/workflows/ci.yml && git add .github/workflows/ci.yml && git commit -m "ci: trigger on pull_request"' });
        } else if (!names.includes('push_bot_branch')) {
          message = call('push_bot_branch', { summary: 'Fixed workflow trigger on PR', test_command: 'true' });
        } else if (!names.includes('github_write')) {
          const pushed = toolMsgs.find(r => r?.branch && r?.remote_sha);
          message = call('github_write', {
            method: 'PATCH',
            path: '/pulls/201',
            body: { title: 'ci: trigger on pull_request', body: `Updated workflow trigger at \`${pushed.remote_sha}\`.` },
            key: 'update-pr-201',
          });
        } else {
          message = call('submit_report', { summary: 'Fixed workflow trigger on PR', artifacts: [{ path: '.github/workflows/ci.yml', description: 'Updated workflow' }] });
        }
      } else {
        throw new Error('unexpected model tools: ' + tools.join(','));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 8, completion_tokens: 4 } }));
    });
    model.listen(0, '127.0.0.1'); await once(model, 'listening');

    const engine = new TaskEngine(store, computer, 'http://127.0.0.1:' + ghServer.address().port, gitCache);
    try {
      const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
      await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','github_app','123',?,'now')", store.secrets.seal({ private_key: privateKey }, 'account:a'));
      await seed(store, "INSERT INTO repositories VALUES('101','fixture/project-101','10','a')");
      await seed(store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', 'http://127.0.0.1:' + model.address().port + '/v1', 'fixture', store.secrets.seal({ value: 'wf-model-token' }, 'model:m'), 'now');
      await seed(store, "INSERT INTO policies(repository_id,model_id,enabled,development_enabled,capability_ceiling) VALUES('101','m',1,1,'develop')");
      await scriptedRoles(store, '101');

      const now = new Date().toISOString();
      await seed(store, "INSERT INTO tasks(id,repository_id,kind,object_number,status,phase,summary,input,created_at,updated_at) VALUES('src','101','task.request',1,'pr_opened','done','Open CI PR','{}',?,?)", now, now);
      await seed(store, "INSERT INTO bot_branches VALUES('101','bot/issue-1-src','src')");
      await seed(store, "INSERT INTO bot_pull_requests VALUES('101',201,'2010','901','101','bot/issue-1-src',?,'src',0)", prHeadSha);

      const id = 'wf-pr-rev-1';
      await seed(store, "INSERT INTO tasks(id,repository_id,kind,object_number,status,phase,summary,input,claim_token,created_at,updated_at) VALUES(?,'101','task.request',201,'running','prepare','Revise CI PR #201',?,'claim',?,?)",
        id,
        JSON.stringify({ generic: true, intent: 'development', target: { type: 'pr', number: 201, ref: prHeadSha }, request: 'Add pull_request trigger to .github/workflows/ci.yml', revision: { source: 'request', requests: [{ author: 'maintainer', id: 'c1', type: 'comment', body: 'Also trigger on pull_request' }] }, review: { implementation_goal: 'Add pull_request trigger to workflow' } }),
        now,
        now,
      );
      await setGrant(store, copyGet(store, 'SELECT * FROM tasks WHERE id=?', id), ['pull_request'], 'fixture', null);
      await seed(store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','claim','now')", id);
      await authorizeKnowledgeTask(store, id);

      await engine.run(id, 'claim');
      const task = copyGet(store, 'SELECT status, error_code, result FROM tasks WHERE id=?', id);
      const gitPushes = gitHttp.requests.filter(r => r.method === 'POST' && r.path.includes('git-receive-pack'));
      return { task, tokens, revoked, gitPushes, currentHead: readHead(), prHeadSha };
    } finally {
      await engine.close();
      await computer.recover();
      await new Promise(r => { model.close(r); model.closeAllConnections(); });
      await new Promise(r => { ghServer.close(r); ghServer.closeAllConnections(); });
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  };

  // 1. App installation grants workflows: write -> initial connect omits workflows, push_bot_branch mints short-lived workflows: write token on demand and revokes it.
  const ok = await runRevision({ contents: 'write', issues: 'write', pull_requests: 'write', workflows: 'write' });
  assert.equal(ok.task.status, 'pr_opened', JSON.stringify(ok.task));
  assert.equal(ok.task.error_code, null);
  assert.notEqual(ok.currentHead, ok.prHeadSha, 'bot/issue-1-src must advance to new commit via real git push');
  assert.equal(ok.tokens[0].workflows, undefined, 'initial task token must stay least-privilege without workflows');
  assert.ok(ok.tokens.some(scope => scope.contents === 'write' && scope.workflows === 'write'), `expected on-demand workflows: write token, got ${JSON.stringify(ok.tokens)}`);
  assert.ok(ok.revoked.length >= 1, 'on-demand workflow token must be revoked after branch push');

  // 2. App installation lacks workflows: write -> stops with github_workflows_permission_missing before any git push.
  const denied = await runRevision({ contents: 'write', issues: 'write', pull_requests: 'write' });
  assert.equal(denied.task.status, 'waiting_permission', JSON.stringify(denied.task));
  assert.equal(denied.task.error_code, 'github_workflows_permission_missing');
  assert.deepEqual(denied.gitPushes, [], 'must stop before pushing when installation lacks workflows: write');
});
