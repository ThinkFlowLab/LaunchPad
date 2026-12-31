import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness, setup, account } from './helpers.mjs';
import { PublicBoards } from '../../dist/public-board/service.js';
import { commitInstallationProjection } from '../../dist/installations/projection.js';
import { seed } from './store.mjs';
import { copyAll, copyGet } from './identity-copies.mjs';

const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
export async function publicBoardFixture(t, collector, options = {}, extraServer = undefined) {
  const { independentOrigin = true, ...restOptions } = options;
  const boardOptions = { cooldownMs: 0, ...restOptions };
  // extraRuns, jobs (by run id), checkRuns (by check suite id), artifacts (by run id) and blobs (by artifact id): what
  // a test adds to the one CI run every fixture repository has, such as scheduled runs and the results they report.
  const defaultBlobContent = '# octo/hello\n';
  const defaultBlobBuf = Buffer.from(defaultBlobContent, 'utf8');
  const defaultBlobSha = createHash('sha1').update(`blob ${defaultBlobBuf.length}\0`).update(defaultBlobBuf).digest('hex');
  const state = { stars: 1, private: false, requests: [], tokens: 0, revoked: 0, fail: false, runs: true,
    extraRuns: [], extraIssues: [], labels: [], jobs: {}, checkRuns: {}, artifacts: {}, blobs: {},
    workflows: null, workflowFiles: null, requiredChecks: null,
    git: {
      commitSha: 'a'.repeat(40),
      treeSha: 'b'.repeat(40),
      tree: [{ path: 'README.md', type: 'blob', sha: defaultBlobSha, mode: '100644' }],
      blobs: { [defaultBlobSha]: defaultBlobContent },
    } };
  const meta = () => ({ id: 101, full_name: 'octo/hello', name: 'hello', owner: { id: 10, login: 'octo' },
    private: state.private, visibility: state.private ? 'private' : 'public', default_branch: 'main',
    html_url: 'https://github.com/octo/hello', stargazers_count: state.stars, forks_count: 0, open_issues_count: 0,
    created_at: '2026-01-01T00:00:00Z', updated_at: new Date().toISOString(), subscribers_count: 0 });
  const github = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://fake').pathname;
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    state.requests.push({ path, method: req.method, body });
    const send = (code, value) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(value == null ? '' : JSON.stringify(value)); };
    if (path === '/installation/token') { state.revoked++; return send(204); }
    if (state.fail) return send(503, {});
    if (path === '/repos/octo/hello/installation') return send(200, { id: 1, account: { id: 10, login: 'octo' },
      permissions: { contents: 'read', issues: 'read', pull_requests: 'read', actions: 'read', checks: 'read', metadata: 'read' } });
    if (path === '/app/installations/1/access_tokens') { state.tokens++; return send(201, { token: 'ghs_fixture_read', expires_at: '2099-01-01T00:00:00Z', permissions: body.permissions }); }
    if (path === '/repositories/101' || path === '/repos/octo/hello') return send(200, meta());
    const allRuns = () => [...(state.runs ? [{ id: 900, name: 'CI', workflow_id: 12, event: 'push', status: 'completed', conclusion: 'success', head_branch: 'main', head_sha: 'a'.repeat(40), run_attempt: 1, created_at: new Date().toISOString(), run_started_at: new Date().toISOString(), updated_at: new Date().toISOString(), html_url: 'https://github.com/octo/hello/actions/runs/900', pull_requests: [] }] : []), ...state.extraRuns];
    if (path.endsWith('/actions/runs')) {
      const window = new URL(req.url, 'http://fake').searchParams.get('created');
      if (state.failRunBackfill && window?.startsWith(meta().created_at + '..')) return send(503, {});
      const runs = allRuns();
      return send(200, { total_count: runs.length, workflow_runs: runs });
    }
    // Single runs and per-workflow lists answer with the latest attempt of each run, like GitHub; unknown runs are 404.
    const latestRuns = () => {
      const byId = new Map();
      for (const r of allRuns()) {
        if (!byId.has(r.id) || (r.run_attempt || 1) >= (byId.get(r.id).run_attempt || 1)) byId.set(r.id, r);
      }
      return [...byId.values()];
    };
    const singleRun = /\/actions\/runs\/(\d+)$/.exec(path)?.[1];
    if (singleRun) {
      const found = latestRuns().find(r => String(r.id) === singleRun);
      return found ? send(200, found) : send(404, { message: 'Not Found' });
    }
    const runAttempt = /\/actions\/runs\/(\d+)\/attempts\/(\d+)$/.exec(path);
    if (runAttempt) {
      const [, runId, attemptNo] = runAttempt;
      const found = allRuns().find(r => String(r.id) === runId && String(r.run_attempt || 1) === attemptNo);
      return found ? send(200, found) : send(404, { message: 'Not Found' });
    }
    const workflowRuns = /\/actions\/workflows\/(\d+)\/runs$/.exec(path)?.[1];
    if (workflowRuns) {
      const params = new URL(req.url, 'http://fake').searchParams;
      const [lo, hi] = (params.get('created') || '..').split('..');
      const rows = latestRuns()
        .filter(r => String(r.workflow_id) === workflowRuns && (!lo || r.created_at >= lo) && (!hi || r.created_at <= hi))
        .sort((a, b) => b.id - a.id);
      return send(200, { total_count: rows.length, workflow_runs: rows.slice(0, Number(params.get('per_page') || 30)) });
    }
    const runOf = /\/actions\/runs\/(\d+)\//.exec(path)?.[1], suite = /\/check-suites\/(\d+)\/check-runs$/.exec(path)?.[1], blob = /\/actions\/artifacts\/(\d+)\/zip$/.exec(path)?.[1];
    if (suite) return send(200, { total_count: (state.checkRuns[suite] || []).length, check_runs: state.checkRuns[suite] || [] });
    if (blob && state.blobs[blob]) { res.writeHead(302, { Location: `http://127.0.0.1:${github.address().port}/blob/${blob}` }); return res.end(); }
    if (path.startsWith('/blob/') && state.blobs[path.slice(6)]) { res.writeHead(200, { 'Content-Type': 'application/zip' }); return res.end(state.blobs[path.slice(6)]); }
    if (path.endsWith('/jobs')) return send(200, { jobs: state.jobs[runOf] || [] });
    if (path.endsWith('/artifacts')) return send(200, { total_count: (state.artifacts[runOf] || []).length, artifacts: state.artifacts[runOf] || [] });
    if (path.endsWith('/actions/workflows')) {
      if (Array.isArray(state.workflows)) return send(200, { workflows: state.workflows });
      const runs = [...(state.runs ? [{ workflow_id: 12, name: 'CI' }] : []), ...state.extraRuns];
      const byId = new Map();
      for (const r of runs) {
        if (r.workflow_id != null && !byId.has(r.workflow_id)) {
          byId.set(r.workflow_id, {
            id: r.workflow_id,
            name: r.name || `Workflow #${r.workflow_id}`,
            path: `.github/workflows/wf-${r.workflow_id}.yml`,
            state: 'active',
            html_url: `https://github.com/octo/hello/actions/workflows/wf-${r.workflow_id}.yml`,
          });
        }
      }
      return send(200, { workflows: [...byId.values()] });
    }
    if (path.endsWith('/contents/.github/workflows')) {
      if (!state.workflowFiles || typeof state.workflowFiles !== 'object') return send(404, { message: 'Not Found' });
      const entries = Object.entries(state.workflowFiles).map(([name, content]) => {
        const buf = Buffer.from(String(content), 'utf8');
        const sha = createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
        return {
          name,
          path: `.github/workflows/${name}`,
          sha,
          type: 'file',
          html_url: `https://github.com/octo/hello/blob/main/.github/workflows/${name}`,
        };
      });
      return send(200, entries);
    }
    const wfFileMatch = /\/contents\/\.github\/workflows\/([^/]+)$/.exec(path);
    if (wfFileMatch && state.workflowFiles && Object.hasOwn(state.workflowFiles, decodeURIComponent(wfFileMatch[1]))) {
      const name = decodeURIComponent(wfFileMatch[1]);
      const content = String(state.workflowFiles[name]);
      const accept = String(req.headers.accept || '');
      if (accept.includes('raw')) {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(content);
      }
      const buf = Buffer.from(content, 'utf8');
      const sha = createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
      return send(200, { name, path: `.github/workflows/${name}`, sha, encoding: 'base64', content: buf.toString('base64') });
    }
    if (path.endsWith('/protection/required_status_checks')) {
      if (Array.isArray(state.requiredChecks)) return send(200, { contexts: state.requiredChecks });
      return send(404, { message: 'Branch not protected' });
    }
    if (path.includes('/rules/branches/')) {
      if (Array.isArray(state.branchRules)) return send(200, state.branchRules);
      return send(404, { message: 'Not Found' });
    }
    if (path.endsWith('/actions/artifacts')) return send(200, { total_count: 0, artifacts: [] });
    if (path.endsWith('/issues')) return send(200, state.extraIssues || []);
    if (path.endsWith('/labels')) return send(200, state.labels || []);
    if (path.endsWith('/pulls') || path.endsWith('/contributors') || path.endsWith('/releases') || path.endsWith('/branches') || path.endsWith('/commits')) return send(200, []);
    if (state.git) {
      if (path.endsWith('/git/ref/heads/main')) return send(200, { object: { sha: state.git.commitSha } });
      if (path.endsWith(`/git/commits/${state.git.commitSha}`)) return send(200, { sha: state.git.commitSha, tree: { sha: state.git.treeSha } });
      if (path.endsWith(`/git/trees/${state.git.treeSha}`)) return send(200, { sha: state.git.treeSha, truncated: false, tree: state.git.tree });
      const gitBlobSha = /\/git\/blobs\/([a-f0-9]{40})$/.exec(path)?.[1];
      if (gitBlobSha && state.git.blobs[gitBlobSha] !== undefined) {
        return send(200, { sha: gitBlobSha, encoding: 'base64', content: Buffer.from(state.git.blobs[gitBlobSha]).toString('base64') });
      }
    }
    return send(404, {});
  });
  github.listen(0, '127.0.0.1'); await once(github, 'listening');
  t.after(() => new Promise(resolve => { github.close(resolve); github.closeAllConnections(); }));
  const api = `http://127.0.0.1:${github.address().port}`;
  const directory = mkdtempSync(join(tmpdir(), 'public-boards-'));
  let boards;
  const h = await harness(t, undefined, store => ({ githubUrl: api,
    boards: boards = new PublicBoards(store, directory, api, collector, boardOptions),
    ...(typeof extraServer === 'function' ? extraServer(store) : extraServer || {}) }));
  const stop = h.stop; h.stop = async () => { await boards.close(); await stop(); };
  // A service restart preserves snapshots; remove them only when the entire test finishes.
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { admin, password } = await setup(h), owner = await account(admin, { type: 'github_app', app_id: '123', private_key: privateKey, token: undefined });
  await seed(h.store, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at)
    VALUES(?,?,?,?,?,?,0,1,?)`, owner.id, '101', '1', 'octo/hello', '10', 'octo', new Date().toISOString());
  // These publication tests start with an already verified installation, including across database reopen.
  await commitInstallationProjection(h.store, copyGet(h.store, 'SELECT * FROM accounts WHERE id=?', owner.id),
    [{ id: 1, account: { id: 10, login: 'octo', type: 'User' }, repository_selection: 'selected', permissions: {}, events: [] }],
    copyAll(h.store, 'SELECT * FROM installed_repositories WHERE account_id=?', owner.id), new Date().toISOString());
  await h.store.settings.set('onboarding.public', { origin: h.webhook });
  const computeBoardOrigin = () => (independentOrigin ? h.webhook.replace('://127.0.0.1:', '://localhost:') : null);
  if (independentOrigin) {
    await h.store.settings.set('public_board.origin', { origin: computeBoardOrigin(), checked_at: new Date().toISOString() });
  }
  const hook = (id, headers) => h.hook(owner.path, owner.secret, id, { repository: { id: 101, full_name: 'octo/hello', private: state.private } }, { 'X-GitHub-Event': 'push', ...headers });
  const get = async path => { const response = await fetch((computeBoardOrigin() || h.webhook) + path); return { status: response.status, data: await response.json() }; };
  return {
    h, boards, owner, admin, password, state, hook, get,
    get boardOrigin() { return computeBoardOrigin(); },
  };
}

// A scheduled workflow with a run a day that reports its totals in a check run table, one run started by hand and one
// failed run: what the board charts for a repository's Nightly (#938).
export function scheduledNightly(state, count = 8) {
  for (let i = 0; i < count; i++) {
    const id = 7000 + i, suite = 8000 + i, started = new Date(Date.now() - (count - i) * 86400_000).toISOString(), failed = i === count - 3;
    state.extraRuns.push({ id, name: 'Nightly', workflow_id: 40, event: i === count - 2 ? 'workflow_dispatch' : 'schedule', status: 'completed',
      conclusion: failed ? 'failure' : 'success', head_branch: 'main', head_sha: String(i).repeat(40), run_attempt: 1, created_at: started, run_started_at: started,
      updated_at: new Date(Date.parse(started) + (1500 + i * 40) * 1000).toISOString(), check_suite_id: suite, html_url: `https://github.com/octo/hello/actions/runs/${id}`, pull_requests: [] });
    const tests = 1180 + i * 6, fail = failed ? 3 : 0;
    state.checkRuns[suite] = [{ id: suite, name: 'unit', output: { summary: `| tests | pass | fail | duration |\n|---|---|---|---|\n| ${tests} | ${tests - fail} | ${fail} | ${1400 + i * 35}s |` } }];
    state.jobs[id] = [{ name: 'unit', status: 'completed', conclusion: failed ? 'failure' : 'success', started_at: started, completed_at: new Date(Date.parse(started) + (1400 + i * 35) * 1000).toISOString(),
      steps: failed ? [{ name: 'npm test', conclusion: 'failure' }] : [] }];
  }
}

