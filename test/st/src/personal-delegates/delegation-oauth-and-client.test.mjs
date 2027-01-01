import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { PersonalDelegateGitHubClient } from '../../../../dist/personal-delegates/github-client.js';
import { savePersonalGitHubPermissions } from '../../../../dist/personal-delegates/permissions.js';
import {
  beginWorkingAppDelegateOAuth,
  completeWorkingAppDelegateOAuth,
  enableLoginAppDelegation,
  getDelegationCoverageForRepositories,
  revokePersonalGitHubDelegation,
} from '../../../../dist/personal-delegates/auth.js';
import { acceptWebhook } from '../../../../dist/app/webhook.js';
import { createSession, createUser, usersChanged } from '../../../../dist/identity/users.js';
import { auditAll } from '../../../fixtures/identity-copies.mjs';
import { loadConsole } from '../../../fixtures/console-page.mjs';

const textOf = node => [node.textContent, ...node.children.flatMap(textOf)].join(' ');

function signWebhook(secret, body) {
  return 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
}

async function mockGitHub(t) {
  const calls = [];
  const state = {
    oauthUser: { id: 10001, login: 'alice' },
    accessToken: 'ghu_org_app_token_v1',
    refreshedToken: 'ghu_org_app_token_v2',
    nativeMergeQueue: false,
  };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url, 'http://gh.local');
    calls.push({ method: req.method, path: url.pathname, auth: req.headers.authorization, body });
    const send = (value, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (req.method === 'POST' && url.pathname === '/login/oauth/access_token') {
      if (body.grant_type === 'refresh_token') {
        return send({ access_token: state.refreshedToken, refresh_token: 'ghr_next', expires_in: 28800, refresh_token_expires_in: 15897600 });
      }
      return send({ access_token: state.accessToken, refresh_token: 'ghr_initial', expires_in: 28800, refresh_token_expires_in: 15897600 });
    }
    if (req.method === 'GET' && url.pathname === '/user') {
      return send(state.oauthUser);
    }
    if (req.method === 'POST' && url.pathname === '/repos/fixture/project-102/pulls/12/reviews') {
      return send({ id: 701, state: body.event === 'APPROVE' ? 'APPROVED' : 'COMMENTED', html_url: 'https://github.invalid/fixture/project-102/pull/12#pullrequestreview-701' });
    }
    if (req.method === 'POST' && url.pathname === '/repos/fixture/project-102/issues/12/labels') {
      return send((body.labels || []).map(name => ({ name })));
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/repos/fixture/project-102/issues/12/labels/')) {
      res.writeHead(204);
      return res.end();
    }
    if (req.method === 'GET' && url.pathname === '/repos/fixture/project-102/pulls/12') {
      return send({
        number: 12,
        node_id: 'PR_node_12',
        state: 'open',
        draft: false,
        mergeable: true,
        head: { sha: 'a'.repeat(40) },
        base: { ref: 'main' },
      });
    }
    if (req.method === 'GET' && url.pathname === '/repos/fixture/project-102/pulls/12/files') {
      return send([{ filename: 'src/feature.ts', status: 'modified' }]);
    }
    if (req.method === 'GET' && url.pathname === '/repos/fixture/project-102/rules/branches/main') {
      return send(state.nativeMergeQueue ? [{ type: 'merge_queue', ruleset_id: 1 }] : []);
    }
    if (req.method === 'GET' && url.pathname === '/repos/fixture/project-102/branches/main') {
      return send({ name: 'main', protected: false });
    }
    if (req.method === 'PUT' && url.pathname === '/repos/fixture/project-102/pulls/12/merge') {
      return send({ merged: true, sha: body.sha, message: 'Pull Request successfully merged' });
    }
    if (req.method === 'POST' && url.pathname === '/graphql') {
      return send({ data: { enqueuePullRequest: { mergeQueueEntry: { state: 'QUEUED', position: 1 } } } });
    }
    return send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { baseUrl, calls, state };
}

