import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { harness, setup, account, testPassword } from '../../../fixtures/helpers.mjs';
import { InstallationSync } from '../../../../dist/app/installations.js';
import { commitInstallationProjection } from '../../../../dist/installations/projection.js';
import { publishedRepositories } from '../../../../dist/public-board/state.js';
import { enqueue } from '../../../../dist/review/queue.js';
import { GitHub } from '../../../../dist/github/client.js';
import { Publisher } from '../../../../dist/github/publisher.js';
import { Redactor, TaskError } from '../../../../dist/agent/common.js';
import { reportMilestone, settleProgress, startProgress } from '../../../../dist/review/progress.js';
import { recordBasis } from '../../../../dist/dispatch/basis.js';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet, auditGet } from '../../../fixtures/identity-copies.mjs';

const pem = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });

async function seedInstallation(store, acc, installationId, repos, options = {}) {
  const now = new Date().toISOString();
  const status = options.status ?? 'active';
  const scopePending = options.scopePending ?? false;
  for (const repo of repos) {
    await seed(store, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at,permissions,events,permissions_at)
       VALUES(?,?,?,?,?,?,?,1,?,?,?,?)
       ON CONFLICT(account_id,repository_id) DO UPDATE SET installation_id=excluded.installation_id,full_name=excluded.full_name,
         owner_id=excluded.owner_id,owner_login=excluded.owner_login,private=excluded.private,installed=1,synced_at=excluded.synced_at`,
      acc.id,
      String(repo.id),
      String(installationId),
      repo.full_name,
      String(repo.owner_id ?? '10'),
      repo.owner_login ?? 'fixture',
      Number(Boolean(repo.private)),
      now,
      JSON.stringify({ contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' }),
      JSON.stringify(['issues', 'pull_request', 'issue_comment', 'pull_request_review', 'pull_request_review_comment']),
      now,
    );
  }
  if (acc.type === 'github_app') {
    const accountRow = copyGet(store, 'SELECT * FROM accounts WHERE id=?', acc.id);
    await commitInstallationProjection(
      store,
      accountRow,
      [{
        id: Number(installationId),
        app_id: Number(acc.app_id),
        account: { id: Number(repos[0]?.owner_id ?? 10), login: repos[0]?.owner_login ?? 'fixture', type: 'Organization' },
        repository_selection: 'selected',
        permissions: { contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' },
        events: ['issues', 'pull_request', 'issue_comment', 'pull_request_review', 'pull_request_review_comment'],
        ...(status === 'suspended' ? { suspended_at: now } : {}),
      }],
      repos.map(r => ({
        repository_id: String(r.id),
        installation_id: String(installationId),
        full_name: r.full_name,
        owner_id: String(r.owner_id ?? '10'),
        owner_login: r.owner_login ?? 'fixture',
        private: Boolean(r.private),
      })),
      now,
    );
    if (scopePending) {
      await seed(store, "UPDATE github_installations SET scope_pending=1 WHERE account_id=? AND installation_id=?", acc.id, String(installationId));
    }
  }
}

test('multi-App candidate discovery, explicit start selection, lossless single switch, and adaptive @ mentions', async t => {
  const prevMention = process.env.BOT_MENTION_NAMES;
  t.after(() => {
    if (prevMention === undefined) delete process.env.BOT_MENTION_NAMES;
    else process.env.BOT_MENTION_NAMES = prevMention;
  });
  delete process.env.BOT_MENTION_NAMES;

  const h = await harness(t), { admin } = await setup(h);
  const appA = await account(admin, { name: 'Legacy App', type: 'github_app', app_id: '101', private_key: pem(), token: undefined });
  const appB = await account(admin, { name: 'New App', type: 'github_app', app_id: '202', private_key: pem(), token: undefined });
  const appPending = await account(admin, { name: 'Pending Scope App', type: 'github_app', app_id: '303', private_key: pem(), token: undefined });
  const appSuspended = await account(admin, { name: 'Suspended App', type: 'github_app', app_id: '304', private_key: pem(), token: undefined });
  await seed(h.store, "INSERT INTO github_actors VALUES(?,'9001','legacy-app[bot]',?)", appA.id, new Date().toISOString());
  await seed(h.store, "INSERT INTO github_actors VALUES(?,'9002','new-app[bot]',?)", appB.id, new Date().toISOString());

  const repo101 = { id: '101', full_name: 'fixture/project-101', owner_id: '10', owner_login: 'fixture', private: false };
  const repo202 = { id: '202', full_name: 'fixture/project-202', owner_id: '10', owner_login: 'fixture', private: true };
  await seedInstallation(h.store, appA, '701', [repo101, repo202]);
  await seedInstallation(h.store, appB, '702', [repo101, repo202]);
  await seedInstallation(h.store, appPending, '703', [repo101], { scopePending: true });
  await seedInstallation(h.store, appSuspended, '704', [repo101], { status: 'suspended' });
  // Suspended installations are marked installed=0 by projection; verify they stay excluded from ready candidates.
  await seed(h.store, "UPDATE installed_repositories SET installed=0 WHERE account_id=? AND repository_id='101'", appSuspended.id);

  // /api/installations exposes available_accounts with readiness flags.
  const list = (await admin('/api/installations')).value.repositories;
  const row101 = list.find(r => r.id === '101');
  assert.equal(row101.available_accounts.length, 3);
  assert.equal(row101.available_accounts.find(c => c.account_id === appA.id).ready, true);
  assert.equal(row101.available_accounts.find(c => c.account_id === appB.id).ready, true);
  const pendingCand = row101.available_accounts.find(c => c.account_id === appPending.id);
  assert.equal(pendingCand.ready, false);
  assert.equal(pendingCand.not_ready_reason, 'installation_not_ready');
  assert.equal(row101.available_accounts.find(c => c.account_id === appSuspended.id), undefined);

  // Explicit account_id selection on initial activation chooses App A for 101 and App B for 202.
  assert.equal((await admin('/api/installations/101/activate', 'POST', { account_id: appA.id })).status, 201);
  assert.equal((await admin('/api/installations/202/activate', 'POST', { account_id: appB.id })).status, 201);
  assert.equal(copyGet(h.store, "SELECT account_id FROM repositories WHERE id='101'").account_id, appA.id);
  assert.equal(copyGet(h.store, "SELECT account_id FROM repositories WHERE id='202'").account_id, appB.id);

  // Project detail exposes scoped available_accounts to super_admin and project_admin (with config.write),
  // while hiding it from a non-admin reader/member and rejecting their switch requests.
  const detailSuper = (await admin('/api/repositories/101')).value;
  assert.equal(detailSuper.account.id, appA.id);
  assert.equal(detailSuper.account.app_slug, 'legacy-app');
  assert.equal(detailSuper.available_accounts.length, 3);

  const projAdmin = h.client(), projAdminPassword = testPassword();
  await admin('/api/users', 'POST', { username: 'projadmin', password: projAdminPassword, role: 'project_admin', repository_ids: ['101'] });
  await projAdmin('/api/auth/login', 'POST', { username: 'projadmin', password: projAdminPassword });
  const detailProjAdmin = (await projAdmin('/api/repositories/101')).value;
  assert.equal(detailProjAdmin.account.id, appA.id);
  assert.equal(detailProjAdmin.available_accounts.length, 3);
  // Project admin can hot-switch 101 directly (switch to appB then back to appA), but cannot access global /api/accounts*.
  assert.equal((await projAdmin('/api/repositories/101/account', 'PATCH', { account_id: appB.id })).status, 200);
  assert.equal((await projAdmin('/api/repositories/101/account', 'PATCH', { account_id: appA.id })).status, 200);
  assert.equal((await projAdmin(`/api/accounts/${appA.id}/migrate-projects`, 'POST', { target_account_id: appB.id })).status, 403);
  assert.equal((await projAdmin('/api/repositories/202/account', 'PATCH', { account_id: appA.id })).status, 403);

  const readerUser = h.client(), readerPassword = testPassword();
  await admin('/api/users', 'POST', { username: 'projreader', password: readerPassword, role: 'project_admin', repository_ids: [] });
  const readerRow = copyGet(h.store, "SELECT id FROM users WHERE username='projreader'");
  await seed(h.store, "INSERT OR IGNORE INTO tenants(id,github_host,github_account_id,display_name) VALUES('github.com:10','github.com','10','fixture')");
  await seed(h.store, "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,policy,evidence,verified_at) VALUES('grant-reader-101',?,'github.com:10','101','project','reader','[\"tasks.read\"]','explicit_delegation','independent','test reader',?)",
    readerRow.id, Date.now(),
  );
  await readerUser('/api/auth/login', 'POST', { username: 'projreader', password: readerPassword });
  const detailReader = (await readerUser('/api/repositories/101')).value;
  assert.equal(detailReader.available_accounts, undefined);
  assert.equal((await readerUser('/api/repositories/101/account', 'PATCH', { account_id: appB.id })).status, 403);

  // Manager view reflects per-project adaptive mention names before switch.
  assert.deepEqual((await admin('/api/repositories/101/manager')).value.manager.mention_names, ['bot', 'agent-ci-infra-bot', 'legacy-app']);
  assert.deepEqual((await admin('/api/repositories/202/manager')).value.manager.mention_names, ['bot', 'agent-ci-infra-bot', 'new-app']);

  // Seed historical records on 101 (policy, public_board_consents/jobs, bot_pull_requests, waiting_permission task, project environment).
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true, review_issue_updates: false, review_pr_discussion: false });
  await seed(h.store, "INSERT INTO public_board_consents VALUES(?,'101')", appA.id);
  await seed(h.store,
    "INSERT INTO public_board_jobs(account_id,repository_id,generation,collected_generation,active_path,attempts,next_attempt,dirty_scopes) VALUES(?,'101',3,3,'/tmp/board-101',0,0,'')",
    appA.id,
  );
  await seed(h.store,
    "INSERT INTO project_environments(repository_id,generation,state,desired) VALUES('101',4,'ready','ready')",
  );
  await seed(h.store, "INSERT INTO bot_pull_requests VALUES('101',15,'55515','9001','101','bot/issue-15','a'.repeat(40),'task-old',1)".replace("'a'.repeat(40)", `'${'a'.repeat(40)}'`));
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,created_at,updated_at) VALUES('task-wait','101','review.issue','waiting_permission','old wait','{}',1,'2026-01-01','2026-01-01')",
  );

  // Refuses switch to pending-scope installation, suspended installation, same account, or while a task is actively running.
  assert.equal((await admin('/api/repositories/101/account', 'PATCH', { account_id: appPending.id })).value.error, 'target_installation_not_ready');
  assert.equal((await admin('/api/repositories/101/account', 'PATCH', { account_id: appSuspended.id })).value.error, 'target_account_not_installed');
  assert.equal((await admin('/api/repositories/101/account', 'PATCH', { account_id: appA.id })).value.error, 'account_unchanged');

  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,created_at,updated_at) VALUES('task-run','101','review.issue','running','active','{}',2,'2026-01-01','2026-01-01')",
  );
  const blockedByRunning = await admin('/api/repositories/101/account', 'PATCH', { account_id: appB.id });
  assert.equal(blockedByRunning.status, 409);
  assert.equal(blockedByRunning.value.error, 'project_has_running_tasks');
  await seed(h.store, "UPDATE tasks SET status='completed' WHERE id='task-run'");

  // Perform lossless switch 101: appA -> appB (while waiting_permission task still exists — allowed!).
  const switched = await admin('/api/repositories/101/account', 'PATCH', { account_id: appB.id });
  assert.equal(switched.status, 200);
  assert.equal(switched.value.switched, true);
  assert.equal(switched.value.from_account_id, appA.id);
  assert.equal(switched.value.to_account_id, appB.id);
  assert.deepEqual(switched.value.mention_names, ['bot', 'agent-ci-infra-bot', 'new-app']);

  // Verify database state: repositories updated, public_board migrated, all history & environment preserved, audit written.
  assert.equal(copyGet(h.store, "SELECT account_id FROM repositories WHERE id='101'").account_id, appB.id);
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM public_board_consents WHERE account_id=? AND repository_id='101'", appA.id).n, 0);
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM public_board_consents WHERE account_id=? AND repository_id='101'", appB.id).n, 1);
  const migratedJob = copyGet(h.store, "SELECT * FROM public_board_jobs WHERE account_id=? AND repository_id='101'", appB.id);
  assert.equal(migratedJob.active_path, '/tmp/board-101');
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM public_board_jobs WHERE account_id=? AND repository_id='101'", appA.id).n, 0);
  assert.equal((await publishedRepositories(h.store)).find(r => String(r.repository_id) === '101').account_id, appB.id);
  assert.equal(copyGet(h.store, "SELECT generation FROM project_environments WHERE repository_id='101'").generation, 4);
  assert.equal(copyGet(h.store, "SELECT author_id FROM bot_pull_requests WHERE repository_id='101' AND number=15").author_id, '9001');
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM tasks WHERE repository_id='101'").n, 2);
  const auditRow = (await auditGet(h.store, "SELECT action,resource_id,repository_id FROM audit WHERE action='repository.account_switched' ORDER BY rowid DESC LIMIT 1"));
  assert.deepEqual({ ...auditRow }, { action: 'repository.account_switched', resource_id: `${appA.id} -> ${appB.id}`, repository_id: '101' });

  // Adaptive mentions take effect immediately on webhooks after switch!
  const sendComment = (acc, delivery, commentId, body) => h.hook(
    acc.path,
    acc.secret,
    delivery,
    {
      repository: { id: 101 },
      action: 'created',
      sender: { type: 'User', login: 'alice' },
      issue: { number: 33, state: 'open', title: 'Adaptive test' },
      comment: { id: commentId, body },
    },
    { 'X-GitHub-Event': 'issue_comment' },
  );
  // Old App mention does NOT trigger on new App webhook.
  assert.equal((await sendComment(appB, 'del-old-mention', 801, '@legacy-app please check')).value.tasks_created, 0);
  // New App slug with [bot] DOES trigger on new App webhook.
  assert.equal((await sendComment(appB, 'del-new-mention', 802, '@new-app[bot] please check')).value.tasks_created, 1);
  // @bot STILL works on a separate issue.
  assert.equal((await h.hook(appB.path, appB.secret, 'del-bot-mention', {
    repository: { id: 101 },
    action: 'created',
    sender: { type: 'User', login: 'alice' },
    issue: { number: 34, state: 'open', title: 'Keep @bot' },
    comment: { id: 803, body: '@bot check this' },
  }, { 'X-GitHub-Event': 'issue_comment' })).value.tasks_created, 1);
});

test('atomic batch migration rolls back on any blocked repo, handles board PK conflicts, and unlocks old account deletion', async t => {
  const h = await harness(t), { admin } = await setup(h);
  const appOld = await account(admin, { name: 'Old App', type: 'github_app', app_id: '501', private_key: pem(), token: undefined });
  const appNew = await account(admin, { name: 'Target App', type: 'github_app', app_id: '502', private_key: pem(), token: undefined });
  const repo1 = { id: '101', full_name: 'fixture/one', owner_id: '10', owner_login: 'fixture', private: false };
  const repo2 = { id: '202', full_name: 'fixture/two', owner_id: '10', owner_login: 'fixture', private: false };
  await seedInstallation(h.store, appOld, '801', [repo1, repo2]);
  await seedInstallation(h.store, appNew, '802', [repo1]); // Only repo1 installed on appNew initially.

  assert.equal((await admin('/api/installations/101/activate', 'POST', { account_id: appOld.id })).status, 201);
  assert.equal((await admin('/api/installations/202/activate', 'POST', { account_id: appOld.id })).status, 201);

  // Seed conflicting public_board_consents & public_board_jobs rows on BOTH old and new accounts for repo 101.
  await seed(h.store, "INSERT INTO public_board_consents VALUES(?,'101')", appOld.id);
  await seed(h.store, "INSERT INTO public_board_consents VALUES(?,'101')", appNew.id);
  await seed(h.store, "INSERT INTO public_board_jobs(account_id,repository_id,generation,collected_generation,active_path) VALUES(?,'101',2,2,'/tmp/old-snap')", appOld.id);
  await seed(h.store, "INSERT INTO public_board_jobs(account_id,repository_id,generation,collected_generation,active_path) VALUES(?,'101',1,0,NULL)", appNew.id);

  // GET /api/accounts/:id reports full projects and migration_targets readiness.
  const detail = (await admin(`/api/accounts/${appOld.id}`)).value;
  assert.equal(detail.projects.length, 2);
  const targetSummary = detail.migration_targets.find(x => x.id === appNew.id);
  assert.equal(targetSummary.ready_count, 1);
  assert.equal(targetSummary.total_projects, 2);

  // Batch migrate ALL fails atomically because repo 202 is not installed on appNew -> repo 101 stays on appOld!
  const failedBatch = await admin(`/api/accounts/${appOld.id}/migrate-projects`, 'POST', { target_account_id: appNew.id });
  assert.equal(failedBatch.status, 409);
  assert.equal(failedBatch.value.error, 'target_account_not_installed');
  assert.equal(copyGet(h.store, "SELECT account_id FROM repositories WHERE id='101'").account_id, appOld.id);
  assert.equal(copyGet(h.store, "SELECT account_id FROM repositories WHERE id='202'").account_id, appOld.id);

  // Partial batch migrate of just ['101'] succeeds and resolves public_board_jobs PK conflict preserving active_path!
  const partial = await admin(`/api/accounts/${appOld.id}/migrate-projects`, 'POST', { target_account_id: appNew.id, repository_ids: ['101'] });
  assert.equal(partial.status, 201);
  assert.deepEqual(partial.value.repository_ids, ['101']);
  assert.equal(partial.value.source_remaining_projects, 1);
  assert.equal(copyGet(h.store, "SELECT active_path FROM public_board_jobs WHERE account_id=? AND repository_id='101'", appNew.id).active_path, '/tmp/old-snap');
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM public_board_jobs WHERE account_id=? AND repository_id='101'", appOld.id).n, 0);

  // Old account still has repo 202 -> DELETE rejected.
  assert.equal((await admin(`/api/accounts/${appOld.id}`, 'DELETE', { confirm: true })).value.error, 'account_has_projects');

  // Install repo 202 on appNew, revoke appNew credentials -> rejected; restore credentials -> migrate remaining succeeds!
  await seedInstallation(h.store, appNew, '802', [repo1, repo2]);
  await admin(`/api/accounts/${appNew.id}/credentials/revoke`, 'POST', {});
  assert.equal((await admin(`/api/accounts/${appOld.id}/migrate-projects`, 'POST', { target_account_id: appNew.id })).value.error, 'github_credentials_missing');
  await admin(`/api/accounts/${appNew.id}`, 'PATCH', { private_key: pem() });

  const rest = await admin(`/api/accounts/${appOld.id}/migrate-projects`, 'POST', { target_account_id: appNew.id });
  assert.equal(rest.status, 201);
  assert.deepEqual(rest.value.repository_ids, ['202']);
  assert.equal(rest.value.source_remaining_projects, 0);

  // Old account now deletes cleanly, and migrated public_board rows survive deletion!
  assert.equal((await admin(`/api/accounts/${appOld.id}`, 'DELETE', { confirm: true })).status, 200);
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM public_board_consents WHERE account_id=? AND repository_id='101'", appNew.id).n, 1);
  assert.equal(copyGet(h.store, "SELECT active_path FROM public_board_jobs WHERE account_id=? AND repository_id='101'", appNew.id).active_path, '/tmp/old-snap');
});

test('InstallationSync persists GitHub App slug into github_actors before any task runs', async t => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://fixture').pathname;
    res.setHeader('Content-Type', 'application/json');
    if (path === '/app') return res.end(JSON.stringify({ id: 777, slug: 'synced-launchpad-app', owner: { login: 'org', type: 'Organization' }, html_url: 'https://github.com/apps/synced-launchpad-app', permissions: {}, events: [] }));
    if (path === '/app/installations') return res.end('[]');
    if (path === '/rate_limit') return res.end(JSON.stringify({ resources: { core: { limit: 5000, remaining: 4999, reset: Math.floor(Date.now() / 1000) + 3600 } } }));
    res.statusCode = 404; res.end('{}');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise(r => server.close(r)));

  const h = await harness(t), { admin } = await setup(h);
  const app = await account(admin, { name: 'Synced App', type: 'github_app', app_id: '777', private_key: pem(), token: undefined });
  const sync = new InstallationSync(h.store, `http://127.0.0.1:${server.address().port}`);
  await sync.sync(app.id);

  const actor = copyGet(h.store, 'SELECT actor_id,login FROM github_actors WHERE account_id=?', app.id);
  assert.deepEqual({ actor_id: actor.actor_id, login: actor.login }, { actor_id: '', login: 'synced-launchpad-app[bot]' });
  const view = (await admin(`/api/accounts/${app.id}`)).value.account;
  assert.equal(view.app_slug, 'synced-launchpad-app');
  assert.equal(view.actor_login, 'synced-launchpad-app[bot]');
});