// Calendar samples include two attempts of the same run on different Shanghai dates.
// Return midnight two days ago so assertions are independent of the machine's time zone.
export function calendarRuns(state) {
  const day = 86400_000, offset = 8 * 3600_000;
  const midnight = Math.floor((Date.now() + offset) / day) * day - offset - 2 * day;
  const at = seconds => new Date(midnight + seconds * 1000).toISOString();
  const run = (id, event, name, seconds, overrides = {}) => ({
    id, workflow_id: id, event, name, head_branch: 'main', head_sha: 'bcdef0123456789', run_attempt: 1,
    created_at: at(seconds), run_started_at: at(seconds), updated_at: at(seconds + 74), status: 'completed',
    conclusion: 'success', html_url: `https://github.com/octo/hello/actions/runs/${id}`, ...overrides,
  });
  state.extraRuns.push(
    run(8100, 'pull_request', 'Build packages', -60, { head_branch: 'topic', conclusion: 'failure' }),
    run(8100, 'pull_request', 'Build packages', -60, { head_branch: 'topic', run_attempt: 2,
      run_started_at: at(800), updated_at: at(845) }),
    run(8102, 'pull_request_target', 'Release checks', 30),
    run(8101, 'pull_request', 'Lint', 5, { conclusion: 'skipped' }),
    run(8103, 'merge_group', 'Version checks', 65, { conclusion: 'timed_out' }),
    run(8104, 'schedule', 'Audit', 70),
    run(8105, 'workflow_dispatch', 'Audit', 90, { workflow_id: 8104 }),
    run(8106, 'release', 'Publish packages', 130),
    run(8107, 'workflow_dispatch', '版本构建', 150, { conclusion: 'cancelled' }),
    run(8108, 'push', 'Unit tests', 210),
    run(8109, 'workflow_dispatch', 'Nightly in name only', 260, { head_branch: 'topic' }),
    run(8110, 'push', 'Unit tests', 310, { head_branch: 'topic', conclusion: 'neutral' }),
    run(8111, 'workflow_call', 'Build', 350, { status: 'in_progress', conclusion: null }),
  );
  return new Date(midnight + offset).toISOString().slice(0, 10);
}

