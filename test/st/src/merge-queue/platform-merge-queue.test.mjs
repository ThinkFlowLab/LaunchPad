import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
import { Redactor, sha as sha256 } from '../../../../dist/agent/common.js';
import { GitHub } from '../../../../dist/github/client.js';
import { githubWrite } from '../../../../dist/github/write.js';
import { defaultPermissions, githubWriteTier } from '../../../../dist/roles/permissions.js';
import { mergeApi } from '../../../../dist/roles/merge.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { PersonalDelegateGitHubClient } from '../../../../dist/personal-delegates/github-client.js';
import { savePersonalGitHubPermissions } from '../../../../dist/personal-delegates/permissions.js';
import { autoEnqueueAfterEvaluation } from '../../../../dist/approval/gate/enqueue.js';
import { botPrWakeEvents, notifyPlatformMergeQueueFailure } from '../../../../dist/review/bot-pr-wake.js';
import { recordEvent } from '../../../../dist/dispatch/store.js';
import { saveApprovalPolicy } from '../../../../dist/approval/index.js';
import { upsertApprovalGateEvaluation } from '../../../../dist/approval/gate/storage.js';
import { createUser, usersChanged } from '../../../../dist/identity/users.js';
import {
  PlatformMergeQueueService,
  enqueuePlatformQueueEntry,
  listQueueEntries,
  readMergeQueueConfig,
  readPrMergeQueueState,
  resumeMergeQueue,
  saveRequiredChecks,
  updateQueueEntry,
  upsertMergeQueueConfig,
} from '../../../../dist/merge-queue/index.js';

const hex40 = tag => createHash('sha1').update(String(tag)).digest('hex');

/**
 * Stateful in-memory GitHub REST + GraphQL simulator covering:
 * - private repo capabilities (`allow_*_merge`, native ruleset / branch protection / GraphQL mergeQueue)
 * - `.github/workflows/` content inspection for enablement validation
 * - `git/refs`, `POST /merges` (with conflict simulation & deterministic combined tree SHA), `git/commits`
 * - `commits/{sha}/check-runs`, `commits/{sha}/status`, `compare/{base}...{head}`
 * - `pulls/{n}`, `pulls/{n}/files`, `pulls/{n}/reviews`, `pulls/{n}/merge` (with optional tree-mismatch simulation)
 * - `actions/workflows/{id}/dispatches`, `git/matching-refs/heads/launchpad-queue/`, PR comments
 */
