import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalManager } from '../../dist/projects/local-manager.js';
import { GitCache } from '../../dist/agent/git-cache.js';
import { fixtureStore } from './database-fixture.mjs';
import { seed } from './store.mjs';
import { gitServer, git } from './git-server.mjs';
import { scriptedRoles } from './scripted-roles.mjs';

export const call = (name, args) => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id: 'c_' + randomBytes(6).toString('hex'), type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});

export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);

/**
 * Creates a real local bare Git repository served over smart HTTP (`git-server.mjs`) together with a GitHub REST API
 * server reading live refs directly from that bare repository. Supports both `bot_account` and `github_app` modes.
 */
export async function createRealGitHubFixture(t, { app = false, installationPermissions = { contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' } } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bot-real-git-push-'));
  const gitRoot = join(root, 'git-root');
  const bareDir = join(gitRoot, 'fixture', 'repo.git');
  const seedDir = join(root, 'seed');
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(seedDir, { recursive: true });
  git(bareDir, 'init', '--bare', '--initial-branch=main');
  git(bareDir, 'config', 'http.receivepack', 'true');

  git(seedDir, 'init', '--initial-branch=main');
  writeFileSync(join(seedDir, 'calc.mjs'), 'export const add = (a, b) => a - b;\n');
  writeFileSync(
    join(seedDir, 'calc.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './calc.mjs';\ntest('add', () => assert.equal(add(2, 3), 5));\n",
  );
  git(seedDir, 'add', '--all');
  git(seedDir, 'commit', '-m', 'initial commit');
  git(seedDir, 'remote', 'add', 'origin', bareDir);
  git(seedDir, 'push', 'origin', 'main');
  const mainSha = git(bareDir, 'rev-parse', 'refs/heads/main');

  const validTokens = new Set(['fixture-token']);
  const tokenPermissions = new Map([['fixture-token', { contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' }]]);
  const state = {
    prs: [],
    comments: [],
    labels: [],
    removedLabels: [],
    treeCreates: 0,
    mintedTokens: [],
    revokedTokens: [],
    installationPermissions: { ...installationPermissions },
    nextPr: 10,
    nextComment: 100,
    checkRuns: [],
    nextCheckRun: 5000,
    checkRunPostStatus: null,
    graphqlMutations: [],
    gitRequests: [],
    pullsListResponse: null,
  };

  // Serve bare repo with dynamic token validation (accepts base token and minted App tokens).
  const gitHttp = await gitServer(t, gitRoot, app ? tok => validTokens.has(tok) : 'fixture-token');
  state.gitRequests = gitHttp.requests;
  const cloneUrl = `${gitHttp.url}/fixture/repo.git`;

  const readRef = branch => {
    try {
      const sha = git(bareDir, 'rev-parse', '--verify', `refs/heads/${branch}`);
      return sha || null;
    } catch {
      return null;
    }
  };

  const api = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url, 'http://fixture');
    const path = decodeURIComponent(url.pathname);
    const send = (value, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };

    if (path === '/user' && req.method === 'GET') return send({ id: 999, login: 'fixture-bot' });
    if (path === '/app' && req.method === 'GET') return send({ id: 77, slug: 'fixture-app' });
    if (path === '/users/fixture-app[bot]' && req.method === 'GET') return send({ id: 999, login: 'fixture-app[bot]' });
    if (path === '/installation/token' && req.method === 'DELETE') {
      const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      validTokens.delete(tok);
      state.revokedTokens.push(tok);
      res.writeHead(204);
      res.end();
      return;
    }
    if (path === '/app/installations/555/access_tokens' && req.method === 'POST') {
      const requested = body.permissions || {};
      for (const [k, v] of Object.entries(requested)) {
        if (v === 'write' && state.installationPermissions[k] !== 'write') {
          return send({ message: `The permissions requested are not granted to this installation (${k})` }, 422);
        }
      }
      const token = 'ghs_inst_' + randomBytes(12).toString('hex');
      const granted = Object.fromEntries(Object.entries(requested).filter(([k]) => state.installationPermissions[k]));
      validTokens.add(token);
      tokenPermissions.set(token, granted);
      state.mintedTokens.push({ token, requested, granted });
      return send({ token, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: granted }, 201);
    }
    if (path === '/repositories/101' && req.method === 'GET') {
      return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/repo', default_branch: 'main', clone_url: cloneUrl });
    }
    if (path === '/graphql' && req.method === 'POST') {
      const query = String(body.query || '');
      const id = String(body.variables?.id || '');
      const pr = state.prs.find(p => p.node_id === id);
      if (query.includes('markPullRequestReadyForReview')) {
        if (!pr) return send({ errors: [{ type: 'NOT_FOUND', message: `PR node ${id} not found` }] }, 200);
        pr.draft = false;
        pr.updated_at = new Date().toISOString();
        const liveSha = readRef(pr.head.ref);
        if (liveSha) pr.head.sha = liveSha;
        state.graphqlMutations.push({ mutation: 'markPullRequestReadyForReview', pullRequestId: id, number: pr.number });
        return send({
          data: {
            markPullRequestReadyForReview: {
              pullRequest: {
                number: pr.number,
                isDraft: pr.draft,
                state: String(pr.state || 'open').toUpperCase(),
                createdAt: pr.created_at,
                updatedAt: pr.updated_at,
                headRefOid: pr.head.sha,
              },
            },
          },
        });
      }
      if (query.includes('convertPullRequestToDraft')) {
        if (!pr) return send({ errors: [{ type: 'NOT_FOUND', message: `PR node ${id} not found` }] }, 200);
        pr.draft = true;
        pr.updated_at = new Date().toISOString();
        const liveSha = readRef(pr.head.ref);
        if (liveSha) pr.head.sha = liveSha;
        state.graphqlMutations.push({ mutation: 'convertPullRequestToDraft', pullRequestId: id, number: pr.number });
        return send({
          data: {
            convertPullRequestToDraft: {
              pullRequest: {
                number: pr.number,
                isDraft: pr.draft,
                state: String(pr.state || 'open').toUpperCase(),
                createdAt: pr.created_at,
                updatedAt: pr.updated_at,
                headRefOid: pr.head.sha,
              },
            },
          },
        });
      }
      return send({ errors: [{ message: `Unhandled GraphQL query: ${query.slice(0, 80)}` }] }, 200);
    }

    const repoPrefix = '/repos/fixture/repo';
    if (!path.startsWith(repoPrefix)) return send({ message: 'Not Found' }, 404);
    const sub = path.slice(repoPrefix.length);

    if (sub === '/installation' && req.method === 'GET') {
      return send({
        id: 555,
        account: { id: 10, login: 'fixture' },
        events: ['issues', 'pull_request', 'issue_comment'],
        permissions: state.installationPermissions,
      });
    }
    if (sub === '/labels' && req.method === 'GET') return send([]);
    if (sub === '/labels' && req.method === 'POST') return send(body, 201);
    if (sub.startsWith('/labels/') && req.method === 'GET') return send({ message: 'Not Found' }, 404);

    if (sub === '/git/trees' && req.method === 'POST') {
      state.treeCreates++;
      return send({ message: 'Simulated 502 on POST /git/trees' }, 502);
    }

    const refMatch = /^\/git\/ref\/heads\/(.+)$/.exec(sub);
    if (refMatch && req.method === 'GET') {
      const sha = readRef(refMatch[1]);
      return sha ? send({ ref: 'refs/heads/' + refMatch[1], object: { sha, type: 'commit' } }) : send({ message: 'Not Found' }, 404);
    }

    const issueMatch = /^\/issues\/(\d+)$/.exec(sub);
    if (issueMatch && req.method === 'GET') {
      const num = Number(issueMatch[1]);
      const pr = state.prs.find(p => p.number === num);
      if (pr) {
        return send({ number: num, title: pr.title, body: pr.body, state: pr.state, pull_request: { url: pr.html_url }, labels: [] });
      }
      return send({ number: num, title: `Issue #${num}: fix add`, body: 'add(2, 3) should return 5', state: 'open', labels: [] });
    }
    const issueComments = /^\/issues\/(\d+)\/comments$/.exec(sub);
    if (issueComments) {
      const num = Number(issueComments[1]);
      if (req.method === 'GET') return send(state.comments.filter(c => c.issue === num));
      const c = { id: state.nextComment++, issue: num, body: body.body, html_url: `https://github.invalid/fixture/repo/issues/${num}#issuecomment-${state.nextComment - 1}`, user: { id: 999 } };
      state.comments.push(c);
      return send(c, 201);
    }
    const editComment = /^\/issues\/comments\/(\d+)$/.exec(sub);
    if (editComment && req.method === 'PATCH') {
      const found = state.comments.find(c => c.id === Number(editComment[1]));
      if (!found) return send({ message: 'Not Found' }, 404);
      found.body = body.body;
      return send(found);
    }
    const issueLabels = /^\/issues\/(\d+)\/labels(?:\/(.+))?$/.exec(sub);
    if (issueLabels) {
      if (req.method === 'POST') state.labels.push({ number: Number(issueLabels[1]), labels: body.labels });
      if (req.method === 'DELETE' && issueLabels[2]) state.removedLabels.push({ number: Number(issueLabels[1]), label: decodeURIComponent(issueLabels[2]) });
      return send([]);
    }

    if (sub === '/pulls' && req.method === 'GET') {
      if (state.pullsListResponse) return send(state.pullsListResponse.body, state.pullsListResponse.status);
      return send(state.prs);
    }
    if (sub === '/pulls' && req.method === 'POST') {
      const headSha = readRef(body.head);
      if (!headSha) return send({ message: `Head branch ${body.head} not found` }, 422);
      const baseSha = readRef(body.base) || mainSha;
      const num = state.nextPr++;
      const nowIso = new Date().toISOString();
      const pr = {
        id: 2000 + num,
        node_id: `PR_kwDO_${num}`,
        number: num,
        state: 'open',
        draft: body.draft === true,
        title: body.title,
        body: body.body,
        html_url: `https://github.invalid/fixture/repo/pull/${num}`,
        head: { ref: body.head, sha: headSha, repo: { id: 101 } },
        base: { ref: body.base, sha: baseSha },
        user: { id: 999, login: 'fixture-bot' },
        mergeable: true,
        mergeable_state: 'clean',
        created_at: nowIso,
        updated_at: nowIso,
      };
      state.prs.push(pr);
      return send(pr, 201);
    }
    const prMatch = /^\/pulls\/(\d+)$/.exec(sub);
    if (prMatch) {
      const pr = state.prs.find(p => p.number === Number(prMatch[1]));
      if (!pr) return send({ message: 'Not Found' }, 404);
      if (req.method === 'GET') {
        const authorization = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        const granted = tokenPermissions.get(authorization);
        if (app && !['read', 'write'].includes(String(granted?.pull_requests || ''))) {
          return send({ message: 'Resource not accessible by integration: requires pull_requests: read' }, 403);
        }
        const liveSha = readRef(pr.head.ref);
        if (liveSha) pr.head.sha = liveSha;
        return send(pr);
      }
      if (req.method === 'PATCH') {
        // Real GitHub REST PATCH /pulls/{n} does NOT accept `draft`; fail loud if a caller sends it over REST.
        if (Object.prototype.hasOwnProperty.call(body, 'draft')) {
          return send({ message: 'Invalid field: draft is not supported by REST PATCH /pulls/{n}; use GraphQL.' }, 422);
        }
        if (body.title !== undefined) pr.title = body.title;
        if (body.body !== undefined) pr.body = body.body;
        if (body.state !== undefined) pr.state = body.state;
        pr.updated_at = new Date().toISOString();
        const liveSha = readRef(pr.head.ref);
        if (liveSha) pr.head.sha = liveSha;
        return send(pr);
      }
    }
    if (/^\/pulls\/(\d+)\/(?:files|reviews|comments)$/.test(sub) && req.method === 'GET') {
      return send([]);
    }
    const checkRunList = /^\/commits\/([a-f0-9]{40})\/check-runs$/.exec(sub);
    if (checkRunList && req.method === 'GET') {
      const sha = checkRunList[1], name = url.searchParams.get('check_name');
      let runs = state.checkRuns.filter(r => r.head_sha === sha && (!name || r.name === name));
      if (url.searchParams.get('filter') === 'latest') {
        const latest = new Map();
        for (const run of runs) latest.set(run.name, run);
        runs = [...latest.values()];
      }
      return send({ total_count: runs.length, check_runs: runs });
    }
    if (sub === '/check-runs' && req.method === 'POST') {
      if (state.checkRunPostStatus) {
        return send({ message: `Simulated check-runs error ${state.checkRunPostStatus}` }, state.checkRunPostStatus);
      }
      if (body.external_id && state.checkRuns.some(r => r.external_id === body.external_id)) {
        return send({ message: 'Check run already exists' }, 422);
      }
      const linkedPrs = state.prs
        .filter(p => String(p.state || '').toLowerCase() === 'open' && String(p.head?.sha || '').toLowerCase() === String(body.head_sha || '').toLowerCase())
        .map(p => ({ id: p.id, number: p.number, head: { ref: p.head.ref, sha: p.head.sha }, base: { ref: p.base.ref, sha: p.base.sha } }));
      const run = {
        id: state.nextCheckRun++,
        name: body.name,
        head_sha: body.head_sha,
        external_id: body.external_id ?? null,
        status: body.status,
        conclusion: body.conclusion ?? null,
        started_at: body.started_at ?? new Date().toISOString(),
        completed_at: body.completed_at ?? null,
        pull_requests: linkedPrs,
        output: body.output ?? null,
      };
      state.checkRuns.push(run);
      return send(run, 201);
    }
    const checkRunMatch = /^\/check-runs\/(\d+)$/.exec(sub);
    if (checkRunMatch && req.method === 'PATCH') {
      const run = state.checkRuns.find(r => String(r.id) === checkRunMatch[1]);
      if (!run) return send({ message: 'Not Found' }, 404);
      Object.assign(run, body);
      return send(run);
    }

    send({ message: `Unhandled ${req.method} ${sub}` }, 404);
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');

  // Register the cleanup before the store is opened: when a later step fails (for example when no database is
  // available) this server must not stay listening, or the set waits for its set timeout instead of failing.
  let store, computer;
  t.after(async () => {
    if (computer) await computer.recover().catch(() => {});
    await new Promise(r => { api.close(r); api.closeAllConnections(); });
    if (store) await store.closeAsync();
    rmSync(root, { recursive: true, force: true });
  });

  store = await fixtureStore(join(root, 'control.sqlite'), randomBytes(32), { readWorkers: 0 });
  computer = new LocalManager('101', join(root, 'computer'));
  const gitCache = new GitCache(join(root, 'cache'));

  const apiUrl = `http://127.0.0.1:${api.address().port}`;
  if (app) {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    await seed(store, 'INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES(?,?,?,?,?,?)', 'a', 'fixture-app', 'github_app', '77', store.secrets.seal({ private_key: pem }, 'account:a'), 'now');
  } else {
    await seed(store, 'INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES(?,?,?,?,?,?)', 'a', 'fixture', 'bot_account', null, store.secrets.seal({ token: 'fixture-token' }, 'account:a'), 'now');
  }
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/repo','10','a')");
  await seed(store, "INSERT INTO policies(repository_id,enabled,development_enabled,capability_ceiling,test_command) VALUES('101',1,1,'develop','exit 1')");
  await scriptedRoles(store, '101');

  return { root, bareDir, seedDir, mainSha, cloneUrl, apiUrl, store, computer, gitCache, state, readRef };
}

