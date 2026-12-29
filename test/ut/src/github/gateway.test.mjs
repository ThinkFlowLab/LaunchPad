import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { openStore } from '../../../fixtures/store.mjs';
import {
  GithubGatewayNetworkError,
  githubProxyAccess,
  openGithubApiProxy,
  storeGithubGateway,
  validateProxyTarget,
  validateScopedSearchQuery,
} from '../../../../dist/github/gateway.js';
import {
  GithubPacerBlockedError,
  inspectGraphqlDocument,
  storeGithubPacer,
} from '../../../../dist/github/pacer.js';
import {
  backgroundQuotaBlockedUntil,
  blockedUntil,
  installationBucket,
  oauthBucket,
  anonymousBucket,
  bucketName,
  record,
} from '../../../../dist/github/rate-limits.js';
import { createModelGatewayHub } from '../../../../dist/harness/model-gateway.js';
import {
  explorationInstructions,
  repositoryTools,
  unifiedGithubAccessGuidance,
} from '../../../../dist/agent/exploration.js';
import { workspaceProfile } from '../../../../dist/agent/profiles.js';
import { tools as agentTools } from '../../../../dist/agent/model.js';

function startMockGithub(t, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    await handler(req, res, body);
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  return once(server, 'listening').then(() => ({
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
  }));
}