async function startMockGithub(t, options = {}) {
  const repoId = String(options.repoId || '101');
  const fullName = options.fullName || `fixture/project-${repoId}`;
  const defaultBranch = options.defaultBranch || 'main';
  const initialBaseSha = hex40('base-0');

  const state = {
    allowMergeCommit: options.allowMergeCommit ?? false,
    allowSquashMerge: options.allowSquashMerge ?? true,
    allowRebaseMerge: options.allowRebaseMerge ?? false,
    /** 'disabled' (Free private repo 403 + GraphQL null) | 'enabled' | 'unknown' */
    nativeQueueMode: options.nativeQueueMode ?? 'disabled',
    workflows: options.workflows ?? {
      'ci.yml': 'name: CI\non:\n  push:\n    branches:\n      - main\n      - "launchpad-queue/**"\njobs: {}\n',
    },
    refs: new Map([[defaultBranch, initialBaseSha]]),
    commits: new Map([[initialBaseSha, { sha: initialBaseSha, tree: hex40('tree:base-0'), date: '2027-01-01T10:00:00Z' }]]),
    prs: new Map(),
    prFiles: new Map(),
    prReviews: new Map(),
    checkRunsBySha: new Map(),
    statusesBySha: new Map(),
    failCommitReadOnce: new Set(),
    conflictCombos: new Set(), // `${baseSha}:${headSha}` or `${baseTree}:${headSha}`
    /** When true, merging a workflow-modifying PR requires GitHub App token with `workflows: write`. */
    enforceWorkflowWritePerm: Boolean(options.enforceWorkflowWritePerm),
    /** Optional hook invoked right when POST /merges succeeds, allowing tests to inject checks or simulate failure. */
    onTempMerge: null,
    /** Optional hook invoked before PUT /pulls/{n}/merge (e.g. simulate last-second base advance or tree mismatch). */
    onBeforeMerge: null,
    /** Optional hook invoked right when POST /git/refs creates a temp branch (for testing Should-Fix #1). */
    onCreateRef: null,
    /** Optional hook invoked when GET /commits/{sha}/check-runs is read (for interleaving / error-injection tests). */
    onCheckRunsRead: null,
    /** Optional hook invoked when GET /git/commits/{sha} is read (non-mutating read, safe to interleave writes). */
    onCommitRead: null,
    /** When true, DELETE /git/refs/heads/launchpad-queue/* returns HTTP 502 (for testing R1 atomic pause). */
    failDeleteTempBranch: false,
    /** Map of prNumber -> forced merged tree sha (to simulate squash tree mismatch or missing tree). */
    forcedMergedTreeByPr: new Map(),
    calls: [],
    mergeCalls: [],
    dispatchCalls: [],
    deletedRefs: [],
    comments: [],
    tokenPermissions: new Map(),
    tokenSeq: 0,
    nativeEnqueues: [],
  };

  const deriveTree = (baseSha, headSha) => {
    const baseTree = state.commits.get(baseSha)?.tree || baseSha;
    return hex40(`tree:${baseTree}+${headSha}`);
  };

  const prTouchesWorkflow = headOrPrNum => {
    const pr = typeof headOrPrNum === 'number'
      ? state.prs.get(headOrPrNum)
      : [...state.prs.values()].find(item => item.head.sha === headOrPrNum);
    if (!pr) return false;
    const files = state.prFiles.get(pr.number) || [];
    return files.some(f => typeof f?.filename === 'string' && f.filename.startsWith('.github/workflows/'));
  };

  const addPr = (prNumber, opts = {}) => {
    const headSha = opts.headSha || hex40(`pr-${prNumber}-head`);
    const baseRef = opts.baseRef || defaultBranch;
    const baseSha = opts.baseSha || state.refs.get(baseRef) || initialBaseSha;
    const isFork = Boolean(opts.isFork);
    const mergeCommitSha = opts.mergeCommitSha || hex40(`pr-${prNumber}-virtual-merge:${baseSha}:${headSha}`);
    const virtualTree = opts.treeSha || deriveTree(baseSha, headSha);
    state.commits.set(mergeCommitSha, { sha: mergeCommitSha, tree: virtualTree, date: '2027-01-01T10:05:00Z' });
    const pr = {
      id: 1000 + prNumber,
      node_id: `PR_node_${prNumber}`,
      number: prNumber,
      title: opts.title || `PR #${prNumber}`,
      html_url: `https://github.invalid/${fullName}/pull/${prNumber}`,
      state: opts.state || 'open',
      merged: Boolean(opts.merged),
      draft: Boolean(opts.draft),
      mergeable: opts.mergeable ?? true,
      merge_commit_sha: mergeCommitSha,
      user: opts.user || { id: 501, login: 'author', type: 'User' },
      head: {
        sha: headSha,
        ref: opts.headRef || `feat/pr-${prNumber}`,
        repo: opts.deletedFork
          ? null
          : isFork
            ? { id: 9999, full_name: 'external/private-app', fork: true }
            : { id: Number(repoId), full_name: fullName, fork: false },
      },
      base: {
        ref: baseRef,
        sha: baseSha,
        repo: { id: Number(repoId), full_name: fullName, fork: false },
      },
    };
    state.prs.set(prNumber, pr);
    state.prFiles.set(prNumber, opts.files || [{ filename: `src/pr-${prNumber}.ts`, status: 'modified' }]);
    state.prReviews.set(prNumber, opts.reviews || []);
    return pr;
  };

  const advanceBase = (branch, newSha, date = '2027-01-01T11:00:00Z', tree = hex40(`tree:${newSha}`)) => {
    state.refs.set(branch, newSha);
    state.commits.set(newSha, { sha: newSha, tree, date });
  };

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    const url = new URL(req.url, 'http://gh.local');
    const p = url.pathname;
    state.calls.push({ method: req.method, path: p, body });
    const send = (val, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(val));
    };

    if (p === '/user') return send({ id: 900, login: 'launchpad-bot' });
    if (p === '/app') return send({ id: 1, slug: 'launchpad-app', name: 'LaunchPad App' });
    if (decodeURIComponent(p) === '/users/launchpad-app[bot]') return send({ id: 900, login: 'launchpad-app[bot]' });
    if (p === `/repos/${fullName}/installation`) {
      return send({
        id: 1,
        account: { id: 10, login: fullName.split('/')[0], type: 'Organization' },
        permissions: { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read', actions: 'write', issues: 'write', workflows: 'write', metadata: 'read' },
      });
    }
    if (req.method === 'POST' && p === '/app/installations/1/access_tokens') {
      const granted = body?.permissions && typeof body.permissions === 'object'
        ? body.permissions
        : { metadata: 'read' };
      const token = `ghs_mock_installation_token_${++state.tokenSeq}`;
      state.tokenPermissions.set(token, granted);
      return send({
        token,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        permissions: granted,
      });
    }
    if (req.method === 'DELETE' && p === '/installation/token') {
      res.writeHead(204);
      return res.end();
    }
    if (p === `/repositories/${repoId}` || p === `/repos/${fullName}`) {
      return send({
        id: Number(repoId),
        full_name: fullName,
        owner: { id: 10, login: fullName.split('/')[0] },
        default_branch: defaultBranch,
        private: true,
        allow_merge_commit: state.allowMergeCommit,
        allow_squash_merge: state.allowSquashMerge,
        allow_rebase_merge: state.allowRebaseMerge,
      });
    }

    // Native merge queue probe endpoints
    if (p.startsWith(`/repos/${fullName}/rules/branches/`)) {
      if (state.nativeQueueMode === 'enabled') return send([{ type: 'merge_queue', ruleset_id: 42 }]);
      if (state.nativeQueueMode === 'unknown') return send({ message: 'Forbidden' }, 403);
      // Free private repo behavior: 403 Upgrade to GitHub Pro
      return send({ message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' }, 403);
    }
    if (p.startsWith(`/repos/${fullName}/branches/`)) {
      if (state.nativeQueueMode === 'unknown') return send({ message: 'Forbidden' }, 403);
      return send({ name: decodeURIComponent(p.split('/').at(-1)), protected: false });
    }
    if (p === '/graphql') {
      const q = String(body?.query || '');
      if (q.includes('mergeQueue(branch')) {
        if (state.nativeQueueMode === 'unknown') {
          return send({ errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible' }] });
        }
        return send({
          data: {
            repository: {
              mergeQueue: state.nativeQueueMode === 'enabled' ? { id: 'MQ_NATIVE' } : null,
            },
          },
        });
      }
      if (q.includes('enqueuePullRequest')) {
        state.nativeEnqueues.push(body?.variables);
        return send({
          data: {
            enqueuePullRequest: {
              mergeQueueEntry: { id: 'MQE_NATIVE_1', position: 1, state: 'QUEUED' },
            },
          },
        });
      }
      if (q.includes('mergeQueueEntry')) {
        return send({ data: { repository: { pullRequest: { id: 'PR_native', mergeQueueEntry: null } } } });
      }
      return send({ data: {} });
    }

    // Workflow contents inspection
    if (req.method === 'GET' && p === `/repos/${fullName}/contents/.github/workflows`) {
      const items = Object.keys(state.workflows).map(name => ({ type: 'file', name, path: `.github/workflows/${name}` }));
      return send(items);
    }
    const wfFileMatch = new RegExp(`^/repos/${fullName}/contents/\\.github/workflows/([^/]+)$`).exec(p);
    if (req.method === 'GET' && wfFileMatch) {
      const name = decodeURIComponent(wfFileMatch[1]);
      if (!Object.prototype.hasOwnProperty.call(state.workflows, name)) return send({ message: 'Not Found' }, 404);
      return send({ name, path: `.github/workflows/${name}`, content: Buffer.from(state.workflows[name], 'utf8').toString('base64') });
    }

    // Git refs, matching-refs, commits, merges, compare
    if (req.method === 'GET' && p === `/repos/${fullName}/git/matching-refs/heads/launchpad-queue/`) {
      const matched = [];
      for (const [branch, shaVal] of state.refs) {
        if (branch.startsWith('launchpad-queue/')) {
          matched.push({ ref: `refs/heads/${branch}`, object: { sha: shaVal } });
        }
      }
      return send(matched);
    }
    const refGetMatch = new RegExp(`^/repos/${fullName}/git/ref/heads/(.+)$`).exec(p);
    if (req.method === 'GET' && refGetMatch) {
      const branch = decodeURIComponent(refGetMatch[1]);
      const shaVal = state.refs.get(branch);
      if (!shaVal) return send({ message: 'Not Found' }, 404);
      return send({ ref: `refs/heads/${branch}`, object: { sha: shaVal } });
    }
    if (req.method === 'POST' && p === `/repos/${fullName}/git/refs`) {
      const refName = String(body.ref || '').replace(/^refs\/heads\//, '');
      if (state.onCreateRef) await state.onCreateRef(refName, String(body.sha).toLowerCase());
      state.refs.set(refName, String(body.sha).toLowerCase());
      return send({ ref: `refs/heads/${refName}`, object: { sha: String(body.sha).toLowerCase() } }, 201);
    }
    const refDelMatch = new RegExp(`^/repos/${fullName}/git/refs/heads/(.+)$`).exec(p);
    if (req.method === 'DELETE' && refDelMatch) {
      const branch = decodeURIComponent(refDelMatch[1]);
      if (state.failDeleteTempBranch && branch.startsWith('launchpad-queue/')) {
        return send({ message: 'Bad Gateway' }, 502);
      }
      state.deletedRefs.push(branch);
      if (!state.refs.has(branch)) return send({ message: 'Reference does not exist' }, 422);
      state.refs.delete(branch);
      res.writeHead(204);
      return res.end();
    }
    if (req.method === 'POST' && p === `/repos/${fullName}/merges`) {
      const baseBranch = String(body.base);
      const baseSha = state.refs.get(baseBranch);
      const headSha = String(body.head).toLowerCase();
      if (!baseSha) return send({ message: 'Base does not exist' }, 404);
      const baseTree = state.commits.get(baseSha)?.tree || baseSha;
      if (state.enforceWorkflowWritePerm && prTouchesWorkflow(headSha)) {
        const auth = String(req.headers.authorization || '').replace(/^(?:Bearer|token)\s+/i, '').trim();
        const tokenPerms = state.tokenPermissions.get(auth);
        if (tokenPerms && tokenPerms.workflows !== 'write') {
          return send({ message: 'refusing to allow a GitHub App to create or update workflow without workflows permission' }, 403);
        }
      }
      if (state.conflictCombos.has(`${baseSha}:${headSha}`) || state.conflictCombos.has(`${baseTree}:${headSha}`)) {
        return send({ message: 'Merge conflict' }, 409);
      }
      const commitSha = hex40(`temp-merge:${baseSha}:${headSha}`);
      const treeSha = deriveTree(baseSha, headSha);
      state.refs.set(baseBranch, commitSha);
      state.commits.set(commitSha, { sha: commitSha, tree: treeSha, date: new Date().toISOString() });
      const hookRes = state.onTempMerge ? await state.onTempMerge({ branch: baseBranch, baseSha, headSha, commitSha, treeSha }) : null;
      return send(hookRes?.omitTree ? { sha: commitSha } : { sha: commitSha, commit: { tree: { sha: treeSha } } }, 201);
    }
    const commitMatch = new RegExp(`^/repos/${fullName}/git/commits/([a-f0-9]{40})$`).exec(p);
    if (req.method === 'GET' && commitMatch) {
      if (state.onCommitRead) await state.onCommitRead(commitMatch[1]);
      if (state.failCommitReadOnce.has(commitMatch[1])) {
        state.failCommitReadOnce.delete(commitMatch[1]);
        return send({ message: 'Bad Gateway' }, 502);
      }
      const c = state.commits.get(commitMatch[1]);
      if (!c) return send({ message: 'Not Found' }, 404);
      return send({
        sha: c.sha,
        tree: c.tree ? { sha: c.tree } : {},
        parents: c.parents || [],
        committer: { date: c.date },
        author: { date: c.date },
      });
    }
    const actionRunMatch = new RegExp(`^/repos/${fullName}/actions/runs/(\\d+)$`).exec(p);
    if (req.method === 'GET' && actionRunMatch) {
      const run = state.actionRuns.get(Number(actionRunMatch[1]));
      if (!run) return send({ message: 'Not Found' }, 404);
      return send(run);
    }
    const compareMatch = new RegExp(`^/repos/${fullName}/compare/([a-f0-9]{40})\\.\\.\\.([a-f0-9]{40})$`).exec(p);
    if (req.method === 'GET' && compareMatch) {
      const baseSha = compareMatch[1];
      const headSha = compareMatch[2];
      // Find PR for headSha to see if its base.sha differs from live baseSha.
      const pr = [...state.prs.values()].find(item => item.head.sha === headSha);
      const behindBy = pr && pr.base.sha !== baseSha ? 1 : 0;
      return send({ status: behindBy ? 'diverged' : 'ahead', behind_by: behindBy, ahead_by: 1 });
    }

    // Check runs & Commit statuses
    const runsMatch = new RegExp(`^/repos/${fullName}/commits/([a-f0-9]{40})/check-runs$`).exec(p);
    if (req.method === 'GET' && runsMatch) {
      if (state.onCheckRunsRead) {
        const override = await state.onCheckRunsRead(runsMatch[1]);
        if (override) return send(override.body, override.status);
      }
      return send({ check_runs: state.checkRunsBySha.get(runsMatch[1]) || [] });
    }
    const statusMatch = new RegExp(`^/repos/${fullName}/commits/([a-f0-9]{40})/status$`).exec(p);
    if (req.method === 'GET' && statusMatch) {
      const allStatuses = state.statusesBySha.get(statusMatch[1]) || [];
      const page = Math.max(1, Number(url.searchParams.get('page') || 1));
      const perPage = Math.max(1, Number(url.searchParams.get('per_page') || 100));
      const statuses = allStatuses.slice((page - 1) * perPage, page * perPage);
      const anyFail = allStatuses.some(s => s.state === 'failure' || s.state === 'error');
      const allOk = allStatuses.length > 0 && allStatuses.every(s => s.state === 'success');
      return send({ state: anyFail ? 'failure' : allOk ? 'success' : 'pending', statuses });
    }

    // Workflow dispatch (mode B reverify)
    const dispatchMatch = new RegExp(`^/repos/${fullName}/actions/workflows/([^/]+)/dispatches$`).exec(p);
    if (req.method === 'POST' && dispatchMatch) {
      state.dispatchCalls.push({ workflow: decodeURIComponent(dispatchMatch[1]), body });
      res.writeHead(204);
      return res.end();
    }

    // Pull requests, files, reviews, merge, comments
    const prFilesMatch = new RegExp(`^/repos/${fullName}/pulls/(\\d+)/files$`).exec(p);
    if (req.method === 'GET' && prFilesMatch) {
      const n = Number(prFilesMatch[1]);
      const allFiles = state.prFiles.get(n) || [];
      const page = Math.max(1, Number(url.searchParams.get('page') || 1));
      const perPage = Math.max(1, Number(url.searchParams.get('per_page') || 100));
      return send(allFiles.slice((page - 1) * perPage, page * perPage));
    }
    const prReviewsMatch = new RegExp(`^/repos/${fullName}/pulls/(\\d+)/reviews$`).exec(p);
    if (req.method === 'GET' && prReviewsMatch) {
      const n = Number(prReviewsMatch[1]);
      return send(state.prReviews.get(n) || []);
    }
    const prMergeMatch = new RegExp(`^/repos/${fullName}/pulls/(\\d+)/merge$`).exec(p);
    if (req.method === 'PUT' && prMergeMatch) {
      const n = Number(prMergeMatch[1]);
      const pr = state.prs.get(n);
      if (!pr) return send({ message: 'Not Found' }, 404);
      if (state.enforceWorkflowWritePerm && prTouchesWorkflow(n)) {
        const auth = String(req.headers.authorization || '').replace(/^(?:Bearer|token)\s+/i, '').trim();
        const tokenPerms = state.tokenPermissions.get(auth);
        if (tokenPerms && tokenPerms.workflows !== 'write') {
          return send({ message: 'refusing to allow a GitHub App to create or update workflow without workflows permission' }, 403);
        }
      }
      if (state.onBeforeMerge) {
        const override = state.onBeforeMerge({ pr, body, state });
        if (override) return send(override.body, override.status);
      }
      state.mergeCalls.push({ prNumber: n, sha: body.sha, merge_method: body.merge_method });
      const liveBaseSha = state.refs.get(pr.base.ref);
      const mergeCommitSha = hex40(`merged:${pr.base.ref}:${liveBaseSha}:${pr.head.sha}:${body.merge_method}`);
      const treeSha = state.forcedMergedTreeByPr.has(n)
        ? state.forcedMergedTreeByPr.get(n)
        : deriveTree(liveBaseSha, pr.head.sha);
      state.refs.set(pr.base.ref, mergeCommitSha);
      state.commits.set(mergeCommitSha, { sha: mergeCommitSha, tree: treeSha, date: new Date(Date.now() + 5000).toISOString() });
      pr.merged = true;
      pr.state = 'closed';
      pr.merge_commit_sha = mergeCommitSha;
      return send({ merged: true, sha: mergeCommitSha, message: 'Pull Request successfully merged' });
    }
    const prMatch = new RegExp(`^/repos/${fullName}/pulls/(\\d+)$`).exec(p);
    if (req.method === 'GET' && prMatch) {
      const pr = state.prs.get(Number(prMatch[1]));
      if (!pr) return send({ message: 'Not Found' }, 404);
      // Dynamically refresh virtual merge_commit_sha against live base when open & mergeable is computed (not null/false).
      if (!pr.merged && pr.mergeable !== null && pr.mergeable !== false && !pr.preserveMergeCommitSha) {
        const liveBaseSha = state.refs.get(pr.base.ref);
        const virtSha = hex40(`pr-${pr.number}-virtual-merge:${liveBaseSha}:${pr.head.sha}`);
        const virtTree = deriveTree(liveBaseSha, pr.head.sha);
        state.commits.set(virtSha, {
          sha: virtSha,
          tree: virtTree,
          parents: [{ sha: liveBaseSha }, { sha: pr.head.sha }],
          date: new Date().toISOString(),
        });
        pr.merge_commit_sha = virtSha;
      }
      return send(pr);
    }
    const commentMatch = new RegExp(`^/repos/${fullName}/issues/(\\d+)/comments$`).exec(p);
    if (req.method === 'GET' && commentMatch) {
      const prNum = Number(commentMatch[1]);
      return send(
        state.comments
          .filter(c => c.prNumber === prNum)
          .map((c, idx) => ({ id: idx + 1, body: c.body })),
      );
    }
    if (req.method === 'POST' && commentMatch) {
      const prNum = Number(commentMatch[1]);
      const auth = String(req.headers.authorization || '').replace(/^(?:Bearer|token)\s+/i, '').trim();
      const tokenPerms = state.tokenPermissions.get(auth);
      // Reproduce real GitHub App runtime behavior: posting a comment on a Pull Request via
      // `POST /issues/{pr}/comments` requires BOTH `issues: write` and `pull_requests: write`.
      if (tokenPerms && state.prs.has(prNum) && (tokenPerms.issues !== 'write' || tokenPerms.pull_requests !== 'write')) {
        return send({ message: 'Resource not accessible by integration' }, 403);
      }
      state.comments.push({ prNumber: prNum, body: body.body });
      return send({ id: state.comments.length, body: body.body, html_url: `https://github.invalid/${fullName}/pull/${prNum}#issuecomment-${state.comments.length}` }, 201);
    }

    return send({ message: 'Not Found' }, 404);
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    state,
    addPr,
    advanceBase,
    fullName,
    repoId,
    defaultBranch,
    initialBaseSha,
  };
}

test('all four merge entry points converge on unified preflight: refuse unknown queue state and .github/workflows/, route native vs platform queue', async t => {
  const gh = await startMockGithub(t, { nativeQueueMode: 'unknown', allowSquashMerge: true });
  const h = await harness(t, undefined, { githubUrl: gh.url, mergeQueue: { automatic: false } });
  const { admin } = await setup(h);
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const acc = await account(admin, { type: 'github_app', app_id: '1', private_key: privateKey, token: undefined });
  const repo = await repository(admin, acc.id, gh.repoId, gh.fullName);
  const sql = h.store.pg.sql;
  await seed(h.store, "UPDATE policies SET capability_ceiling='merge', auto_merge_policy='allow_all' WHERE repository_id=?", repo.id);

  // Prepare normal PR #1 and workflow-modifying PR #2.
  const pr1 = gh.addPr(1, { title: 'Normal change' });
  const pr2 = gh.addPr(2, {
    title: 'Touch workflow',
    files: [{ filename: '.github/workflows/ci.yml', status: 'modified' }],
  });

  // Prepare task for console mergeApi entry (#1 and #2).
  const seedTask = async (taskId, pr) => {
    await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES(?,?,'task.request','running','merge test','{}')", taskId, repo.id);
    const records = new TaskRecords(h.store);
    await records.contract(taskId, { goal: 'ship', scope: ['src'], criteria: ['green'], endpoint: 'reviewable_pull_request' });
    const cand = await records.submit(taskId, [{ kind: 'code', reference: 'ws', version: pr.head.sha, content: { tree_sha: pr.head.sha } }], [], { summary: 'done' });
    await records.decide(taskId, cand.id, cand.revision, { outcome: 'pass', reason: 'ok', gaps: [], residuals: [], core_complete: true, required_evidence_complete: true, acceptable_risk: true, policy_hash: sha256('') }, 'pr_opened');
    await seed(h.store, 'UPDATE tasks SET result=? WHERE id=?', JSON.stringify({ pr_number: pr.number, sha: pr.head.sha }), taskId);
    await seed(h.store, "INSERT INTO bot_pull_requests VALUES(?,?,'1','900',?,'bot/pr',?,?,0)", repo.id, pr.number, repo.id, pr.head.sha, taskId);
  };
  await seedTask('t-pr1', pr1);
  await seedTask('t-pr2', pr2);

  // Prepare Alice personal delegate credentials + permissions for entry #3.
  await createUser(sql, { id: 'p-alice', username: 'alice', passwordHash: 'x', role: 'project_admin' });
  await sql`INSERT INTO external_identities(id,principal_id,provider,host,connector,external_tenant,external_actor,display_name,status,verified_at)
    VALUES ('gh-alice','p-alice','github','github.com','','','10001','alice','active',now())`;
  await sql`INSERT INTO github_installations(ref,github_host,app_id,installation_id,account_id,target_id,target_type,target_login,status,completeness,scope_pending,updated_at)
    VALUES ('inst-1','github.com','1','1',${acc.id},'10','Organization','acme','active','complete',false,now())`;
  await sql`INSERT INTO installation_repositories(installation_ref,repository_id,full_name,owner_id,owner_login,private,present,last_success_at)
    VALUES ('inst-1',${repo.id},${gh.fullName},'10','acme',true,true,now())`;
  await sql`INSERT INTO github_repository_collaborators(installation_ref,repository_id,github_user_id,login,role)
    VALUES ('inst-1',${repo.id},'10001','alice','maintain')`;
  await sql`INSERT INTO personal_github_delegations(id,principal_id,account_id,auth_kind,github_user_id,github_login,app_id,credentials,expires_at,status)
    VALUES ('pd-1','p-alice',${acc.id},'working_app_oauth','10001','alice','1',${h.store.secrets.seal({ access_token: 'ghu_alice' }, 'personal_delegation:pd-1')},now() + interval '2 hours','active')`;
  await savePersonalGitHubPermissions(h.store, 'p-alice', [{ account_id: acc.id, repository_id: repo.id, capability: 'pr.merge', grant_mode: 'interactive' }], 'p-alice');
  await usersChanged(h.store);
  await h.store.directory.changed(['users', 'principals', 'external_identities', 'github_installations', 'installation_repositories']);

  // Prepare enforced approval policy & satisfied evaluation for entry #4 (approval gate auto-enqueue).
  await saveApprovalPolicy(h.store, repo.id, {
    definitions_version: '2026-12-approval-policy-v1',
    mode: 'enforced',
    background: 'test',
    risk_types: [{ id: 'routine', name: 'Routine', description: 'Routine', required_approvals: 0, required_signals: [], auto_enqueue_when_green: true }],
    invariants: [],
    human_decision_triggers: [],
  }, 'admin');
  const seedSatisfiedEval = pr => upsertApprovalGateEvaluation(h.store, repo.id, {
    head_sha: pr.head.sha,
    pr_number: pr.number,
    policy_revision: 1,
    policy_definitions_version: '2026-12-approval-policy-v1',
    mode: 'enforced',
    trigger_source: 'pr_opened',
    outcome: 'satisfied',
    conclusion: 'success',
    required_approvals: 0,
    qualifying_approvals: 0,
    missing_approvals: 0,
    would_auto_enqueue: true,
    platform_floor_triggered: false,
    platform_floor_hits: [],
    matched_risk_types: [],
    signals: [],
    missing_signals: [],
    classifier_error_category: null,
    error_category: null,
    check_run_id: null,
    evaluated_at: new Date().toISOString(),
  });
  for (const pr of [pr1, pr2]) {
    await seedSatisfiedEval(pr);
  }

  const repoRow = copyGet(h.store, 'SELECT * FROM repositories WHERE id=?', repo.id);
  const rolePerms = defaultPermissions('manager', 'controller');
  const callGithubWrite = (prNumber, key) => githubWrite({
    store: h.store,
    repository: repoRow,
    redactor: new Redactor(),
    guard: async () => {},
    apiUrl: gh.url,
    scope: 'task:unified',
    actor: { kind: 'task', role: 'manager', task_id: 'unified' },
    tier: () => githubWriteTier(rolePerms),
  }, { method: 'PUT', path: `/pulls/${prNumber}/merge`, key, body: { merge_method: 'squash' } });
  const personalClient = new PersonalDelegateGitHubClient(h.store, { apiUrl: gh.url });
  const consoleUser = { id: 'admin', role: 'super_admin', repositories: [repo.id] };

  // === 1) Native queue state = UNKNOWN -> ALL 4 entry points MUST fail closed ===
  gh.state.nativeQueueMode = 'unknown';
  const gwUnk = await callGithubWrite(1, 'unk-gw');
  assert.equal(gwUnk.error, 'merge_queue_unknown');
  await assert.rejects(
    () => mergeApi(h.store, consoleUser, 'POST', new URL('http://local/api/tasks/t-pr1/merge'), { expected_sha: pr1.head.sha, merge_method: 'squash' }, gh.url),
    err => err.code === 'merge_queue_unknown',
  );
  await assert.rejects(
    () => personalClient.mergePullRequest({ principalId: 'p-alice', repositoryId: repo.id, pullNumber: 1, expectedHeadSha: pr1.head.sha, mergeMethod: 'squash', triggerMode: 'interactive' }),
    err => err.code === 'merge_queue_unknown',
  );
  const agUnk = await autoEnqueueAfterEvaluation({ store: h.store, repository: repoRow, repositoryId: repo.id, prNumber: 1, headSha: pr1.head.sha, githubUrl: gh.url, log: () => {} });
  assert.deepEqual(agUnk, { enqueued: false, reason: 'merge_queue_unknown' });
  assert.equal(gh.state.mergeCalls.length, 0);

  // === 2) Workflow-modifying PR #2 -> bot/automated paths STILL refuse, while verified human explicit enqueues SUCCEED ===
  gh.state.nativeQueueMode = 'disabled';
  await upsertMergeQueueConfig(h.store, { repositoryId: repo.id, baseBranch: 'main', enabled: true, mergeMethod: 'squash', buildConcurrency: 5, timeoutMinutes: 60, updatedBy: 'admin' });
  await saveRequiredChecks(h.store, repo.id, 'main', [{ check_key: 'check:unit', display_name: 'unit' }], 'admin');

  const gwWf = await callGithubWrite(2, 'wf-gw');
  assert.equal(gwWf.error, 'github_workflow_write_forbidden');
  const agWf = await autoEnqueueAfterEvaluation({ store: h.store, repository: repoRow, repositoryId: repo.id, prNumber: 2, headSha: pr2.head.sha, githubUrl: gh.url, log: () => {} });
  assert.deepEqual(agWf, { enqueued: false, reason: 'workflow_files' });

  // Verified human console & personal-delegate enqueues DO allow workflow-modifying PR #2 into platform queue!
  const consoleWfQueued = await mergeApi(h.store, consoleUser, 'POST', new URL('http://local/api/tasks/t-pr2/merge'), { expected_sha: pr2.head.sha, merge_method: 'squash' }, gh.url);
  assert.equal(consoleWfQueued.status, 'queued');
  assert.equal(consoleWfQueued.via, 'platform_merge_queue');
  const consoleWfCancel = await mergeApi(h.store, consoleUser, 'DELETE', new URL('http://local/api/tasks/t-pr2/merge'), {}, gh.url);
  assert.equal(consoleWfCancel.cancelled, true);

  const pdWfQueued = await personalClient.mergePullRequest({
    principalId: 'p-alice',
    repositoryId: repo.id,
    pullNumber: 2,
    expectedHeadSha: pr2.head.sha,
    mergeMethod: 'squash',
    triggerMode: 'interactive',
  });
  assert.equal(pdWfQueued.enqueued, true);
  assert.match(pdWfQueued.message, /平台合并队列/);
  // Clean up PR #2 from platform queue so section 3 starts cleanly.
  const activePr2 = (await listQueueEntries(h.store, repo.id, 'main')).active.find(e => e.pr_number === 2);
  if (activePr2) {
    await updateQueueEntry(h.store, activePr2.id, repo.id, 'main', { state: 'cancelled', failureCode: 'test_cleanup', finished: true });
  }

  // On a native-queue repo, human personal-delegate enqueue of workflow-modifying PR #2 forwards directly to enqueuePullRequest!
  gh.state.nativeQueueMode = 'enabled';
  const pdWfNative = await personalClient.mergePullRequest({
    principalId: 'p-alice',
    repositoryId: repo.id,
    pullNumber: 2,
    expectedHeadSha: pr2.head.sha,
    mergeMethod: 'squash',
    triggerMode: 'interactive',
  });
  assert.equal(pdWfNative.enqueued, true);
  assert.equal(gh.state.nativeEnqueues.length, 1);
  gh.state.nativeEnqueues.length = 0;
  gh.state.nativeQueueMode = 'disabled';

  // === 3) Native queue DISABLED + Platform queue ENABLED -> github_write, console, personal delegate all route to platform queue ===
  const gwQueued = await callGithubWrite(1, 'plat-gw-1');
  assert.equal(gwQueued.queued, true);
  assert.equal(gwQueued.via, 'platform_merge_queue');
  assert.equal(gwQueued.merge_queue.position, 1);
  const proj1 = await readPrMergeQueueState(h.store, repo.id, 1);
  assert.equal(proj1?.source, 'launchpad');
  assert.equal(proj1?.state, 'queued');

  // Console mergeApi for the same PR #1 returns idempotently queued in platform queue; DELETE cancels it.
  const consoleQueued = await mergeApi(h.store, consoleUser, 'POST', new URL('http://local/api/tasks/t-pr1/merge'), { expected_sha: pr1.head.sha, merge_method: 'squash' }, gh.url);
  assert.equal(consoleQueued.status, 'queued');
  assert.equal(consoleQueued.via, 'platform_merge_queue');
  const consoleCancel = await mergeApi(h.store, consoleUser, 'DELETE', new URL('http://local/api/tasks/t-pr1/merge'), {}, gh.url);
  assert.equal(consoleCancel.cancelled, true);

  // Personal delegate routes PR #1 to platform queue too!
  const pdQueued = await personalClient.mergePullRequest({
    principalId: 'p-alice',
    repositoryId: repo.id,
    pullNumber: 1,
    expectedHeadSha: pr1.head.sha,
    mergeMethod: 'squash',
    triggerMode: 'interactive',
  });
  assert.equal(pdQueued.enqueued, true);
  assert.match(pdQueued.message, /平台合并队列/);

  // Approval gate automatic enqueue (#609 Step 2) routes to platform queue when `allow_all` allows it!
  const pr1Auto = gh.addPr(11, { title: 'Auto-enqueued PR' });
  await seedSatisfiedEval(pr1Auto);
  const agQueued = await autoEnqueueAfterEvaluation({
    store: h.store,
    repository: repoRow,
    repositoryId: repo.id,
    prNumber: 11,
    headSha: pr1Auto.head.sha,
    githubUrl: gh.url,
    log: () => {},
  });
  assert.equal(agQueued.enqueued, true);
  assert.equal(agQueued.position, 2);

  // === 4) Native queue ENABLED -> prioritizes native enqueuePullRequest and records pr_merge_queue_states(source='github_native') ===
  gh.state.nativeQueueMode = 'enabled';
  const pr3 = gh.addPr(3, { title: 'Native queued PR' });
  await seedSatisfiedEval(pr3);
  const gwNative = await callGithubWrite(3, 'native-gw-3');
  assert.equal(gwNative.via, 'merge_queue');
  assert.equal(gh.state.nativeEnqueues.length, 1);
  const proj3 = await readPrMergeQueueState(h.store, repo.id, 3);
  assert.equal(proj3?.source, 'github_native');
  assert.equal(proj3?.state, 'queued');
});

test('merge queue config API enforces required checks, repo allow_*_merge compatibility, workflow triggers, and permissions', async t => {
  const gh = await startMockGithub(t, {
    allowMergeCommit: false,
    allowSquashMerge: true,
    allowRebaseMerge: false,
    workflows: { 'only-main.yml': 'name: Main\non:\n  push:\n    branches: [main]\njobs: {}\n' },
  });
  const h = await harness(t, undefined, { githubUrl: gh.url, mergeQueue: { automatic: false } });
  const { admin } = await setup(h);
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const acc = await account(admin, { type: 'github_app', app_id: '1', private_key: privateKey, token: undefined });
  const repo = await repository(admin, acc.id, gh.repoId, gh.fullName);

  // 1. Refuses enabling with empty required checks.
  const emptyRes = await admin(`/api/repositories/${repo.id}/merge-queue/config`, 'PUT', {
    base_branch: 'main',
    enabled: true,
    merge_method: 'squash',
    required_checks: [],
  });
  assert.equal(emptyRes.status, 422);
  assert.equal(emptyRes.value.error, 'required_checks_empty');

  // 1b. Refuses out-of-range build_concurrency (0 or 101).
  const badConc = await admin(`/api/repositories/${repo.id}/merge-queue/config`, 'PUT', {
    base_branch: 'main',
    enabled: false,
    merge_method: 'squash',
    build_concurrency: 101,
  });
  assert.equal(badConc.status, 400);

  // 2. Refuses enabling with unsupported merge method (rebase disallowed on squash-only repo).
  const badMethod = await admin(`/api/repositories/${repo.id}/merge-queue/config`, 'PUT', {
    base_branch: 'main',
    enabled: true,
    merge_method: 'rebase',
    required_checks: [{ check_key: 'check:unit', display_name: 'unit' }],
  });
  assert.equal(badMethod.status, 422);
  assert.equal(badMethod.value.error, 'merge_method_not_allowed');

  // 3. Refuses enabling temp_branch when no workflow triggers on launchpad-queue/**.
  const noTrigger = await admin(`/api/repositories/${repo.id}/merge-queue/config`, 'PUT', {
    base_branch: 'main',
    enabled: true,
    merge_method: 'squash',
    required_checks: [{ check_key: 'check:unit', display_name: 'unit' }],
  });
  assert.equal(noTrigger.status, 422);
  assert.equal(noTrigger.value.error, 'temp_branch_workflow_trigger_missing');

  // 4. Add workflow trigger -> enabling succeeds with default build_concurrency=5, and custom build_concurrency=8 persists!
  gh.state.workflows['queue.yml'] = 'name: Queue\non:\n  push:\n    branches: ["launchpad-queue/**"]\njobs: {}\n';
  const okDefaultConc = await admin(`/api/repositories/${repo.id}/merge-queue/config`, 'PUT', {
    base_branch: 'main',
    enabled: true,
    merge_method: 'squash',
    timeout_minutes: 45,
    required_checks: [{ check_key: 'check:unit', display_name: 'unit' }],
  });
  assert.equal(okDefaultConc.status, 200);
  assert.equal(okDefaultConc.value.config.enabled, true);
  assert.equal(okDefaultConc.value.config.build_concurrency, 5);
  assert.deepEqual(okDefaultConc.value.validation.matching_workflows, ['queue.yml']);

  const okCustomConc = await admin(`/api/repositories/${repo.id}/merge-queue/config`, 'PUT', {
    base_branch: 'main',
    enabled: true,
    merge_method: 'squash',
    build_concurrency: 8,
    timeout_minutes: 45,
  });
  assert.equal(okCustomConc.status, 200);
  assert.equal(okCustomConc.value.config.build_concurrency, 8);

  // 5. Probe endpoint reports DigitalMate-like repo capabilities cleanly.
  const probed = await admin(`/api/repositories/${repo.id}/merge-queue?base_branch=main&probe=1`);
  assert.equal(probed.status, 200);
  assert.deepEqual(probed.value.probe.allowed_methods, ['squash']);
  assert.equal(probed.value.probe.native_queue_state, 'disabled');
});

test('serial mode (build_concurrency=1): 3-PR queue, incompatible combination eviction, base advance re-verification, and missing-check timeout', async t => {
  const gh = await startMockGithub(t, { allowSquashMerge: true });
  const store = await openStore(':memory:', Buffer.alloc(32, 7));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','bot','bot_account',NULL,?,'now')", store.secrets.seal({ token: 'bot-tok' }, 'account:a'));
  await seed(store, 'INSERT INTO repositories VALUES(?,?,?,?)', gh.repoId, gh.fullName, '10', 'a');
  await seed(store, "INSERT INTO policies(repository_id,enabled,capability_ceiling) VALUES(?,1,'merge')", gh.repoId);

  let fakeNow = Date.now();
  const queue = new PlatformMergeQueueService(store, { githubUrl: gh.url, now: () => fakeNow, pollIntervalMs: 1000, log: () => {} });
  t.after(() => queue.close());

  await upsertMergeQueueConfig(store, {
    repositoryId: gh.repoId, baseBranch: 'main', enabled: true,
    mergeMethod: 'squash', buildConcurrency: 1, timeoutMinutes: 30, updatedBy: 'admin',
  });
  await saveRequiredChecks(store, gh.repoId, 'main', [
    { check_key: 'check:unit', display_name: 'unit' },
    { check_key: 'status:Gate / Merge', display_name: 'Gate / Merge' },
  ], 'admin');

  // Enqueue 3 PRs (#101, #102, #103) at once.
  const pr101 = gh.addPr(101);
  const pr102 = gh.addPr(102);
  const pr103 = gh.addPr(103);
  for (const pr of [pr101, pr102, pr103]) {
    const res = await enqueuePlatformQueueEntry(store, {
      repositoryId: gh.repoId, baseBranch: 'main', prNumber: pr.number, isFork: false,
      lockedHeadSha: pr.head.sha, enqueuedBy: 'user:admin', enqueuedSource: 'console',
    });
    assert.equal(res.ok, true);
  }

  // First tick: ONLY PR #101 enters verifying; #102 and #103 remain strictly queued!
  await queue.tick();
  let listed = await listQueueEntries(store, gh.repoId, 'main');
  assert.deepEqual(listed.active.map(e => [e.pr_number, e.state]), [[101, 'verifying'], [102, 'queued'], [103, 'queued']]);
  const e101 = listed.active[0];
  assert.match(e101.temp_branch, /^launchpad-queue\/main\/pr-101-/);
  assert.equal(gh.state.refs.has(e101.temp_branch), true);

  // Missing status:Gate / Merge (only check:unit passed) -> must stay verifying, NEVER treated as passed!
  gh.state.checkRunsBySha.set(e101.temp_commit_sha, [{ id: 1, name: 'unit', status: 'completed', conclusion: 'success' }]);
  fakeNow += 2000;
  await queue.tick();
  listed = await listQueueEntries(store, gh.repoId, 'main');
  assert.equal(listed.active[0].state, 'verifying');

  // Pass both required checks on PR #101's temp commit -> #101 merges, temp branch deleted, #102 promoted to verifying against NEW main!
  gh.state.statusesBySha.set(e101.temp_commit_sha, [{ context: 'Gate / Merge', state: 'success', updated_at: new Date(fakeNow).toISOString() }]);
  fakeNow += 2000;
  await queue.tick();

  listed = await listQueueEntries(store, gh.repoId, 'main');
  assert.equal(gh.state.prs.get(101).merged, true);
  assert.equal(gh.state.refs.has(e101.temp_branch), false, 'PR #101 temp branch cleaned up after merge');
  assert.equal(listed.active[0].pr_number, 102);
  assert.equal(listed.active[0].state, 'verifying');
  const mainAfter101 = gh.state.refs.get('main');
  assert.equal(listed.active[0].candidate_base_sha, mainAfter101, 'PR #102 verifies against new main after #101 merged');

  // Simulate incompatible PR #102: check:unit FAILS on the combined temp commit -> #102 evicted & temp branch deleted, #103 promoted!
  const e102 = listed.active[0];
  gh.state.checkRunsBySha.set(e102.temp_commit_sha, [{ id: 2, name: 'unit', status: 'completed', conclusion: 'failure' }]);
  gh.state.statusesBySha.set(e102.temp_commit_sha, [{ context: 'Gate / Merge', state: 'success', updated_at: new Date(fakeNow).toISOString() }]);
  fakeNow += 2000;
  await queue.tick();

  listed = await listQueueEntries(store, gh.repoId, 'main');
  const removed102 = listed.recent.find(e => e.pr_number === 102);
  assert.equal(removed102?.state, 'removed');
  assert.equal(removed102?.failure_code, 'required_checks_failed');
  assert.equal(gh.state.refs.has(e102.temp_branch), false, 'PR #102 temp branch cleaned up after failure eviction');
  assert.equal(listed.active[0].pr_number, 103);
  assert.equal(listed.active[0].state, 'verifying');

  // Simulate external direct push to main while PR #103 is verifying -> discards stale temp commit and re-verifies on new main!
  const e103Old = listed.active[0];
  const externalMainSha = hex40('external-direct-push-main');
  gh.advanceBase('main', externalMainSha, new Date(fakeNow).toISOString());
  fakeNow += 2000;
  await queue.tick();
  listed = await listQueueEntries(store, gh.repoId, 'main');
  const e103New = listed.active[0];
  assert.equal(e103New.pr_number, 103);
  assert.equal(e103New.state, 'verifying');
  assert.equal(e103New.candidate_base_sha, externalMainSha);
  assert.notEqual(e103New.temp_commit_sha, e103Old.temp_commit_sha);

  // Pass PR #103 on the new base -> merges cleanly!
  gh.state.checkRunsBySha.set(e103New.temp_commit_sha, [{ id: 3, name: 'unit', status: 'completed', conclusion: 'success' }]);
  gh.state.statusesBySha.set(e103New.temp_commit_sha, [{ context: 'Gate / Merge', state: 'success', updated_at: new Date(fakeNow).toISOString() }]);
  fakeNow += 2000;
  await queue.tick();
  assert.equal(gh.state.prs.get(103).merged, true);
  assert.equal((await listQueueEntries(store, gh.repoId, 'main')).active.length, 0);

  // Missing required check timeout test: PR #104 never reports checks -> evicted after 30 minutes!
  const pr104 = gh.addPr(104);
  await enqueuePlatformQueueEntry(store, {
    repositoryId: gh.repoId, baseBranch: 'main', prNumber: 104, isFork: false,
    lockedHeadSha: pr104.head.sha, enqueuedBy: 'user:admin', enqueuedSource: 'console',
  });
  await queue.tick();
  const e104 = (await listQueueEntries(store, gh.repoId, 'main')).active[0];
  assert.equal(e104.state, 'verifying');
  fakeNow += 31 * 60_000;
  await queue.tick();
  const afterTimeout = await listQueueEntries(store, gh.repoId, 'main');
  assert.equal(afterTimeout.active.length, 0);
  const removed104 = afterTimeout.recent.find(e => e.pr_number === 104);
  assert.equal(removed104?.failure_code, 'verification_timeout');
  assert.equal(gh.state.refs.has(e104.temp_branch), false);
});

test('speculative parallel verification (build_concurrency=3): stacked temp branches, out-of-order green zero-rerun cascade merge, innocent-child protection, middle eviction, and human workflow/+3000-file PRs', async t => {
  const gh = await startMockGithub(t, { allowMergeCommit: false, allowSquashMerge: true, allowRebaseMerge: false, enforceWorkflowWritePerm: true });
  const h = await harness(t, undefined, { githubUrl: gh.url, mergeQueue: { automatic: false } });
  const { admin } = await setup(h);
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const acc = await account(admin, { type: 'github_app', app_id: '1', private_key: privateKey, token: undefined });
  const repo = await repository(admin, acc.id, gh.repoId, gh.fullName);
  const sql = h.store.pg.sql;
  await seed(h.store, "UPDATE policies SET capability_ceiling='merge', auto_merge_policy='allow_all' WHERE repository_id=?", repo.id);
  await sql`INSERT INTO github_installations(ref,github_host,app_id,installation_id,account_id,target_id,target_type,target_login,status,completeness,scope_pending,updated_at)
    VALUES ('inst-spec','github.com','1','1',${acc.id},'10','Organization','acme','active','complete',false,now())`;
  await sql`INSERT INTO installation_repositories(installation_ref,repository_id,full_name,owner_id,owner_login,private,present,last_success_at)
    VALUES ('inst-spec',${repo.id},${gh.fullName},'10','acme',true,true,now())`;
  await sql`INSERT INTO github_repository_collaborators(installation_ref,repository_id,github_user_id,login,role)
    VALUES ('inst-spec',${repo.id},'8001','maint-alice','maintain')`;
  await h.store.directory.changed(['github_installations', 'installation_repositories']);

  let fakeNow = Date.now();
  const queue = new PlatformMergeQueueService(h.store, { githubUrl: gh.url, now: () => fakeNow, pollIntervalMs: 1000, automatic: false, log: () => {} });
  t.after(() => queue.close());

  await upsertMergeQueueConfig(h.store, {
    repositoryId: repo.id, baseBranch: 'main', enabled: true,
    mergeMethod: 'squash', buildConcurrency: 3, timeoutMinutes: 60, updatedBy: 'admin',
  });
  await saveRequiredChecks(h.store, repo.id, 'main', [
    { check_key: 'status:Gate / Merge', display_name: 'Gate / Merge' },
    { check_key: 'check:unit', display_name: 'unit' },
  ], 'admin');

  const passChecks = sha => {
    gh.state.statusesBySha.set(sha, [{ context: 'Gate / Merge', state: 'success', updated_at: new Date(fakeNow).toISOString() }]);
    gh.state.checkRunsBySha.set(sha, [{ id: Math.floor(Math.random() * 1e6), name: 'unit', status: 'completed', conclusion: 'success', completed_at: new Date(fakeNow).toISOString() }]);
  };
  const failChecks = sha => {
    gh.state.statusesBySha.set(sha, [{ context: 'Gate / Merge', state: 'failure', updated_at: new Date(fakeNow).toISOString() }]);
    gh.state.checkRunsBySha.set(sha, [{ id: Math.floor(Math.random() * 1e6), name: 'unit', status: 'completed', conclusion: 'failure', completed_at: new Date(fakeNow).toISOString() }]);
  };

  // === Scenario A: 4 PRs queued with build_concurrency=3 -> first 3 stack in parallel, out-of-order green merges with ZERO re-runs! ===
  const pr401 = gh.addPr(401);
  const pr402 = gh.addPr(402);
  const pr403 = gh.addPr(403);
  const pr404 = gh.addPr(404);
  for (const pr of [pr401, pr402, pr403, pr404]) {
    const res = await enqueuePlatformQueueEntry(h.store, {
      repositoryId: repo.id, baseBranch: 'main', prNumber: pr.number, isFork: false,
      lockedHeadSha: pr.head.sha, enqueuedBy: 'user:admin', enqueuedSource: 'api',
    });
    assert.equal(res.ok, true);
  }

  const tempMergeCountBeforeA = gh.state.calls.filter(c => c.method === 'POST' && c.path.endsWith('/merges')).length;
  await queue.tick();
  let listed = await listQueueEntries(h.store, repo.id, 'main');
  assert.deepEqual(
    listed.active.map(e => [e.pr_number, e.state]),
    [[401, 'verifying'], [402, 'verifying'], [403, 'verifying'], [404, 'queued']],
    'first 3 PRs enter verifying in parallel while 4th waits queued',
  );
  const [e401, e402, e403] = listed.active;
  assert.equal(e401.speculative_parent_entry_id, null);
  assert.equal(e402.speculative_parent_entry_id, e401.id);
  assert.equal(e402.base_tree_sha, e401.verified_tree_sha);
  assert.equal(e403.speculative_parent_entry_id, e402.id);
  assert.equal(e403.base_tree_sha, e402.verified_tree_sha);

  // PR #402 and PR #403 finish CI BEFORE PR #401 -> both mark checks_passed=true and wait in strict FIFO order!
  passChecks(e402.temp_commit_sha);
  passChecks(e403.temp_commit_sha);
  fakeNow += 2000;
  await queue.tick();
  listed = await listQueueEntries(h.store, repo.id, 'main');
  assert.equal(gh.state.prs.get(401).merged, false);
  assert.equal(gh.state.prs.get(402).merged, false, 'PR #402 must wait for head PR #401');
  assert.equal(gh.state.prs.get(403).merged, false, 'PR #403 must wait for PR #401 & #402');
  assert.equal(listed.active[0].checks_passed, false);
  assert.equal(listed.active[1].checks_passed, true);
  assert.equal(listed.active[2].checks_passed, true);

  // Now PR #401 passes CI -> single tick merges #401, promotes & merges #402 and #403 with ZERO re-runs, and starts verifying #404 on M3!
  passChecks(e401.temp_commit_sha);
  fakeNow += 2000;
  await queue.tick();
  assert.deepEqual(gh.state.mergeCalls.slice(0, 3).map(c => c.prNumber), [401, 402, 403], 'FIFO merge order preserved');
  const tempMergeCountAfterA = gh.state.calls.filter(c => c.method === 'POST' && c.path.endsWith('/merges')).length;
  assert.equal(tempMergeCountAfterA - tempMergeCountBeforeA, 4, 'only 4 total temp merges (#401, #402, #403, then #404) — ZERO re-runs for #402/#403!');
  assert.equal((await readMergeQueueConfig(h.store, repo.id, 'main'))?.paused, false, 'all tree hashes matched cleanly');
  for (const br of [e401.temp_branch, e402.temp_branch, e403.temp_branch]) {
    assert.equal(gh.state.refs.has(br), false, `temp branch ${br} cleaned up`);
  }
  listed = await listQueueEntries(h.store, repo.id, 'main');
  assert.equal(listed.active.length, 1);
  assert.equal(listed.active[0].pr_number, 404);
  assert.equal(listed.active[0].state, 'verifying');
  assert.equal(listed.active[0].speculative_parent_entry_id, null);
  passChecks(listed.active[0].temp_commit_sha);
  fakeNow += 2000;
  await queue.tick();
  assert.equal(gh.state.prs.get(404).merged, true);

  // === Scenario B: Innocent-child protection on CI failure + cascade rebuild ===
  const pr411 = gh.addPr(411);
  const pr412 = gh.addPr(412);
  for (const pr of [pr411, pr412]) {
    await enqueuePlatformQueueEntry(h.store, {
      repositoryId: repo.id, baseBranch: 'main', prNumber: pr.number, isFork: false,
      lockedHeadSha: pr.head.sha, enqueuedBy: 'user:admin', enqueuedSource: 'api',
    });
  }
  await queue.tick();
  listed = await listQueueEntries(h.store, repo.id, 'main');
  const [e411, e412Before] = listed.active;
  assert.equal(e412Before.speculative_parent_entry_id, e411.id);

  // Child #412 fails CI BEFORE parent #411 finishes -> #412 MUST NOT be falsely evicted!
  failChecks(e412Before.temp_commit_sha);
  fakeNow += 2000;
  await queue.tick();
  listed = await listQueueEntries(h.store, repo.id, 'main');
  assert.deepEqual(listed.active.map(e => [e.pr_number, e.state]), [[411, 'verifying'], [412, 'verifying']], 'child must NOT be evicted while parent is unverified');

  // Now parent #411 fails -> #411 evicted, #412 invalidated & rebuilt cleanly on main (no parent), passes, and merges!
  failChecks(e411.temp_commit_sha);
  fakeNow += 2000;
  await queue.tick();
  listed = await listQueueEntries(h.store, repo.id, 'main');
  assert.equal(listed.recent.find(e => e.pr_number === 411)?.failure_code, 'required_checks_failed');
  assert.equal(listed.active.length, 1);
  const e412Rebuilt = listed.active[0];
  assert.equal(e412Rebuilt.pr_number, 412);
  assert.equal(e412Rebuilt.state, 'verifying');
  assert.equal(e412Rebuilt.speculative_parent_entry_id, null);
  assert.notEqual(e412Rebuilt.temp_commit_sha, e412Before.temp_commit_sha, '#412 rebuilt cleanly on main');
  passChecks(e412Rebuilt.temp_commit_sha);
  fakeNow += 2000;
  await queue.tick();
  assert.equal(gh.state.prs.get(412).merged, true);

  // === Scenario C: Innocent-child protection on merge conflict with unverified ancestor + zero thrash ===
  const pr421 = gh.addPr(421);
  const pr422 = gh.addPr(422);
  const mainBefore421 = gh.state.refs.get('main');
  const tree421 = hex40(`tree:${gh.state.commits.get(mainBefore421).tree}+${pr421.head.sha}`);
  // PR #422 conflicts ONLY with PR #421's combined tree, NOT with clean main!
  gh.state.conflictCombos.add(`${tree421}:${pr422.head.sha}`);
  for (const pr of [pr421, pr422]) {
    await enqueuePlatformQueueEntry(h.store, {
      repositoryId: repo.id, baseBranch: 'main', prNumber: pr.number, isFork: false,
      lockedHeadSha: pr.head.sha, enqueuedBy: 'user:admin', enqueuedSource: 'api',
    });
  }
  await queue.tick();
  listed = await listQueueEntries(h.store, repo.id, 'main');
  assert.deepEqual(listed.active.map(e => [e.pr_number, e.state]), [[421, 'verifying'], [422, 'queued']], 'PR #422 waits queued instead of being falsely evicted while #421 is unverified');

  // Second tick while #421 is still pending MUST NOT call POST /merges again (no thrashing).
  const mergesBeforeIdleTick = gh.state.calls.filter(c => c.method === 'POST' && c.path.endsWith('/merges')).length;
  fakeNow += 2000;
  await queue.tick();
  const mergesAfterIdleTick = gh.state.calls.filter(c => c.method === 'POST' && c.path.endsWith('/merges')).length;
  assert.equal(mergesAfterIdleTick, mergesBeforeIdleTick, 'deferred conflict child must not thrash POST /merges while ancestor is unchanged');

  // #421 fails CI -> evicted -> #422 immediately builds cleanly on main (no conflict!) and merges!
  failChecks(listed.active[0].temp_commit_sha);
  fakeNow += 2000;
  await queue.tick();
  listed = await listQueueEntries(h.store, repo.id, 'main');
  assert.equal(listed.active[0]?.pr_number, 422);
  assert.equal(listed.active[0]?.state, 'verifying');
  passChecks(listed.active[0].temp_commit_sha);
  fakeNow += 2000;
  await queue.tick();
  assert.equal(gh.state.prs.get(422).merged, true);

  // === Scenario D: Middle PR eviction leaves earlier PR untouched and rebuilds only downstream ===
  const pr431 = gh.addPr(431);
  const pr432 = gh.addPr(432);
  const pr433 = gh.addPr(433);
  for (const pr of [pr431, pr432, pr433]) {
    await enqueuePlatformQueueEntry(h.store, {
      repositoryId: repo.id, baseBranch: 'main', prNumber: pr.number, isFork: false,
      lockedHeadSha: pr.head.sha, enqueuedBy: 'user:admin', enqueuedSource: 'api',
    });
  }
  await queue.tick();
  listed = await listQueueEntries(h.store, repo.id, 'main');
  const [e431, e432, e433Before] = listed.active;
  // Evict middle #432 via /dequeue -> #431 stays verifying untouched, #433 invalidates & rebuilds directly on #431!
  await queue.evictEntry(e432, 'cancelled_by_user', '管理员移出中间 PR', 'cancelled');
  await queue.tick();
  listed = await listQueueEntries(h.store, repo.id, 'main');
  assert.equal(listed.active.length, 2);
  assert.equal(listed.active[0].id, e431.id);
  assert.equal(listed.active[0].temp_commit_sha, e431.temp_commit_sha, 'head PR #431 unaffected by middle eviction');
  assert.equal(listed.active[1].pr_number, 433);
  assert.equal(listed.active[1].speculative_parent_entry_id, e431.id);
  assert.notEqual(listed.active[1].temp_commit_sha, e433Before.temp_commit_sha, 'downstream #433 rebuilt without #432');
  passChecks(listed.active[0].temp_commit_sha);
  passChecks(listed.active[1].temp_commit_sha);
  fakeNow += 2000;
  await queue.tick();
  assert.equal(gh.state.prs.get(431).merged, true);
  assert.equal(gh.state.prs.get(433).merged, true);

  // === Scenario E: Human explicit workflow-modifying PR + >3000-file PR pass verification & auto-merge with optional `workflows: write` ===
  const pr441 = gh.addPr(441, {
    title: 'Human reviewed workflow update',
    files: [{ filename: '.github/workflows/ci.yml', status: 'modified' }],
  });
  const manyFiles = Array.from({ length: 3005 }, (_, i) => ({ filename: `src/generated/file-${i}.ts`, status: 'added' }));
  const pr442 = gh.addPr(442, { title: 'Human reviewed large refactor (>3000 files)', files: manyFiles });

  const commentPayload = (prNumber, commentId, body) => ({
    action: 'created',
    issue: { number: prNumber, pull_request: { url: `https://github.invalid/${gh.fullName}/pulls/${prNumber}` } },
    comment: { id: commentId, body, user: { id: 8001, login: 'maint-alice', type: 'User' } },
  });
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(441, 44101, '/enqueue'));
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(442, 44201, '/enqueue'));

  // Both human-enqueued PRs enter verifying in parallel (mock enforces workflows:write on POST /merges & PUT /merge!).
  await queue.tick();
  listed = await listQueueEntries(h.store, repo.id, 'main');
  assert.deepEqual(listed.active.map(e => [e.pr_number, e.state]), [[441, 'verifying'], [442, 'verifying']]);
  passChecks(listed.active[0].temp_commit_sha);
  passChecks(listed.active[1].temp_commit_sha);
  fakeNow += 2000;
  await queue.tick();
  assert.equal(gh.state.prs.get(441).merged, true, 'human-enqueued workflow PR auto-merged via optional workflows:write');
  assert.equal(gh.state.prs.get(442).merged, true, 'human-enqueued >3000-file PR auto-merged without false block');
  assert.equal((await readMergeQueueConfig(h.store, repo.id, 'main'))?.paused, false);
});

test('speculative hardening: CAS blocks stacking on concurrently evicted ancestor (before claim & mid-prepare), transient 405 merge retries cleanly, and quota-safe polling respects next_poll_at', async t => {
  const gh = await startMockGithub(t, { allowMergeCommit: false, allowSquashMerge: true, allowRebaseMerge: false });
  const h = await harness(t, undefined, { githubUrl: gh.url, mergeQueue: { automatic: false } });
  const { admin } = await setup(h);
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const acc = await account(admin, { type: 'github_app', app_id: '1', private_key: privateKey, token: undefined });
  const repo = await repository(admin, acc.id, gh.repoId, gh.fullName);
  await seed(h.store, "UPDATE policies SET capability_ceiling='merge', auto_merge_policy='allow_all' WHERE repository_id=?", repo.id);

  let fakeNow = Date.now();
  const queue = new PlatformMergeQueueService(h.store, {
    githubUrl: gh.url,
    now: () => fakeNow,
    pollIntervalMs: 1000,
    verifyPollIntervalMs: 60_000,
    merge405RetryDelaysMs: [2000, 4000, 8000],
    automatic: false,
    log: () => {},
  });
  t.after(() => queue.close());

  await upsertMergeQueueConfig(h.store, {
    repositoryId: repo.id, baseBranch: 'main', enabled: true,
    mergeMethod: 'squash', buildConcurrency: 3, timeoutMinutes: 60, updatedBy: 'admin',
  });
  await saveRequiredChecks(h.store, repo.id, 'main', [{ check_key: 'check:unit', display_name: 'unit' }], 'admin');

  const passUnit = sha => {
    gh.state.checkRunsBySha.set(sha, [{ id: Math.floor(Math.random() * 1e6), name: 'unit', status: 'completed', conclusion: 'success', completed_at: new Date(fakeNow).toISOString() }]);
  };
  const enqueuePr = async pr => {
    const res = await enqueuePlatformQueueEntry(h.store, {
      repositoryId: repo.id, baseBranch: 'main', prNumber: pr.number, isFork: false,
      lockedHeadSha: pr.head.sha, enqueuedBy: 'user:admin', enqueuedSource: 'api',
    });
    assert.equal(res.ok, true);
    return res.entry;
  };

  // === Regression 1a: Evicting middle PR #502 during its check-run read MUST NOT allow #503 to stack onto #502 ===
  const pr501 = gh.addPr(501);
  const pr502 = gh.addPr(502);
  await enqueuePr(pr501);
  await enqueuePr(pr502);
  await queue.tick();
  let listed = await listQueueEntries(h.store, repo.id, 'main');
  const [e501, e502] = listed.active;
  assert.equal(e502.speculative_parent_entry_id, e501.id);

  // Queue #503 and advance clock so #502 is due in Phase C right before Phase D attempts to claim #503!
  const pr503 = gh.addPr(503);
  await enqueuePr(pr503);
  fakeNow += 61_000;
  let firedSync502 = false;
  gh.state.onCheckRunsRead = async sha => {
    if (!firedSync502 && sha === e502.temp_commit_sha) {
      firedSync502 = true;
      await queue.handleWebhook(repo.id, 'pull_request', {
        action: 'synchronize',
        pull_request: { number: 502, head: { sha: hex40('pr-502-new-head') }, base: { ref: 'main' } },
      });
    }
    return null;
  };
  await queue.tick();
  gh.state.onCheckRunsRead = null;
  assert.equal(firedSync502, true);

  listed = await listQueueEntries(h.store, repo.id, 'main');
  assert.deepEqual(listed.active.map(e => [e.pr_number, e.state]), [[501, 'verifying'], [503, 'verifying']]);
  assert.equal(listed.active[1].speculative_parent_entry_id, e501.id, 'PR #503 MUST stack on live #501, NEVER evicted #502');
  assert.equal(listed.active[1].base_tree_sha, e501.verified_tree_sha);
  passUnit(listed.active[0].temp_commit_sha);
  passUnit(listed.active[1].temp_commit_sha);
  fakeNow += 61_000;
  await queue.tick();
  assert.equal(gh.state.prs.get(501).merged, true);
  assert.equal(gh.state.prs.get(503).merged, true);
  assert.equal((await readMergeQueueConfig(h.store, repo.id, 'main'))?.paused, false, 'zero tree_hash_mismatch when #502 evicted before #503 claim');

  // === Regression 1b: Evicting parent #504 WHILE child #505's POST /merges is in flight MUST NOT write stale verifying ===
  const pr504 = gh.addPr(504);
  const pr505 = gh.addPr(505);
  await enqueuePr(pr504);
  await queue.tick();
  const e504 = (await listQueueEntries(h.store, repo.id, 'main')).active[0];
  assert.equal(e504.state, 'verifying');
  await enqueuePr(pr505);

  let evictedDuringPrepare = false;
  let staleTempBranch505 = null;
  let staleCommitSha505 = null;
  gh.state.onTempMerge = async ({ branch, headSha, commitSha }) => {
    if (!evictedDuringPrepare && headSha === pr505.head.sha) {
      staleTempBranch505 = branch;
      staleCommitSha505 = commitSha;
      return { omitTree: true };
    }
    return null;
  };
  gh.state.onCommitRead = async sha => {
    if (!evictedDuringPrepare && staleCommitSha505 && sha === staleCommitSha505) {
      evictedDuringPrepare = true;
      await queue.evictEntry(e504, 'cancelled_by_user', 'mid-prepare parent cancel', 'cancelled');
    }
  };
  await queue.tick();
  gh.state.onTempMerge = null;
  gh.state.onCommitRead = null;
  assert.equal(evictedDuringPrepare, true);
  listed = await listQueueEntries(h.store, repo.id, 'main');
  assert.equal(listed.active.length, 1);
  assert.equal(listed.active[0].pr_number, 505);
  assert.equal(listed.active[0].state, 'verifying');
  assert.equal(listed.active[0].speculative_parent_entry_id, null, 'rebuilt #505 has detached head lineage (NOT evicted #504)');
  assert.notEqual(listed.active[0].temp_commit_sha, staleCommitSha505, 'stale stacked commit rejected by CAS and rebuilt cleanly on main');
  assert.ok(staleTempBranch505);
  // Passing checks on the rebuilt clean #505 merges cleanly with ZERO tree mismatch!
  passUnit(listed.active[0].temp_commit_sha);
  fakeNow += 61_000;
  await queue.tick();
  assert.equal(gh.state.prs.get(505).merged, true);
  assert.equal((await readMergeQueueConfig(h.store, repo.id, 'main'))?.paused, false);

  // Defense-in-depth: promoteHeadToMerging refuses an entry whose speculative_parent_entry_id is non-null.
  const { promoteHeadToMerging } = await import('../../../../dist/merge-queue/storage.js');
  const prOrphan = gh.addPr(506);
  const eOrphan = await enqueuePr(prOrphan);
  await updateQueueEntry(h.store, eOrphan.id, repo.id, 'main', {
    state: 'verifying',
    speculativeParentEntryId: 'dead-parent-id',
    checksPassed: true,
  });
  assert.equal(await promoteHeadToMerging(h.store, eOrphan.id, repo.id, 'main'), null, 'promoteHeadToMerging must refuse non-null speculative_parent_entry_id');
  await queue.evictEntry(eOrphan, 'test_cleanup', 'cleanup', 'cancelled');

  // === Regression 2: Back-to-back transient HTTP 405 "Base branch was modified" keeps entry in merging & retries ===
  const pr511 = gh.addPr(511);
  const pr512 = gh.addPr(512);
  await enqueuePr(pr511);
  await enqueuePr(pr512);
  await queue.tick();
  listed = await listQueueEntries(h.store, repo.id, 'main');
  passUnit(listed.active[0].temp_commit_sha);
  passUnit(listed.active[1].temp_commit_sha);

  let pr512MergeAttempts = 0;
  gh.state.onBeforeMerge = ({ pr }) => {
    if (pr.number === 512) {
      pr512MergeAttempts++;
      if (pr512MergeAttempts === 1) {
        return { status: 405, body: { message: 'Base branch was modified. Review and try the merge again.' } };
      }
    }
    return null;
  };
  fakeNow += 61_000;
  await queue.tick();
  assert.equal(gh.state.prs.get(511).merged, true);
  assert.equal(gh.state.prs.get(512).merged, false);
  assert.equal(pr512MergeAttempts, 1);
  listed = await listQueueEntries(h.store, repo.id, 'main');
  assert.equal(listed.active.length, 1);
  assert.equal(listed.active[0].pr_number, 512);
  assert.equal(listed.active[0].state, 'merging', 'single transient 405 must keep PR #512 in merging instead of evicting');

  // Calling tick BEFORE backoff elapses (only +500ms < 2000ms) makes zero extra merge attempts.
  fakeNow += 500;
  await queue.tick();
  assert.equal(pr512MergeAttempts, 1, 'backoff respected before retry');

  // Advance past 2000ms backoff -> second attempt succeeds and merges cleanly!
  fakeNow += 2500;
  await queue.tick();
  gh.state.onBeforeMerge = null;
  assert.equal(pr512MergeAttempts, 2);
  assert.equal(gh.state.prs.get(512).merged, true, 'PR #512 merged on bounded 405 retry');
  assert.equal((await readMergeQueueConfig(h.store, repo.id, 'main'))?.paused, false);

  // Exhausted 405 (4 consecutive 405s) on PR #513 eventually evicts cleanly as merge_rejected.
  const pr513 = gh.addPr(513);
  await enqueuePr(pr513);
  await queue.tick();
  passUnit((await listQueueEntries(h.store, repo.id, 'main')).active[0].temp_commit_sha);
  let pr513MergeAttempts = 0;
  gh.state.onBeforeMerge = ({ pr }) => {
    if (pr.number === 513) {
      pr513MergeAttempts++;
      return { status: 405, body: { message: 'Base branch was modified. Review and try the merge again.' } };
    }
    return null;
  };
  fakeNow += 61_000;
  await queue.tick(); // attempt 1 -> backoff 2s
  fakeNow += 3_000;
  await queue.tick(); // attempt 2 -> backoff 4s
  fakeNow += 5_000;
  await queue.tick(); // attempt 3 -> backoff 8s
  fakeNow += 9_000;
  await queue.tick(); // attempt 4 -> exhausted -> evicted!
  gh.state.onBeforeMerge = null;
  assert.equal(pr513MergeAttempts, 4);
  const removed513 = (await listQueueEntries(h.store, repo.id, 'main')).recent.find(e => e.pr_number === 513);
  assert.equal(removed513?.state, 'removed');
  assert.equal(removed513?.failure_code, 'merge_rejected');

  // === Regression 3: Quota-safe polling at build_concurrency=5 (0 idle calls, webhook checks ONLY matching PR, 1 shared token on fallback poll) ===
  await upsertMergeQueueConfig(h.store, {
    repositoryId: repo.id, baseBranch: 'main', enabled: true,
    mergeMethod: 'squash', buildConcurrency: 5, timeoutMinutes: 60, updatedBy: 'admin',
  });
  for (let n = 521; n <= 526; n++) {
    await enqueuePr(gh.addPr(n));
  }
  await queue.tick();
  listed = await listQueueEntries(h.store, repo.id, 'main');
  assert.equal(listed.active.filter(e => e.state === 'verifying').length, 5);
  assert.equal(listed.active.filter(e => e.state === 'queued').length, 1);

  // 3a) Idle tick with all verifying next_poll_at in future + 1 queued entry behind full window -> ZERO GitHub calls!
  const callsBeforeIdle = gh.state.calls.length;
  await queue.tick();
  assert.equal(gh.state.calls.length - callsBeforeIdle, 0, 'full window with future next_poll_at must make ZERO GitHub requests');

  // 3b) Check webhook for ONLY PR #523 wakes ONLY #523 (never polls #521/#522/#524/#525) using 1 single installation token!
  const e523 = listed.active.find(e => e.pr_number === 523);
  passUnit(e523.temp_commit_sha);
  await queue.handleWebhook(repo.id, 'check_run', {
    action: 'completed',
    check_run: { head_sha: e523.temp_commit_sha, conclusion: 'success', check_suite: { head_branch: e523.temp_branch } },
  });
  const callsBeforeWebhookTick = gh.state.calls.length;
  await queue.tick();
  const webhookCalls = gh.state.calls.slice(callsBeforeWebhookTick);
  const webhookTokenMints = webhookCalls.filter(c => c.method === 'POST' && c.path.endsWith('/access_tokens')).length;
  const webhookCheckRunReads = webhookCalls.filter(c => c.method === 'GET' && c.path.endsWith('/check-runs')).map(c => c.path);
  assert.equal(webhookTokenMints, 1, 'webhook wake must mint at most 1 installation token');
  assert.deepEqual(webhookCheckRunReads, [`/repos/${gh.fullName}/commits/${e523.temp_commit_sha}/check-runs`], 'only the matching PR temp commit should be polled');
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.find(e => e.pr_number === 523)?.checks_passed, true);

  // 3c) Fallback poll after 60s reuses ONE single installation token across all remaining unfinished verifying entries!
  fakeNow += 61_000;
  const callsBeforeFallback = gh.state.calls.length;
  await queue.tick();
  const fallbackCalls = gh.state.calls.slice(callsBeforeFallback);
  const fallbackTokenMints = fallbackCalls.filter(c => c.method === 'POST' && c.path.endsWith('/access_tokens')).length;
  const fallbackCheckRunReads = fallbackCalls.filter(c => c.method === 'GET' && c.path.endsWith('/check-runs')).length;
  assert.equal(fallbackTokenMints, 1, 'fallback poll across all unfinished verifying entries must reuse ONE installation token');
  assert.equal(fallbackCheckRunReads, 4, 'only the 4 unfinished verifying entries (excluding already-passed #523) are polled');
});

test('Fork PR security: requires human maintainer exact-SHA approval, evicts immediately on new push / draft / approval dismissal', async t => {
  const gh = await startMockGithub(t, { allowSquashMerge: true });
  const store = await openStore(':memory:', Buffer.alloc(32, 9));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','bot','bot_account',NULL,?,'now')", store.secrets.seal({ token: 'bot-tok' }, 'account:a'));
  await seed(store, 'INSERT INTO repositories VALUES(?,?,?,?)', gh.repoId, gh.fullName, '10', 'a');
  await seed(store, "INSERT INTO policies(repository_id,enabled,capability_ceiling,auto_merge_policy) VALUES(?,1,'merge','allow_all')", gh.repoId);
  await seed(store, "INSERT INTO github_repository_collaborators(installation_ref,repository_id,github_user_id,login,role) VALUES('i',?,'501','maint','write'),('i',?,'502','reader','read')", gh.repoId, gh.repoId);

  const queue = new PlatformMergeQueueService(store, { githubUrl: gh.url, pollIntervalMs: 1000, log: () => {} });
  t.after(() => queue.close());

  await upsertMergeQueueConfig(store, {
    repositoryId: gh.repoId, baseBranch: 'main', enabled: true,
    mergeMethod: 'squash', buildConcurrency: 1, timeoutMinutes: 60, updatedBy: 'admin',
  });
  await saveRequiredChecks(store, gh.repoId, 'main', [{ check_key: 'check:unit', display_name: 'unit' }], 'admin');

  const forkPr = gh.addPr(501, { isFork: true, title: 'External fork fix' });
  const repoRow = copyGet(store, 'SELECT * FROM repositories WHERE id=?', gh.repoId);
  const rolePerms = defaultPermissions('manager', 'controller');
  const writeMerge = key => githubWrite({
    store, repository: repoRow, redactor: new Redactor(), guard: async () => {}, apiUrl: gh.url,
    scope: 'task:fork', actor: { kind: 'task', role: 'manager', task_id: 'fork' },
    tier: () => githubWriteTier(rolePerms),
  }, { method: 'PUT', path: '/pulls/501/merge', key, body: { merge_method: 'squash' } });

  // 1. Unapproved Fork PR -> refused!
  const unapproved = await writeMerge('fork-1');
  assert.equal(unapproved.error, 'fork_pr_maintainer_approval_required');

  // 2. Approved by read-only user -> still refused!
  gh.state.prReviews.set(501, [{ user: { id: 502, login: 'reader', type: 'User' }, state: 'APPROVED', commit_id: forkPr.head.sha }]);
  const readerApproved = await writeMerge('fork-2');
  assert.equal(readerApproved.error, 'fork_pr_maintainer_approval_required');

  // 3. Approved by human maintainer on an OLD commit SHA -> still refused!
  gh.state.prReviews.set(501, [{ user: { id: 501, login: 'maint', type: 'User' }, state: 'APPROVED', commit_id: hex40('old-sha') }]);
  const oldShaApproved = await writeMerge('fork-3');
  assert.equal(oldShaApproved.error, 'fork_pr_maintainer_approval_required');

  // 4. Approved by human maintainer on EXACT head_sha -> enters platform queue and verifies!
  gh.state.prReviews.set(501, [{ user: { id: 501, login: 'maint', type: 'User' }, state: 'APPROVED', commit_id: forkPr.head.sha }]);
  const accepted = await writeMerge('fork-4');
  assert.equal(accepted.queued, true);
  assert.equal(accepted.via, 'platform_merge_queue');
  await queue.tick();
  let e501 = (await listQueueEntries(store, gh.repoId, 'main')).active[0];
  assert.equal(e501.state, 'verifying');
  assert.equal(e501.is_fork, true);
  assert.equal(gh.state.refs.has(e501.temp_branch), true);

  // 5. Maintainer dismisses review via webhook -> immediately evicted and temp branch deleted!
  await queue.handleWebhook(gh.repoId, 'pull_request_review', {
    action: 'dismissed',
    pull_request: { number: 501 },
    review: { state: 'DISMISSED', user: { id: 501, login: 'maint', type: 'User' } },
  });
  let afterDismiss = await listQueueEntries(store, gh.repoId, 'main');
  assert.equal(afterDismiss.active.length, 0);
  assert.equal(afterDismiss.recent[0].failure_code, 'fork_approval_revoked');
  assert.equal(gh.state.refs.has(e501.temp_branch), false);

  // 6. Re-enqueue after fresh approval, then Fork pushes a new unreviewed commit (synchronize webhook) -> immediately evicted!
  const reAccepted = await writeMerge('fork-5');
  assert.equal(reAccepted.queued, true);
  await queue.tick();
  e501 = (await listQueueEntries(store, gh.repoId, 'main')).active[0];
  await queue.handleWebhook(gh.repoId, 'pull_request', {
    action: 'synchronize',
    pull_request: { number: 501, head: { sha: hex40('unreviewed-evil-push') }, base: { ref: 'main' } },
  });
  const afterPush = await listQueueEntries(store, gh.repoId, 'main');
  assert.equal(afterPush.active.length, 0);
  assert.equal(afterPush.recent[0].failure_code, 'head_sha_changed');
  assert.equal(gh.state.refs.has(e501.temp_branch), false);

  // 7. Re-enqueue and convert to draft -> immediately evicted!
  const reAccepted2 = await writeMerge('fork-6');
  assert.equal(reAccepted2.queued, true);
  await queue.handleWebhook(gh.repoId, 'pull_request', {
    action: 'converted_to_draft',
    pull_request: { number: 501, draft: true, head: { sha: forkPr.head.sha }, base: { ref: 'main' } },
  });
  const afterDraft = await listQueueEntries(store, gh.repoId, 'main');
  assert.equal(afterDraft.active.length, 0);
  assert.equal(afterDraft.recent[0].failure_code, 'pr_converted_to_draft');

  // 8. Re-enqueue and close without merging -> immediately evicted!
  const reAccepted3 = await writeMerge('fork-7');
  assert.equal(reAccepted3.queued, true);
  await queue.handleWebhook(gh.repoId, 'pull_request', {
    action: 'closed',
    pull_request: { number: 501, state: 'closed', merged: false, head: { sha: forkPr.head.sha }, base: { ref: 'main' } },
  });
  const afterClose = await listQueueEntries(store, gh.repoId, 'main');
  assert.equal(afterClose.active.length, 0);
  assert.equal(afterClose.recent[0].failure_code, 'pr_closed');
});

test('crash recovery prevents double-merge, squash tree mismatch pauses queue, and orphan temp branches are swept', async t => {
  const gh = await startMockGithub(t, { allowSquashMerge: true });
  const store = await openStore(':memory:', Buffer.alloc(32, 10));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','bot','bot_account',NULL,?,'now')", store.secrets.seal({ token: 'bot-tok' }, 'account:a'));
  await seed(store, 'INSERT INTO repositories VALUES(?,?,?,?)', gh.repoId, gh.fullName, '10', 'a');
  await seed(store, "INSERT INTO policies(repository_id,enabled,capability_ceiling) VALUES(?,1,'merge')", gh.repoId);

  await upsertMergeQueueConfig(store, {
    repositoryId: gh.repoId, baseBranch: 'main', enabled: true,
    mergeMethod: 'squash', buildConcurrency: 1, timeoutMinutes: 60, updatedBy: 'admin',
  });
  await saveRequiredChecks(store, gh.repoId, 'main', [{ check_key: 'check:unit', display_name: 'unit' }], 'admin');

  // === 1) Crash recovery in `merging` state where GitHub already merged the PR ===
  const pr601 = gh.addPr(601);
  const enq601 = await enqueuePlatformQueueEntry(store, {
    repositoryId: gh.repoId, baseBranch: 'main', prNumber: 601, isFork: false,
    lockedHeadSha: pr601.head.sha, enqueuedBy: 'user:admin', enqueuedSource: 'console',
  });
  assert.equal(enq601.ok, true);
  const expectedTree601 = hex40(`tree:${gh.state.commits.get(gh.initialBaseSha).tree}+${pr601.head.sha}`);
  const mergedSha601 = hex40('already-merged-before-crash-601');
  const tempBranch601 = `launchpad-queue/main/pr-601-${pr601.head.sha.slice(0, 12)}`;
  gh.state.refs.set(tempBranch601, hex40('temp-601'));
  gh.state.refs.set('main', mergedSha601);
  gh.state.commits.set(mergedSha601, { sha: mergedSha601, tree: expectedTree601, date: new Date().toISOString() });
  pr601.merged = true;
  pr601.state = 'closed';
  pr601.merge_commit_sha = mergedSha601;

  await updateQueueEntry(store, enq601.entry.id, gh.repoId, 'main', {
    state: 'merging',
    candidateBaseSha: gh.initialBaseSha,
    tempBranch: tempBranch601,
    verifiedTreeSha: expectedTree601,
  });

  // Also queue PR #602 behind #601, and configure a forced tree hash mismatch on #602's merge!
  const pr602 = gh.addPr(602);
  const pr603 = gh.addPr(603);
  await enqueuePlatformQueueEntry(store, { repositoryId: gh.repoId, baseBranch: 'main', prNumber: 602, isFork: false, lockedHeadSha: pr602.head.sha, enqueuedBy: 'user:admin', enqueuedSource: 'console' });
  await enqueuePlatformQueueEntry(store, { repositoryId: gh.repoId, baseBranch: 'main', prNumber: 603, isFork: false, lockedHeadSha: pr603.head.sha, enqueuedBy: 'user:admin', enqueuedSource: 'console' });
  gh.state.forcedMergedTreeByPr.set(602, hex40('unexpected-diverged-tree'));

  // Simulate brand new service process booting up -> recoverOnStartup()
  let fakeNow600 = Date.now();
  const recoveredService = new PlatformMergeQueueService(store, { githubUrl: gh.url, now: () => fakeNow600, pollIntervalMs: 1000, log: () => {} });
  t.after(() => recoveredService.close());
  await recoveredService.recoverOnStartup();

  // PR #601 settled as merged WITHOUT calling PUT /pulls/601/merge again, temp branch deleted, PR #602 promoted!
  assert.equal(gh.state.mergeCalls.filter(c => c.prNumber === 601).length, 0, 'must NOT double-merge on restart');
  assert.equal(gh.state.refs.has(tempBranch601), false, 'reconciled entry cleans up temp branch');
  const afterRec = await listQueueEntries(store, gh.repoId, 'main');
  assert.equal(afterRec.recent.find(e => e.pr_number === 601)?.state, 'merged');
  assert.equal(afterRec.active[0].pr_number, 602);
  assert.equal(afterRec.active[0].state, 'verifying');

  // === 2) Squash tree-hash mismatch pauses queue atomically EVEN WHEN temp branch deletion returns HTTP 502 (R1) ===
  const e602 = afterRec.active[0];
  gh.state.failDeleteTempBranch = true;
  gh.state.checkRunsBySha.set(e602.temp_commit_sha, [{ id: 602, name: 'unit', status: 'completed', conclusion: 'success' }]);
  fakeNow600 += 2000;
  await recoveredService.tick();
  gh.state.failDeleteTempBranch = false;

  const cfgPaused = await readMergeQueueConfig(store, gh.repoId, 'main');
  assert.equal(cfgPaused?.paused, true, 'tree mismatch must atomically pause queue even if temp branch delete fails with 502');
  assert.match(String(cfgPaused?.paused_reason), /树哈希不一致/);
  assert.equal(gh.state.comments.some(c => c.prNumber === 602 && c.body.includes('一致性告警')), true);
  // PR #603 must NOT advance while paused!
  await recoveredService.tick();
  const whilePaused = await listQueueEntries(store, gh.repoId, 'main');
  assert.equal(whilePaused.active[0].pr_number, 603);
  assert.equal(whilePaused.active[0].state, 'queued');
  assert.equal((await readPrMergeQueueState(store, gh.repoId, 603))?.state, 'paused');

  // === 3) Orphan temp branch cleanup leaves active/business branches intact ===
  const orphanBranch = 'launchpad-queue/main/pr-999-deadbeef1234';
  const activeBranch = 'launchpad-queue/main/pr-603-' + pr603.head.sha.slice(0, 12);
  gh.state.refs.set(orphanBranch, hex40('orphan'));
  gh.state.refs.set(activeBranch, hex40('active'));
  gh.state.refs.set('feat/keep-me', hex40('feat'));
  // Mark activeBranch as owned by #603 so sweeper preserves it.
  await updateQueueEntry(store, whilePaused.active[0].id, gh.repoId, 'main', { tempBranch: activeBranch });

  const swept = await recoveredService.sweepOrphanTempBranches();
  assert.equal(swept.deletedBranches.includes(`${gh.fullName}:${orphanBranch}`), true);
  assert.equal(gh.state.refs.has(orphanBranch), false);
  assert.equal(gh.state.refs.has(activeBranch), true, 'active queue temp branch must not be deleted');
  assert.equal(gh.state.refs.has('feat/keep-me'), true, 'ordinary feature branch must not be touched');

  // === 4) Resume paused queue and recover in `verifying` state across restart ===
  await resumeMergeQueue(store, gh.repoId, 'main', 'admin');
  await recoveredService.tick();
  const verifying603 = (await listQueueEntries(store, gh.repoId, 'main')).active[0];
  assert.equal(verifying603.pr_number, 603);
  assert.equal(verifying603.state, 'verifying');
  const restartedService = new PlatformMergeQueueService(store, { githubUrl: gh.url, pollIntervalMs: 1000, log: () => {} });
  t.after(() => restartedService.close());
  gh.state.checkRunsBySha.set(verifying603.temp_commit_sha, [{ id: 603, name: 'unit', status: 'completed', conclusion: 'success' }]);
  await restartedService.recoverOnStartup();
  assert.equal(gh.state.prs.get(603).merged, true, 'verifying entry recovered after restart and completed merge');
  assert.equal((await listQueueEntries(store, gh.repoId, 'main')).active.length, 0);
});

test('review hardening: missing post-merge tree fails closed, console removal settles merge request, merging resists cancel, disable drains & sweeps, Fork API requires GitHub maintainer, unrestricted push warns, paginated /status, and transient tree-read retry', async t => {
  const gh = await startMockGithub(t, {
    allowMergeCommit: false,
    allowSquashMerge: true,
    allowRebaseMerge: false,
    workflows: {
      'ci.yml': 'name: CI\non:\n  push:\n    branches:\n      - main\n      - "launchpad-queue/**"\njobs: {}\n',
      'deploy.yml': 'name: Auto Deploy\non: push\njobs: {}\n',
    },
  });
  const h = await harness(t, undefined, { githubUrl: gh.url });
  const { admin } = await setup(h);
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const acc = await account(admin, { type: 'github_app', app_id: '1', private_key: privateKey, token: undefined });
  const repo = await repository(admin, acc.id, gh.repoId);
  const sql = h.store.pg.sql;
  await seed(h.store, "UPDATE policies SET capability_ceiling='merge', auto_merge_policy='allow_all' WHERE repository_id=?", repo.id);

  // Stop automatic service poller so we drive deterministic ticks via our own fake clock.
  const { getPlatformMergeQueue } = await import('../../../../dist/merge-queue/index.js');
  await getPlatformMergeQueue(h.store)?.close();
  let fakeNow = Date.now();
  const queue = new PlatformMergeQueueService(h.store, {
    githubUrl: gh.url,
    now: () => fakeNow,
    pollIntervalMs: 1000,
    treeReadRetryDelaysMs: [10, 20],
    log: () => {},
  });
  t.after(() => queue.close());

  // === F7: probe & PUT /config report unrestricted `on: push` workflows (deploy.yml) ===
  const probed = await admin(`/api/repositories/${repo.id}/merge-queue?base_branch=main&probe=1`);
  assert.equal(probed.status, 200);
  assert.deepEqual(probed.value.probe.explicit_queue_workflows, ['ci.yml']);
  assert.deepEqual(probed.value.probe.unrestricted_push_workflows, ['deploy.yml']);

  const enabledTemp = await admin(`/api/repositories/${repo.id}/merge-queue/config`, 'PUT', {
    base_branch: 'main',
    enabled: true,
    merge_method: 'squash',
    build_concurrency: 1,
    timeout_minutes: 30,
    required_checks: [{ check_key: 'check:unit', display_name: 'unit' }],
  });
  assert.equal(enabledTemp.status, 200);
  assert.deepEqual(enabledTemp.value.validation.unrestricted_push_workflows, ['deploy.yml']);

  // === F6: Console admin WITHOUT GitHub maintainer identity cannot enqueue unapproved Fork PR ===
  const forkPr = gh.addPr(701, { isFork: true, title: 'Unapproved fork via console API' });
  const forkDenied = await admin(`/api/repositories/${repo.id}/merge-queue/entries`, 'POST', { pr_number: 701 });
  assert.equal(forkDenied.status, 409);
  assert.equal(forkDenied.value.error, 'fork_pr_maintainer_approval_required');

  // Once a GitHub maintainer approves exact head_sha, console POST /entries succeeds!
  await sql`INSERT INTO github_repository_collaborators(installation_ref,repository_id,github_user_id,login,role)
    VALUES ('inst-f6', ${repo.id}, '7701', 'gh-maint', 'write')`;
  gh.state.prReviews.set(701, [{ user: { id: 7701, login: 'gh-maint', type: 'User' }, state: 'APPROVED', commit_id: forkPr.head.sha }]);
  const forkAllowed = await admin(`/api/repositories/${repo.id}/merge-queue/entries`, 'POST', { pr_number: 701 });
  assert.equal(forkAllowed.status, 201);
  assert.equal(forkAllowed.value.enqueued, true);
  await queue.tick();
  const verifying701 = (await listQueueEntries(h.store, repo.id, 'main')).active[0];
  assert.equal(verifying701.state, 'verifying');
  assert.equal(gh.state.refs.has(verifying701.temp_branch), true);

  // === F5: Disabling queue stops/cancels verifying + queued entries, cleans temp branch, and orphan sweeper still covers disabled repo ===
  const pr702 = gh.addPr(702);
  await admin(`/api/repositories/${repo.id}/merge-queue/entries`, 'POST', { pr_number: 702 });
  const disabledRes = await admin(`/api/repositories/${repo.id}/merge-queue/config`, 'PUT', {
    base_branch: 'main',
    enabled: false,
    merge_method: 'squash',
    build_concurrency: 1,
    timeout_minutes: 30,
    required_checks: [{ check_key: 'check:unit', display_name: 'unit' }],
  });
  assert.equal(disabledRes.status, 200);
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.length, 0);
  assert.equal(gh.state.refs.has(verifying701.temp_branch), false, 'disabling queue cleans verifying temp branch');

  // Even while config is disabled, orphan sweeper still sweeps leftover launchpad-queue/* branches!
  const disabledOrphan = 'launchpad-queue/main/pr-799-deadbeef0000';
  gh.state.refs.set(disabledOrphan, hex40('disabled-orphan'));
  const sweepDisabled = await queue.sweepOrphanTempBranches();
  assert.equal(sweepDisabled.deletedBranches.includes(`${gh.fullName}:${disabledOrphan}`), true);
  assert.equal(gh.state.refs.has(disabledOrphan), false);

  // === F4: `merging` entry cannot be cancelled via DELETE /entries/:id or evicted by webhook ===
  await admin(`/api/repositories/${repo.id}/merge-queue/config`, 'PUT', {
    base_branch: 'main',
    enabled: true,
    merge_method: 'squash',
    build_concurrency: 1,
    timeout_minutes: 30,
    required_checks: [{ check_key: 'check:unit', display_name: 'unit' }],
  });
  const pr703 = gh.addPr(703);
  const enq703 = await admin(`/api/repositories/${repo.id}/merge-queue/entries`, 'POST', { pr_number: 703 });
  assert.equal(enq703.status, 201);
  await queue.tick();
  const curBase703 = gh.state.refs.get('main');
  await updateQueueEntry(h.store, enq703.value.entry.id, repo.id, 'main', {
    state: 'merging',
    candidateBaseSha: curBase703,
    verifiedTreeSha: hex40(`tree:${gh.state.commits.get(curBase703).tree}+${pr703.head.sha}`),
    nextPollAt: new Date(fakeNow).toISOString(),
  });
  const delMerging = await admin(`/api/repositories/${repo.id}/merge-queue/entries/${encodeURIComponent(enq703.value.entry.id)}`, 'DELETE');
  assert.equal(delMerging.status, 409);
  assert.equal(delMerging.value.error, 'merge_queue_entry_merging');
  await queue.handleWebhook(repo.id, 'pull_request', {
    action: 'synchronize',
    pull_request: { number: 703, head: { sha: hex40('race-push') }, base: { ref: 'main' } },
  });
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active[0]?.state, 'merging');
  // Clean up PR #703 cleanly via merge completion (also test transient 502 retry reading merged commit!).
  const expectedMerged703Sha = hex40(`merged:main:${curBase703}:${pr703.head.sha}:squash`);
  gh.state.failCommitReadOnce.add(expectedMerged703Sha);
  await queue.tick();
  assert.equal(gh.state.prs.get(703).merged, true);
  assert.equal((await readMergeQueueConfig(h.store, repo.id, 'main'))?.paused, false, 'transient single 502 reading merged commit is retried without false-pausing queue');

  // === F3: Console mergeApi removal settles task_merge_requests to blocked and NEVER infinitely re-enqueues ===
  const pr704 = gh.addPr(704);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t-f3',?,'task.request','running','f3 test','{}')", repo.id);
  const records = new TaskRecords(h.store);
  await records.contract('t-f3', { goal: 'ship', scope: ['src'], criteria: ['green'], endpoint: 'reviewable_pull_request' });
  const cand = await records.submit('t-f3', [{ kind: 'code', reference: 'ws', version: pr704.head.sha, content: { tree_sha: pr704.head.sha } }], [], { summary: 'done' });
  await records.decide('t-f3', cand.id, cand.revision, { outcome: 'pass', reason: 'ok', gaps: [], residuals: [], core_complete: true, required_evidence_complete: true, acceptable_risk: true, policy_hash: sha256('') }, 'pr_opened');
  await seed(h.store, 'UPDATE tasks SET result=? WHERE id=?', JSON.stringify({ pr_number: 704, sha: pr704.head.sha }), 't-f3');
  await seed(h.store, "INSERT INTO bot_pull_requests VALUES(?,704,'1','900',?,'bot/pr-704',?,'t-f3',0)", repo.id, repo.id, pr704.head.sha);

  const consoleUser = { id: 'admin', role: 'super_admin', repositories: [repo.id] };
  const cQueued = await mergeApi(h.store, consoleUser, 'POST', new URL('http://local/api/tasks/t-f3/merge'), { expected_sha: pr704.head.sha, merge_method: 'squash' }, gh.url);
  assert.equal(cQueued.status, 'queued');
  await queue.tick();
  const e704 = (await listQueueEntries(h.store, repo.id, 'main')).active[0];
  gh.state.checkRunsBySha.set(e704.temp_commit_sha, [{ id: 704, name: 'unit', status: 'completed', conclusion: 'failure' }]);
  fakeNow += 2000;
  await queue.tick();

  const [tmr] = await sql`SELECT state, error FROM task_merge_requests WHERE task_id = 't-f3'`;
  assert.equal(tmr?.state, 'blocked');
  assert.equal(tmr?.error, 'required_checks_failed');
  await sql`UPDATE task_merge_requests SET state = 'queued' WHERE task_id = 't-f3'`;
  await assert.rejects(
    () => mergeApi(h.store, consoleUser, 'POST', new URL('http://local/api/tasks/t-f3/merge'), { expected_sha: pr704.head.sha, merge_method: 'squash' }, gh.url),
    err => err.code === 'merge_queue_removed',
  );
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.length, 0);

  // === F2: Missing post-merge commit tree fails closed and pauses queue ===
  const pr705 = gh.addPr(705);
  gh.state.forcedMergedTreeByPr.set(705, ''); // empty tree -> actualTreeSha missing -> fail-closed!
  await admin(`/api/repositories/${repo.id}/merge-queue/entries`, 'POST', { pr_number: 705 });
  await queue.tick();
  const e705 = (await listQueueEntries(h.store, repo.id, 'main')).active[0];
  gh.state.checkRunsBySha.set(e705.temp_commit_sha, [{ id: 705, name: 'unit', status: 'completed', conclusion: 'success' }]);
  fakeNow += 5000;
  await queue.tick();
  assert.equal(gh.state.prs.get(705).merged, true);
  const cfgAfterMissingTree = await readMergeQueueConfig(h.store, repo.id, 'main');
  assert.equal(cfgAfterMissingTree?.paused, true, 'unverifiable post-merge tree hash must fail-closed and pause queue');
  assert.match(String(cfgAfterMissingTree?.paused_reason), /无法完成树哈希一致性核验/);

  // === R5: Capability ceiling enforced on POST /entries AND re-checked before merge ===
  await resumeMergeQueue(h.store, repo.id, 'main', 'admin');
  await seed(h.store, "UPDATE policies SET capability_ceiling='comment' WHERE repository_id=?", repo.id);
  const pr706 = gh.addPr(706);
  const lowCeilPost = await admin(`/api/repositories/${repo.id}/merge-queue/entries`, 'POST', { pr_number: 706 });
  assert.equal(lowCeilPost.status, 409);
  assert.equal(lowCeilPost.value.error, 'capability_ceiling_insufficient');

  // Enqueue under merge ceiling, then lower ceiling to comment before merge -> evicted without merging!
  await seed(h.store, "UPDATE policies SET capability_ceiling='merge' WHERE repository_id=?", repo.id);
  const enq706 = await admin(`/api/repositories/${repo.id}/merge-queue/entries`, 'POST', { pr_number: 706 });
  assert.equal(enq706.status, 201);
  await queue.tick();
  await seed(h.store, "UPDATE policies SET capability_ceiling='comment' WHERE repository_id=?", repo.id);
  fakeNow += 5000;
  await queue.tick();
  assert.equal(gh.state.prs.get(706).merged, false, 'lowering capability ceiling after enqueue must stop merge');
  const evicted706 = (await listQueueEntries(h.store, repo.id, 'main')).recent.find(e => e.pr_number === 706);
  assert.equal(evicted706?.failure_code, 'capability_ceiling_insufficient');

  // === Should-Fix #1 & #5: temp_branch saved before POST /git/refs, paginated /status ===
  await seed(h.store, "UPDATE policies SET capability_ceiling='merge' WHERE repository_id=?", repo.id);
  await admin(`/api/repositories/${repo.id}/merge-queue/config`, 'PUT', {
    base_branch: 'main', enabled: true, merge_method: 'squash', build_concurrency: 1,
    timeout_minutes: 30, required_checks: [{ check_key: 'status:Gate / Page2', display_name: 'Gate / Page2' }],
  });
  const pr707 = gh.addPr(707);
  let ownedBeforeRefCreated = false;
  const { listActiveTempBranches } = await import('../../../../dist/merge-queue/index.js');
  gh.state.onCreateRef = async refName => {
    const owned = await listActiveTempBranches(h.store, repo.id);
    ownedBeforeRefCreated = owned.has(refName);
  };
  await admin(`/api/repositories/${repo.id}/merge-queue/entries`, 'POST', { pr_number: 707 });
  await queue.tick();
  gh.state.onCreateRef = null;
  assert.equal(ownedBeforeRefCreated, true, 'temp_branch must be recorded in DB before POST /git/refs so orphan sweep never deletes it');

  // Should-Fix #5: required status on page 2 (>100 commit statuses) is still discovered & passes!
  const e707 = (await listQueueEntries(h.store, repo.id, 'main')).active[0];
  const paddedStatuses = Array.from({ length: 105 }, (_, i) => ({
    context: `filler/status-${i}`, state: 'success', updated_at: new Date(fakeNow).toISOString(),
  }));
  paddedStatuses.push({ context: 'Gate / Page2', state: 'success', updated_at: new Date(fakeNow).toISOString() });
  gh.state.statusesBySha.set(e707.temp_commit_sha, paddedStatuses);
  fakeNow += 5000;
  await queue.tick();
  assert.equal(gh.state.prs.get(707).merged, true, 'required status on page 2 of /status must be read and pass');

  // === Contiguous 1-based rank in roles/merge & DELETE merging race ===
  for (let i = 1; i <= 5; i++) {
    await sql`
      INSERT INTO merge_queue_entries (
        id, repository_id, base_branch, pr_number, locked_head_sha, merge_method, validation_mode,
        state, position, enqueued_by, enqueued_source, finished_at
      ) VALUES (
        ${`hist-pos-${i}`}, ${repo.id}, 'main', ${900 + i}, ${hex40(`hist-${i}`)}, 'squash', 'temp_branch',
        'merged', ${10 + i}, 'user:admin', 'console', now()
      )
    `;
  }
  const pr803 = gh.addPr(803, { baseSha: gh.state.refs.get('main') });
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t-r2',?,'task.request','running','r2 test','{}')", repo.id);
  const cand2 = await records.contract('t-r2', { goal: 'ship', scope: ['src'], criteria: ['green'], endpoint: 'reviewable_pull_request' });
  void cand2;
  const sub2 = await records.submit('t-r2', [{ kind: 'code', reference: 'ws', version: pr803.head.sha, content: { tree_sha: pr803.head.sha } }], [], { summary: 'done' });
  await records.decide('t-r2', sub2.id, sub2.revision, { outcome: 'pass', reason: 'ok', gaps: [], residuals: [], core_complete: true, required_evidence_complete: true, acceptable_risk: true, policy_hash: sha256('') }, 'pr_opened');
  await seed(h.store, 'UPDATE tasks SET result=? WHERE id=?', JSON.stringify({ pr_number: 803, sha: pr803.head.sha }), 't-r2');
  await seed(h.store, "INSERT INTO bot_pull_requests VALUES(?,803,'1','900',?,'bot/pr-803',?,'t-r2',0)", repo.id, repo.id, pr803.head.sha);

  const firstPoll = await mergeApi(h.store, consoleUser, 'POST', new URL('http://local/api/tasks/t-r2/merge'), { expected_sha: pr803.head.sha, merge_method: 'squash' }, gh.url);
  assert.equal(firstPoll.status, 'queued');
  assert.equal(firstPoll.position, 1);
  await queue.tick();
  const secondPoll = await mergeApi(h.store, consoleUser, 'POST', new URL('http://local/api/tasks/t-r2/merge'), { expected_sha: pr803.head.sha, merge_method: 'squash' }, gh.url);
  assert.equal(secondPoll.status, 'queued');
  assert.equal(secondPoll.position, 1, 'subsequent poll must return contiguous 1-based rank, never monotonic position column');
  const countAfterSecond = (await sql`SELECT id FROM task_history WHERE task_id = 't-r2' AND type = 'merge_queue'`).length;
  const thirdPoll = await mergeApi(h.store, consoleUser, 'POST', new URL('http://local/api/tasks/t-r2/merge'), { expected_sha: pr803.head.sha, merge_method: 'squash' }, gh.url);
  assert.equal(thirdPoll.status, 'queued');
  assert.equal(thirdPoll.position, 1);
  const countAfterThird = (await sql`SELECT id FROM task_history WHERE task_id = 't-r2' AND type = 'merge_queue'`).length;
  assert.equal(countAfterThird, countAfterSecond, 'unchanged poll rank/state must not append duplicate merge_queue history event');

  const active803 = (await listQueueEntries(h.store, repo.id, 'main')).active[0];
  await sql`UPDATE merge_queue_entries SET state = 'merging' WHERE id = ${active803.id}`;
  await assert.rejects(
    () => mergeApi(h.store, consoleUser, 'DELETE', new URL('http://local/api/tasks/t-r2/merge'), {}, gh.url),
    err => err.code === 'merge_queue_entry_merging',
  );
  const [tmr803] = await sql`SELECT state FROM task_merge_requests WHERE task_id = 't-r2'`;
  assert.equal(tmr803?.state, 'queued', 'refused cancel during merging must restore queued state, not mark cancelled');
});