test('Onboarding callback, use-app, and refreshApp persist GitHub App slug into github_actors early', async t => {
  const appKey = pem();
  let appSlug = 'wizard-app-v1';
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://fixture').pathname;
    res.setHeader('Content-Type', 'application/json');
    if (path === '/app-manifests/code-123/conversions' && req.method === 'POST') {
      return res.end(JSON.stringify({
        id: 888,
        slug: appSlug,
        name: 'Wizard App',
        pem: appKey,
        webhook_secret: 'whsec_test_123456',
        html_url: `https://github.com/apps/${appSlug}`,
        owner: { login: 'acme', type: 'Organization' },
      }));
    }
    if (path === '/app') {
      return res.end(JSON.stringify({
        id: 888,
        slug: appSlug,
        name: 'Wizard App',
        html_url: `https://github.com/apps/${appSlug}`,
        owner: { login: 'acme', type: 'Organization' },
      }));
    }
    if (path === '/app/installations') return res.end('[]');
    res.statusCode = 404; res.end('{}');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise(r => server.close(r)));
  const githubUrl = `http://127.0.0.1:${server.address().port}`;

  const { Onboarding } = await import('../../../../dist/onboarding/service.js');
  const h = await harness(t, undefined, store => ({ onboarding: new Onboarding(store, { githubUrl }) }));
  const { admin } = await setup(h);
  const adminUser = copyGet(h.store, "SELECT id FROM users WHERE role='super_admin'");
  const state = 'a'.repeat(48), accountId = 'b'.repeat(48), endpointId = 'c'.repeat(48);
  await seed(h.store, "INSERT INTO app_manifest_states(state,user_id,account_id,endpoint_id,expires_at,status) VALUES(?,?,?,?,?,'pending')", state, adminUser.id, accountId, endpointId, Date.now() + 60_000);

  // 1) Manifest callback persists slug into github_actors.
  const cb = await fetch(`${h.admin}/onboarding/github/callback?code=code-123&state=${state}`, { redirect: 'manual' });
  assert.equal(cb.status, 303);
  assert.equal(copyGet(h.store, 'SELECT login FROM github_actors WHERE account_id=?', accountId)?.login, 'wizard-app-v1[bot]');

  // 2) use-app updates github_actors when slug changes.
  appSlug = 'wizard-app-v2';
  const used = await admin('/api/onboarding/use-app', 'POST', { account_id: accountId });
  assert.equal(used.status, 201);
  assert.equal(copyGet(h.store, 'SELECT login FROM github_actors WHERE account_id=?', accountId)?.login, 'wizard-app-v2[bot]');

  // 3) refreshApp updates github_actors when slug changes again.
  appSlug = 'wizard-app-v3';
  const refreshed = await admin('/api/onboarding/app/refresh', 'POST', { account_id: accountId });
  assert.equal(refreshed.status, 201);
  assert.equal(copyGet(h.store, 'SELECT login FROM github_actors WHERE account_id=?', accountId)?.login, 'wizard-app-v3[bot]');
});