test('multi-working-App delegation coverage, OAuth binding, isolated revocation, webhook revocation, and PersonalDelegateGitHubClient enforce source permissions independently of project Bot ceiling', async t => {
  const gh = await mockGitHub(t);
  const h = await harness(t);
  const { admin } = await setup(h);
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });

  // 1. Seed 4 accounts: platform login App, org working App (OAuth configured), legacy unconfigured App, and PAT bot account.
  const loginApp = await account(admin, { name: 'Platform Work App', type: 'github_app', app_id: '2001', private_key: pem, token: undefined });
  const orgApp = await account(admin, { name: 'Acme Org App', type: 'github_app', app_id: '2002', private_key: pem, token: undefined });
  const legacyApp = await account(admin, { name: 'Legacy App', type: 'github_app', app_id: '2003', private_key: pem, token: undefined });
  const patAcc = await account(admin, { name: 'Bot PAT', type: 'bot_account', token: 'ghp_pat_token' });

  // Attach oauth client credentials to loginApp and orgApp (leave legacyApp without oauth_client_secret).
  await h.store.pg.sql`UPDATE accounts SET credentials = ${h.store.secrets.seal({ private_key: pem, oauth_client_id: 'Iv1.login', oauth_client_secret: 'sec_login' }, `account:${loginApp.id}`)} WHERE id = ${loginApp.id}`;
  await h.store.pg.sql`UPDATE accounts SET scope_owner_id = '10', credentials = ${h.store.secrets.seal({ private_key: pem, oauth_client_id: 'Iv1.org', oauth_client_secret: 'sec_org' }, `account:${orgApp.id}`)} WHERE id = ${orgApp.id}`;
  await h.store.settings.set('identity.github_login', h.store.secrets.seal({
    enabled: true,
    client_id: 'Iv1.login',
    client_secret: 'sec_login',
    admin_origin: h.admin,
    account_id: loginApp.id,
    application_type: 'github_app',
  }, 'identity.github_login'));

  await repository(admin, loginApp.id, '101', 'acme/main-repo');
  await repository(admin, orgApp.id, '102', 'acme/org-repo');
  await repository(admin, legacyApp.id, '103', 'acme/legacy-repo');
  await repository(admin, patAcc.id, '104', 'acme/pat-repo');
  // Keep project 102's Bot capability_ceiling at 'read' to prove personal interactive merge is independent of Bot ceiling!
  await seed(h.store, "UPDATE policies SET capability_ceiling='read' WHERE repository_id='102'");

  // Seed active installations & Alice's native GitHub roles across all 4 repos.
  for (const [ref, accId, appId, repoId, fullName, role] of [
    ['github.com:2001:501', loginApp.id, '2001', '101', 'acme/main-repo', 'write'],
    ['github.com:2002:502', orgApp.id, '2002', '102', 'acme/org-repo', 'maintain'],
    ['github.com:2003:503', legacyApp.id, '2003', '103', 'acme/legacy-repo', 'admin'],
    ['github.com:2001:501', loginApp.id, '2001', '104', 'acme/pat-repo', 'write'],
  ]) {
    await h.store.pg.sql`
      INSERT INTO github_installations(ref,github_host,app_id,installation_id,account_id,target_id,target_type,target_login,repository_selection,permissions,events,status,completeness,scope_pending,updated_at)
      VALUES (${ref},'github.com',${appId},${ref.split(':')[2]},${accId},'10','Organization','acme','selected','{}','[]','active','complete',false,now())
      ON CONFLICT (ref) DO NOTHING
    `;
    await h.store.pg.sql`
      INSERT INTO installation_repositories(installation_ref,repository_id,full_name,owner_id,owner_login,private,present,last_success_at)
      VALUES (${ref},${repoId},${fullName},'10','acme',false,true,now())
      ON CONFLICT (installation_ref, repository_id) DO NOTHING
    `;
    await h.store.pg.sql`
      INSERT INTO github_repository_collaborators(installation_ref,repository_id,github_user_id,login,role,source)
      VALUES (${ref},${repoId},'10001','alice',${role},'collaborators')
      ON CONFLICT (installation_ref, repository_id, github_user_id) DO NOTHING
    `;
  }

  // Create Alice's user, GitHub login identity (under loginApp), and web session.
  await createUser(h.store.pg.sql, { id: 'p-alice', username: 'alice', passwordHash: '!x', role: 'project_admin' });
  const loginIdentCreds = h.store.secrets.seal({ access_token: 'ghu_login_token', refresh_token: 'ghr_login' }, 'identity:id-alice-gh');
  await h.store.pg.sql`
    INSERT INTO external_identities(id,principal_id,provider,host,connector,external_tenant,external_actor,display_name,status,verified_at,credentials)
    VALUES ('id-alice-gh','p-alice','github','github.com','','','10001','alice','active',now(),${loginIdentCreds})
  `;
  await usersChanged(h.store);
  await h.store.changes.changed('external_identities');
  const session = await createSession(h.store, 'p-alice', 'id-alice-gh');

  // 2. Check multi-App coverage grouping across all 4 repos before authorizing anything.
  const cov1 = await getDelegationCoverageForRepositories(h.store, 'p-alice', {
    repositoryIds: ['101', '102', '103', '104'],
    consoleOrigin: h.admin,
  });
  assert.equal(cov1.github_bound, true);
  const byAcc = Object.fromEntries(cov1.groups.map(g => [g.account_id, g]));
  assert.equal(byAcc[loginApp.id].state, 'login_app_available');
  assert.equal(byAcc[orgApp.id].state, 'oauth_required');
  assert.match(byAcc[orgApp.id].auth_start_url, /^\/auth\/github\/delegate\/start\?account_id=/);
  assert.equal(byAcc[legacyApp.id].state, 'oauth_unconfigured');
  assert.equal(byAcc[legacyApp.id].expected_callback_url, `${h.admin}/auth/github/callback`);
  assert.equal(byAcc[patAcc.id].state, 'unsupported_token_account');

  // The console renders this exact output (#274: the page once read other state and field names, so no action showed).
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/personal-delegates.js'], () => [200, {}]);
  const box = group => page.run(`pdCoverageGroupBox(${JSON.stringify(group)}, { onEnableLoginApp() {}, onRevoke() {} })`);
  assert.ok(box(byAcc[loginApp.id]).querySelector('[data-testid=working-app-enable-login]'), 'login App reuse button');
  assert.equal(box(byAcc[orgApp.id]).querySelector('[data-testid=working-app-authorize]').href, byAcc[orgApp.id].auth_start_url);
  const legacyBox = box(byAcc[legacyApp.id]);
  assert.equal(legacyBox.querySelector('[data-testid=working-app-authorize]'), null);
  assert.ok(textOf(legacyBox.querySelector('[data-testid=working-app-oauth-setup]')).includes(byAcc[legacyApp.id].expected_callback_url));
  assert.equal(Boolean(legacyBox.querySelector('[data-testid=working-app-settings]')), Boolean(byAcc[legacyApp.id].settings_url));
  assert.equal(box(byAcc[patAcc.id]).querySelectorAll('button, a').length, 0);

  // 3. Explicit opt-in for login working App, and verify revoking it leaves console login intact!
  const enabledLogin = await enableLoginAppDelegation(h.store, 'p-alice', loginApp.id);
  assert.equal(enabledLogin.auth_kind, 'login_app_reuse');
  assert.equal(enabledLogin.status, 'active');
  await revokePersonalGitHubDelegation(h.store, 'p-alice', String(enabledLogin.id));
  const [identAfterRevoke] = await h.store.pg.sql`SELECT status FROM external_identities WHERE id = 'id-alice-gh'`;
  assert.equal(identAfterRevoke.status, 'active', 'revoking personal delegation never disturbs console login');

  // 4. Working-App OAuth flow on orgApp: cross-account user ID mismatch is rejected (409); matching user succeeds!
  const startMismatch = await beginWorkingAppDelegateOAuth(h.store, {
    principalId: 'p-alice',
    browser: 'browser-1',
    sessionRef: session.token,
    accountId: orgApp.id,
    returnTo: '/#/me/delegates',
    consoleOrigin: h.admin,
    webUrl: gh.baseUrl,
  });
  gh.state.oauthUser = { id: 99999, login: 'mallory' };
  await assert.rejects(
    () => completeWorkingAppDelegateOAuth(h.store, 'browser-1', startMismatch.state, 'code-bad', session.token, {
      consoleOrigin: h.admin,
      apiUrl: gh.baseUrl,
      webUrl: gh.baseUrl,
    }),
    err => err.code === 'github_delegate_identity_mismatch',
  );

  gh.state.oauthUser = { id: 10001, login: 'alice' };
  const startOk = await beginWorkingAppDelegateOAuth(h.store, {
    principalId: 'p-alice',
    browser: 'browser-2',
    sessionRef: session.token,
    accountId: orgApp.id,
    returnTo: '/#/me/delegates',
    consoleOrigin: h.admin,
    webUrl: gh.baseUrl,
  });
  const doneOk = await completeWorkingAppDelegateOAuth(h.store, 'browser-2', startOk.state, 'code-ok', session.token, {
    consoleOrigin: h.admin,
    apiUrl: gh.baseUrl,
    webUrl: gh.baseUrl,
  });
  assert.equal(doneOk.account_id, orgApp.id);
  assert.equal(doneOk.return_to, '/#/me/delegates');

  // 5. PersonalDelegateGitHubClient enforces channel-agnostic source permissions!
  const client = new PersonalDelegateGitHubClient(h.store, { apiUrl: gh.baseUrl, webUrl: gh.baseUrl });
  const headSha = 'a'.repeat(40);

  // Refused before granting capabilities.
  await assert.rejects(
    () => client.submitPullRequestReview({ principalId: 'p-alice', repositoryId: '102', pullNumber: 12, commitId: headSha, event: 'APPROVE', body: 'LGTM', triggerMode: 'autonomous' }),
    err => err.code === 'personal_capability_disabled',
  );

  // Grant autonomous approve + allowlisted custom label + interactive merge.
  await savePersonalGitHubPermissions(h.store, 'p-alice', [
    { account_id: orgApp.id, repository_id: '102', capability: 'pr.review.approve', grant_mode: 'autonomous' },
    { account_id: orgApp.id, repository_id: '102', capability: 'pr.label.write', grant_mode: 'autonomous', constraints: { label_allowlist: ['ready-l2'] } },
    { account_id: orgApp.id, repository_id: '102', capability: 'pr.merge', grant_mode: 'interactive' },
  ], 'p-alice');

  const rev = await client.submitPullRequestReview({
    principalId: 'p-alice',
    repositoryId: '102',
    pullNumber: 12,
    commitId: headSha,
    event: 'APPROVE',
    body: 'Approved by personal delegate.',
    triggerMode: 'autonomous',
  });
  assert.equal(rev.id, 701);
  assert.equal(rev.state, 'APPROVED');

  // Custom allowlisted label succeeds; non-allowlisted label is refused.
  const lbl = await client.addPullRequestLabels({
    principalId: 'p-alice',
    repositoryId: '102',
    pullNumber: 12,
    labels: ['ready-l2'],
    triggerMode: 'autonomous',
  });
  assert.deepEqual(lbl.labels, ['ready-l2']);
  await assert.rejects(
    () => client.addPullRequestLabels({ principalId: 'p-alice', repositoryId: '102', pullNumber: 12, labels: ['not-allowed'], triggerMode: 'autonomous' }),
    err => err.code === 'personal_label_not_allowlisted',
  );

  // Personal interactive merge works even though project 102's Bot capability_ceiling is 'read'!
  // First simulate an expired access_token to verify automatic refresh_token rotation works transparently.
  await h.store.pg.sql`UPDATE personal_github_delegations SET expires_at = now() - interval '5 minutes' WHERE id = ${doneOk.delegation_id}`;
  const merged = await client.mergePullRequest({
    principalId: 'p-alice',
    repositoryId: '102',
    pullNumber: 12,
    expectedHeadSha: headSha,
    mergeMethod: 'squash',
    triggerMode: 'interactive',
  });
  assert.equal(merged.merged, true);
  assert.equal(gh.calls.at(-1).auth, `Bearer ${gh.state.refreshedToken}`);

  // Merge queue enqueue path (when target branch enables native GitHub Merge Queue).
  gh.state.nativeMergeQueue = true;
  const enqueued = await client.mergePullRequest({
    principalId: 'p-alice',
    repositoryId: '102',
    pullNumber: 12,
    expectedHeadSha: headSha,
    pullRequestNodeId: 'PR_node_12',
    useMergeQueue: true,
    triggerMode: 'interactive',
  });
  assert.equal(enqueued.enqueued, true);
  gh.state.nativeMergeQueue = false;

  // 6. github_app_authorization.revoked webhook on orgApp revokes orgApp personal delegation immediately without revoking login!
  const webhookSecret = 'org-webhook-secret';
  await h.store.pg.sql`INSERT INTO endpoints(id,account_id,secret) VALUES ('ep-org',${orgApp.id},${h.store.secrets.seal({ value: webhookSecret }, 'endpoint:ep-org')})`;
  const payloadBytes = Buffer.from(JSON.stringify({ action: 'revoked', sender: { id: 10001, login: 'alice' } }));
  const wh = await acceptWebhook(h.store, orgApp.id, 'ep-org', {
    'x-github-event': 'github_app_authorization',
    'x-github-delivery': 'del-revoke-org-1',
    'x-hub-signature-256': signWebhook(webhookSecret, payloadBytes),
  }, payloadBytes, true);
  assert.equal(wh.status, 200);
  const [delAfterWh] = await h.store.pg.sql`SELECT status, credentials FROM personal_github_delegations WHERE id = ${doneOk.delegation_id}`;
  assert.equal(delAfterWh.status, 'revoked');
  assert.equal(delAfterWh.credentials, null);
  const [loginIdentAfterWh] = await h.store.pg.sql`SELECT status FROM external_identities WHERE id = 'id-alice-gh'`;
  assert.equal(loginIdentAfterWh.status, 'active', 'org App revocation must not revoke platform login session');
});