test('Step 2: GitHub PR comment /enqueue & /dequeue enforces maintainer auth, Fork SHA pinning, workflow gate, and merging race', async t => {
  const gh = await startMockGithub(t, { allowSquashMerge: true });
  const h = await harness(t, undefined, { githubUrl: gh.url, mergeQueue: { automatic: false } });
  const { admin } = await setup(h);
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const acc = await account(admin, { type: 'github_app', app_id: '1', private_key: privateKey, token: undefined });
  const repo = await repository(admin, acc.id, gh.repoId, gh.fullName);
  const sql = h.store.pg.sql;
  // Keep default human-control auto_merge_policy='disallow' to verify explicit human comment /enqueue works cleanly!
  await seed(h.store, "UPDATE policies SET capability_ceiling='merge', auto_merge_policy='disallow' WHERE repository_id=?", repo.id);

  // Seed repository maintainer cache (Alice = maintain; Bob = read/non-maintainer).
  await sql`INSERT INTO github_installations(ref,github_host,app_id,installation_id,account_id,target_id,target_type,target_login,status,completeness,scope_pending,updated_at)
    VALUES ('inst-c','github.com','1','1',${acc.id},'10','Organization','acme','active','complete',false,now())`;
  await sql`INSERT INTO installation_repositories(installation_ref,repository_id,full_name,owner_id,owner_login,private,present,last_success_at)
    VALUES ('inst-c',${repo.id},${gh.fullName},'10','acme',true,true,now())`;
  await sql`INSERT INTO github_repository_collaborators(installation_ref,repository_id,github_user_id,login,role)
    VALUES ('inst-c',${repo.id},'7001','alice-maint','maintain'), ('inst-c',${repo.id},'7002','bob-reader','read')`;
  await h.store.directory.changed(['github_installations', 'installation_repositories']);

  await upsertMergeQueueConfig(h.store, {
    repositoryId: repo.id,
    baseBranch: 'main',
    enabled: true,
    mergeMethod: 'squash',
    buildConcurrency: 1,
    timeoutMinutes: 60,
    updatedBy: 'admin',
  });
  await saveRequiredChecks(h.store, repo.id, 'main', [{ check_key: 'check:unit', display_name: 'unit' }], 'admin');

  let fakeNow = Date.now() + 5_000;
  const queue = new PlatformMergeQueueService(h.store, { githubUrl: gh.url, pollIntervalMs: 250, now: () => fakeNow, automatic: false });
  const prNormal = gh.addPr(901, { title: 'Normal comment enqueue' });
  const prWorkflow = gh.addPr(902, { title: 'Workflow PR', files: [{ filename: '.github/workflows/ci.yml', status: 'modified' }] });
  const prFork = gh.addPr(903, { title: 'Fork PR comment enqueue', isFork: true });

  const commentPayload = (prNumber, commentId, userId, login, body, type = 'User') => ({
    action: 'created',
    issue: { number: prNumber, pull_request: { url: `https://github.invalid/${gh.fullName}/pulls/${prNumber}` } },
    comment: { id: commentId, body, user: { id: userId, login, type } },
  });

  // 1. Non-maintainer comment is silently denied (audited, no queue entry, no reply spam).
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(901, 1001, 7002, 'bob-reader', '/enqueue'));
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.length, 0);
  assert.equal(gh.state.comments.length, 0);

  // 2. Quoted or bot comment is ignored cleanly.
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(901, 1002, 7001, 'alice-maint', '> /enqueue'));
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(901, 1003, 9999, 'some-bot[bot]', '/enqueue', 'Bot'));
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.length, 0);

  // 3. Maintainer /enqueue enqueues PR #901, sets merge_request_ref, replies with rank; redelivering same comment ID is idempotent.
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(901, 1004, 7001, 'alice-maint', '/enqueue'));
  const activeAfterEnq = (await listQueueEntries(h.store, repo.id, 'main')).active;
  assert.equal(activeAfterEnq.length, 1);
  assert.equal(activeAfterEnq[0].pr_number, 901);
  assert.equal(activeAfterEnq[0].merge_request_ref, 'github_comment:1004');
  assert.equal(gh.state.comments.length, 1);
  assert.match(gh.state.comments[0].body, /排位 #1/);
  assert.match(gh.state.comments[0].body, /<!-- dept-bot:merge-queue-cmd:1004 -->/);

  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(901, 1004, 7001, 'alice-maint', '/enqueue'));
  assert.equal(gh.state.comments.length, 1, 'redelivered webhook with same comment.id must be idempotent');

  // 4. Verified human maintainer /enqueue ALLOWS workflow-modifying PR #902 (not blocked like bot paths!),
  // and redelivering a refusal webhook (e.g. draft PR #9021) is idempotent with no duplicate comment.
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(902, 1005, 7001, 'alice-maint', '/enqueue'));
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.some(e => e.pr_number === 902), true, 'maintainer /enqueue must allow workflow-modifying PR');
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(902, 10051, 7001, 'alice-maint', '/dequeue'));
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.some(e => e.pr_number === 902), false);

  gh.addPr(9021, { title: 'Draft PR refusal idempotency', draft: true });
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(9021, 10052, 7001, 'alice-maint', '/enqueue'));
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.some(e => e.pr_number === 9021), false);
  assert.match(gh.state.comments.at(-1).body, /草稿/);
  const commentsAfterRefusal = gh.state.comments.length;
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(9021, 10052, 7001, 'alice-maint', '/enqueue'));
  assert.equal(gh.state.comments.length, commentsAfterRefusal, 'redelivered refusal webhook must not post duplicate comment');

  // 5. Fork PR TOCTOU & prefix-collision defense:
  // 5a) Bare /enqueue without APPROVED review -> refused with FULL 40-char SHA guidance!
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(903, 1006, 7001, 'alice-maint', '/enqueue'));
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.some(e => e.pr_number === 903), false);
  assert.match(gh.state.comments.at(-1).body, new RegExp(`/enqueue ${prFork.head.sha}`));

  // 5b) Short prefix (even 12-char matching prefix!) MUST NOT unlock Fork PR approval (prevents prefix-collision attack)!
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(903, 10061, 7001, 'alice-maint', `/enqueue ${prFork.head.sha.slice(0, 12)}`));
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.some(e => e.pr_number === 903), false, 'short prefix must NEVER grant Fork PR explicit approval');

  // 5c) Same-prefix different-commit regression (e.g. attacker swaps commit sharing first 7 chars) -> refused!
  const prForkCollision = gh.addPr(904, { title: 'Fork prefix collision', isFork: true, headSha: 'abcdef162da459d0' + '0'.repeat(24) });
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(904, 10062, 7001, 'alice-maint', '/enqueue abcdef1'));
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.some(e => e.pr_number === 904), false, '7-char prefix matching collided Fork commit must be refused');
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(904, 10063, 7001, 'alice-maint', `/enqueue ${'abcdef1722608740' + '0'.repeat(24)}`));
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.some(e => e.pr_number === 904), false, 'mismatched 40-char Fork SHA must be refused');

  // 5d) /enqueue with wrong SHA prefix -> refused!
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(903, 1007, 7001, 'alice-maint', '/enqueue deadbeef1234'));
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.some(e => e.pr_number === 903), false);
  assert.match(gh.state.comments.at(-1).body, /不一致/);

  // 5e) /enqueue with exact FULL 40-char SHA -> succeeds with explicit comment maintainer approval!
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(903, 1008, 7001, 'alice-maint', `/enqueue ${prFork.head.sha}`));
  const forkEntry = (await listQueueEntries(h.store, repo.id, 'main')).active.find(e => e.pr_number === 903);
  assert.ok(forkEntry);
  assert.equal(forkEntry.fork_approved_by, 'explicit:comment:7001:alice-maint');

  // 6. Advance PR #901 to verifying (creating temp branch), then /dequeue cancels it and deletes temp branch;
  // redelivering the same /dequeue webhook must not post a duplicate reply!
  await queue.tick();
  const verifying901 = (await listQueueEntries(h.store, repo.id, 'main')).active.find(e => e.pr_number === 901);
  assert.equal(verifying901?.state, 'verifying');
  assert.ok(verifying901?.temp_branch);
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(901, 1009, 7001, 'alice-maint', '/dequeue'));
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.some(e => e.pr_number === 901), false);
  assert.equal(gh.state.deletedRefs.includes(verifying901.temp_branch), true, '/dequeue must delete temp branch');
  const commentsAfterDequeue = gh.state.comments.length;
  // Simulate restart with fresh service instance + redelivered webhook -> GitHub comment marker prevents duplicate reply!
  const freshQueue = new PlatformMergeQueueService(h.store, { githubUrl: gh.url, automatic: false });
  await freshQueue.handleWebhook(repo.id, 'issue_comment', commentPayload(901, 1009, 7001, 'alice-maint', '/dequeue'));
  assert.equal(gh.state.comments.length, commentsAfterDequeue, 'redelivered /dequeue after restart must not post duplicate reply');

  // 7. /dequeue while entry is in `merging` state is refused without cancelling!
  await sql`UPDATE merge_queue_entries SET state = 'merging' WHERE id = ${forkEntry.id}`;
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(903, 1010, 7001, 'alice-maint', '/merge-queue remove'));
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.some(e => e.pr_number === 903 && e.state === 'merging'), true);
  assert.match(gh.state.comments.at(-1).body, /正在执行合入/);

  // 8. When a comment-enqueued PR fails verification and is evicted, LaunchPad posts a single eviction notice comment on the PR.
  await sql`UPDATE merge_queue_entries SET state = 'cancelled', finished_at = now() WHERE id = ${forkEntry.id}`;
  gh.addPr(905, { title: 'Comment enqueue failing check' });
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(905, 1011, 7001, 'alice-maint', '/enqueue'));
  await queue.tick();
  const verifying905 = (await listQueueEntries(h.store, repo.id, 'main')).active.find(e => e.pr_number === 905);
  assert.equal(verifying905?.state, 'verifying');
  assert.ok(verifying905?.temp_commit_sha);
  gh.state.checkRunsBySha.set(verifying905.temp_commit_sha, [{ name: 'unit', status: 'completed', conclusion: 'failure' }]);
  fakeNow += 20_000;
  await queue.tick();
  const evictedComments = gh.state.comments.filter(c => c.prNumber === 905 && c.body.includes(`<!-- dept-bot:merge-queue-evicted:${verifying905.id} -->`));
  assert.equal(evictedComments.length, 1, 'comment-enqueued PR evicted on check failure must receive an eviction comment');
  assert.match(evictedComments[0].body, /移出通知/);
  assert.match(evictedComments[0].body, /unit/);

  // 8b. Duplicate-marker idempotency: if the eviction marker already exists on GitHub, no duplicate eviction comment is posted.
  gh.addPr(906, { title: 'Duplicate eviction marker guard' });
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(906, 1012, 7001, 'alice-maint', '/enqueue'));
  await queue.tick();
  const verifying906 = (await listQueueEntries(h.store, repo.id, 'main')).active.find(e => e.pr_number === 906);
  assert.equal(verifying906?.state, 'verifying');
  const marker906 = `<!-- dept-bot:merge-queue-evicted:${verifying906.id} -->`;
  gh.state.comments.push({ prNumber: 906, body: `⚠️ pre-existing notice\n\n${marker906}` });
  const countBefore906 = gh.state.comments.filter(c => c.prNumber === 906).length;
  gh.state.checkRunsBySha.set(verifying906.temp_commit_sha, [{ name: 'unit', status: 'completed', conclusion: 'failure' }]);
  fakeNow += 20_000;
  await queue.tick();
  assert.equal(
    gh.state.comments.filter(c => c.prNumber === 906).length,
    countBefore906,
    'existing eviction marker must suppress duplicate eviction comment',
  );

  // 8c. Concurrent /dequeue race: if maintainer runs /dequeue while stepVerify is mid-flight reading a failing check,
  // the row stays `cancelled / cancelled_by_user` and NO contradictory "evicted / required check failed" notice is posted.
  gh.addPr(907, { title: 'Interleaving dequeue while verifying' });
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(907, 1013, 7001, 'alice-maint', '/enqueue'));
  await queue.tick();
  const verifying907 = (await listQueueEntries(h.store, repo.id, 'main')).active.find(e => e.pr_number === 907);
  assert.equal(verifying907?.state, 'verifying');
  gh.state.checkRunsBySha.set(verifying907.temp_commit_sha, [{ name: 'unit', status: 'completed', conclusion: 'failure' }]);
  let injectedDequeue = false;
  gh.state.onCheckRunsRead = async sha => {
    if (!injectedDequeue && sha === verifying907.temp_commit_sha) {
      injectedDequeue = true;
      await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(907, 1014, 7001, 'alice-maint', '/dequeue'));
    }
    return null;
  };
  fakeNow += 20_000;
  await queue.tick();
  gh.state.onCheckRunsRead = null;
  assert.equal(injectedDequeue, true);
  const settled907 = (await listQueueEntries(h.store, repo.id, 'main')).recent.find(e => e.id === verifying907.id);
  assert.equal(settled907?.state, 'cancelled');
  assert.equal(settled907?.failure_code, 'cancelled_by_user');
  const comments907 = gh.state.comments.filter(c => c.prNumber === 907);
  assert.equal(comments907.some(c => c.body.includes('<!-- dept-bot:merge-queue-cmd:1014 -->')), true, '/dequeue confirmation must be posted');
  assert.equal(
    comments907.some(c => c.body.includes(`<!-- dept-bot:merge-queue-evicted:${verifying907.id} -->`)),
    false,
    'already-dequeued entry must NEVER receive a contradictory eviction notice',
  );

  // 8d. Raw internal exception redaction (`queue_execution_error` & `merge_rejected`):
  // internal error details stay in DB/logs and NEVER appear in public GitHub PR comments.
  gh.addPr(908, { title: 'Internal exception redaction' });
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(908, 1015, 7001, 'alice-maint', '/enqueue'));
  await queue.tick();
  const verifying908 = (await listQueueEntries(h.store, repo.id, 'main')).active.find(e => e.pr_number === 908);
  assert.equal(verifying908?.state, 'verifying');
  let faultInjection = null;
  const faultQueue = new PlatformMergeQueueService(h.store, {
    githubUrl: gh.url,
    automatic: false,
    now: () => fakeNow,
    log: () => {},
    githubFactory: async (repositoryRow, perms, optPerms) => {
      const client = new GitHub(h.store, repositoryRow, new Redactor(), async () => {}, gh.url);
      await client.connect(false, perms, optPerms, false);
      const origRequest = client.request.bind(client);
      client.request = async (method, path, body, allowMissing, ...rest) => {
        if (faultInjection) {
          const err = faultInjection(method, path);
          if (err) throw err;
        }
        return origRequest(method, path, body, allowMissing, ...rest);
      };
      return { github: client, close: async () => {} };
    },
  });
  faultInjection = (method, path) => (
    method === 'GET' && path.includes(`/commits/${verifying908.temp_commit_sha}/check-runs`)
      ? new Error('connect ECONNREFUSED 198.51.100.88:5432 secret-internal-host')
      : null
  );
  fakeNow += 20_000;
  await faultQueue.tick();
  faultInjection = null;
  const settled908 = (await listQueueEntries(h.store, repo.id, 'main')).recent.find(e => e.id === verifying908.id);
  assert.equal(settled908?.state, 'removed');
  assert.equal(settled908?.failure_code, 'queue_execution_error');
  assert.match(settled908?.failure_reason || '', /198\.51\.100\.88:5432/, 'DB row keeps diagnostic detail for operators');
  const evicted908 = gh.state.comments.filter(c => c.prNumber === 908 && c.body.includes(`<!-- dept-bot:merge-queue-evicted:${verifying908.id} -->`));
  assert.equal(evicted908.length, 1);
  assert.match(evicted908[0].body, /LaunchPad 控制台/);
  assert.doesNotMatch(evicted908[0].body, /198\.51\.100\.88|5432|secret-internal-host|ECONNREFUSED/, 'PR comment must NEVER leak raw internal error text');

  gh.addPr(9081, { title: 'Merge rejected redaction' });
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(9081, 10151, 7001, 'alice-maint', '/enqueue'));
  await queue.tick();
  const verifying9081 = (await listQueueEntries(h.store, repo.id, 'main')).active.find(e => e.pr_number === 9081);
  assert.equal(verifying9081?.state, 'verifying');
  gh.state.checkRunsBySha.set(verifying9081.temp_commit_sha, [{ name: 'unit', status: 'completed', conclusion: 'success' }]);
  faultInjection = (method, path) => (
    method === 'PUT' && path.endsWith('/pulls/9081/merge')
      ? new Error('raw-upstream-secret-405 203.0.113.77:8443')
      : null
  );
  fakeNow += 20_000;
  await faultQueue.tick();
  faultInjection = null;
  const settled9081 = (await listQueueEntries(h.store, repo.id, 'main')).recent.find(e => e.id === verifying9081.id);
  assert.equal(settled9081?.state, 'removed');
  assert.equal(settled9081?.failure_code, 'merge_rejected');
  assert.match(settled9081?.failure_reason || '', /raw-upstream-secret-405/, 'DB row keeps upstream rejection detail for operators');
  const evicted9081 = gh.state.comments.filter(c => c.prNumber === 9081 && c.body.includes(`<!-- dept-bot:merge-queue-evicted:${verifying9081.id} -->`));
  assert.equal(evicted9081.length, 1);
  assert.match(evicted9081[0].body, /被 GitHub 拒绝/);
  assert.doesNotMatch(evicted9081[0].body, /raw-upstream-secret-405|203\.0\.113\.77/, 'merge_rejected PR comment must not leak raw upstream error text');

  // 8e. Transient 502 deleting temp branch must NOT lose the eviction notice (best-effort cleanup; orphan sweeper cleans leftovers).
  gh.addPr(909, { title: 'Eviction notice survives 502 temp branch cleanup' });
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(909, 1016, 7001, 'alice-maint', '/enqueue'));
  await queue.tick();
  const verifying909 = (await listQueueEntries(h.store, repo.id, 'main')).active.find(e => e.pr_number === 909);
  assert.equal(verifying909?.state, 'verifying');
  gh.state.checkRunsBySha.set(verifying909.temp_commit_sha, [{ name: 'unit', status: 'completed', conclusion: 'failure' }]);
  gh.state.failDeleteTempBranch = true;
  fakeNow += 20_000;
  await queue.tick();
  gh.state.failDeleteTempBranch = false;
  const settled909 = (await listQueueEntries(h.store, repo.id, 'main')).recent.find(e => e.id === verifying909.id);
  assert.equal(settled909?.state, 'removed');
  assert.equal(settled909?.failure_code, 'required_checks_failed');
  const evicted909 = gh.state.comments.filter(c => c.prNumber === 909 && c.body.includes(`<!-- dept-bot:merge-queue-evicted:${verifying909.id} -->`));
  assert.equal(evicted909.length, 1, '502 during temp-branch cleanup must not drop eviction notice');

  // 8f. Webhook-driven eviction (`converted_to_draft` via evictEntry) also posts an idempotent eviction notice for comment-enqueued entries.
  const prDraft = gh.addPr(910, { title: 'Webhook draft eviction notice' });
  await queue.handleWebhook(repo.id, 'issue_comment', commentPayload(910, 1017, 7001, 'alice-maint', '/enqueue'));
  const active910 = (await listQueueEntries(h.store, repo.id, 'main')).active.find(e => e.pr_number === 910);
  assert.ok(active910);
  await queue.handleWebhook(repo.id, 'pull_request', {
    action: 'converted_to_draft',
    pull_request: { number: 910, state: 'open', draft: true, head: { sha: prDraft.head.sha }, base: { ref: 'main' } },
  });
  const settled910 = (await listQueueEntries(h.store, repo.id, 'main')).recent.find(e => e.id === active910.id);
  assert.equal(settled910?.state, 'removed');
  assert.equal(settled910?.failure_code, 'pr_converted_to_draft');
  const evicted910 = gh.state.comments.filter(c => c.prNumber === 910 && c.body.includes(`<!-- dept-bot:merge-queue-evicted:${active910.id} -->`));
  assert.equal(evicted910.length, 1, 'webhook eviction of comment-enqueued PR must post eviction notice');
  assert.match(evicted910[0].body, /草稿/);
});