// Multi-workflow fixture matching the CI Panorama & Single Workflow design:
// required gate, reusable workflow_call, failing Nightly E2E with metrics + aligned downstream workflow_run,
// idle Docs Preview, disabled_inactivity Stale Check, disabled_manually Legacy Bench, and one invalid YAML file.
export function panoramaWorkflows(state) {
  state.runs = false;
  state.requiredChecks = ['unit', 'CodeQL'];
  state.workflows = [
    { id: 101, name: 'CI Checks', path: '.github/workflows/checks.yml', state: 'active', html_url: 'https://github.com/octo/hello/actions/workflows/checks.yml' },
    { id: 102, name: 'Nightly E2E', path: '.github/workflows/nightly.yml', state: 'active', html_url: 'https://github.com/octo/hello/actions/workflows/nightly.yml' },
    { id: 103, name: 'Publish Report', path: '.github/workflows/publish-report.yml', state: 'active', html_url: 'https://github.com/octo/hello/actions/workflows/publish-report.yml' },
    { id: 104, name: 'Docs Preview', path: '.github/workflows/docs.yml', state: 'active', html_url: 'https://github.com/octo/hello/actions/workflows/docs.yml' },
    { id: 105, name: 'Stale Check', path: '.github/workflows/stale.yml', state: 'disabled_inactivity', html_url: 'https://github.com/octo/hello/actions/workflows/stale.yml' },
    { id: 106, name: 'Legacy Bench', path: '.github/workflows/legacy.yml', state: 'disabled_manually', html_url: 'https://github.com/octo/hello/actions/workflows/legacy.yml' },
  ];
  state.workflowFiles = {
    'checks.yml': `name: CI Checks
on:
  pull_request:
    branches: [main, release/*]
  merge_group:
  push:
    branches: [main]
jobs:
  unit:
    uses: ./.github/workflows/_reusable-unit.yml
  codeql:
    name: CodeQL
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`,
    'nightly.yml': `name: Nightly E2E
on:
  schedule:
    - cron: '0 18 * * *'
  workflow_dispatch:
jobs:
  unit-regression:
    uses: ./.github/workflows/_reusable-unit.yml
  e2e-real-scenarios:
    name: e2e-real-scenarios
    needs: unit-regression
    runs-on: ubuntu-latest
    steps:
      - run: echo e2e
`,
    'publish-report.yml': `name: Publish Report
on:
  workflow_run:
    workflows: ['Nightly E2E']
    types: [completed]
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - run: echo publish
`,
    'docs.yml': `name: Docs Preview
on:
  pull_request:
    paths: ['docs/**']
jobs:
  preview:
    runs-on: ubuntu-latest
    steps:
      - run: echo docs
`,
    '_reusable-unit.yml': `name: _reusable-unit.yml
on:
  workflow_call:
jobs:
  run-unit:
    runs-on: ubuntu-latest
    steps:
      - run: npm test
`,
    'stale.yml': `name: Stale Check
on:
  schedule:
    - cron: '0 0 * * *'
jobs:
  stale:
    runs-on: ubuntu-latest
    steps:
      - run: echo stale
`,
    'legacy.yml': `name: Legacy Bench
on:
  workflow_dispatch:
jobs:
  bench:
    runs-on: ubuntu-latest
    steps:
      - run: echo bench
`,
    'broken.yml': 'name: Broken\non: [push\n  invalid: : yaml',
  };

  const day = 86400_000;
  const iso = (daysAgo, hourOffset = 0, durSec = 0) => new Date(Date.now() - daysAgo * day + hourOffset * 3600_000 + durSec * 1000).toISOString();
  const makeRun = (id, wfId, name, event, branch, conclusion, daysAgo, durSec, extra = {}) => {
    const { actorLogin = 'octocat', ...rest } = extra;
    return {
      id, workflow_id: wfId, name, event, head_branch: branch, head_sha: `${id}${'a'.repeat(40)}`.slice(0, 40),
      run_attempt: 1, status: 'completed', conclusion,
      created_at: iso(daysAgo, 0, 0), run_started_at: iso(daysAgo, 0, 0), updated_at: iso(daysAgo, 0, durSec),
      html_url: `https://github.com/octo/hello/actions/runs/${id}`, actor: { login: actorLogin },
      pull_requests: [], ...rest,
    };
  };

  // CI Checks: green on main (must NOT wash out Nightly E2E's 2-run streak!)
  for (let d = 5; d >= 0; d -= 1) {
    const id = 9100 + d;
    state.extraRuns.push(makeRun(id, 101, 'CI Checks', d % 2 === 0 ? 'pull_request' : 'push', 'main', 'success', d, 480));
    state.jobs[id] = [
      { name: 'unit', status: 'completed', conclusion: 'success', created_at: iso(d, 0, -45), started_at: iso(d, 0, 0), completed_at: iso(d, 0, 260), labels: ['self-hosted', 'arm64'], runner_name: 'secret-host-10-0-0-99', runner_id: 99999, steps: [] },
      { name: 'CodeQL', status: 'completed', conclusion: 'success', created_at: iso(d, 0, -12), started_at: iso(d, 0, 0), completed_at: iso(d, 0, 480), labels: ['ubuntu-latest'], runner_name: 'gh-hosted-secret-01', runner_id: 88888, steps: [] },
    ];
  }
  // One active in-progress run on CI Checks with 1 running job + 1 queued job (real GitHub API returns started_at == created_at while queued).
  state.extraRuns.push({
    id: 9199, workflow_id: 101, name: 'CI Checks', event: 'pull_request', head_branch: 'feat/live-queue', head_sha: `9199${'a'.repeat(36)}`,
    run_attempt: 1, status: 'in_progress', conclusion: null,
    created_at: iso(0, 0, -180), run_started_at: iso(0, 0, -120), updated_at: iso(0, 0, -30),
    html_url: 'https://github.com/octo/hello/actions/runs/9199', actor: { login: 'octocat' }, pull_requests: [],
  });
  state.jobs[9199] = [
    { name: 'unit', status: 'in_progress', conclusion: null, created_at: iso(0, 0, -180), started_at: iso(0, 0, -120), completed_at: null, labels: ['self-hosted', 'arm64'], runner_name: 'secret-host-10-0-0-99', runner_id: 99999, html_url: 'https://github.com/octo/hello/actions/runs/9199/job/1', steps: [{ name: 'Run unit', conclusion: null }] },
    { name: 'CodeQL', status: 'queued', conclusion: null, created_at: iso(0, 0, -95), started_at: iso(0, 0, -95), completed_at: null, labels: ['ubuntu-latest'], runner_name: null, runner_id: null, html_url: 'https://github.com/octo/hello/actions/runs/9199/job/2', steps: [] },
  ];

  // Nightly E2E: 4 passing days then 2 consecutive failures on main + 1 passing manual run on release/2.0
  for (let d = 5; d >= 0; d -= 1) {
    const id = 9200 + (5 - d);
    const suite = 9600 + (5 - d);
    const failed = d <= 1;
    state.extraRuns.push(makeRun(id, 102, 'Nightly E2E', 'schedule', 'main', failed ? 'failure' : 'success', d, 2400 - d * 60, { check_suite_id: suite }));
    const passRate = failed ? 79.5 : 95.2;
    state.checkRuns[suite] = [{
      id: suite,
      name: 'e2e-summary',
      output: { summary: `| pass rate | tests | fail |\n|---|---|---|\n| ${passRate}% | 1200 | ${failed ? 24 : 0} |` },
    }];
    state.jobs[id] = [
      { name: 'unit-regression', status: 'completed', conclusion: 'success', created_at: iso(d, 0, -30), started_at: iso(d, 0, 0), completed_at: iso(d, 0, 240), labels: ['self-hosted', 'arm64'], runner_name: 'secret-host-10-0-0-99', runner_id: 99999, steps: [] },
      { name: 'e2e-real-scenarios', status: 'completed', conclusion: failed ? 'failure' : 'success', created_at: iso(d, 0, 150), started_at: iso(d, 0, 240), completed_at: iso(d, 0, 2100), labels: ['self-hosted', 'arm64'], runner_name: 'secret-host-10-0-0-99', runner_id: 99999, steps: failed ? [{ name: 'Run scenario suite', conclusion: 'failure' }] : [] },
    ];
  }
  state.extraRuns.push(makeRun(9290, 102, 'Nightly E2E', 'workflow_dispatch', 'release/2.0', 'success', 2, 2100, { actorLogin: 'maintainer' }));
  state.jobs[9290] = [
    { name: 'unit-regression', status: 'completed', conclusion: 'success', created_at: iso(2, 0, -25), started_at: iso(2, 0, 0), completed_at: iso(2, 0, 220), labels: ['self-hosted', 'arm64'], steps: [] },
    { name: 'e2e-real-scenarios', status: 'completed', conclusion: 'success', created_at: iso(2, 0, 170), started_at: iso(2, 0, 220), completed_at: iso(2, 0, 2100), labels: ['self-hosted', 'arm64'], steps: [] },
  ];

  // Publish Report: downstream workflow_run aligned on same days
  for (let d = 5; d >= 0; d -= 1) {
    const id = 9300 + (5 - d);
    state.extraRuns.push(makeRun(id, 103, 'Publish Report', 'workflow_run', 'main', 'success', d, 65));
    state.jobs[id] = [{ name: 'publish', status: 'completed', conclusion: 'success', created_at: iso(d, 0, -10), started_at: iso(d, 0, 0), completed_at: iso(d, 0, 65), labels: ['ubuntu-latest'], steps: [] }];
  }
}