test('cross-App PATCH 403 falls back to POST and updates comment_id in both Publisher.summary and settleProgress without swallowing real 403 or rate limits', async t => {
  const state = {
    comments: [
      { id: 100, body: 'old summary by App A', user: { id: 1111 } },
      { id: 200, body: 'old progress by App A', user: { id: 1111 } },
    ],
    nextId: 300,
    requests: [],
    patchMode: 'cross_app_403', // 'ok' | 'cross_app_403' | 'rate_limit_403'
    postMode: 'ok',             // 'ok' | 'permission_403'
  };
  const repo = '/repos/fixture/project-101';
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const path = new URL(req.url, 'http://fixture').pathname;
    state.requests.push(`${req.method} ${path}`);
    const send = (value, status = 200, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(value)); };

    const commentMatch = /^\/repos\/fixture\/project-101\/issues\/comments\/(\d+)$/.exec(path);
    if (commentMatch) {
      const id = Number(commentMatch[1]);
      const found = state.comments.find(c => c.id === id);
      if (!found) return send({ message: 'Not Found' }, 404);
      if (req.method === 'PATCH') {
        if (found.user.id !== 2222) {
          if (state.patchMode === 'rate_limit_403') {
            return send({ message: 'API rate limit exceeded' }, 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 60) });
          }
          if (state.patchMode === 'cross_app_403') {
            return send({ message: 'Resource not accessible by integration' }, 403);
          }
        }
        found.body = body.body;
        return send(found);
      }
      return send(found);
    }
    if (path === repo + '/issues/7/comments' || path === repo + '/issues/5/comments') {
      if (req.method === 'GET') return send(state.comments);
      if (req.method === 'POST') {
        if (state.postMode === 'permission_403') return send({ message: 'Resource not accessible by integration' }, 403);
        const created = { id: state.nextId++, body: body.body, user: { id: 2222 }, html_url: `https://github.invalid/c/${state.nextId}` };
        state.comments.push(created);
        return send(created, 201);
      }
    }
    if (path === repo + '/labels/bot-developing') return send({ name: 'bot-developing' });
    if (path === repo + '/issues/5/labels' && req.method === 'POST') return send([{ name: 'bot-developing' }]);
    send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise(r => server.close(r)));
  const apiUrl = `http://127.0.0.1:${server.address().port}`;

  const h = await harness(t), { admin } = await setup(h);
  const appB = await account(admin, { name: 'App B', type: 'bot_account' });
  await seedInstallation(h.store, appB, '0', [{ id: '101', full_name: 'fixture/project-101', owner_id: '10', owner_login: 'fixture', private: false }]);
  await admin('/api/installations/101/activate', 'POST', { account_id: appB.id });

  const makeClient = () => {
    const gh = new GitHub(h.store, copyGet(h.store, "SELECT * FROM repositories WHERE id='101'"), new Redactor(), async () => {}, apiUrl);
    Object.assign(gh, { token: 'ghs_app_b', fullName: 'fixture/project-101', actorId: '2222' });
    return gh;
  };

  // 1) Publisher.summary: non-rate-limit 403 on PATCH falls back to POST and updates review_summaries.comment_id.
  await h.store.pg.sql`INSERT INTO review_summaries VALUES ('101',7,'100',${new Date().toISOString()})`;
  const reviewTaskId = await enqueue(h.store, '101', 'review.pr', 7, 'a'.repeat(40), { number: 7 });
  const logs = [];
  const pub1 = new Publisher(h.store, makeClient(), copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', reviewTaskId), async () => {}, undefined, e => logs.push(e));
  const res1 = await pub1.summary('Updated review by App B', 7);
  assert.equal(res1.id, 300);
  assert.equal((await h.store.pg.sql`SELECT comment_id FROM review_summaries WHERE repository_id='101' AND object_number=7`)[0].comment_id, '300');
  assert.ok(logs.some(l => l.type === 'summary_comment_edit_fallback' && l.comment_id === '100'));

  // Subsequent review edits new anchor 300 directly (no extra POST).
  const postsBefore = state.requests.filter(r => r === `POST ${repo}/issues/7/comments`).length;
  const reviewTaskId2 = await enqueue(h.store, '101', 'review.pr', 7, 'b'.repeat(40), { number: 7 });
  const res2 = await new Publisher(h.store, makeClient(), copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', reviewTaskId2), async () => {}).summary('Third review by App B', 7);
  assert.equal(res2.id, 300);
  assert.equal(state.requests.filter(r => r === `POST ${repo}/issues/7/comments`).length, postsBefore);

  // 2) Publisher.summary: rate-limit 403 must NOT fall back to POST.
  await h.store.pg.sql`UPDATE review_summaries SET comment_id='100' WHERE repository_id='101' AND object_number=7`;
  state.patchMode = 'rate_limit_403';
  const postsBeforeRL = state.requests.filter(r => r === `POST ${repo}/issues/7/comments`).length;
  const reviewTaskId3 = await enqueue(h.store, '101', 'review.pr', 7, 'c'.repeat(40), { number: 7 });
  await assert.rejects(
    () => new Publisher(h.store, makeClient(), copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', reviewTaskId3), async () => {}).summary('Rate-limited review', 7),
    err => err instanceof TaskError && err.code === 'github_rate_limited' && err.state === 'retry_wait',
  );
  assert.equal(state.requests.filter(r => r === `POST ${repo}/issues/7/comments`).length, postsBeforeRL);

  // 3) Publisher.summary: PATCH 403 + POST 403 exposes real waiting_permission (does not swallow).
  state.patchMode = 'cross_app_403';
  state.postMode = 'permission_403';
  const reviewTaskId4 = await enqueue(h.store, '101', 'review.pr', 7, 'd'.repeat(40), { number: 7 });
  await assert.rejects(
    () => new Publisher(h.store, makeClient(), copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', reviewTaskId4), async () => {}).summary('No write perm', 7),
    err => err instanceof TaskError && err.code === 'github_permission_403' && err.state === 'waiting_permission',
  );
  assert.equal((await h.store.pg.sql`SELECT comment_id FROM review_summaries WHERE repository_id='101' AND object_number=7`)[0].comment_id, '100');

  // 4) settleProgress: non-rate-limit 403 on PATCH falls back to POST and updates issue_development_progress.comment_id.
  state.postMode = 'ok';
  const now = new Date().toISOString();
  const devTaskId = '1'.repeat(48);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,created_at,updated_at) VALUES(?,'101','development.issue','running','dev','{}',5,?,?)", devTaskId, now, now);
  await recordBasis(h.store, devTaskId, { kind: 'project_rule', passage: 'rule', prompt_revision: 'builtin:x' });
  await startProgress(h.store, copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', devTaskId), { number: 5, title: 'Fix bug', body: 'details' });
  await h.store.pg.sql`UPDATE issue_development_progress SET comment_id='200', label_on=1 WHERE task_id=${devTaskId}`;

  assert.equal(await settleProgress(h.store, devTaskId, makeClient()), true);
  const [progressRow] = await h.store.pg.sql`SELECT comment_id, error FROM issue_development_progress WHERE task_id=${devTaskId}`;
  assert.equal(progressRow.comment_id, '301');
  assert.equal(progressRow.error, null);

  // Next milestone edits comment 301 directly without another POST.
  const progPostsBefore = state.requests.filter(r => r === `POST ${repo}/issues/5/comments`).length;
  assert.equal((await reportMilestone(h.store, devTaskId, { milestone: 'plan', conclusion: 'Found root cause.', changes: ['Update parser.'] })).recorded, true);
  assert.equal(await settleProgress(h.store, devTaskId, makeClient()), true);
  assert.equal(state.requests.filter(r => r === `POST ${repo}/issues/5/comments`).length, progPostsBefore);

  // 5) settleProgress: rate-limit 403 does NOT fall back to POST; PATCH 403 + POST 403 records github_permission_403.
  await h.store.pg.sql`UPDATE issue_development_progress SET comment_id='200', body_sha='stale', pending=1, next_at=0 WHERE task_id=${devTaskId}`;
  state.patchMode = 'rate_limit_403';
  const progPostsRL = state.requests.filter(r => r === `POST ${repo}/issues/5/comments`).length;
  assert.equal(await settleProgress(h.store, devTaskId, makeClient()), false);
  assert.equal(state.requests.filter(r => r === `POST ${repo}/issues/5/comments`).length, progPostsRL);
  assert.equal((await h.store.pg.sql`SELECT error FROM issue_development_progress WHERE task_id=${devTaskId}`)[0].error, 'github_rate_limited');

  state.patchMode = 'cross_app_403';
  state.postMode = 'permission_403';
  await h.store.pg.sql`UPDATE issue_development_progress SET next_at=0 WHERE task_id=${devTaskId}`;
  assert.equal(await settleProgress(h.store, devTaskId, makeClient()), false);
  const [refused] = await h.store.pg.sql`SELECT error, comment_id FROM issue_development_progress WHERE task_id=${devTaskId}`;
  assert.equal(refused.error, 'github_permission_403');
  assert.equal(refused.comment_id, '200');
});