test('Step 2: approval-gate auto-enqueue routes to platform queue while enforcing auto_merge_policy, pause, and Fork approval', async t => {
  const gh = await startMockGithub(t, { allowSquashMerge: true });
  const h = await harness(t, undefined, { githubUrl: gh.url, mergeQueue: { automatic: false } });
  const { admin } = await setup(h);
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const acc = await account(admin, { type: 'github_app', app_id: '1', private_key: privateKey, token: undefined });
  const repo = await repository(admin, acc.id, gh.repoId, gh.fullName);
  const sql = h.store.pg.sql;
  await seed(h.store, "UPDATE policies SET capability_ceiling='merge', auto_merge_policy='disallow' WHERE repository_id=?", repo.id);
  await upsertMergeQueueConfig(h.store, {
    repositoryId: repo.id,
    baseBranch: 'main',
    enabled: true,
    mergeMethod: 'squash',
    buildConcurrency: 1,
    timeoutMinutes: 60,
    updatedBy: 'admin',
  });
  await saveRequiredChecks(h.store, repo.id, 'main', [{ check_key: 'check:unit', display_name: 'unit' }], 'admin');

  await saveApprovalPolicy(h.store, repo.id, {
    definitions_version: '2026-12-approval-policy-v1',
    mode: 'enforced',
    background: 'test',
    risk_types: [{ id: 'routine', name: 'Routine', description: 'Routine', required_approvals: 0, required_signals: [], auto_enqueue_when_green: true }],
    invariants: [],
    human_decision_triggers: [],
  }, 'admin');

  const seedEval = pr => upsertApprovalGateEvaluation(h.store, repo.id, {
    head_sha: pr.head.sha,
    pr_number: pr.number,
    policy_revision: 1,
    policy_definitions_version: '2026-12-approval-policy-v1',
    mode: 'enforced',
    trigger_source: 'pr_opened',
    outcome: 'satisfied',
    conclusion: 'success',
    required_approvals: 0,
    qualifying_approvals: 0,
    missing_approvals: 0,
    would_auto_enqueue: true,
    platform_floor_triggered: false,
    platform_floor_hits: [],
    matched_risk_types: [],
    signals: [],
    missing_signals: [],
    classifier_error_category: null,
    error_category: null,
    check_run_id: null,
    evaluated_at: new Date().toISOString(),
  });

  const repoRow = copyGet(h.store, 'SELECT * FROM repositories WHERE id=?', repo.id);
  const prSame = gh.addPr(911, { title: 'Same-repo auto-enqueue' });
  const prFork = gh.addPr(912, { title: 'Unapproved fork auto-enqueue', isFork: true });
  await seedEval(prSame);
  await seedEval(prFork);

  // 1. Default human-control policy (`disallow`) blocks automatic enqueue.
  const reqRefused = await autoEnqueueAfterEvaluation({
    store: h.store, repository: repoRow, repositoryId: repo.id, prNumber: 911, headSha: prSame.head.sha, githubUrl: gh.url, log: () => {},
  });
  assert.deepEqual(reqRefused, { enqueued: false, reason: 'auto_merge_policy' });

  // 2. Allow all -> same-repo PR enqueues into platform queue, records approval_gate_actions, and duplicate returns already_queued.
  await seed(h.store, "UPDATE policies SET auto_merge_policy='allow_all' WHERE repository_id=?", repo.id);
  const ok = await autoEnqueueAfterEvaluation({
    store: h.store, repository: repoRow, repositoryId: repo.id, prNumber: 911, headSha: prSame.head.sha, githubUrl: gh.url, log: () => {},
  });
  assert.deepEqual(ok, { enqueued: true, position: 1 });
  const active911 = (await listQueueEntries(h.store, repo.id, 'main')).active[0];
  assert.equal(active911?.enqueued_source, 'approval_gate');
  const [actRow] = await sql`SELECT outcome, detail FROM approval_gate_actions WHERE repository_id=${repo.id} AND pr_number=911 ORDER BY last_at DESC LIMIT 1`;
  assert.equal(actRow?.outcome, 'enqueued');
  assert.match(JSON.stringify(actRow?.detail), /platform_merge_queue/);

  const dup = await autoEnqueueAfterEvaluation({
    store: h.store, repository: repoRow, repositoryId: repo.id, prNumber: 911, headSha: prSame.head.sha, githubUrl: gh.url, log: () => {},
  });
  assert.deepEqual(dup, { enqueued: false, reason: 'already_queued' });

  // 3. Fork PR without human maintainer APPROVED review on exact head is refused even under allow_all!
  const forkRefused = await autoEnqueueAfterEvaluation({
    store: h.store, repository: repoRow, repositoryId: repo.id, prNumber: 912, headSha: prFork.head.sha, githubUrl: gh.url, log: () => {},
  });
  assert.deepEqual(forkRefused, { enqueued: false, reason: 'fork_pr_maintainer_approval_required' });

  // 4. Blocking #1 regression: once a maintainer cancels PR #911 (state='cancelled') or a head fails verification
  // (state='removed'), re-evaluating the SAME unchanged head MUST NOT automatically re-enqueue it!
  await updateQueueEntry(h.store, active911.id, repo.id, 'main', {
    state: 'cancelled', failureCode: 'cancelled_by_user', failureReason: '维护者手动移出', finished: true,
  });
  const afterCancel = await autoEnqueueAfterEvaluation({
    store: h.store, repository: repoRow, repositoryId: repo.id, prNumber: 911, headSha: prSame.head.sha, githubUrl: gh.url, log: () => {},
  });
  assert.deepEqual(afterCancel, { enqueued: false, reason: 'cancelled_by_user' });
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.length, 0);

  const prFail = gh.addPr(914, { title: 'Failing head must not loop' });
  await seedEval(prFail);
  const enqFail = await autoEnqueueAfterEvaluation({
    store: h.store, repository: repoRow, repositoryId: repo.id, prNumber: 914, headSha: prFail.head.sha, githubUrl: gh.url, log: () => {},
  });
  assert.deepEqual(enqFail, { enqueued: true, position: 1 });
  const active914 = (await listQueueEntries(h.store, repo.id, 'main')).active[0];
  await updateQueueEntry(h.store, active914.id, repo.id, 'main', {
    state: 'removed', failureCode: 'required_checks_failed', failureReason: '必需检查未通过：unit', finished: true,
  });
  const afterFailure = await autoEnqueueAfterEvaluation({
    store: h.store, repository: repoRow, repositoryId: repo.id, prNumber: 914, headSha: prFail.head.sha, githubUrl: gh.url, log: () => {},
  });
  assert.deepEqual(afterFailure, { enqueued: false, reason: 'prior_queue_failure' });
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.length, 0);

  // Unknown/null failure_code on a removed entry also fails closed as prior_queue_failure!
  const prUnknownFail = gh.addPr(915, { title: 'Unknown removed reason fails closed' });
  await seedEval(prUnknownFail);
  await enqueuePlatformQueueEntry(h.store, {
    repositoryId: repo.id, baseBranch: 'main', prNumber: 915, prTitle: prUnknownFail.title, prUrl: prUnknownFail.html_url,
    isFork: false, lockedHeadSha: prUnknownFail.head.sha, enqueuedBy: 'approval_gate', enqueuedSource: 'approval_gate',
  });
  const active915 = (await listQueueEntries(h.store, repo.id, 'main')).active.find(e => e.pr_number === 915);
  await updateQueueEntry(h.store, active915.id, repo.id, 'main', {
    state: 'removed', failureCode: null, failureReason: 'unknown', finished: true,
  });
  const afterUnknown = await autoEnqueueAfterEvaluation({
    store: h.store, repository: repoRow, repositoryId: repo.id, prNumber: 915, headSha: prUnknownFail.head.sha, githubUrl: gh.url, log: () => {},
  });
  assert.deepEqual(afterUnknown, { enqueued: false, reason: 'prior_queue_failure' });

  // Recoverable precondition removals (e.g. approval revoked then re-approved, or converted to draft then ready)
  // MUST allow auto-enqueue again on the same head once the precondition is restored!
  const prRecover = gh.addPr(916, { title: 'Recoverable precondition PR' });
  await seedEval(prRecover);
  for (const recoverableCode of ['approval_gate_blocked', 'pr_converted_to_draft']) {
    const recEnq = await autoEnqueueAfterEvaluation({
      store: h.store, repository: repoRow, repositoryId: repo.id, prNumber: 916, headSha: prRecover.head.sha, githubUrl: gh.url, log: () => {},
    });
    assert.deepEqual(recEnq, { enqueued: true, position: 1 }, `expected auto-enqueue to succeed before/after ${recoverableCode}`);
    const live916 = (await listQueueEntries(h.store, repo.id, 'main')).active.find(e => e.pr_number === 916);
    await updateQueueEntry(h.store, live916.id, repo.id, 'main', {
      state: 'removed', failureCode: recoverableCode, failureReason: `removed for ${recoverableCode}`, finished: true,
    });
  }
  const reEnqAfterDraft = await autoEnqueueAfterEvaluation({
    store: h.store, repository: repoRow, repositoryId: repo.id, prNumber: 916, headSha: prRecover.head.sha, githubUrl: gh.url, log: () => {},
  });
  assert.deepEqual(reEnqAfterDraft, { enqueued: true, position: 1 }, 're-evaluating after recoverable precondition removal must auto-enqueue again');
  const live916Final = (await listQueueEntries(h.store, repo.id, 'main')).active.find(e => e.pr_number === 916);
  await updateQueueEntry(h.store, live916Final.id, repo.id, 'main', {
    state: 'cancelled', failureCode: 'cancelled_by_user', failureReason: 'cleanup', finished: true,
  });

  // Explicit human enqueue on PR #911 still works even after prior cancellation!
  const humanReEnq = await admin(`/api/repositories/${repo.id}/merge-queue/entries`, 'POST', { pr_number: 911 });
  assert.equal(humanReEnq.status, 201);

  // 5. Paused queue refuses with merge_queue_paused!
  const prPaused = gh.addPr(913, { title: 'While paused' });
  await seedEval(prPaused);
  await admin(`/api/repositories/${repo.id}/merge-queue/pause`, 'POST', { base_branch: 'main', reason: '维护窗口暂停' });
  const pausedRes = await autoEnqueueAfterEvaluation({
    store: h.store, repository: repoRow, repositoryId: repo.id, prNumber: 913, headSha: prPaused.head.sha, githubUrl: gh.url, log: () => {},
  });
  assert.deepEqual(pausedRes, { enqueued: false, reason: 'merge_queue_paused' });
});

