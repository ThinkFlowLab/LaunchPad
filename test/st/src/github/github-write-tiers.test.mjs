import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { blobSha, Redactor, sha } from '../../../../dist/agent/common.js';
import { githubWrite, writeRoute, routeTier, projectOnlyRoute } from '../../../../dist/github/write.js';
import { ceilingLevels } from '../../../../dist/projects/ceiling.js';
import { sourceRefusal } from '../../../../dist/tasks/grants.js';
import { defaultPermissions, fullPermissions, githubWriteTier, normalizePermissions, updatePermissions } from '../../../../dist/roles/permissions.js';
import { levelPermissions } from '../../../../dist/channels/service-bindings.js';
import { auditGet, copyGet } from '../../../fixtures/identity-copies.mjs';

// #1540: one ladder (read < comment < issue < develop < merge) for every GitHub write. Each github_write route has a tier;
// the project's ceiling and the caller's tier must both reach it. Assistants and groups never get the project-only routes,
// and direct branch writes also need the project's "allow direct branch writes".

// Every route: method, path, body, the tier it needs, project-only (never offered to assistants and groups), direct write.
const routes = [
  ['POST', '/issues/5/comments', { body: 'hi' }, 'comment', false, false],
  ['PATCH', '/issues/comments/11', { body: 'edited' }, 'comment', false, false],
  ['DELETE', '/issues/comments/11', undefined, 'comment', false, false],
  ['POST', '/pulls/7/reviews', { event: 'COMMENT', body: 'review' }, 'comment', false, false],
  ['PUT', '/pulls/7/reviews/21', { body: 'edited' }, 'comment', false, false],
  ['POST', '/pulls/7/reviews/21/events', { event: 'COMMENT' }, 'comment', false, false],
  ['POST', '/pulls/7/comments', { body: 'inline', commit_id: 'a'.repeat(40), path: 'a.ts', line: 1 }, 'comment', false, false],
  ['POST', '/pulls/7/comments/31/replies', { body: 'reply' }, 'comment', false, false],
  ['PATCH', '/pulls/comments/31', { body: 'edited' }, 'comment', false, false],
  ['DELETE', '/pulls/comments/31', undefined, 'comment', false, false],
  ['POST', '/issues', { title: 'New', body: 'b' }, 'issue', false, false],
  ['PATCH', '/issues/5', { state: 'closed' }, 'issue', false, false],
  ['PATCH', '/pulls/7', { title: 'Retitled', body: 'b' }, 'issue', false, false],
  ['POST', '/issues/5/labels', { labels: ['bug'] }, 'issue', false, false],
  ['DELETE', '/issues/7/labels/bug', undefined, 'issue', false, false],
  ['POST', '/issues/5/assignees', { assignees: ['someone'] }, 'issue', false, false],
  ['PUT', '/issues/5/lock', {}, 'issue', false, false],
  ['POST', '/labels', { name: 'triage' }, 'issue', false, false],
  ['POST', '/milestones', { title: 'v1' }, 'issue', false, false],
  ['POST', '/pulls/7/requested_reviewers', { reviewers: ['someone'] }, 'issue', false, false],
  ['POST', '/actions/runs/99/rerun', undefined, 'issue', false, false],
  ['POST', '/actions/runs/99/rerun-failed-jobs', undefined, 'issue', false, false],
  ['POST', '/actions/runs/99/rerun-pending-jobs', undefined, 'issue', false, false],
  ['POST', '/actions/jobs/88/rerun', undefined, 'issue', false, false],
  ['POST', '/actions/workflows/nightly.yml/dispatches', { ref: 'main' }, 'develop', false, false],
  ['POST', '/actions/runs/99/cancel', undefined, 'develop', false, false],
  ['POST', '/actions/runs/99/force-cancel', undefined, 'develop', false, false],
  ['POST', '/pulls', { title: 'Change', head: 'bot/x', base: 'main', body: 'b' }, 'develop', true, false],
  ['PATCH', '/pulls/7', { base: 'release' }, 'develop', true, false],
  ['PUT', '/pulls/7/update-branch', {}, 'develop', true, false],
  ['PUT', '/pulls/7/reviews/21/dismissals', { message: 'stale' }, 'develop', true, false],
  ['PUT', '/pulls/7/merge', { merge_method: 'rebase' }, 'merge', false, false],
  ['PUT', '/contents/docs/a.md', { message: 'm', content: 'YQ==', branch: 'feature' }, 'merge', true, true],
  ['DELETE', '/contents/docs/a.md', { message: 'm', sha: 'f'.repeat(40), branch: 'feature' }, 'merge', true, true],
  ['POST', '/git/blobs', { content: 'a' }, 'merge', true, true],
  ['POST', '/git/refs', { ref: 'refs/heads/feature', sha: 'a'.repeat(40) }, 'merge', true, true],
  ['PATCH', '/git/refs/heads/feature', { sha: 'a'.repeat(40) }, 'merge', true, true],
  ['POST', '/merges', { base: 'feature', head: 'a'.repeat(40) }, 'merge', true, true],
];
const below = tier => ceilingLevels[ceilingLevels.indexOf(tier) - 1];