test('HTTP /api/me/* routes enforce strict owner isolation for skills, identity, delegations, and permissions', async t => {
  const h = await harness(t);
  await setup(h);
  await createUser(h.store.pg.sql, { id: 'p-alice', username: 'alice', passwordHash: '!x', role: 'project_admin' });
  await createUser(h.store.pg.sql, { id: 'p-bob', username: 'bob', passwordHash: '!x', role: 'project_admin' });
  await usersChanged(h.store);
  const sAlice = await createSession(h.store, 'p-alice');
  const sBob = await createSession(h.store, 'p-bob');

  const callAs = async (session, path, method = 'GET', body = undefined) => {
    const headers = { Cookie: `bot_session=${session.token}`, Origin: h.admin };
    if (method !== 'GET') headers['X-CSRF-Token'] = session.csrf ?? session.csrf_token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(h.admin + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: res.status, value: await res.json() };
  };

  // Alice creates a personal skill via HTTP API.
  const created = await callAs(sAlice, '/api/me/skills', 'POST', {
    slug: 'my-rubric',
    files: [{ path: 'SKILL.md', content: '---\nname: My Rubric\ndescription: Private rubric\n---\n\nRules.' }],
  });
  assert.equal(created.status, 201);
  assert.equal(created.value.skill.id, 'personal:p-alice:my-rubric');

  // Alice lists & updates it; Bob gets empty list and 404.
  assert.equal((await callAs(sAlice, '/api/me/skills')).value.skills.length, 1);
  assert.equal((await callAs(sBob, '/api/me/skills')).value.skills.length, 0);
  assert.equal((await callAs(sBob, '/api/me/skills/my-rubric')).status, 404);
  assert.equal((await callAs(sBob, `/api/me/skills/${encodeURIComponent('personal:p-alice:my-rubric')}`)).status, 404);

  const updated = await callAs(sAlice, '/api/me/skills/my-rubric', 'PUT', {
    expected_version: 1,
    files: [{ path: 'SKILL.md', content: '---\nname: My Rubric v2\ndescription: Updated\n---\n\nRules v2.' }],
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.value.version.version, 2);

  // /api/me/identity & /api/me/github-permissions work cleanly for any authenticated user.
  const meIdent = await callAs(sAlice, '/api/me/identity');
  assert.equal(meIdent.status, 200);
  assert.equal(meIdent.value.identity.principal_id, 'p-alice');
  const mePerms = await callAs(sAlice, '/api/me/github-permissions');
  assert.equal(mePerms.status, 200);
  assert.deepEqual(mePerms.value.permissions, []);
});

test('PUT /api/me/github-permissions returns a repository override to inherit only for the caller and only within its App', async t => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const workApp = await account(admin, { name: 'Work App', type: 'github_app', app_id: '3001', private_key: pem, token: undefined });
  const otherApp = await account(admin, { name: 'Other App', type: 'github_app', app_id: '3002', private_key: pem, token: undefined });
  await repository(admin, workApp.id, '301');
  await repository(admin, otherApp.id, '302');
  await createUser(h.store.pg.sql, { id: 'p-alice', username: 'alice', passwordHash: '!x', role: 'project_admin' });
  await createUser(h.store.pg.sql, { id: 'p-bob', username: 'bob', passwordHash: '!x', role: 'project_admin' });
  await usersChanged(h.store);
  const sAlice = await createSession(h.store, 'p-alice');
  const sBob = await createSession(h.store, 'p-bob');
  const put = async (session, permissions) => {
    const res = await fetch(h.admin + '/api/me/github-permissions', {
      method: 'PUT',
      headers: { Cookie: `bot_session=${session.token}`, Origin: h.admin, 'X-CSRF-Token': session.csrf ?? session.csrf_token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissions }),
    });
    return { status: res.status, value: await res.json() };
  };
  const rows = principal => h.store.pg.sql`
    SELECT repository_id, capability, grant_mode FROM personal_github_permissions WHERE principal_id = ${principal} ORDER BY repository_id NULLS FIRST, capability
  `;
  const target = { account_id: workApp.id, repository_id: '301' };

  // Alice: App policy plus a repository override for two capabilities, in one request.
  const saved = await put(sAlice, [
    { account_id: workApp.id, repository_id: null, capability: 'pr.review.comment', grant_mode: 'autonomous' },
    { ...target, capability: 'pr.review.comment', grant_mode: 'interactive' },
    { ...target, capability: 'pr.merge', grant_mode: 'interactive' },
  ]);
  assert.equal(saved.status, 200);
  assert.equal(saved.value.permissions.length, 3);
  assert.deepEqual(saved.value.inherited, []);

  // Bob sending "inherit" for the same App and repository only touches his own (absent) rows.
  const bob = await put(sBob, [{ ...target, capability: 'pr.review.comment', grant_mode: 'inherit' }]);
  assert.equal(bob.status, 200);
  assert.deepEqual(bob.value.inherited, []);
  assert.equal((await rows('p-alice')).length, 3);

  // Alice returns comment to inherit and changes merge back in the same request: the row is deleted, not set to disabled.
  const back = await put(sAlice, [
    { ...target, capability: 'pr.review.comment', grant_mode: 'inherit' },
    { ...target, capability: 'pr.merge', grant_mode: 'disabled' },
  ]);
  assert.equal(back.status, 200);
  assert.deepEqual(back.value.inherited, [{ ...target, capability: 'pr.review.comment' }]);
  assert.deepEqual((await rows('p-alice')).map(r => ({ ...r })), [
    { repository_id: null, capability: 'pr.review.comment', grant_mode: 'autonomous' },
    { repository_id: '301', capability: 'pr.merge', grant_mode: 'disabled' },
  ]);
  const audit = await auditAll(h.store, "SELECT user_id, action, resource_id, repository_id FROM audit WHERE action = 'personal_github_permission.inherited'");
  assert.deepEqual(audit.map(r => ({ ...r })), [{ user_id: 'p-alice', action: 'personal_github_permission.inherited', resource_id: `${workApp.id}:301:pr.review.comment`, repository_id: '301' }]);

  // Inheriting an override that does not exist is a no-op.
  assert.deepEqual((await put(sAlice, [{ ...target, capability: 'pr.label.write', grant_mode: 'inherit' }])).value.inherited, []);

  // Refusals: the App policy has nothing to inherit from, a repository of another App, and autonomous merge.
  const noRepo = await put(sAlice, [{ account_id: workApp.id, repository_id: null, capability: 'pr.review.comment', grant_mode: 'inherit' }]);
  assert.equal(noRepo.status, 400);
  assert.equal(noRepo.value.error, 'personal_inherit_requires_repository');
  const mismatch = await put(sAlice, [{ account_id: workApp.id, repository_id: '302', capability: 'pr.merge', grant_mode: 'inherit' }]);
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.value.error, 'repository_account_mismatch');
  const autoMerge = await put(sAlice, [{ ...target, capability: 'pr.merge', grant_mode: 'autonomous' }]);
  assert.equal(autoMerge.status, 400);
  assert.equal(autoMerge.value.error, 'personal_merge_autonomous_forbidden');
  // A refused request writes nothing, including its valid entries.
  const mixed = await put(sAlice, [
    { ...target, capability: 'pr.merge', grant_mode: 'inherit' },
    { account_id: workApp.id, repository_id: '302', capability: 'pr.merge', grant_mode: 'interactive' },
  ]);
  assert.equal(mixed.status, 400);
  assert.equal((await rows('p-alice')).length, 2);
});

