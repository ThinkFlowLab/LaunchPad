import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { createUser, usersChanged } from '../../../../dist/identity/users.js';
import { savePersonalGitHubPermissions } from '../../../../dist/personal-delegates/permissions.js';
import {
  executePreparePersonalPrMerge,
  handlePersonalMergeCardCallback,
} from '../../../../dist/personal-delegates/feishu-merge.js';
import {
  listQueueEntries,
  pauseMergeQueue,
  resumeMergeQueue,
  saveRequiredChecks,
  upsertMergeQueueConfig,
} from '../../../../dist/merge-queue/index.js';

async function mockGitHubForMerge(t) {
  const calls = [];
  const state = {
    headSha: 'a'.repeat(40),
    prState: 'open',
    draft: false,
    nativeQueueEnabled: false,
    routeProbeForbidden: false,
    tokenSeq: 0,
    tokenPerms: new Map(),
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
    if (req.method === 'GET' && url.pathname === '/user') {
      return send({ id: 1, login: 'bot-app' });
    }
    if (req.method === 'GET' && url.pathname === '/app') {
      return send({ id: 111, slug: 'work-app', name: 'Work App' });
    }
    if (req.method === 'GET' && decodeURIComponent(url.pathname) === '/users/work-app[bot]') {
      return send({ id: 2, login: 'work-app[bot]' });
    }
    if (req.method === 'GET' && (url.pathname === '/repos/fixture/project-102' || url.pathname === '/repositories/102')) {
      return send({
        id: 102,
        full_name: 'fixture/project-102',
        default_branch: 'main',
        owner: { id: 10, login: 'fixture' },
        clone_url: 'https://github.invalid/fixture/project-102.git',
        permissions: { pull: true, push: true },
      });
    }
    if (req.method === 'GET' && url.pathname === '/repos/fixture/project-102/installation') {
      return send({
        id: 900,
        account: { id: 10, login: 'fixture', type: 'Organization' },
        permissions: { contents: 'read', pull_requests: 'read', metadata: 'read' },
      });
    }
    if (req.method === 'POST' && url.pathname === '/app/installations/900/access_tokens') {
      const token = `ghs_installation_900_${++state.tokenSeq}`;
      const perms = body?.permissions && typeof body.permissions === 'object'
        ? body.permissions
        : { pull_requests: 'read', metadata: 'read' };
      state.tokenPerms.set(`Bearer ${token}`, perms);
      return send({
        token,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        permissions: perms,
      });
    }
    if (req.method === 'DELETE' && url.pathname === '/installation/token') {
      res.writeHead(204);
      return res.end();
    }
    if (req.method === 'GET' && url.pathname === '/repos/fixture/project-102/pulls/22/files') {
      return send([{ filename: 'src/digest.ts', status: 'modified' }]);
    }
    if (req.method === 'GET' && url.pathname === '/repos/fixture/project-102/rules/branches/main') {
      const auth = String(req.headers.authorization || '');
      if (state.routeProbeForbidden || (auth.startsWith('Bearer ghs_installation_') && state.tokenPerms.get(auth)?.contents !== 'read')) {
        return send({ message: 'Resource not accessible by integration' }, 403);
      }
      return send(state.nativeQueueEnabled ? [{ type: 'merge_queue', ruleset_id: 42 }] : []);
    }
    if (req.method === 'GET' && url.pathname === '/repos/fixture/project-102/branches/main') {
      const auth = String(req.headers.authorization || '');
      if (state.routeProbeForbidden || (auth.startsWith('Bearer ghs_installation_') && state.tokenPerms.get(auth)?.contents !== 'read')) {
        return send({ message: 'Resource not accessible by integration' }, 403);
      }
      return send({ name: 'main', protected: false });
    }
    if (req.method === 'GET' && url.pathname === '/repos/fixture/project-102/pulls/22') {
      return send({
        number: 22,
        node_id: 'PR_kwDO_node22',
        title: 'Ship merge digest',
        html_url: 'https://github.invalid/fixture/project-102/pull/22',
        state: state.prState,
        draft: state.draft,
        head: { sha: state.headSha },
        base: { ref: 'main' },
        mergeable: true,
        mergeable_state: 'clean',
        user: { login: 'contrib' },
      });
    }
    if (req.method === 'PUT' && url.pathname === '/repos/fixture/project-102/pulls/22/merge') {
      return send({ merged: true, sha: '9'.repeat(40), message: 'Pull Request successfully merged' });
    }
    if (req.method === 'POST' && url.pathname === '/graphql') {
      const q = String(body?.query || '');
      if (q.includes('mergeQueue(branch')) {
        const auth = String(req.headers.authorization || '');
        if (state.routeProbeForbidden || (auth.startsWith('Bearer ghs_installation_') && state.tokenPerms.get(auth)?.contents !== 'read')) {
          return send({ errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }] });
        }
        return send({ data: { repository: { mergeQueue: state.nativeQueueEnabled ? { id: 'MQ_NATIVE' } : null } } });
      }
      return send({ data: { enqueuePullRequest: { mergeQueueEntry: { state: 'QUEUED', position: 1 } } } });
    }
    return send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, state };
}