async function fixture(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 9)); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,?,'now')", store.secrets.seal({ token: 'fixture-bot-token' }, 'account:a'));
  await seed(store, "INSERT INTO repositories VALUES('r','fixture/r','10','a')");
  await seed(store, "INSERT INTO policies(repository_id,enabled,capability_ceiling,auto_merge_policy,direct_branch_writes) VALUES('r',1,'merge','allow_all',1)");
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const path = new URL(req.url, 'http://fixture').pathname;
    requests.push({ method: req.method, path });
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (path === '/repositories/r') return send({ id: 'r', owner: { id: '10' }, full_name: 'fixture/r', default_branch: 'main' });
    if (path === '/user') return send({ id: 900, login: 'fixture-bot' });
    let match;
    // #7 is a pull request (someone else's), #5 an Issue; comment 11 is on #5.
    if (req.method === 'GET' && (match = /^\/repos\/fixture\/r\/issues\/(\d+)$/.exec(path))) return send({ number: Number(match[1]), ...(match[1] === '7' ? { pull_request: {} } : {}) });
    if (req.method === 'GET' && /^\/repos\/fixture\/r\/issues\/comments\/\d+$/.test(path)) return send({ id: 11, issue_url: 'https://api.github.com/repos/fixture/r/issues/5' });
    if (req.method === 'GET' && path === '/repos/fixture/r/pulls/7') return send({ number: 7, node_id: 'PR_7', html_url: 'https://github.com/fixture/r/pull/7', state: 'open', user: { id: 501, login: 'maintainer', type: 'User' }, head: { sha: 'a'.repeat(40) }, base: { ref: 'main' } });
    if (req.method === 'GET' && path === '/repos/fixture/r/pulls/7/files') return send([{ filename: 'src/a.ts', status: 'modified' }]);
    if (path === '/repos/fixture/r/rules/branches/main') return send([]);
    if (path === '/repos/fixture/r/branches/main') return send({ name: 'main', protected: false });
    if (req.method === 'GET') return send({ message: 'Not Found' }, 404);
    send({ id: 1, number: 1, html_url: 'https://github.com/fixture/r/issues/1' }, 201);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const repository = copyGet(store, "SELECT * FROM repositories WHERE id='r'");
  let calls = 0;
  const write = (actor, tier, [method, path, body], extra = {}) => githubWrite({ store, repository, redactor: new Redactor(), guard: async () => {}, apiUrl: 'http://127.0.0.1:' + server.address().port,
    scope: 'test:' + (++calls), actor, tier: typeof tier === 'function' ? tier : () => tier, ...extra }, { method, path, key: 'k', ...(body === undefined ? {} : { body }) });
  const sent = () => requests.filter(r => r.method !== 'GET' && r.path.startsWith('/repos/')).length;
  return { store, write, sent, requests };
}
const manager = { kind: 'task', role: 'manager', task_id: 't' }, group = { kind: 'service', service_role_id: 'group-assistant' }, management = { kind: 'management', principal_id: 'p' };

test('each github_write route names its tier, whether only project roles get it, and whether it is a direct branch write (#1540)', () => {
  for (const [method, path, body, tier, projectOnly, direct] of routes) {
    const entry = writeRoute(method, path);
    assert.ok(entry, `${method} ${path}`);
    assert.deepEqual([routeTier(entry, body), projectOnlyRoute(entry, body), !!entry.direct], [tier, projectOnly, direct], `${method} ${path}`);
  }
});