test('Step 2: bot PR queue failure wakes bot manager, auto-reenqueues repaired green heads under allow_all only, and hands console integration tasks to requestIntegration', async t => {
  const gh = await startMockGithub(t, { allowSquashMerge: true });
  const h = await harness(t, undefined, { githubUrl: gh.url, mergeQueue: { automatic: false } });
  const { admin } = await setup(h);
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const acc = await account(admin, { type: 'github_app', app_id: '1', private_key: privateKey, token: undefined });
  const repo = await repository(admin, acc.id, gh.repoId, gh.fullName);
  const sql = h.store.pg.sql;
  await seed(h.store, "UPDATE policies SET capability_ceiling='merge', auto_merge_policy='disallow' WHERE repository_id=?", repo.id);
  await upsertMergeQueueConfig(h.store, {
    repositoryId: repo.id,
    baseBranch: 'main',
    enabled: true,
    mergeMethod: 'squash',
    buildConcurrency: 1,
    timeoutMinutes: 60,
    updatedBy: 'admin',
  });
  await saveRequiredChecks(h.store, repo.id, 'main', [{ check_key: 'check:unit', display_name: 'unit' }], 'admin');

  let fakeNow = Date.now() + 5_000;
  const queue = new PlatformMergeQueueService(h.store, { githubUrl: gh.url, pollIntervalMs: 250, now: () => fakeNow, automatic: false });

  // Seed owned bot PR #921 + a console task with a saved development candidate so integration handoff is also verified.
  const head1 = hex40('bot-pr-921-head-1');
  const pr921 = gh.addPr(921, { title: 'Bot PR repair loop', headSha: head1, headRef: 'bot/fix-921', user: { id: 900, login: 'launchpad-app[bot]', type: 'Bot' } });
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,workspace_id) VALUES('t-int',?,'task.request','running','integration handoff','{}','ws-921')", repo.id);
  const records = new TaskRecords(h.store);
  await records.contract('t-int', { goal: 'fix bug', scope: ['src'], criteria: ['green'], endpoint: 'reviewable_pull_request' });
  const cand = await records.submit('t-int', [{
    kind: 'code',
    reference: 'ws-921',
    version: head1,
    content: { local_sha: head1, tree_sha: hex40('tree-921'), source_tree: hex40('src-tree-921'), source_workspace_id: 'ws-921' },
  }], [], { summary: 'done' });
  await records.decide('t-int', cand.id, cand.revision, { outcome: 'pass', reason: 'ok', gaps: [], residuals: [], core_complete: true, required_evidence_complete: true, acceptable_risk: true, policy_hash: sha256('') }, 'pr_opened');
  await seed(h.store, 'UPDATE tasks SET result=? WHERE id=?', JSON.stringify({ pr_number: 921, sha: head1 }), 't-int');
  await seed(h.store, "INSERT INTO bot_pull_requests VALUES(?,921,?,'900',?,'bot/fix-921',?,'t-int',0)", repo.id, String(pr921.id), repo.id, head1);
  await sql`INSERT INTO task_merge_requests(task_id,expected_sha,method,actor,revision,state) VALUES('t-int',${head1},'squash','admin',1,'queued')`;

  // Enqueue PR #921 and fail its required check on temp_branch.
  gh.state.onTempMerge = ({ commitSha }) => {
    gh.state.checkRunsBySha.set(commitSha, [{ id: 1, name: 'unit', status: 'completed', conclusion: 'failure', completed_at: new Date().toISOString() }]);
  };
  await enqueuePlatformQueueEntry(h.store, {
    repositoryId: repo.id, baseBranch: 'main', prNumber: 921, prTitle: pr921.title, prUrl: pr921.html_url,
    isFork: false, lockedHeadSha: head1, enqueuedBy: 'user:admin', enqueuedSource: 'console',
  });
  await queue.tick(); // prepares temp branch & creates failing check run
  fakeNow += 1000;
  await queue.tick(); // evaluates failing check run & evicts!
  const recent921 = (await listQueueEntries(h.store, repo.id, 'main')).recent.find(e => e.pr_number === 921);
  assert.equal(recent921?.state, 'removed');
  assert.equal(recent921?.failure_code, 'required_checks_failed');

  // Verify bot PR wake event recorded in dispatch_events AND console task handed off to requestIntegration!
  const wakeEvents = await sql`SELECT type, object_number FROM dispatch_events WHERE repository_id=${repo.id} AND object_number=921`;
  assert.equal(wakeEvents.filter(e => e.type === 'pull_request.checks_failed').length, 1, 'platform queue failure must wake owned bot PR once');

  // Blocking #3 regression: sibling workflow_run failure finishing AFTER eviction on the SAME temp commit SHA
  // MUST NOT produce a second Manager wake event!
  const siblingEvents = await botPrWakeEvents(
    h.store,
    repo.id,
    'workflow_run',
    {
      action: 'completed',
      repository: { full_name: gh.fullName },
      workflow_run: {
        id: 777,
        name: 'CI',
        conclusion: 'failure',
        head_sha: recent921.temp_commit_sha,
        head_branch: recent921.temp_branch,
        event: 'push',
        run_attempt: 1,
        head_repository: { id: Number(gh.repoId) },
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    },
    'deliv-sibling-777',
  );
  assert.equal(siblingEvents.length, 0, 'sibling workflow_run failure on same temp commit SHA must deduplicate against eviction wake');

  // Meanwhile, a LATER queue attempt on the SAME PR head against a newer main base (producing a NEW temp commit SHA)
  // MUST still wake Manager cleanly!
  gh.advanceBase('main', hex40('base-for-second-attempt'));
  await enqueuePlatformQueueEntry(h.store, {
    repositoryId: repo.id, baseBranch: 'main', prNumber: 921, prTitle: pr921.title, prUrl: pr921.html_url,
    isFork: false, lockedHeadSha: head1, enqueuedBy: 'user:admin', enqueuedSource: 'console',
  });
  await queue.tick();
  fakeNow += 1000;
  await queue.tick();
  const wakeEventsAfterRetry = await sql`SELECT type FROM dispatch_events WHERE repository_id=${repo.id} AND object_number=921 AND type='pull_request.checks_failed'`;
  assert.equal(wakeEventsAfterRetry.length, 2, 'subsequent queue attempt with a new temp commit SHA must wake Manager');
  const latestRemoved921 = (await listQueueEntries(h.store, repo.id, 'main')).recent.find(e => e.pr_number === 921);
  assert.notEqual(latestRemoved921?.temp_commit_sha, recent921.temp_commit_sha);

  // Reverse direction dedup: workflow_run failure recorded FIRST on a temp commit T3, then eviction SECOND on T3 -> no duplicate!
  const tempCommitT3 = hex40('temp-commit-t3');
  const t3Events = await botPrWakeEvents(
    h.store,
    repo.id,
    'workflow_run',
    {
      action: 'completed',
      repository: { full_name: gh.fullName },
      workflow_run: {
        id: 778,
        name: 'CI',
        conclusion: 'failure',
        head_sha: tempCommitT3,
        head_branch: `launchpad-queue/main/pr-921-${head1.slice(0, 12)}`,
        event: 'push',
        run_attempt: 1,
        head_repository: { id: Number(gh.repoId) },
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    },
    'deliv-t3-first',
  );
  assert.equal(t3Events.length, 1, 'first workflow_run failure on new temp commit T3 must emit wake event');
  await recordEvent(h.store, t3Events[0]);
  const evictT3 = await notifyPlatformMergeQueueFailure(h.store, repo.id, {
    prNumber: 921,
    headSha: head1,
    baseBranch: 'main',
    failureCode: 'required_checks_failed',
    failureReason: 'unit failed',
    tempBranch: `launchpad-queue/main/pr-921-${head1.slice(0, 12)}`,
    tempCommitSha: tempCommitT3,
    entryId: 'entry-t3',
  });
  assert.equal(evictT3.recorded, false, 'eviction after workflow_run failure on same temp commit T3 must deduplicate');

  const [taskRow] = await sql`SELECT status FROM tasks WHERE id='t-int'`;
  const [tmrRow] = await sql`SELECT state FROM task_merge_requests WHERE task_id='t-int'`;
  const [histRow] = await sql`SELECT data FROM task_history WHERE task_id='t-int' AND type='integration_requested' ORDER BY id DESC LIMIT 1`;
  assert.equal(taskRow?.status, 'queued', 'requestIntegration must re-queue task for same-contract integration');
  assert.equal(tmrRow?.state, 'integrating', 'task_merge_requests must transition to integrating');
  assert.equal(JSON.parse(String(histRow?.data || '{}')).previous_head, head1, 'integration_requested must pin previous_head for integratedPublication');

  // Bot pushes repaired head2; green check_run arrives.
  const head2 = hex40('bot-pr-921-head-2');
  pr921.head.sha = head2;
  await sql`UPDATE bot_pull_requests SET sha = ${head2} WHERE repository_id = ${repo.id} AND number = 921`;
  gh.state.checkRunsBySha.set(head2, [{ id: 2, name: 'unit', status: 'completed', conclusion: 'success', completed_at: new Date().toISOString() }]);

  // 1. Under default `disallow` and `non_bot_only` (human-control defaults for bot PRs), green check MUST NOT auto-reenqueue!
  await queue.handleWebhook(repo.id, 'check_run', {
    action: 'completed',
    check_run: { head_sha: head2, conclusion: 'success', check_suite: { head_branch: 'bot/fix-921' } },
  });
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.length, 0, 'disallow must NOT auto-reenqueue bot PR');
  await seed(h.store, "UPDATE policies SET auto_merge_policy='non_bot_only' WHERE repository_id=?", repo.id);
  await queue.handleWebhook(repo.id, 'check_run', {
    action: 'completed',
    check_run: { head_sha: head2, conclusion: 'success', check_suite: { head_branch: 'bot/fix-921' } },
  });
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.length, 0, 'non_bot_only must NOT auto-reenqueue bot PR');

  // 2. Under `allow_all`, green check DOES auto-reenqueue head2 with bot_repair_reenqueue ref!
  await seed(h.store, "UPDATE policies SET auto_merge_policy='allow_all' WHERE repository_id=?", repo.id);
  await queue.handleWebhook(repo.id, 'check_run', {
    action: 'completed',
    check_run: { head_sha: head2, conclusion: 'success', check_suite: { head_branch: 'bot/fix-921' } },
  });
  const reenqueued = (await listQueueEntries(h.store, repo.id, 'main')).active.find(e => e.pr_number === 921);
  assert.ok(reenqueued, 'allow_all must auto-reenqueue repaired bot PR on green check');
  assert.equal(reenqueued.locked_head_sha, head2);
  assert.equal(reenqueued.merge_request_ref, `bot_repair_reenqueue:${latestRemoved921.id}`);

  // 3. If maintainer manually cancels head2 -> pushing head3 must NOT auto-reenqueue because latest finished state is `cancelled`!
  await queue.evictEntry(reenqueued, 'cancelled_by_user', '管理员手动移出', 'cancelled');
  const head3 = hex40('bot-pr-921-head-3');
  pr921.head.sha = head3;
  await sql`UPDATE bot_pull_requests SET sha = ${head3} WHERE repository_id = ${repo.id} AND number = 921`;
  gh.state.checkRunsBySha.set(head3, [{ id: 3, name: 'unit', status: 'completed', conclusion: 'success', completed_at: new Date().toISOString() }]);
  await queue.handleWebhook(repo.id, 'check_run', {
    action: 'completed',
    check_run: { head_sha: head3, conclusion: 'success', check_suite: { head_branch: 'bot/fix-921' } },
  });
  assert.equal((await listQueueEntries(h.store, repo.id, 'main')).active.length, 0, 'manually cancelled bot PR must never auto-reenqueue');
});