test('Feishu interactive personal PR merge obeys source personal_github_permissions independent of Bot capability_ceiling', async t => {
  const gh = await mockGitHubForMerge(t);
  const h = await harness(t, undefined, { githubUrl: gh.url });
  const { admin } = await setup(h);
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const acc = await account(admin, {
    type: 'github_app',
    app_id: '111',
    private_key: privateKey,
    token: undefined,
  });
  const repo = await repository(admin, acc.id, '102');
  const sql = h.store.pg.sql;

  // Set project Bot capability_ceiling to the lowest tier ('read') to prove personal interactive merge is independent of Bot ceiling!
  await sql`UPDATE policies SET capability_ceiling = 'read' WHERE repository_id = ${repo.id}`;

  // Create Alice (maintainer) and Bob (another Feishu user).
  await createUser(sql, { id: 'p-alice', username: 'alice', passwordHash: 'x', role: 'project_admin' });
  await createUser(sql, { id: 'p-bob', username: 'bob', passwordHash: 'x', role: 'project_admin' });
  await sql`
    INSERT INTO external_identities (id, principal_id, provider, host, connector, external_tenant, external_actor, display_name, status, verified_at)
    VALUES
      ('gh-alice', 'p-alice', 'github', 'github.com', '', '', '10001', 'alice', 'active', now()),
      ('fs-alice', 'p-alice', 'feishu', 'open.feishu.cn', 'conn-1:cli_app1', 'tenant-1', 'ou_alice', 'Alice', 'active', now()),
      ('gh-bob', 'p-bob', 'github', 'github.com', '', '', '10002', 'bob', 'active', now()),
      ('fs-bob', 'p-bob', 'feishu', 'open.feishu.cn', 'conn-1:cli_app1', 'tenant-1', 'ou_bob', 'Bob', 'active', now())
  `;
  await sql`
    INSERT INTO github_installations (ref, github_host, app_id, installation_id, account_id, target_id, target_type, target_login, status, completeness, scope_pending, updated_at)
    VALUES ('inst-102', 'github.com', '111', '900', ${acc.id}, '10', 'Organization', 'fixture', 'active', 'complete', false, now())
  `;
  await sql`
    INSERT INTO installation_repositories (installation_ref, repository_id, full_name, owner_id, owner_login, private, present, last_success_at)
    VALUES ('inst-102', ${repo.id}, ${repo.full_name}, '10', 'fixture', false, true, now())
  `;
  await sql`
    INSERT INTO github_repository_collaborators (installation_ref, repository_id, github_user_id, login, role)
    VALUES ('inst-102', ${repo.id}, '10001', 'alice', 'maintain')
  `;
  await usersChanged(h.store);
  await h.store.directory.changed(['users', 'principals', 'external_identities', 'github_installations', 'installation_repositories']);

  const repoRow = (await sql`SELECT * FROM repositories WHERE id = ${repo.id}`)[0];
  const connectorRow = { id: 'conn-1', app_id: 'cli_app1', enabled: 1 };
  const deliveredCards = [];

  // 1. Before enabling pr.merge in personal_github_permissions -> guidance card sent, zero merges.
  const noPerm = await executePreparePersonalPrMerge({
    store: h.store,
    connectorId: 'conn-1',
    connectorAppId: 'cli_app1',
    chatId: 'oc_group1',
    actorOpenId: 'ou_alice',
    actorTenant: 'tenant-1',
    resolveRepository: () => repoRow,
    deliverCard: async card => { deliveredCards.push(card); },
    githubUrl: gh.url,
    consoleOrigin: 'https://bot.example',
  }, { repository: repo.full_name, pr_number: 22 });
  assert.equal(noPerm.status, 'permission_required');
  assert.equal(deliveredCards.length, 1);
  assert.match(JSON.stringify(deliveredCards[0]), /\/#\/me\/delegates/);

  // 2. Enable pr.merge (interactive) in personal_github_permissions, but no working-App delegation yet -> guidance card sent!
  await savePersonalGitHubPermissions(h.store, 'p-alice', [
    { account_id: acc.id, repository_id: null, capability: 'pr.merge', grant_mode: 'interactive', constraints: {} },
  ], 'p-alice');
  const noDeleg = await executePreparePersonalPrMerge({
    store: h.store,
    connectorId: 'conn-1',
    connectorAppId: 'cli_app1',
    chatId: 'oc_group1',
    actorOpenId: 'ou_alice',
    actorTenant: 'tenant-1',
    resolveRepository: () => repoRow,
    deliverCard: async card => { deliveredCards.push(card); },
    githubUrl: gh.url,
    consoleOrigin: 'https://bot.example',
  }, { repository: repo.full_name, pr_number: 22 });
  assert.equal(noDeleg.status, 'authorization_required');
  assert.equal(noDeleg.reason, 'missing_personal_delegation');

  // 3. Seed Alice's active personal working-App delegation (`ghu_alice_merge_token`).
  const sealedCred = h.store.secrets.seal(
    { access_token: 'ghu_alice_merge_token', refresh_token: 'ghr_alice' },
    'personal_delegation:pd-merge-1',
  );
  await sql`
    INSERT INTO personal_github_delegations (
      id, principal_id, account_id, auth_kind, github_user_id, github_login, app_id, credentials, status, expires_at
    ) VALUES (
      'pd-merge-1', 'p-alice', ${acc.id}, 'working_app_oauth', '10001', 'alice', '111', ${sealedCred}, 'active', now() + interval '4 hours'
    )
  `;

  // 4. Alice requests confirmation card (locked to Alice + head_sha).
  const prepared = await executePreparePersonalPrMerge({
    store: h.store,
    connectorId: 'conn-1',
    connectorAppId: 'cli_app1',
    chatId: 'oc_group1',
    actorOpenId: 'ou_alice',
    actorTenant: 'tenant-1',
    resolveRepository: () => repoRow,
    deliverCard: async card => { deliveredCards.push(card); },
    githubUrl: gh.url,
    consoleOrigin: 'https://bot.example',
  }, { repository: repo.full_name, pr_number: 22, merge_method: 'rebase' });
  assert.equal(prepared.status, 'confirmation_sent');
  const ticketId = prepared.ticket_id;

  // 4a. Bob tries clicking Alice's confirmation button -> rejected, zero PUT /merge calls!
  const bobClick = await handlePersonalMergeCardCallback(
    h.store,
    connectorRow,
    { event_id: 'ev-bob', chat_id: 'oc_group1', actor_id: 'ou_bob', actor_tenant: 'tenant-1' },
    ticketId,
    { githubUrl: gh.url, consoleOrigin: 'https://bot.example' },
  );
  assert.equal(bobClick.toast.type, 'error');
  assert.match(bobClick.toast.content, /仅限发起合入确认的本人/);
  assert.equal(gh.calls.filter(c => c.method === 'PUT').length, 0);

  // 4b. TOCTOU protection: head_sha moves before Alice clicks -> refused, zero PUT /merge calls!
  gh.state.headSha = 'b'.repeat(40);
  const driftClick = await handlePersonalMergeCardCallback(
    h.store,
    connectorRow,
    { event_id: 'ev-drift', chat_id: 'oc_group1', actor_id: 'ou_alice', actor_tenant: 'tenant-1' },
    ticketId,
    { githubUrl: gh.url, consoleOrigin: 'https://bot.example' },
  );
  assert.equal(driftClick.toast.type, 'warning');
  assert.match(driftClick.toast.content, /已有新提交/);
  assert.equal(gh.calls.filter(c => c.method === 'PUT').length, 0);

  // 4c. Head SHA matches -> Alice clicks Confirm -> merges via Alice's personal token despite Bot ceiling='read'!
  gh.state.headSha = 'a'.repeat(40);
  const okClick = await handlePersonalMergeCardCallback(
    h.store,
    connectorRow,
    { event_id: 'ev-ok', chat_id: 'oc_group1', actor_id: 'ou_alice', actor_tenant: 'tenant-1' },
    ticketId,
    { githubUrl: gh.url, consoleOrigin: 'https://bot.example' },
  );
  assert.equal(okClick.toast.type, 'success');
  assert.ok(okClick.card);
  assert.match(JSON.stringify(okClick.card), /@alice/);
  const putCalls = gh.calls.filter(c => c.method === 'PUT');
  assert.equal(putCalls.length, 1);
  assert.equal(putCalls[0].path, '/repos/fixture/project-102/pulls/22/merge');
  assert.equal(putCalls[0].auth, 'Bearer ghu_alice_merge_token');
  assert.equal(putCalls[0].body.sha, 'a'.repeat(40));
  assert.equal(putCalls[0].body.merge_method, 'rebase');

  // 4d. Duplicate click is idempotent (no second PUT /merge)!
  const dupClick = await handlePersonalMergeCardCallback(
    h.store,
    connectorRow,
    { event_id: 'ev-dup', chat_id: 'oc_group1', actor_id: 'ou_alice', actor_tenant: 'tenant-1' },
    ticketId,
    { githubUrl: gh.url, consoleOrigin: 'https://bot.example' },
  );
  assert.equal(dupClick.toast.type, 'info');
  assert.equal(gh.calls.filter(c => c.method === 'PUT').length, 1);

  // 5. Shared digest card with merge_method='enqueue' -> Alice clicks Confirm -> calls GraphQL enqueuePullRequest with personal token!
  const sharedPrepared = await executePreparePersonalPrMerge({
    store: h.store,
    connectorId: 'conn-1',
    connectorAppId: 'cli_app1',
    chatId: 'oc_group1',
    resolveRepository: () => repoRow,
    deliverCard: async card => { deliveredCards.push(card); },
    githubUrl: gh.url,
    consoleOrigin: 'https://bot.example',
  }, { repository: repo.full_name, pr_number: 22, merge_method: 'enqueue', shared_card: true });
  assert.equal(sharedPrepared.status, 'confirmation_sent');
  assert.equal(sharedPrepared.shared_card, true);

  const enqueueClick = await handlePersonalMergeCardCallback(
    h.store,
    connectorRow,
    { event_id: 'ev-enq', chat_id: 'oc_group1', actor_id: 'ou_alice', actor_tenant: 'tenant-1' },
    sharedPrepared.ticket_id,
    { githubUrl: gh.url, consoleOrigin: 'https://bot.example' },
  );
  assert.equal(enqueueClick.toast.type, 'success');
  const gqlCalls = gh.calls.filter(c => c.method === 'POST' && c.path === '/graphql' && String(c.body?.query || '').includes('enqueuePullRequest'));
  assert.equal(gqlCalls.length, 1);
  assert.equal(gqlCalls[0].auth, 'Bearer ghu_alice_merge_token');
  assert.equal(gqlCalls[0].body.variables.id, 'PR_kwDO_node22');
  assert.equal(gqlCalls[0].body.variables.oid, 'a'.repeat(40));

  // 6. LaunchPad platform merge queue enabled (#609 Step 2): omitted merge_method auto-defaults to 'enqueue',
  // confirmation card surfaces platform queue wording & paused warning, and clicking Confirm enqueues into platform queue!
  await upsertMergeQueueConfig(h.store, {
    repositoryId: repo.id,
    baseBranch: 'main',
    enabled: true,
    validationMode: 'temp_branch',
    mergeMethod: 'squash',
    timeoutMinutes: 60,
    reverifyWorkflow: null,
    reverifyWorkflowInputs: {},
    updatedBy: 'admin',
  });
  await saveRequiredChecks(h.store, repo.id, 'main', [{ check_key: 'check:unit', display_name: 'unit' }], 'admin');
  await pauseMergeQueue(h.store, repo.id, 'main', '发布窗口暂停', 'admin');

  const pausedPrep = await executePreparePersonalPrMerge({
    store: h.store,
    connectorId: 'conn-1',
    connectorAppId: 'cli_app1',
    chatId: 'oc_group1',
    actorOpenId: 'ou_alice',
    actorTenant: 'tenant-1',
    resolveRepository: () => repoRow,
    deliverCard: async card => { deliveredCards.push(card); },
    githubUrl: gh.url,
    consoleOrigin: 'https://bot.example',
  }, { repository: repo.full_name, pr_number: 22 });
  assert.equal(pausedPrep.status, 'confirmation_sent');
  assert.equal(pausedPrep.merge_method, 'enqueue');
  assert.equal(pausedPrep.platform_merge_queue, true);
  assert.match(JSON.stringify(deliveredCards.at(-1)), /LaunchPad 平台合并队列/);
  assert.match(JSON.stringify(deliveredCards.at(-1)), /目前无法入队/);

  await resumeMergeQueue(h.store, repo.id, 'main', 'admin');
  // Platform merge queue runs with the project's installation token, so capability_ceiling='read' must fail closed!
  const ceilingBlocked = await handlePersonalMergeCardCallback(
    h.store,
    connectorRow,
    { event_id: 'ev-plat-ceiling', chat_id: 'oc_group1', actor_id: 'ou_alice', actor_tenant: 'tenant-1' },
    pausedPrep.ticket_id,
    { githubUrl: gh.url, consoleOrigin: 'https://bot.example' },
  );
  assert.equal(ceilingBlocked.toast.type, 'error');
  assert.match(ceilingBlocked.toast.content, /capability_ceiling_insufficient/);

  // Raising project capability_ceiling to 'merge' allows enqueueing into LaunchPad platform merge queue!
  await sql`UPDATE policies SET capability_ceiling = 'merge' WHERE repository_id = ${repo.id}`;
  const platClick = await handlePersonalMergeCardCallback(
    h.store,
    connectorRow,
    { event_id: 'ev-plat-enq', chat_id: 'oc_group1', actor_id: 'ou_alice', actor_tenant: 'tenant-1' },
    pausedPrep.ticket_id,
    { githubUrl: gh.url, consoleOrigin: 'https://bot.example' },
  );
  assert.equal(platClick.toast.type, 'success');
  assert.match(platClick.toast.content, /加入合并队列/);
  assert.match(JSON.stringify(platClick.card), /平台将按序自动运行门禁/);
  const activeEntries = (await listQueueEntries(h.store, repo.id, 'main')).active;
  assert.equal(activeEntries.length, 1);
  assert.equal(activeEntries[0].pr_number, 22);
  assert.equal(activeEntries[0].enqueued_source, 'personal_delegate');

  // 7. When GitHub native Merge Queue IS enabled alongside a paused platform queue config in DB,
  // Feishu confirmation card must reflect native Merge Queue (no platform queue wording or paused warning)!
  await pauseMergeQueue(h.store, repo.id, 'main', '平台队列暂停不应误导原生队列', 'admin');
  gh.state.nativeQueueEnabled = true;
  const nativePrep = await executePreparePersonalPrMerge({
    store: h.store,
    connectorId: 'conn-1',
    connectorAppId: 'cli_app1',
    chatId: 'oc_group1',
    actorOpenId: 'ou_alice',
    actorTenant: 'tenant-1',
    resolveRepository: () => repoRow,
    deliverCard: async card => { deliveredCards.push(card); },
    githubUrl: gh.url,
    consoleOrigin: 'https://bot.example',
  }, { repository: repo.full_name, pr_number: 22 });
  assert.equal(nativePrep.status, 'confirmation_sent');
  assert.equal(nativePrep.merge_method, 'enqueue');
  assert.equal(nativePrep.platform_merge_queue, false);
  assert.doesNotMatch(JSON.stringify(deliveredCards.at(-1)), /LaunchPad 平台合并队列/);
  assert.doesNotMatch(JSON.stringify(deliveredCards.at(-1)), /目前无法入队/);

  // 8. When queue route cannot be read during card preparation, card clearly notes that confirmation will re-check live routing.
  gh.state.routeProbeForbidden = true;
  const unkPrep = await executePreparePersonalPrMerge({
    store: h.store,
    connectorId: 'conn-1',
    connectorAppId: 'cli_app1',
    chatId: 'oc_group1',
    actorOpenId: 'ou_alice',
    actorTenant: 'tenant-1',
    resolveRepository: () => repoRow,
    deliverCard: async card => { deliveredCards.push(card); },
    githubUrl: gh.url,
    consoleOrigin: 'https://bot.example',
  }, { repository: repo.full_name, pr_number: 22 });
  assert.equal(unkPrep.status, 'confirmation_sent');
  assert.match(JSON.stringify(deliveredCards.at(-1)), /暂未能读取目标分支的合并队列配置/);
});