test('a project role writes a route at its tier, not one below it, and the project ceiling caps it the same way (#1540)', async t => {
  const f = await fixture(t);
  for (const route of routes) {
    const [method, path, , needed] = route, label = `${method} ${path}`;
    const before = f.sent();
    const lower = await f.write(manager, below(needed), route);
    assert.deepEqual([lower.error, lower.needed, lower.tier], ['github_write_tier_insufficient', needed, below(needed)], label);
    await seed(f.store, "UPDATE policies SET capability_ceiling=?", below(needed));
    const capped = await f.write(manager, 'merge', route);
    assert.deepEqual([capped.error, capped.needed, capped.ceiling], ['capability_ceiling', needed, below(needed)], label);
    assert.equal(f.sent(), before, `${label}: nothing reached GitHub`);
    await seed(f.store, "UPDATE policies SET capability_ceiling='merge'");
    const done = await f.write(manager, needed, route);
    assert.equal(done.error, undefined, `${label}: ${JSON.stringify(done)}`);
    assert.equal(f.sent(), before + 1, label);
  }
});

test('assistants and groups never get pull request opening, retargeting, branch updates, dismissals or direct branch writes, whatever their tier (#1540)', async t => {
  const f = await fixture(t);
  for (const actor of [group, management]) for (const route of routes) {
    const [method, path, , needed, projectOnly] = route, label = `${actor.kind} ${method} ${path}`;
    const before = f.sent(), result = await f.write(actor, 'merge', route);
    if (projectOnly) {
      assert.equal(result.error, 'github_write_route_unavailable', label);
      assert.match(result.detail, /project team/, label);
      assert.equal(f.sent(), before, label);
    } else {
      assert.equal(result.error, undefined, `${label}: ${JSON.stringify(result)}`);
      const lower = await f.write(actor, below(needed), route);
      assert.equal(lower.error, 'github_write_tier_insufficient', label);
    }
  }
});

test('direct branch writes need the project to allow them; bot pull requests and merges do not (#1540)', async t => {
  const f = await fixture(t);
  await seed(f.store, 'UPDATE policies SET direct_branch_writes=0');
  for (const route of routes) {
    const [method, path, , , , direct] = route, label = `${method} ${path}`;
    const before = f.sent(), result = await f.write(manager, 'merge', route);
    if (direct) {
      assert.equal(result.error, 'direct_branch_writes_disabled', label);
      assert.match(result.detail, /push_bot_branch/, label);
      assert.equal(f.sent(), before, label);
    } else assert.equal(result.error, undefined, `${label}: ${JSON.stringify(result)}`);
  }
  assert.ok((await auditGet(f.store, "SELECT 1 FROM audit WHERE action='github.write.refused'")));
});

test('the tier, the ceiling and the direct-write setting are read again right before sending (#1540)', async t => {
  const f = await fixture(t);
  const file = routes.find(([method, path]) => method === 'PUT' && path.startsWith('/contents/'));
  // The tier drops while the token is issued: the first read allows, the one before sending refuses.
  let reads = 0;
  const dropped = await f.write(manager, () => ++reads > 1 ? 'develop' : 'merge', file);
  assert.equal(dropped.error, 'github_write_tier_insufficient');
  // The setting is turned off while the write is prepared (after the move check read the default branch).
  const guard = async () => { await seed(f.store, 'UPDATE policies SET direct_branch_writes=0'); };
  const closed = await f.write(manager, 'merge', file, { guard });
  assert.equal(closed.error, 'direct_branch_writes_disabled');
  assert.equal(f.requests.filter(r => r.method === 'PUT' && r.path.includes('/contents/')).length, 0);
});