test('getDelegationCoverageForRepositories excludes disabled repos, removed installations, cross-App caches, and inaccessible apps', async t => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });

  const activeApp = await account(admin, { name: 'Active Work App', type: 'github_app', app_id: '4001', private_key: pem, token: undefined });
  const disabledApp = await account(admin, { name: 'Disabled Repo App', type: 'github_app', app_id: '4002', private_key: pem, token: undefined });
  const removedApp = await account(admin, { name: 'Removed Install App', type: 'github_app', app_id: '4003', private_key: pem, token: undefined });
  const switchedApp = await account(admin, { name: 'Switched Target App', type: 'github_app', app_id: '4004', private_key: pem, token: undefined });
  const noAccessApp = await account(admin, { name: 'No Access App', type: 'github_app', app_id: '4005', private_key: pem, token: undefined });

  await repository(admin, activeApp.id, '401', 'acme/active-repo');
  await repository(admin, disabledApp.id, '402', 'acme/disabled-repo');
  await repository(admin, removedApp.id, '403', 'acme/removed-repo');
  await repository(admin, switchedApp.id, '404', 'acme/switched-repo');
  await repository(admin, noAccessApp.id, '405', 'acme/no-access-repo');
  await seed(h.store, "UPDATE policies SET enabled = 0 WHERE repository_id = '402'");

  for (const [ref, accId, appId] of [
    ['github.com:4001:601', activeApp.id, '4001'],
    ['github.com:4002:602', disabledApp.id, '4002'],
    ['github.com:4003:603', removedApp.id, '4003'],
    ['github.com:4004:604', switchedApp.id, '4004'],
    ['github.com:4005:605', noAccessApp.id, '4005'],
  ]) {
    await h.store.pg.sql`
      INSERT INTO github_installations(ref,github_host,app_id,installation_id,account_id,target_id,target_type,target_login,repository_selection,permissions,events,status,completeness,scope_pending,updated_at)
      VALUES (${ref},'github.com',${appId},${ref.split(':')[2]},${accId},'10','Organization','acme','selected','{}','[]','active','complete',false,now())
    `;
  }

  await h.store.pg.sql`
    INSERT INTO installation_repositories(installation_ref,repository_id,full_name,owner_id,owner_login,private,present,last_success_at)
    VALUES
      ('github.com:4001:601','401','acme/active-repo','10','acme',false,true,now()),
      ('github.com:4002:602','402','acme/disabled-repo','10','acme',false,true,now()),
      ('github.com:4003:603','403','acme/removed-repo','10','acme',false,false,now()),
      ('github.com:4001:601','404','acme/switched-repo','10','acme',false,true,now()),
      ('github.com:4005:605','405','acme/no-access-repo','10','acme',false,true,now())
  `;
  await h.store.pg.sql`
    INSERT INTO github_repository_collaborators(installation_ref,repository_id,github_user_id,login,role,source)
    VALUES
      ('github.com:4001:601','401','10001','alice','maintain','collaborators'),
      ('github.com:4002:602','402','10001','alice','admin','collaborators'),
      ('github.com:4003:603','403','10001','alice','write','collaborators'),
      ('github.com:4001:601','404','10001','alice','admin','collaborators'),
      ('github.com:4005:605','405','10002','bob','admin','collaborators')
  `;

  await createUser(h.store.pg.sql, { id: 'p-alice', username: 'alice', passwordHash: '!x', role: 'project_admin' });
  await h.store.pg.sql`
    INSERT INTO external_identities(id,principal_id,provider,host,connector,external_tenant,external_actor,display_name,status,verified_at,credentials)
    VALUES ('id-alice-scope','p-alice','github','github.com','','','10001','alice','active',now(),NULL)
  `;
  // Even if Alice still holds a historical active delegation row on disabledApp, it must NOT show up without an accessible enabled repo.
  await h.store.pg.sql`
    INSERT INTO personal_github_delegations(id,principal_id,account_id,auth_kind,github_user_id,github_login,app_id,status)
    VALUES ('pgd-stale-disabled','p-alice',${disabledApp.id},'working_app_oauth','10001','alice','4002','active')
  `;
  await usersChanged(h.store);
  await h.store.changes.changed('external_identities');

  const cov = await getDelegationCoverageForRepositories(h.store, 'p-alice', { consoleOrigin: h.admin });
  assert.deepEqual(cov.groups.map(g => g.account_id), [activeApp.id]);
  assert.deepEqual(cov.groups[0].repositories.map(r => r.repository_id), ['401']);
});
