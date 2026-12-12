import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { isBotPullRequest, resolveBotIdentity } from '../../../../dist/github/identity.js';
import { buildDeliveryContext, buildDeliveryHandoff } from '../../../../dist/tasks/delivery-context.js';
import { ManagementService } from '../../../../dist/management/service.js';
import { RuleService } from '../../../../dist/rules/service.js';
import { resolvePrincipalActor } from '../../../../dist/identity/authorization.js';
import { rolePool, roleTemplate, systemInstructions } from '../../../../dist/roles/pool.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

async function createStore(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 7));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acct-1','fixture-app','github_app','42',?,'now')", store.secrets.seal({ token: 'ghs_fixture' }, 'account:acct-1'));
  await seed(store, "INSERT INTO repositories VALUES('101','acme/demo','10','acct-1')");
  await seed(store, "INSERT INTO policies(repository_id,enabled,capability_ceiling) VALUES('101',1,'develop')");
  await seed(store, "INSERT INTO github_actors(account_id,actor_id,login,updated_at) VALUES('acct-1','9001','acme-bot[bot]','now')");
  return store;
}

test('resolveBotIdentity reads github_actors and prefers live fallback fields', async t => {
  const store = await createStore(t);
  assert.deepEqual(await resolveBotIdentity(store, '101'), {
    bot_login: 'acme-bot[bot]',
    bot_actor_id: '9001',
  });
  assert.deepEqual(await resolveBotIdentity(store, '101', { login: 'live-bot[bot]' }), {
    bot_login: 'live-bot[bot]',
    bot_actor_id: '9001',
  });
  assert.deepEqual(await resolveBotIdentity(store, '101', { login: 'live-bot[bot]', actorId: 9002 }), {
    bot_login: 'live-bot[bot]',
    bot_actor_id: '9002',
  });
  assert.deepEqual(await resolveBotIdentity(store, 'missing-repo'), {
    bot_login: null,
    bot_actor_id: null,
  });
});

test('isBotPullRequest checks bot_pull_requests ownership or exact bot_actor_id match', async t => {
  const store = await createStore(t);
  await seed(store, "INSERT INTO bot_pull_requests VALUES('101',12,'42','9001','101','bot/issue-5','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','t1',0)");

  // Recorded in bot_pull_requests even without prAuthorId.
  assert.equal(await isBotPullRequest(store, '101', 12), true);
  // Unrecorded PR authored by exact bot_actor_id (string or number).
  assert.equal(await isBotPullRequest(store, '101', 99, { prAuthorId: 9001 }), true);
  assert.equal(await isBotPullRequest(store, '101', 99, { prAuthorId: '9001' }), true);
  // External contributor PR must never be misclassified as bot-owned.
  assert.equal(await isBotPullRequest(store, '101', 99, { prAuthorId: 7777 }), false);
  assert.equal(await isBotPullRequest(store, '101', 99), false);
});