test('saved per-resource permissions read as the lowest tier that loses nothing they could write (#1540)', () => {
  // Built-in project roles: the Manager wrote everything (merge), the others read.
  assert.equal(githubWriteTier(defaultPermissions('manager', 'controller')), 'merge');
  for (const role of ['dev', 'test', 'reviewer', 'ux']) assert.equal(githubWriteTier(defaultPermissions(role, 'writer')), 'read', role);
  // Project roles: Pull requests write (or the legacy create/publish subsets) opened pull requests.
  const read = defaultPermissions('dev', 'writer');
  assert.equal(githubWriteTier(updatePermissions(read, { github_pull_requests: 'write' })), 'develop');
  assert.equal(githubWriteTier(updatePermissions(read, { github_issues: 'write' })), 'issue');
  assert.equal(githubWriteTier(updatePermissions(read, { github_actions: 'write' })), 'issue');
  assert.equal(githubWriteTier(updatePermissions(read, { github_contents: 'write' })), 'merge');
  // The legacy reply subset alone is comment; the old submission switch also carried labels, so it is issue.
  assert.equal(githubWriteTier({ ...read, github_issues: 'custom', legacy_issues_read: 'allow', legacy_issues_reply: 'allow' }), 'comment');
  assert.equal(githubWriteTier(normalizePermissions({ github: 'read', submission: 'allow' })), 'issue');
  assert.equal(githubWriteTier(normalizePermissions({ github: 'read', issues: 'allow' })), 'issue');
  assert.equal(githubWriteTier(normalizePermissions({ github: 'read', pull_request: 'allow' })), 'develop');
  // Groups and assistants never open pull requests themselves: creating tasks is at least develop, a pull request write is issue.
  assert.deepEqual(['read', 'comment', 'dispatch'].map(level => githubWriteTier(levelPermissions(level), 'assistant')), ['read', 'issue', 'develop']);
  const issuesOnly = updatePermissions(levelPermissions('read'), { github_issues: 'write' }, true);
  assert.equal(githubWriteTier(issuesOnly, 'assistant'), 'issue');
  assert.equal(githubWriteTier(updatePermissions(issuesOnly, { project_tasks: 'create', delegation: 'allow' }, true), 'assistant'), 'develop');
  assert.equal(githubWriteTier(updatePermissions(levelPermissions('read'), { github_pull_requests: 'write' }, true), 'assistant'), 'issue');
  assert.equal(githubWriteTier(updatePermissions(levelPermissions('read'), { github_contents: 'write' }, true), 'assistant'), 'merge');
  // Contents write wins over task creation: such a group is merge, and so is the cap on the tasks it dispatches.
  assert.equal(githubWriteTier(updatePermissions(levelPermissions('read'), { github_contents: 'write', project_tasks: 'create', delegation: 'allow' }, true), 'assistant'), 'merge');
  // The management assistant holds every permission: merge (still never the project-only routes).
  assert.equal(githubWriteTier(fullPermissions(), 'assistant'), 'merge');
});

test('a source must reach each task write\'s tier, pull requests included (replacing #381) (#1540)', () => {
  const needs = { review: 'comment', github: 'comment', actions_rerun: 'issue', pull_request: 'develop' };
  for (const [write, needed] of Object.entries(needs)) {
    assert.equal(sourceRefusal([needed], write), null, write);
    assert.equal(sourceRefusal([], write), null, `${write}: no source, nothing narrows`);
    const refused = sourceRefusal(['merge', below(needed)], write);
    assert.deepEqual([refused.code, refused.needed, refused.tier], ['task_external_write_forbidden', needed, below(needed)], write);
    assert.match(refused.message, new RegExp(`需要「`), write);
  }
});