test('storeGithubGateway enforces unified quota pool, background low-quota reserve, and rate-limit observation', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 9));
  t.after(() => store.close());

  const resetSec = Math.floor((Date.now() + 1800_000) / 1000);
  const mock = await startMockGithub(t, (req, res) => {
    if (req.url === '/repos/octo/hello') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-ratelimit-limit': '5000',
        'x-ratelimit-remaining': '150',
        'x-ratelimit-used': '4850',
        'x-ratelimit-reset': String(resetSec),
        'x-ratelimit-resource': 'core',
      });
      res.end(JSON.stringify({ full_name: 'octo/hello' }));
      return;
    }
    if (req.url === '/repos/octo/hello/rate-hit') {
      res.writeHead(403, {
        'content-type': 'application/json',
        'retry-after': '45',
        'x-ratelimit-resource': 'core',
      });
      res.end(JSON.stringify({ message: 'You have exceeded a secondary rate limit' }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  const gateway = storeGithubGateway(store);
  const bucket = installationBucket('acc-1', '55', 'octo');

  // Interactive request succeeds and records remaining = 150 / 5000 into shared github_rate_limits.
  const first = await gateway.request({
    apiUrl: mock.url,
    method: 'GET',
    path: '/repos/octo/hello',
    token: 'ghs_secret_real',
    bucket,
    priority: 'interactive',
  });
  assert.equal(first.response.status, 200);
  assert.equal(first.rateLimited, null);
  assert.equal(mock.requests[0].headers.authorization, 'Bearer ghs_secret_real');

  // Remaining 150 <= 200 (5% reserve of 5000) -> background request is blocked while interactive still proceeds!
  assert.equal(await blockedUntil(store, bucket), null);
  assert.equal(await backgroundQuotaBlockedUntil(store, bucket), resetSec * 1000);
  await assert.rejects(
    gateway.request({
      apiUrl: mock.url,
      method: 'GET',
      path: '/repos/octo/hello',
      token: 'ghs_secret_real',
      bucket,
      priority: 'background',
    }),
    err => err instanceof GithubPacerBlockedError && err.until === resetSec * 1000,
  );
  assert.equal(mock.requests.length, 1, 'blocked background request must not hit upstream');

  // Interactive request still succeeds under reserve.
  const second = await gateway.request({
    apiUrl: mock.url,
    method: 'GET',
    path: '/repos/octo/hello',
    token: 'ghs_secret_real',
    bucket,
    priority: 'interactive',
  });
  assert.equal(second.response.status, 200);
  assert.equal(mock.requests.length, 2);

  // Secondary 403 refusal is detected & recorded by the unified gateway, blocking subsequent calls.
  const refusedRes = await gateway.request({
    apiUrl: mock.url,
    method: 'GET',
    path: '/repos/octo/hello/rate-hit',
    token: 'ghs_secret_real',
    bucket,
    priority: 'interactive',
  });
  assert.equal(refusedRes.response.status, 403);
  assert.ok(refusedRes.rateLimited && refusedRes.rateLimited.reported === true);
  assert.ok((await blockedUntil(store, bucket) ?? 0) > Date.now() + 30_000);

  // Pacer snapshot reflects all reads and blocked calls in the unified pool.
  const snap = storeGithubPacer(store).snapshot(bucket.key);
  assert.equal(snap.reads_last_minute, 3);
  assert.ok(snap.blocked_last_hour >= 1);

  // OAuth & anonymous bucket naming helpers work cleanly.
  assert.match(bucketName(oauthBucket('cli-1')), /OAuth/);
  assert.match(bucketName(anonymousBucket()), /匿名/);
});

test('openGithubApiProxy enforces token isolation, read-only & repo scope, Link rewriting, 302 artifact redirect, and quota pool blocking', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 11));
  t.after(() => store.close());

  const resetSec = Math.floor((Date.now() + 1200_000) / 1000);
  const mock = await startMockGithub(t, (req, res, body) => {
    if (req.url === '/repos/octo/hello/issues?page=1') {
      res.writeHead(200, {
        'content-type': 'application/json',
        link: `<${mock.url}/repos/octo/hello/issues?page=2>; rel="next", <${mock.url}/repos/octo/hello/issues?page=5>; rel="last"`,
        'x-ratelimit-limit': '5000',
        'x-ratelimit-remaining': '4800',
        'x-ratelimit-reset': String(resetSec),
        'x-ratelimit-resource': 'core',
      });
      res.end(JSON.stringify([{ number: 1 }]));
      return;
    }
    if (req.url === '/repos/octo/hello/actions/artifacts/99/zip') {
      res.writeHead(302, {
        location: 'https://pipelines.actions.githubusercontent.com/signed-artifact?sig=abc',
        'x-ratelimit-limit': '5000',
        'x-ratelimit-remaining': '4799',
        'x-ratelimit-reset': String(resetSec),
      });
      res.end();
      return;
    }
    if (req.url === '/graphql') {
      const parsed = JSON.parse(body || '{}');
      if (parsed.query?.includes('triggerLimit')) {
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-ratelimit-limit': '5000',
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(resetSec),
          'x-ratelimit-resource': 'graphql',
        });
        res.end(JSON.stringify({ errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] }));
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-ratelimit-limit': '5000',
        'x-ratelimit-remaining': '4990',
        'x-ratelimit-reset': String(resetSec),
        'x-ratelimit-resource': 'graphql',
      });
      res.end(JSON.stringify({ data: { repository: { name: 'hello' } } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  const bucket = installationBucket('acc-2', '77', 'octo');
  const proxy = await openGithubApiProxy({
    store,
    apiUrl: mock.url,
    token: 'ghs_real_control_plane_only',
    bucket,
    readOnly: true,
    priority: 'background',
    allowedRepoFullName: 'octo/hello',
    allowedRepoId: '101',
  });
  t.after(() => proxy.close());

  assert.notEqual(proxy.token, 'ghs_real_control_plane_only');
  assert.match(proxy.token, /^ghpx_/);

  // 1. Unauthorized call rejected with 401.
  assert.equal((await fetch(`${proxy.url}/repos/octo/hello/issues?page=1`)).status, 401);
  assert.equal((await fetch(`${proxy.url}/repos/octo/hello/issues?page=1`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);

  const auth = { Authorization: `Bearer ${proxy.token}` };

  // 2. Read-only enforcement blocks REST writes and GraphQL mutations without touching upstream.
  assert.equal((await fetch(`${proxy.url}/repos/octo/hello/issues`, { method: 'POST', headers: auth, body: JSON.stringify({ title: 'x' }) })).status, 403);
  assert.equal((await fetch(`${proxy.url}/repos/octo/hello/issues/1`, { method: 'PATCH', headers: auth, body: '{}' })).status, 403);
  assert.equal((await fetch(`${proxy.url}/graphql`, { method: 'POST', headers: auth, body: JSON.stringify({ query: 'mutation { addComment(input:{}) { clientMutationId } }' }) })).status, 403);

  // 3. Repository scope enforcement blocks other repos, /app, and unscoped /search.
  assert.equal((await fetch(`${proxy.url}/repos/evil/other/issues`, { headers: auth })).status, 403);
  assert.equal((await fetch(`${proxy.url}/app`, { headers: auth })).status, 403);
  assert.equal((await fetch(`${proxy.url}/search/issues?q=is:open`, { headers: auth })).status, 403);
  assert.equal(mock.requests.length, 0, 'rejected calls must never reach upstream');

  // 4. Scoped GET succeeds, injects real token upstream, and rewrites Link headers back to proxy origin!
  const page1 = await fetch(`${proxy.url}/repos/octo/hello/issues?page=1`, { headers: auth });
  assert.equal(page1.status, 200);
  const link = page1.headers.get('link') || '';
  assert.ok(link.includes(`<${proxy.url}/repos/octo/hello/issues?page=2>; rel="next"`), `expected rewritten Link header, got: ${link}`);
  assert.ok(!link.includes(mock.url));
  assert.equal(mock.requests[0].headers.authorization, 'Bearer ghs_real_control_plane_only');

  // 5. External signed 302 artifact redirect is forwarded verbatim (without altering external host).
  const artifact = await fetch(`${proxy.url}/repos/octo/hello/actions/artifacts/99/zip`, { headers: auth, redirect: 'manual' });
  assert.equal(artifact.status, 302);
  assert.equal(artifact.headers.get('location'), 'https://pipelines.actions.githubusercontent.com/signed-artifact?sig=abc');

  // 6. Scoped GraphQL read query succeeds; GraphQL 200 RATE_LIMITED updates shared quota pool and blocks subsequent GraphQL call!
  const gqlOk = await fetch(`${proxy.url}/graphql`, { method: 'POST', headers: auth, body: JSON.stringify({ query: 'query { repository(owner:"octo",name:"hello"){ name } }' }) });
  assert.equal(gqlOk.status, 200);
  const gqlLim = await fetch(`${proxy.url}/graphql`, { method: 'POST', headers: auth, body: JSON.stringify({ query: 'query triggerLimit { viewer { login } }' }) });
  assert.equal(gqlLim.status, 200);
  assert.equal(await blockedUntil(store, bucket, Date.now(), 'graphql'), resetSec * 1000);
  const gqlBlocked = await fetch(`${proxy.url}/graphql`, { method: 'POST', headers: auth, body: JSON.stringify({ query: 'query { viewer { login } }' }) });
  assert.equal(gqlBlocked.status, 429);
  assert.ok(Number(gqlBlocked.headers.get('retry-after')) > 0);
  assert.equal(proxy.lastRateLimitUntil, resetSec * 1000);

  // 7. Background low-quota reserve also causes proxy to return 429 and record lastRateLimitUntil.
  await record(store, bucket, 'core', { quota: 5000, remaining: 100, used: 4900, reset_at: resetSec * 1000 });
  const lowQuota = await fetch(`${proxy.url}/repos/octo/hello/issues?page=1`, { headers: auth });
  assert.equal(lowQuota.status, 429);
  assert.equal(lowQuota.headers.get('x-ratelimit-remaining'), '0');

  // Verify unified pacer tracked all upstream calls.
  const snap = storeGithubPacer(store).snapshot(bucket.key);
  assert.equal(snap.reads_last_minute, 4);
  assert.ok(snap.blocked_last_hour >= 2);
});

test('GithubProxyAccess on ModelGatewayHub authenticates rgh_ grants, enforces revocation, rewrites Link via proxy origin, and shares quota pool', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 13));
  t.after(() => store.close());

  const resetSec = Math.floor((Date.now() + 900_000) / 1000);
  const mock = await startMockGithub(t, (req, res) => {
    res.writeHead(200, {
      'content-type': 'application/json',
      link: `<${mock.url}/repos/octo/hello/pulls?page=2>; rel="next"`,
      'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': '4950',
      'x-ratelimit-reset': String(resetSec),
    });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });

  const hub = createModelGatewayHub();
  const gwServer = createServer((req, res) => hub.handleIncoming(req, res));
  gwServer.listen(0, '127.0.0.1');
  await once(gwServer, 'listening');
  t.after(() => new Promise(resolve => { gwServer.closeAllConnections?.(); gwServer.close(resolve); }));
  const gwUrl = `http://127.0.0.1:${gwServer.address().port}`;

  let active = true;
  const bucket = installationBucket('acc-3', '88', 'octo');
  const issued = githubProxyAccess.issue({
    store,
    apiUrl: mock.url,
    token: 'ghs_container_hidden_token',
    bucket,
    readOnly: true,
    priority: 'background',
    allowedRepoFullName: 'octo/hello',
    live: () => active,
  });
  t.after(() => issued.close());

  const okRes = await fetch(`${gwUrl}/v1/github/repos/octo/hello/pulls?page=1`, {
    headers: {
      Authorization: `Bearer ${issued.grant}`,
      'x-bot-github-proxy-origin': 'http://127.0.0.1:43210',
    },
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('link'), '<http://127.0.0.1:43210/repos/octo/hello/pulls?page=2>; rel="next"');
  assert.equal(mock.requests[0].headers.authorization, 'Bearer ghs_container_hidden_token');
  assert.equal(storeGithubPacer(store).snapshot(bucket.key).reads_last_minute, 1);

  // Cross-repo blocked; write blocked.
  assert.equal((await fetch(`${gwUrl}/v1/github/repos/other/repo`, { headers: { Authorization: `Bearer ${issued.grant}` } })).status, 403);
  assert.equal((await fetch(`${gwUrl}/v1/github/repos/octo/hello/issues`, { method: 'POST', headers: { Authorization: `Bearer ${issued.grant}` }, body: '{}' })).status, 403);

  // Revoking grant immediately rejects subsequent calls with 401.
  active = false;
  assert.equal((await fetch(`${gwUrl}/v1/github/repos/octo/hello/pulls?page=1`, { headers: { Authorization: `Bearer ${issued.grant}` } })).status, 401);
});

test('built-in prompts, tool descriptions, and board skill instruct agents to prefer the unified GitHub interface', () => {
  assert.match(unifiedGithubAccessGuidance, /unified GitHub gateway and quota pool/i);
  assert.doesNotMatch(unifiedGithubAccessGuidance, /github_read_token/i);
  assert.match(explorationInstructions, /unified GitHub gateway and quota pool/i);
  assert.doesNotMatch(explorationInstructions, /call github_read_token first/i);
  for (const tool of repositoryTools) {
    assert.match(tool.function.description, /unified GitHub/i, tool.function.name);
    assert.doesNotMatch(tool.function.description, /call github_read_token first/i, tool.function.name);
  }
  const readTokenTool = agentTools({ workspaceWrite: false, completion: 'review', github: true }).find(t => t.function.name === 'github_read_token');
  assert.match(readTokenTool.function.description, /unified GitHub quota pool/i);

  const reviewProfile = workspaceProfile('review.issue', {});
  assert.match(reviewProfile.system, /unified GitHub quota pool/i);
  assert.doesNotMatch(reviewProfile.system, /call github_read_token first/i);
  const observeProfile = workspaceProfile('release.observe', {});
  assert.doesNotMatch(observeProfile.system, /call github_read_token first/i);

  for (const file of [
    'docs/prompts/issue-review.md',
    'docs/prompts/pr-review.md',
    'docs/prompts/issue-development.md',
    'docs/prompts/release-observe.md',
    'docs/prompts/caretaking-evaluate.md',
    'docs/prompts/onboarding.md',
  ]) {
    const content = readFileSync(new URL(`../../../../${file}`, import.meta.url), 'utf8');
    assert.match(content, /unified GitHub/i, `${file} must instruct preferring unified GitHub interface`);
    assert.doesNotMatch(content, /github_read_token/i, `${file} must not instruct calling removed github_read_token`);
  }

  const boardSkill = readFileSync(new URL('../../../../skills/public-board-customization/SKILL.md', import.meta.url), 'utf8');
  assert.match(boardSkill, /unified GitHub gateway/i);
  assert.match(boardSkill, /GITHUB_API_URL/);
});

test('GithubGateway throws GithubGatewayNetworkError on network failure without leaking secrets', async () => {
  const store = await openStore(':memory:', Buffer.alloc(32, 15));
  try {
    await assert.rejects(
      storeGithubGateway(store).request({
        apiUrl: 'https://api.github.com',
        method: 'GET',
        path: '/repos/octo/hello',
        token: 'ghs_should_not_appear',
        fetcher: async () => { throw new Error('ECONNREFUSED'); },
      }),
      err => err instanceof GithubGatewayNetworkError && !err.message.includes('ghs_should_not_appear'),
    );
  } finally {
    store.close();
  }
});

test('validateProxyTarget enforces shared single-repo REST, scoped /search/*, GraphQL mutation/bot_account fail-closed, and strict GraphQL repo scope', () => {
  const basePolicy = {
    readOnly: true,
    allowedRepoFullName: 'octo/hello',
    allowedRepoId: '101',
    allowGraphql: true,
    strictGraphqlRepoScope: true,
    allowAuxiliaryPaths: false,
  };

  // Single-repo REST GET allowed (including literal `%` filenames such as 100%25.md); cross-repo, traversal, and write methods rejected.
  assert.equal(validateProxyTarget('GET', '/repos/octo/hello/pulls/7', Buffer.alloc(0), basePolicy).ok, true);
  assert.equal(validateProxyTarget('GET', '/repos/octo/hello/contents/100%25.md', Buffer.alloc(0), basePolicy).ok, true);
  assert.equal(validateProxyTarget('GET', '/repos/octo/hello/contents/50%25off%20sale.md', Buffer.alloc(0), basePolicy).ok, true);
  assert.equal(validateProxyTarget('GET', '/repos/evil/other/pulls/7', Buffer.alloc(0), basePolicy).error, 'github_proxy_repository_forbidden');
  assert.equal(validateProxyTarget('GET', '/repos/octo/hello/../other/pulls', Buffer.alloc(0), basePolicy).error, 'github_proxy_invalid_path');
  assert.equal(validateProxyTarget('GET', '/repos/octo/hello/%2e%2e/other', Buffer.alloc(0), basePolicy).error, 'github_proxy_invalid_path');
  assert.equal(validateProxyTarget('GET', '/repos/octo/hello/%252e%252e/other', Buffer.alloc(0), basePolicy).error, 'github_proxy_invalid_path');
  assert.equal(validateProxyTarget('GET', '/repos/octo/hello/contents/%252f..', Buffer.alloc(0), basePolicy).error, 'github_proxy_invalid_path');
  assert.equal(validateProxyTarget('GET', '/repos/octo/hello/contents/100%25%252f..', Buffer.alloc(0), basePolicy).error, 'github_proxy_invalid_path');
  assert.equal(validateProxyTarget('GET', '/repos/octo/hello/contents/%255cfoo', Buffer.alloc(0), basePolicy).error, 'github_proxy_invalid_path');
  assert.equal(validateProxyTarget('GET', '/repos/octo/hello/contents/bad%ZZ.md', Buffer.alloc(0), basePolicy).error, 'github_proxy_invalid_path');
  assert.equal(validateProxyTarget('GET', '/repos/octo/hello/pulls/7#frag', Buffer.alloc(0), basePolicy).error, 'github_proxy_invalid_path');
  assert.equal(validateProxyTarget('POST', '/repos/octo/hello/issues', Buffer.from('{}'), basePolicy).error, 'github_proxy_write_forbidden');
  assert.equal(validateProxyTarget('GET', '/users/octocat', Buffer.alloc(0), basePolicy).error, 'github_proxy_path_forbidden');
  assert.equal(validateProxyTarget('GET', '/graphql', Buffer.alloc(0), basePolicy).error, 'github_proxy_path_forbidden');

  // Scoped /search/* validation.
  assert.equal(validateScopedSearchQuery('repo:octo/hello is:pr is:open abc1234', 'octo/hello'), true);
  assert.equal(validateScopedSearchQuery('is:pr repo:Octo/Hello (label:bug OR label:fix)', 'octo/hello'), true);
  assert.equal(validateScopedSearchQuery('is:pr is:open abc1234', 'octo/hello'), false);
  assert.equal(validateScopedSearchQuery('repo:evil/other is:pr', 'octo/hello'), false);
  assert.equal(validateScopedSearchQuery('repo:octo/hello repo:evil/other is:pr', 'octo/hello'), false);
  assert.equal(validateScopedSearchQuery('repo:octo/hello org:evil is:pr', 'octo/hello'), false);
  assert.equal(validateScopedSearchQuery('repo:octo/hello user:evil is:pr', 'octo/hello'), false);
  assert.equal(validateScopedSearchQuery('repo:octo/hello OR is:pr', 'octo/hello'), false);
  assert.equal(validateScopedSearchQuery('"repo:octo/hello" is:pr', 'octo/hello'), false);
  assert.equal(validateScopedSearchQuery('-repo:octo/hello is:pr', 'octo/hello'), false);

  assert.equal(validateProxyTarget('GET', '/search/issues?q=repo%3Aocto%2Fhello+is%3Apr+is%3Aopen', Buffer.alloc(0), basePolicy).ok, true);
  assert.equal(validateProxyTarget('GET', '/search/code?q=repo%3Aocto%2Fhello+validateProxyTarget', Buffer.alloc(0), basePolicy).ok, true);
  assert.equal(validateProxyTarget('GET', '/search/commits?q=repo%3Aocto%2Fhello+abc1234', Buffer.alloc(0), basePolicy).ok, true);
  assert.equal(validateProxyTarget('GET', '/search/issues?q=is%3Apr+is%3Aopen', Buffer.alloc(0), basePolicy).error, 'github_proxy_repository_forbidden');
  assert.equal(validateProxyTarget('GET', '/search/issues?q=repo%3Aocto%2Fhello&q=is%3Aopen', Buffer.alloc(0), basePolicy).error, 'github_proxy_repository_forbidden');
  // Non-repo-scoped search endpoints (/search/labels uses repository_id, /search/users & /search/topics ignore repo:) are rejected fail-closed.
  assert.equal(validateProxyTarget('GET', '/search/labels?repository_id=999&q=repo%3Aocto%2Fhello+bug', Buffer.alloc(0), basePolicy).error, 'github_proxy_path_forbidden');
  assert.equal(validateProxyTarget('GET', '/search/users?q=repo%3Aocto%2Fhello+octocat', Buffer.alloc(0), basePolicy).error, 'github_proxy_path_forbidden');
  assert.equal(validateProxyTarget('GET', '/search/topics?q=repo%3Aocto%2Fhello+typescript', Buffer.alloc(0), basePolicy).error, 'github_proxy_path_forbidden');
  assert.equal(validateProxyTarget('GET', '/search/repositories?q=repo%3Aocto%2Fhello', Buffer.alloc(0), basePolicy).error, 'github_proxy_path_forbidden');

  // GraphQL document inspection blocks mutations/subscriptions including fragment-preceded and multi-operation documents.
  assert.equal(inspectGraphqlDocument('query { repository(owner:"octo",name:"hello"){ name } }').hasMutation, false);
  assert.equal(inspectGraphqlDocument('fragment F on PullRequest { number } mutation Bad { addComment(input:{}) { clientMutationId } }').hasMutation, true);
  assert.equal(inspectGraphqlDocument('query A { viewer { login } } mutation B { deleteRef(input:{}) { clientMutationId } }').hasMutation, true);
  assert.equal(inspectGraphqlDocument('subscription { pullRequest { number } }').hasSubscription, true);

  // Strict GraphQL single-repo scoping: literal & variable repository/search allowed, cross-repo & viewer & root spreads blocked.
  const okRepoGql = Buffer.from(JSON.stringify({
    query: 'query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { pullRequests(states: [OPEN], first: 50) { nodes { number headRefOid } } } }',
    variables: { owner: 'octo', name: 'hello' },
  }));
  assert.equal(validateProxyTarget('POST', '/graphql', okRepoGql, basePolicy).ok, true);

  const okSearchGql = Buffer.from(JSON.stringify({
    query: 'query($q: String!) { search(type: ISSUE, query: $q, first: 10) { nodes { ... on PullRequest { number } } } }',
    variables: { q: 'repo:octo/hello is:pr is:open abc1234' },
  }));
  assert.equal(validateProxyTarget('POST', '/graphql', okSearchGql, basePolicy).ok, true);

  const crossRepoGql = Buffer.from(JSON.stringify({
    query: 'query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { name } }',
    variables: { owner: 'evil', name: 'secret' },
  }));
  assert.equal(validateProxyTarget('POST', '/graphql', crossRepoGql, basePolicy).error, 'github_proxy_repository_forbidden');

  const unscopedSearchGql = Buffer.from(JSON.stringify({
    query: 'query { search(type: ISSUE, query: "is:pr is:open", first: 5) { nodes { __typename } } }',
  }));
  assert.equal(validateProxyTarget('POST', '/graphql', unscopedSearchGql, basePolicy).error, 'github_proxy_repository_forbidden');

  const viewerGql = Buffer.from(JSON.stringify({ query: 'query { viewer { login } }' }));
  assert.equal(validateProxyTarget('POST', '/graphql', viewerGql, basePolicy).error, 'github_proxy_repository_forbidden');

  const rootSpreadGql = Buffer.from(JSON.stringify({
    query: 'fragment Leak on Query { repository(owner: "evil", name: "secret") { name } } query { ...Leak }',
  }));
  assert.equal(validateProxyTarget('POST', '/graphql', rootSpreadGql, basePolicy).error, 'github_proxy_repository_forbidden');

  const fragMutationGql = Buffer.from(JSON.stringify({
    query: 'fragment F on PullRequest { number } mutation { mergePullRequest(input:{}) { clientMutationId } }',
  }));
  assert.equal(validateProxyTarget('POST', '/graphql', fragMutationGql, basePolicy).error, 'github_proxy_write_forbidden');

  // bot_account fail-closed (`allowGraphql: false`) refuses all GraphQL calls regardless of query.
  const botAccountRes = validateProxyTarget('POST', '/graphql', okRepoGql, { ...basePolicy, allowGraphql: false });
  assert.equal(botAccountRes.ok, false);
  assert.equal(botAccountRes.status, 403);
  assert.equal(botAccountRes.error, 'github_proxy_graphql_forbidden');
});