test('buildDeliveryContext and buildDeliveryHandoff carry bot_login, bot_actor_id, and bot_pull_request', async t => {
  const store = await createStore(t);
  const sha = 'a'.repeat(40);
  await seed(store, "INSERT INTO bot_pull_requests VALUES('101',15,'42','9001','101','bot/issue-3',?,'task-bot-pr',0)", sha);

  // 1. Bot-owned PR task
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input) VALUES('task-bot-pr','101','task.request','running','Revise bot PR #15',15,?,?)",
    sha,
    JSON.stringify({
      generic: true,
      target: { type: 'pr', number: 15, ref: sha },
      object: { number: 15, user: { id: 9001, login: 'acme-bot[bot]' } },
      base_branch: 'main',
      snapshot_sha: sha,
    }),
  );
  const botPrTask = copyGet(store, "SELECT * FROM tasks WHERE id='task-bot-pr'");
  const botCtx = await buildDeliveryContext(store, botPrTask);
  assert.equal(botCtx.bot_login, 'acme-bot[bot]');
  assert.equal(botCtx.bot_actor_id, '9001');
  assert.equal(botCtx.bot_pull_request, true);

  const candidate = {
    id: 'cand-1',
    revision: 1,
    created_at: new Date().toISOString(),
    artifacts: [{ kind: 'report', reference: 'task:task-bot-pr:report', version: 'v1', content: { delivery: 'report', summary: 'Checked.' } }],
    evidence: [],
    claims: { summary: 'Checked.' },
  };
  const botHandoff = await buildDeliveryHandoff(store, botPrTask, candidate);
  assert.equal(botHandoff.bot_login, 'acme-bot[bot]');
  assert.equal(botHandoff.bot_actor_id, '9001');
  assert.equal(botHandoff.bot_pull_request, true);

  // 2. External contributor PR task
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input) VALUES('task-ext-pr','101','task.request','running','Review PR #22',22,?,?)",
    sha,
    JSON.stringify({
      generic: true,
      target: { type: 'pr', number: 22, ref: sha },
      object: { number: 22, user: { id: 5555, login: 'outside-dev' } },
      base_branch: 'main',
      snapshot_sha: sha,
    }),
  );
  const extPrTask = copyGet(store, "SELECT * FROM tasks WHERE id='task-ext-pr'");
  const extCtx = await buildDeliveryContext(store, extPrTask);
  assert.equal(extCtx.bot_login, 'acme-bot[bot]');
  assert.equal(extCtx.bot_actor_id, '9001');
  assert.equal(extCtx.bot_pull_request, false);

  const extHandoff = await buildDeliveryHandoff(store, extPrTask, candidate);
  assert.equal(extHandoff.bot_pull_request, false);

  // 3. Issue target without bot_pr omits bot_pull_request while keeping bot_login / bot_actor_id
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input) VALUES('task-issue','101','task.request','running','Triage Issue #9',9,?,?)",
    sha,
    JSON.stringify({
      generic: true,
      target: { type: 'issue', number: 9 },
      object: { number: 9, user: { id: 5555, login: 'outside-dev' } },
      base_branch: 'main',
      snapshot_sha: sha,
    }),
  );
  const issueCtx = await buildDeliveryContext(store, copyGet(store, "SELECT * FROM tasks WHERE id='task-issue'"));
  assert.equal(issueCtx.bot_login, 'acme-bot[bot]');
  assert.equal(issueCtx.bot_actor_id, '9001');
  assert.equal(issueCtx.bot_pull_request, undefined);
});

test('ManagementService exposes bot_identity in list_projects and get_effective_config', async t => {
  const store = await createStore(t);
  await seed(store, "INSERT INTO users VALUES('admin','admin','hash','super_admin',1)");
  const actor = resolvePrincipalActor(store, 'admin', null, null);
  const rules = new RuleService(store);
  const service = new ManagementService(store, rules, {});

  const listed = await service.query(actor, { operation: 'list_projects', target: {}, arguments: {} });
  const proj = listed.projects.find(p => p.id === '101');
  assert.ok(proj, 'project 101 must appear in list_projects');
  assert.equal(proj.bot_login, 'acme-bot[bot]');
  assert.equal(proj.bot_actor_id, '9001');

  const effective = await service.query(actor, { operation: 'get_effective_config', target: { project_id: '101' }, arguments: {} });
  assert.deepEqual(effective.bot_identity, {
    bot_login: 'acme-bot[bot]',
    bot_actor_id: '9001',
  });
});

test('built-in prompts document bot self-identity and Manager direct completion in consistent English', () => {
  const root = resolve(import.meta.dirname, '../../../../docs/prompts');
  const managerDispatch = readFileSync(resolve(root, 'manager-dispatch.md'), 'utf8');
  assert.match(managerDispatch, /bot_login/);
  assert.match(managerDispatch, /bot_actor_id/);
  assert.match(managerDispatch, /bot_pull_request/);
  // Strip console-only mermaid diagrams and Chinese section heading captions; model-facing prose stays English.
  const proseOnly = managerDispatch
    .replace(/```mermaid[\s\S]*?```/g, '')
    .replace(/^##[^\n]*$/gm, '');
  assert.equal(/[\u4e00-\u9fff]/.test(proseOnly), false, 'manager-dispatch.md model prose must stay consistent English');

  assert.match(systemInstructions, /bot_login/);
  assert.match(systemInstructions, /bot_actor_id/);
  assert.match(systemInstructions, /bot_pull_request/);
  assert.equal(/[\u4e00-\u9fff]/.test(systemInstructions), false, 'systemInstructions must stay consistent English');

  const managerTemplate = roleTemplate('manager');
  assert.match(managerTemplate, /submit_report|post_review|open_pull_request/);
  for (const role of rolePool) {
    const prompt = roleTemplate(role.id);
    assert.ok(prompt.length > 0, `role ${role.id} must have a built-in prompt`);
    assert.equal(/[\u4e00-\u9fff]/.test(prompt), false, `role ${role.id} prompt must stay consistent English`);
  }
});