async function appTokenFixture(t, options = {}) {
  const store = await openStore(':memory:', Buffer.alloc(32, 11)); t.after(() => store.close());
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','github_app','123',?,'now')", store.secrets.seal({ private_key: privateKey }, 'account:a'));
  await seed(store, "INSERT INTO repositories VALUES('r','fixture/r','10','a')");
  await seed(store, "INSERT INTO policies(repository_id,enabled,capability_ceiling,auto_merge_policy,direct_branch_writes) VALUES('r',1,'merge','allow_all',1)");
  const installationPermissions = options.installationPermissions ?? { contents: 'write', pull_requests: 'write', issues: 'write', actions: 'write', workflows: 'write', metadata: 'read' };
  let tokenOverride = options.tokenOverride ?? null;
  let postPullsHandler = options.postPullsHandler ?? null;
  const minted = [], revoked = [], writes = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const path = new URL(req.url, 'http://fixture').pathname;
    const body = raw ? JSON.parse(raw) : null;
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (path === '/repos/fixture/r/installation') return send({ id: 55, account: { id: 10 }, permissions: installationPermissions });
    if (path === '/app/installations/55/access_tokens' && req.method === 'POST') {
      const requested = body?.permissions ?? {};
      const granted = tokenOverride ? tokenOverride(requested) : { ...requested };
      const token = 'ghs_' + randomBytes(12).toString('hex');
      minted.push({ requested, granted, token });
      return send({ token, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: granted }, 201);
    }
    if (path === '/installation/token' && req.method === 'DELETE') {
      revoked.push(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
      res.writeHead(204); return res.end();
    }
    if (path === '/app') return send({ slug: 'fixture-bot' });
    if (path === '/users/fixture-bot%5Bbot%5D') return send({ id: 901, login: 'fixture-bot[bot]' });
    if (path === '/repositories/r') return send({ id: 'r', owner: { id: '10' }, full_name: 'fixture/r', default_branch: 'main' });
    if (req.method === 'GET' && path === '/repos/fixture/r/pulls/7') return send({ number: 7, node_id: 'PR_7', html_url: 'https://github.com/fixture/r/pull/7', state: 'open', user: { id: 501, login: 'maintainer', type: 'User' }, head: { sha: 'a'.repeat(40) }, base: { ref: 'main' } });
    if (req.method === 'GET' && path === '/repos/fixture/r/pulls/7/files') return send([{ filename: 'src/a.ts', status: 'modified' }]);
    if (req.method === 'GET' && path === '/repos/fixture/r/rules/branches/main') return send([]);
    if (req.method === 'GET' && path === '/repos/fixture/r/branches/main') return send({ name: 'main', protected: false });
    if (req.method !== 'GET' && path.startsWith('/repos/fixture/r/')) {
      writes.push({ method: req.method, path, body });
      if (req.method === 'POST' && path === '/repos/fixture/r/pulls' && postPullsHandler) {
        return postPullsHandler(body, send);
      }
      if (req.method === 'PUT' && path === '/repos/fixture/r/pulls/7/update-branch') return send({ message: 'Updating pull request branch.' }, 202);
      if (req.method === 'PUT' && path === '/repos/fixture/r/pulls/7/merge') return send({ sha: 'b'.repeat(40), merged: true, message: 'Merged' }, 200);
      return send({ id: 1, number: 7, html_url: 'https://github.com/fixture/r/pull/7', body: body?.body }, req.method === 'POST' ? 201 : 200);
    }
    return send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const repository = copyGet(store, "SELECT * FROM repositories WHERE id='r'");
  let calls = 0;
  const write = (args, extra = {}) => githubWrite({
    store,
    repository,
    redactor: new Redactor(),
    guard: async () => {},
    apiUrl: 'http://127.0.0.1:' + server.address().port,
    scope: 'app-token:' + (++calls),
    actor: manager,
    tier: () => 'merge',
    ...extra,
  }, { key: 'k', ...args });
  return {
    store,
    write,
    minted,
    revoked,
    writes,
    setTokenOverride: fn => { tokenOverride = fn; },
    setPostPullsHandler: fn => { postPullsHandler = fn; },
  };
}

test('github_write mints minimal per-route read/write GitHub App tokens across PR routes and works with hosted media', async t => {
  const f = await appTokenFixture(t);
  await f.store.settings.set('onboarding.public', { origin: 'https://files.example.test' });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAZkAAAAASUVORK5CYII=', 'base64');

  const matrix = [
    ['POST', '/pulls', { title: 'Private PR', head: 'bot/issue-330', base: 'main', body: 'Fixes #330' }, { pull_requests: 'write', contents: 'read', metadata: 'read' }],
    ['PATCH', '/pulls/7', { title: 'Retitled', body: 'Updated body' }, { pull_requests: 'write', metadata: 'read' }],
    ['PATCH', '/pulls/7', { base: 'release' }, { pull_requests: 'write', contents: 'read', metadata: 'read' }],
    ['PUT', '/pulls/7/update-branch', {}, { pull_requests: 'write', contents: 'write', metadata: 'read' }],
    ['PUT', '/pulls/7/merge', { merge_method: 'rebase' }, { contents: 'write', pull_requests: 'write', metadata: 'read' }],
    ['POST', '/issues', { title: 'New issue', body: 'desc' }, { issues: 'write', metadata: 'read' }],
    ['POST', '/pulls/7/reviews', { event: 'COMMENT', body: 'looks good' }, { pull_requests: 'write', metadata: 'read' }],
    ['POST', '/git/refs', { ref: 'refs/heads/feature', sha: 'a'.repeat(40) }, { contents: 'write', metadata: 'read' }],
    ['POST', '/actions/runs/99/rerun', undefined, { actions: 'write', metadata: 'read' }],
  ];

  for (const [method, path, body, expectedPermissions] of matrix) {
    const before = f.minted.length;
    const result = await f.write({ method, path, ...(body === undefined ? {} : { body }) });
    assert.equal(result.error, undefined, `${method} ${path}: ${JSON.stringify(result)}`);
    const writeMint = f.minted.slice(before).at(-1);
    assert.deepEqual(writeMint.requested, expectedPermissions, `${method} ${path}`);
    assert.equal(Object.hasOwn(writeMint.requested, 'workflows'), false, `${method} ${path} must never ask for workflows`);
  }

  // POST /pulls with hosted media succeeds using the narrow { pull_requests: 'write', contents: 'read' } token.
  const mediaBefore = f.minted.length;
  const mediaPr = await f.write(
    { method: 'POST', path: '/pulls', body: { title: 'PR with shot', head: 'bot/shot', base: 'main', body: '![Shot](workspace:.tmp/shot.png)' }, media: ['.tmp/shot.png'] },
    {
      collectMedia: async paths => {
        assert.deepEqual(paths, ['.tmp/shot.png']);
        return [{ source: '.tmp/shot.png', path: `${sha(png)}.png`, blob: blobSha(png), content: await f.store.trajectories.putBlob(png.toString('base64'), 'r') }];
      },
    },
  );
  assert.equal(mediaPr.error, undefined, JSON.stringify(mediaPr));
  assert.deepEqual(f.minted.slice(mediaBefore).at(-1).requested, { pull_requests: 'write', contents: 'read', metadata: 'read' });
  assert.match(f.writes.at(-1).body.body, /https:\/\/files\.example\.test\/pr-media\/[a-f0-9]{64}/);
  assert.equal(f.revoked.length, f.minted.length, 'every minted installation token must be revoked');
});

test('github_write rejects mismatched, escalated, downgraded, missing or extra minted token scopes before sending', async t => {
  const f = await appTokenFixture(t);
  const badCases = [
    ['escalated contents:write on POST /pulls', { method: 'POST', path: '/pulls', body: { title: 'PR', head: 'bot/x', base: 'main' } }, () => ({ pull_requests: 'write', contents: 'write', metadata: 'read' })],
    ['downgraded pull_requests:read on POST /pulls', { method: 'POST', path: '/pulls', body: { title: 'PR', head: 'bot/x', base: 'main' } }, () => ({ pull_requests: 'read', contents: 'read', metadata: 'read' })],
    ['missing contents on POST /pulls', { method: 'POST', path: '/pulls', body: { title: 'PR', head: 'bot/x', base: 'main' } }, () => ({ pull_requests: 'write', metadata: 'read' })],
    ['downgraded contents:read on update-branch', { method: 'PUT', path: '/pulls/7/update-branch', body: {} }, () => ({ pull_requests: 'write', contents: 'read', metadata: 'read' })],
    ['extra contents:read on title-only PATCH /pulls/7', { method: 'PATCH', path: '/pulls/7', body: { title: 'Only title' } }, () => ({ pull_requests: 'write', contents: 'read', metadata: 'read' })],
    ['extra workflows:write on POST /pulls', { method: 'POST', path: '/pulls', body: { title: 'PR', head: 'bot/x', base: 'main' } }, () => ({ pull_requests: 'write', contents: 'read', workflows: 'write', metadata: 'read' })],
    ['escalated metadata:write on POST /pulls', { method: 'POST', path: '/pulls', body: { title: 'PR', head: 'bot/x', base: 'main' } }, () => ({ pull_requests: 'write', contents: 'read', metadata: 'write' })],
  ];

  for (const [label, args, override] of badCases) {
    f.setTokenOverride(override);
    const writesBefore = f.writes.length;
    const result = await f.write(args);
    assert.equal(result.error, 'github_write_token_scope_invalid', label);
    assert.equal(f.writes.length, writesBefore, `${label}: nothing may be sent with an invalid token`);
  }
  assert.equal(f.revoked.length, f.minted.length, 'rejected tokens must still be revoked');
});

test('github_write surfaces GitHub 422 errors[] details to the caller', async t => {
  const f = await appTokenFixture(t);
  f.setPostPullsHandler((_body, send) => send({
    message: 'Validation Failed',
    errors: [{ resource: 'PullRequest', code: 'custom', message: 'not all refs are readable' }],
  }, 422));
  const result = await f.write({ method: 'POST', path: '/pulls', body: { title: 'PR', head: 'bot/x', base: 'main' } });
  assert.equal(result.error, 'github_http_422');
  assert.match(result.detail, /Validation Failed \(PullRequest: not all refs are readable\)/);
});

test('github_write preserves exact 19-digit comment_id and supports 64-bit review and PR comment IDs end-to-end', async t => {
  const f = await fixture(t);
  const commentId19 = '9223372036854775807';
  const reviewId12 = '123456789012';
  const prCommentId19 = '9223372036854775806';

  const patched = await f.write(manager, 'comment', ['PATCH', `/issues/comments/${commentId19}`, { body: 'edited' }]);
  assert.equal(patched.error, undefined, JSON.stringify(patched));
  const deleted = await f.write(manager, 'comment', ['DELETE', `/issues/comments/${commentId19}`, undefined]);
  assert.equal(deleted.error, undefined, JSON.stringify(deleted));
  const reviewUpdated = await f.write(manager, 'comment', ['PUT', `/pulls/7/reviews/${reviewId12}`, { body: 'updated' }]);
  assert.equal(reviewUpdated.error, undefined, JSON.stringify(reviewUpdated));
  const reviewDismissed = await f.write(manager, 'develop', ['PUT', `/pulls/7/reviews/${commentId19}/dismissals`, { message: 'stale' }]);
  assert.equal(reviewDismissed.error, undefined, JSON.stringify(reviewDismissed));
  const replied = await f.write(manager, 'comment', ['POST', `/pulls/7/comments/${prCommentId19}/replies`, { body: 'reply' }]);
  assert.equal(replied.error, undefined, JSON.stringify(replied));
  const prCommentPatched = await f.write(manager, 'comment', ['PATCH', `/pulls/comments/${prCommentId19}`, { body: 'edited' }]);
  assert.equal(prCommentPatched.error, undefined, JSON.stringify(prCommentPatched));

  // Verify both the parent lookup GET and the mutating PATCH/DELETE used the exact uncorrupted 19-digit string.
  assert.ok(f.requests.some(r => r.method === 'GET' && r.path === `/repos/fixture/r/issues/comments/${commentId19}`), 'GET comment lookup must keep exact 19-digit ID');
  assert.ok(f.requests.some(r => r.method === 'PATCH' && r.path === `/repos/fixture/r/issues/comments/${commentId19}`), 'PATCH comment must keep exact 19-digit ID');
  assert.ok(f.requests.some(r => r.method === 'DELETE' && r.path === `/repos/fixture/r/issues/comments/${commentId19}`), 'DELETE comment must keep exact 19-digit ID');
  assert.ok(f.requests.some(r => r.method === 'PUT' && r.path === `/repos/fixture/r/pulls/7/reviews/${reviewId12}`));
  assert.ok(f.requests.some(r => r.method === 'PUT' && r.path === `/repos/fixture/r/pulls/7/reviews/${commentId19}/dismissals`));
  assert.ok(f.requests.some(r => r.method === 'POST' && r.path === `/repos/fixture/r/pulls/7/comments/${prCommentId19}/replies`));
  assert.ok(f.requests.some(r => r.method === 'PATCH' && r.path === `/repos/fixture/r/pulls/comments/${prCommentId19}`));
});