test('Step 2: queue reordering (up/down/top) atomically permutes queued entries, syncs #608 ranks, and refuses in-flight heads', async t => {
  const gh = await startMockGithub(t, { allowSquashMerge: true });
  const h = await harness(t, undefined, { githubUrl: gh.url, mergeQueue: { automatic: false } });
  const { admin } = await setup(h);
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const acc = await account(admin, { type: 'github_app', app_id: '1', private_key: privateKey, token: undefined });
  const repo = await repository(admin, acc.id, gh.repoId, gh.fullName);
  await upsertMergeQueueConfig(h.store, {
    repositoryId: repo.id,
    baseBranch: 'main',
    enabled: true,
    mergeMethod: 'squash',
    buildConcurrency: 1,
    timeoutMinutes: 60,
    updatedBy: 'admin',
  });
  await saveRequiredChecks(h.store, repo.id, 'main', [{ check_key: 'check:unit', display_name: 'unit' }], 'admin');

  const mk = async prNum => {
    const res = await enqueuePlatformQueueEntry(h.store, {
      repositoryId: repo.id,
      baseBranch: 'main',
      prNumber: prNum,
      prTitle: `PR #${prNum}`,
      prUrl: `https://github.invalid/${gh.fullName}/pull/${prNum}`,
      isFork: false,
      lockedHeadSha: hex40(`reorder-pr-${prNum}`),
      enqueuedBy: 'user:admin',
      enqueuedSource: 'console',
    });
    assert.equal(res.ok, true);
    return res.entry;
  };
  const eHead = await mk(931);
  const eHead2 = await mk(9315);
  const eA = await mk(932);
  const eB = await mk(933);
  const eC = await mk(934);
  await updateQueueEntry(h.store, eHead.id, repo.id, 'main', { state: 'verifying' });
  await updateQueueEntry(h.store, eHead2.id, repo.id, 'main', { state: 'verifying', speculativeParentEntryId: eHead.id });

  // 1. Reordering any in-flight verifying entry is refused with 409 merge_queue_entry_in_flight.
  const badHead = await admin(`/api/repositories/${repo.id}/merge-queue/entries/${eHead.id}/reorder`, 'POST', { direction: 'down' });
  assert.equal(badHead.status, 409);
  assert.equal(badHead.value.error, 'merge_queue_entry_in_flight');
  const badSpec = await admin(`/api/repositories/${repo.id}/merge-queue/entries/${eHead2.id}/reorder`, 'POST', { direction: 'down' });
  assert.equal(badSpec.status, 409);
  assert.equal(badSpec.value.error, 'merge_queue_entry_in_flight');

  // 2. Move PR #934 (C) to `top` of queued slice -> order becomes [931(verifying), 9315(verifying), 934, 932, 933] with rank 3!
  const topRes = await admin(`/api/repositories/${repo.id}/merge-queue/entries/${eC.id}/reorder`, 'POST', { direction: 'top' });
  assert.equal(topRes.status, 201);
  assert.equal(topRes.value.moved, true);
  assert.equal(topRes.value.new_rank, 3);
  assert.deepEqual(topRes.value.active_entries.map(e => e.pr_number), [931, 9315, 934, 932, 933]);
  assert.equal((await readPrMergeQueueState(h.store, repo.id, 934))?.position, 3);
  assert.equal((await readPrMergeQueueState(h.store, repo.id, 932))?.position, 4);
  assert.equal((await readPrMergeQueueState(h.store, repo.id, 933))?.position, 5);

  // 3. Move PR #933 `up` -> [931, 9315, 934, 933, 932], then `down` -> [931, 9315, 934, 932, 933].
  const upRes = await admin(`/api/repositories/${repo.id}/merge-queue/entries/${eB.id}/reorder`, 'POST', { direction: 'up' });
  assert.equal(upRes.status, 201);
  assert.deepEqual(upRes.value.active_entries.map(e => e.pr_number), [931, 9315, 934, 933, 932]);
  const downRes = await admin(`/api/repositories/${repo.id}/merge-queue/entries/${eB.id}/reorder`, 'POST', { direction: 'down' });
  assert.equal(downRes.status, 201);
  assert.deepEqual(downRes.value.active_entries.map(e => e.pr_number), [931, 9315, 934, 932, 933]);

  // 4. Pause & resume via REST API updates pr_merge_queue_states cleanly.
  const pauseRes = await admin(`/api/repositories/${repo.id}/merge-queue/pause`, 'POST', { base_branch: 'main', reason: '手动暂停发布窗口' });
  assert.equal(pauseRes.status, 201);
  assert.equal(pauseRes.value.config.paused, true);
  assert.equal((await readPrMergeQueueState(h.store, repo.id, 934))?.state, 'paused');
  const resumeRes = await admin(`/api/repositories/${repo.id}/merge-queue/resume`, 'POST', { base_branch: 'main' });
  assert.equal(resumeRes.status, 201);
  assert.equal(resumeRes.value.config.paused, false);
  assert.equal((await readPrMergeQueueState(h.store, repo.id, 934))?.state, 'queued');
});
