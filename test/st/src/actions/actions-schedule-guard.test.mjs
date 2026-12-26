import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { ActionsScheduleGuard } from '../../../../dist/actions/schedule-guard.js';
import { seed } from '../../../fixtures/store.mjs';
import { copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';
import { GitCache } from '../../../../dist/agent/git-cache.js';
import { appEvents } from '../../../../dist/github/client.js';
import { removeProjectRecords } from '../../../../dist/projects/removal.js';
import { permitsManagement, fullPermissions } from '../../../../dist/roles/permissions.js';
import { recordBotWorkflowDispatch } from '../../../../dist/tasks/workflow-dispatch.js';
import { createBoardTaskDataRule } from '../../../../dist/public-board/task-data.js';
import { grantedWrites } from '../../../../dist/tasks/grants.js';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

const NIGHTLY_YAML = `name: Nightly Suite
on:
  schedule:
    - cron: '0 2 * * *'
  workflow_dispatch:
concurrency:
  group: nightly-\${{ github.ref }}
  cancel-in-progress: false
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;

const PREEMPT_YAML = `name: Preempt Risk
on:
  schedule:
    - cron: '0 2 * * *'
  workflow_dispatch:
concurrency:
  group: preempt
  cancel-in-progress: true
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;

const REQUIRED_INPUT_YAML = `name: Needs Input
on:
  schedule:
    - cron: '0 2 * * *'
  workflow_dispatch:
    inputs:
      target_env:
        required: true
jobs:
  run:
    runs-on: ubuntu-latest
`;

const NO_DISPATCH_YAML = `name: Schedule Only
on:
  schedule:
    - cron: '0 2 * * *'
jobs:
  run:
    runs-on: ubuntu-latest
`;

const PR_ONLY_YAML = `name: PR Check
on:
  pull_request:
jobs:
  test:
    runs-on: ubuntu-latest
`;

function blobSha(index) {
  return String(index).padStart(40, '1');
}

async function createGuardFixture(t, options = {}) {
  let clockMs = options.startMs ?? Date.parse('2026-12-08T01:50:00.000Z');
  const state = {
    headSha: options.headSha ?? SHA_A,
    defaultBranch: options.defaultBranch ?? 'main',
    permissions: options.permissions ?? { metadata: 'read', contents: 'read', actions: 'write' },
    events: options.events ?? [...appEvents, 'workflow_run', 'push'],
    filesBySha: options.filesBySha ?? {
      [SHA_A]: {
        '.github/workflows/nightly.yml': NIGHTLY_YAML,
        '.github/workflows/needs-input.yml': REQUIRED_INPUT_YAML,
        '.github/workflows/no-dispatch.yml': NO_DISPATCH_YAML,
        '.github/workflows/pr-only.yml': PR_ONLY_YAML,
      },
    },
    runs: options.runs ? [...options.runs] : [],
    nextRunId: 5000,
    dispatchMode: options.dispatchMode ?? 'return_details', // 'return_details' | '204_with_run' | '204_no_run'
    runAOverrides: new Map(), // runId -> object | { statusCode }
    workflowStates: new Map(), // workflow basename -> { state, updated_at } on GitHub; unlisted workflows are active
    disableOnDispatch: new Set(), // basenames disabled on GitHub just as their dispatch arrives (answered with 422)
    extraListedWorkflows: 0, // workflows GitHub lists ahead of the default branch's files (other branches, removed files)
    omitWorkflowTotal: false, // list workflows without total_count
    rateLimitAfterRefusal: false, // the next refused dispatch sets rateLimitedWorkflow to its workflow
    // Reads of this workflow answer 429. Retry-After: 0 keeps the refusal from blocking the bucket's other requests, so a
    // back-off can only come from the guard handling this refusal.
    rateLimitedWorkflow: null,
    requests: [],
    dispatches: [],
    refusedDispatches: [],
    cancels: [],
  };
  // GitHub knows the workflow files of the default branch's head and reports each one's state.
  const workflowFiles = () => Object.keys(state.filesBySha[state.headSha] || {});
  const workflowObject = (filePath, index) => {
    const base = filePath.split('/').pop();
    const github = state.workflowStates.get(base) ?? { state: 'active', updated_at: '2026-12-01T00:00:00.000Z' };
    return { id: 700 + index, name: base, path: filePath, state: github.state, created_at: '2026-11-01T00:00:00.000Z', updated_at: github.updated_at };
  };

  const blobMap = new Map();
  let blobSeq = 1;
  const registerFiles = () => {
    for (const files of Object.values(state.filesBySha)) {
      for (const [path, content] of Object.entries(files)) {
        const key = `${path}::${content}`;
        if (!blobMap.has(key)) {
          blobMap.set(key, { sha: blobSha(blobSeq++), content });
        }
      }
    }
  };
  registerFiles();

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://fixture');
    const path = url.pathname;
    const body = raw ? JSON.parse(raw) : undefined;
    state.requests.push({ method: req.method, path, query: url.search, body });
    const send = (value, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(value === undefined ? '' : JSON.stringify(value));
    };

    if (path === '/app') return send({ slug: 'guard-fixture' });
    if (path === '/users/guard-fixture%5Bbot%5D') return send({ login: 'guard-fixture[bot]', id: 97 });
    if (path === '/repos/fixture/project-101/installation') {
      return send({ id: 9, account: { id: 10 }, events: state.events, permissions: state.permissions });
    }
    if (path.endsWith('/access_tokens')) {
      const requested = body?.permissions || {};
      if (requested.actions === 'write' && state.permissions.actions !== 'write') {
        return send({ message: 'The permissions requested are not granted to this installation.' }, 422);
      }
      return send({
        token: 'fixture-token-' + state.requests.length,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        permissions: requested,
      });
    }
    if (path === '/installation/token') return send({});
    if (path === '/repositories/101') {
      return send({
        id: 101,
        owner: { id: 10 },
        full_name: 'fixture/project-101',
        default_branch: state.defaultBranch,
        clone_url: 'https://github.com/fixture/project-101.git',
      });
    }
    if (path === `/repos/fixture/project-101/git/ref/heads/${encodeURIComponent(state.defaultBranch)}`) {
      if (!state.headSha) return send({ message: 'Git Repository is empty.' }, 409);
      return send({ ref: `refs/heads/${state.defaultBranch}`, object: { type: 'commit', sha: state.headSha } });
    }
    if (path === '/repos/fixture/project-101/contents/.github/workflows') {
      registerFiles();
      const ref = url.searchParams.get('ref') || state.headSha;
      const files = state.filesBySha[ref];
      if (!files) return send({ message: 'Not Found' }, 404);
      const entries = Object.entries(files).map(([filePath, content]) => {
        const meta = blobMap.get(`${filePath}::${content}`);
        return {
          type: 'file',
          name: filePath.split('/').pop(),
          path: filePath,
          sha: meta.sha,
          size: Buffer.byteLength(content, 'utf8'),
        };
      });
      return send(entries);
    }
    const blobMatch = /^\/repos\/fixture\/project-101\/git\/blobs\/([a-f0-9]{40})$/.exec(path);
    if (blobMatch) {
      for (const entry of blobMap.values()) {
        if (entry.sha === blobMatch[1]) {
          return send({ sha: entry.sha, encoding: 'base64', content: Buffer.from(entry.content, 'utf8').toString('base64') });
        }
      }
      return send({ message: 'Not Found' }, 404);
    }

    if (path === '/repos/fixture/project-101/actions/workflows' && req.method === 'GET') {
      const extra = Array.from({ length: state.extraListedWorkflows }, (_, i) => ({
        id: 9000 + i, name: `old-${i}.yml`, path: `.github/workflows/old-${i}.yml`, state: 'active',
        created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
      }));
      const all = [...extra, ...workflowFiles().map(workflowObject)];
      const perPage = Number(url.searchParams.get('per_page') || 30);
      const page = Number(url.searchParams.get('page') || 1);
      const workflows = all.slice((page - 1) * perPage, page * perPage);
      return send(state.omitWorkflowTotal ? { workflows } : { total_count: all.length, workflows });
    }
    const wfMatch = /^\/repos\/fixture\/project-101\/actions\/workflows\/([^/]+)$/.exec(path);
    if (wfMatch && req.method === 'GET') {
      if (state.rateLimitedWorkflow === decodeURIComponent(wfMatch[1])) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
        return res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
      }
      const files = workflowFiles();
      const index = files.findIndex(p => p.split('/').pop() === decodeURIComponent(wfMatch[1]));
      return index >= 0 ? send(workflowObject(files[index], index)) : send({ message: 'Not Found' }, 404);
    }

    const wfRunsMatch = /^\/repos\/fixture\/project-101\/actions\/workflows\/([^/]+)\/runs$/.exec(path);
    if (wfRunsMatch && req.method === 'GET') {
      const wfBase = decodeURIComponent(wfRunsMatch[1]);
      const branch = url.searchParams.get('branch');
      const ev = url.searchParams.get('event');
      const filtered = state.runs.filter(r => {
        if (r.workflow_basename && r.workflow_basename !== wfBase) return false;
        if (branch && r.head_branch !== branch) return false;
        if (ev && r.event !== ev) return false;
        return true;
      });
      return send({ total_count: filtered.length, workflow_runs: filtered });
    }

    const dispatchMatch = /^\/repos\/fixture\/project-101\/actions\/workflows\/([^/]+)\/dispatches$/.exec(path);
    if (dispatchMatch && req.method === 'POST') {
      const wfBase = decodeURIComponent(dispatchMatch[1]);
      if (state.disableOnDispatch.has(wfBase)) {
        state.workflowStates.set(wfBase, { state: 'disabled_manually', updated_at: new Date(clockMs).toISOString() });
      }
      if ((state.workflowStates.get(wfBase)?.state ?? 'active') !== 'active') {
        state.refusedDispatches.push({ workflow: wfBase, atMs: clockMs });
        if (state.rateLimitAfterRefusal) state.rateLimitedWorkflow = wfBase;
        return send({ message: "Cannot trigger a 'workflow_dispatch' on a disabled workflow" }, 422);
      }
      state.dispatches.push({ workflow: wfBase, body, atMs: clockMs });
      const runId = ++state.nextRunId;
      const htmlUrl = `https://github.com/fixture/project-101/actions/runs/${runId}`;
      const createdRun = {
        id: runId,
        repository: { id: 101 },
        workflow_basename: wfBase,
        path: `.github/workflows/${wfBase}`,
        head_branch: body?.ref || state.defaultBranch,
        event: 'workflow_dispatch',
        status: 'in_progress',
        conclusion: null,
        created_at: new Date(clockMs).toISOString(),
        html_url: htmlUrl,
        triggering_actor: { id: 97 },
      };
      if (state.dispatchMode !== '204_no_run') {
        state.runs.push(createdRun);
      }
      if (state.dispatchMode === 'return_details') {
        return send({ workflow_run_id: runId, html_url: htmlUrl }, 200);
      }
      res.writeHead(204);
      return res.end();
    }

    const cancelMatch = /^\/repos\/fixture\/project-101\/actions\/runs\/(\d+)\/cancel$/.exec(path);
    if (cancelMatch && req.method === 'POST') {
      const runId = Number(cancelMatch[1]);
      state.cancels.push({ runId, atMs: clockMs });
      const found = state.runs.find(r => r.id === runId);
      if (found) {
        found.status = 'completed';
        found.conclusion = 'cancelled';
      }
      return send({}, 202);
    }

    const singleRunMatch = /^\/repos\/fixture\/project-101\/actions\/runs\/(\d+)$/.exec(path);
    if (singleRunMatch && req.method === 'GET') {
      const runId = Number(singleRunMatch[1]);
      if (state.runAOverrides.has(runId)) {
        const ov = state.runAOverrides.get(runId);
        if (ov && typeof ov.statusCode === 'number') return send({ message: ov.message || 'error' }, ov.statusCode);
        return send(ov);
      }
      const found = state.runs.find(r => r.id === runId);
      return found ? send(found) : send({ message: 'Not Found' }, 404);
    }

    return send({ message: 'Unknown fixture endpoint: ' + path }, 404);
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const apiUrl = `http://127.0.0.1:${server.address().port}`;

  let guard;
  const h = await harness(t, undefined, {
    githubUrl: apiUrl,
    webhooks: { automatic: false },
    ...options.harnessOptions,
  });
  const { admin } = await setup(h);
  const a = await account(admin, { type: 'github_app', app_id: '1', private_key: pem, token: undefined });
  await repository(admin, a.id, '101');
  const ceiling = options.ceiling ?? 'issue';
  const enabled = options.enabled ?? true;
  const pat = await admin('/api/repositories/101/policy', 'PATCH', {
    enabled,
    capability_ceiling: ceiling,
  });
  assert.equal(pat.status, 200);

  guard = new ActionsScheduleGuard(h.store, {
    apiUrl,
    gitCache: options.gitCache,
    now: () => clockMs,
    scanIntervalMs: 30 * 60_000,
    lateCheckIntervalMs: 5 * 60_000,
    dispatchLookupDelayMs: 0,
    cancelSettleMs: 0,
  });
  t.after(() => guard.close());

  const query = async (operation, args = {}) => {
    const res = await admin('/api/management/query', 'POST', {
      operation,
      target: { project_id: '101' },
      arguments: args,
    });
    assert.ok([200, 201].includes(res.status), `unexpected status ${res.status}: ${JSON.stringify(res.value)}`);
    return res.value;
  };

  const command = async (operation, args = {}, expectedRevision) => {
    const rev = expectedRevision ?? (await query('get_actions_schedule_guard')).revision;
    const key = randomUUID();
    const res = await admin('/api/management/commands', 'POST', {
      operation,
      target: { project_id: '101' },
      arguments: args,
      expected_revision: rev,
      idempotency_key: key,
      source_conversation: 'test:guard',
      source_message: key,
    });
    return res;
  };

  const deliverHook = async (event, payload) => {
    const res = await h.hook(a.path, a.secret, 'del-' + randomUUID(), payload, { 'X-GitHub-Event': event });
    assert.equal(res.status, 200);
    await h.webhooks.drain();
    return res;
  };

  return {
    state,
    h,
    a,
    admin,
    guard,
    query,
    command,
    deliverHook,
    now: () => clockMs,
    setNow: ms => { clockMs = ms; },
    advance: ms => { clockMs += ms; },
  };
}

test('auto-discovers trusted default-branch scheduled workflows, skips non-dispatchable ones, triggers deterministic 0-AI workflow_dispatch after 15m grace with issue ceiling, and writes bot_workflow_dispatches', async t => {
  const f = await createGuardFixture(t, {
    ceiling: 'issue', // Explicitly NOT develop!
    startMs: Date.parse('2026-12-08T01:50:00.000Z'),
  });

  // Initial tick scans default branch workflows; before 02:00 UTC nothing dispatches.
  await f.guard.tick();
  const initial = await f.query('get_actions_schedule_guard');
  assert.equal(initial.settings.enabled, true);
  assert.equal(initial.settings.grace_minutes, 15);
  assert.equal(initial.settings.cancel_late_duplicate, true);
  assert.equal(initial.preflight.capability_ceiling, 'issue');
  assert.equal(initial.preflight.ready_for_dispatch, true);
  assert.equal(initial.preflight.actions_write_ok, true);
  assert.equal(initial.summary.total_workflows, 3); // pr-only.yml ignored
  assert.equal(initial.summary.ready_workflows, 1);

  const byPath = Object.fromEntries(initial.workflows.map(w => [w.workflow_path, w]));
  assert.equal(byPath['.github/workflows/nightly.yml'].readiness, 'ready');
  assert.equal(byPath['.github/workflows/needs-input.yml'].readiness, 'required_inputs_missing_default');
  assert.deepEqual(byPath['.github/workflows/needs-input.yml'].required_inputs_missing_default, ['target_env']);
  assert.equal(byPath['.github/workflows/no-dispatch.yml'].readiness, 'missing_workflow_dispatch');
  assert.equal(byPath['.github/workflows/nightly.yml'].concurrency_queue, 'unset');
  assert.deepEqual(byPath['.github/workflows/nightly.yml'].recommendations.map(r => r.code), ['schedule_guard_recommended']);

  // 02:14:00 UTC (only 14m past 02:00) -> still within 15m grace, 0 dispatches.
  f.setNow(Date.parse('2026-12-08T02:14:00.000Z'));
  await f.guard.tick();
  assert.equal(f.state.dispatches.length, 0);

  // 02:15:05 UTC (past 15m grace) -> deterministic dispatch ONLY for nightly.yml (not needs-input or no-dispatch!).
  f.setNow(Date.parse('2026-12-08T02:15:05.000Z'));
  await f.guard.tick();
  assert.equal(f.state.dispatches.length, 1);
  assert.equal(f.state.dispatches[0].workflow, 'nightly.yml');
  assert.deepEqual(f.state.dispatches[0].body, { ref: 'main', return_run_details: true });

  // Zero AI tasks and zero dispatch_events created!
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM tasks').n, 0);
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM dispatch_events').n, 0);

  // Recorded in both actions_schedule_guard_dispatches and bot_workflow_dispatches anti-self-recursion ledger!
  const guardDispatch = copyGet(f.h.store, 'SELECT * FROM actions_schedule_guard_dispatches WHERE workflow_path=?', '.github/workflows/nightly.yml');
  assert.equal(guardDispatch.state, 'dispatched');
  assert.equal(guardDispatch.cycle_key, '2026-12-08T02:00:00.000Z');
  assert.equal(guardDispatch.dispatch_run_id, 5001);
  const bwd = copyGet(f.h.store, 'SELECT * FROM bot_workflow_dispatches WHERE run_id=5001');
  assert.ok(bwd);
  assert.equal(bwd.source, 'schedule_guard');
  assert.equal(bwd.state, 'sent');
  assert.equal(bwd.workflow, '.github/workflows/nightly.yml');
  assert.equal(bwd.ref, 'main');

  // Subsequent ticks in same cycle never dispatch a second time.
  f.setNow(Date.parse('2026-12-08T02:30:00.000Z'));
  await f.guard.tick();
  assert.equal(f.state.dispatches.length, 1);

  // Non-default branch push does NOT trigger a workflow rescan.
  const contentsBefore = f.state.requests.filter(r => r.path.includes('/contents/.github/workflows')).length;
  await f.deliverHook('push', {
    ref: 'refs/heads/feature-pr',
    repository: { id: 101, default_branch: 'main' },
    commits: [{ added: ['.github/workflows/untrusted.yml'], modified: [], removed: [] }],
  });
  await f.guard.tick();
  assert.equal(f.state.requests.filter(r => r.path.includes('/contents/.github/workflows')).length, contentsBefore);

  // Default branch push modifying .github/workflows/ triggers immediate rescan. The new nightly.yml adds queue: max: the
  // inventory and the management query carry it with the recommendation to drop it, and the workflow stays guarded.
  f.state.headSha = SHA_B;
  f.state.filesBySha[SHA_B] = { '.github/workflows/nightly.yml': NIGHTLY_YAML.replace('  cancel-in-progress: false\n', '$&  queue: max\n') };
  await f.deliverHook('push', {
    ref: 'refs/heads/main',
    repository: { id: 101, default_branch: 'main' },
    commits: [{ added: [], modified: ['.github/workflows/nightly.yml'], removed: ['.github/workflows/no-dispatch.yml'] }],
  });
  await f.guard.tick();
  const afterPush = await f.query('get_actions_schedule_guard');
  assert.equal(afterPush.scan.last_scanned_sha, SHA_B);
  assert.equal(afterPush.summary.total_workflows, 1);
  const [queued] = afterPush.workflows;
  assert.deepEqual([queued.readiness, queued.cancel_in_progress, queued.concurrency_queue], ['ready', 'false', 'max']);
  assert.deepEqual(queued.recommendations.map(r => [r.code, r.severity]), [['concurrency_queue_max', 'warn'], ['schedule_guard_recommended', 'info']]);
  assert.match(queued.recommendations[0].message, /去掉 queue: max/);
  assert.equal(afterPush.summary.warnings_count, 1);
});

test('prefers local GitCache commit when present (zero GitHub contents/blob API calls)', async t => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'asg-gitcache-'));
  const workDir = mkdtempSync(join(tmpdir(), 'asg-work-'));
  t.after(() => {
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  });
  const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main'], workDir);
  git(['config', 'user.email', 'test@example.com'], workDir);
  git(['config', 'user.name', 'Test'], workDir);
  mkdirSync(join(workDir, '.github/workflows'), { recursive: true });
  writeFileSync(join(workDir, '.github/workflows/cached.yml'), NIGHTLY_YAML);
  git(['add', '.'], workDir);
  git(['commit', '-m', 'add nightly'], workDir);
  const realSha = git(['rev-parse', 'HEAD'], workDir);

  const gitCache = new GitCache(cacheDir);
  assert.equal(await gitCache.pinFromStage('101', workDir, realSha), true);

  const f = await createGuardFixture(t, {
    headSha: realSha,
    filesBySha: {}, // Empty on REST API: MUST succeed from GitCache!
    gitCache,
  });
  await f.guard.tick();

  const view = await f.query('get_actions_schedule_guard');
  assert.equal(view.summary.total_workflows, 1);
  assert.equal(view.workflows[0].workflow_path, '.github/workflows/cached.yml');
  assert.equal(f.state.requests.filter(r => r.path.includes('/contents/.github/workflows')).length, 0);
});

test('skips fallback dispatch when schedule webhook was already observed or live GitHub shows schedule/active/succeeded run', async t => {
  const f = await createGuardFixture(t, {
    startMs: Date.parse('2026-12-08T01:50:00.000Z'),
    filesBySha: {
      [SHA_A]: {
        '.github/workflows/a-webhook.yml': NIGHTLY_YAML,
        '.github/workflows/b-failed-sched.yml': NIGHTLY_YAML,
        '.github/workflows/c-active-manual.yml': NIGHTLY_YAML,
        '.github/workflows/d-success-manual.yml': NIGHTLY_YAML,
      },
    },
  });
  await f.guard.tick();

  // a-webhook.yml receives an on-time schedule webhook at 02:02 UTC.
  f.setNow(Date.parse('2026-12-08T02:02:00.000Z'));
  await f.deliverHook('workflow_run', {
    action: 'requested',
    repository: { id: 101, default_branch: 'main' },
    workflow: { path: '.github/workflows/a-webhook.yml', name: 'Nightly Suite' },
    workflow_run: {
      id: 7001,
      event: 'schedule',
      head_branch: 'main',
      status: 'queued',
      created_at: '2026-12-08T02:02:00.000Z',
    },
  });

  // b-failed-sched.yml had a schedule run on GitHub that failed -> do NOT re-trigger CI failure as delayed schedule!
  f.state.runs.push({
    id: 7002,
    repository: { id: 101 },
    workflow_basename: 'b-failed-sched.yml',
    head_branch: 'main',
    event: 'schedule',
    status: 'completed',
    conclusion: 'failure',
    created_at: '2026-12-08T02:03:00.000Z',
  });
  // c-active-manual.yml has an in_progress manual run in the cycle.
  f.state.runs.push({
    id: 7003,
    repository: { id: 101 },
    workflow_basename: 'c-active-manual.yml',
    head_branch: 'main',
    event: 'workflow_dispatch',
    status: 'in_progress',
    conclusion: null,
    created_at: '2026-12-08T02:04:00.000Z',
  });
  // d-success-manual.yml already succeeded via manual run in the cycle.
  f.state.runs.push({
    id: 7004,
    repository: { id: 101 },
    workflow_basename: 'd-success-manual.yml',
    head_branch: 'main',
    event: 'workflow_dispatch',
    status: 'completed',
    conclusion: 'success',
    created_at: '2026-12-08T02:05:00.000Z',
  });

  const runsReqsBefore = f.state.requests.filter(r => r.path.includes('a-webhook.yml/runs')).length;
  f.setNow(Date.parse('2026-12-08T02:20:00.000Z'));
  await f.guard.tick();

  assert.equal(f.state.dispatches.length, 0);
  // a-webhook.yml made 0 GitHub runs-list calls because the webhook already recorded the cycle!
  assert.equal(f.state.requests.filter(r => r.path.includes('a-webhook.yml/runs')).length, runsReqsBefore);

  const dispatches = copyAll(f.h.store, 'SELECT workflow_basename, state, reason FROM actions_schedule_guard_dispatches ORDER BY workflow_basename');
  assert.deepEqual(
    dispatches.map(d => ({ w: d.workflow_basename, s: d.state, r: d.reason })),
    [
      { w: 'a-webhook.yml', s: 'skipped', r: 'schedule_observed' },
      { w: 'b-failed-sched.yml', s: 'skipped', r: 'schedule_already_ran' },
      { w: 'c-active-manual.yml', s: 'skipped', r: 'cycle_run_active' },
      { w: 'd-success-manual.yml', s: 'skipped', r: 'cycle_already_succeeded' },
    ],
  );
});

test('late duplicate schedule safe-cancel: cancels ONLY when runA is live-confirmed held or running (queued/pending/waiting/requested/in_progress) or succeeded, and STRICTLY preserves runB when runA is cancelled/failed/timed_out/unconfirmed/out-of-cycle', async t => {
  const f = await createGuardFixture(t, {
    startMs: Date.parse('2026-12-08T01:50:00.000Z'),
    filesBySha: {
      [SHA_A]: { '.github/workflows/nightly.yml': PREEMPT_YAML },
    },
  });
  await f.guard.tick();

  // Trigger fallback runA at 02:16 UTC (run id 5001).
  f.setNow(Date.parse('2026-12-08T02:16:00.000Z'));
  await f.guard.tick();
  assert.equal(f.state.dispatches.length, 1);
  const runA = f.state.runs.find(r => r.id === 5001);
  assert.ok(runA);

  const sendLateSchedule = async (lateId, createdAt, extra = {}) => {
    const lateRun = {
      id: lateId,
      repository: { id: 101 },
      workflow_basename: 'nightly.yml',
      path: '.github/workflows/nightly.yml',
      head_branch: extra.head_branch ?? 'main',
      event: extra.event ?? 'schedule',
      status: extra.status ?? 'in_progress',
      conclusion: extra.conclusion ?? null,
      created_at: createdAt,
      html_url: `https://github.com/fixture/project-101/actions/runs/${lateId}`,
    };
    f.state.runs.push(lateRun);
    await f.deliverHook('workflow_run', {
      action: 'in_progress',
      repository: { id: 101, default_branch: 'main' },
      workflow: { path: '.github/workflows/nightly.yml', name: 'Preempt Risk' },
      workflow_run: lateRun,
    });
    await f.guard.tick();
  };

  // Case 1: ANTI-DOUBLE-KILL! runA was preempted & cancelled by cancel-in-progress: true -> MUST NOT cancel runB!
  runA.status = 'completed';
  runA.conclusion = 'cancelled';
  await sendLateSchedule(8001, '2026-12-08T02:20:00.000Z');
  assert.equal(f.state.cancels.some(c => c.runId === 8001), false);
  assert.equal(copyGet(f.h.store, 'SELECT decision FROM actions_schedule_guard_cancels WHERE late_run_id=8001').decision, 'preserved_run_a_cancelled');

  // Case 2: runA failed -> MUST NOT cancel runB!
  runA.status = 'completed';
  runA.conclusion = 'failure';
  await sendLateSchedule(8002, '2026-12-08T02:21:00.000Z');
  assert.equal(f.state.cancels.some(c => c.runId === 8002), false);
  assert.equal(copyGet(f.h.store, 'SELECT decision FROM actions_schedule_guard_cancels WHERE late_run_id=8002').decision, 'preserved_run_a_failed');

  // Case 3: runA timed_out -> MUST NOT cancel runB!
  runA.status = 'completed';
  runA.conclusion = 'timed_out';
  await sendLateSchedule(8003, '2026-12-08T02:22:00.000Z');
  assert.equal(f.state.cancels.some(c => c.runId === 8003), false);
  assert.equal(copyGet(f.h.store, 'SELECT decision FROM actions_schedule_guard_cancels WHERE late_run_id=8003').decision, 'preserved_run_a_failed');

  // Case 4: runA status unconfirmed (GitHub 500 on live re-check) -> MUST NOT cancel runB!
  f.state.runAOverrides.set(5001, { statusCode: 500, message: 'Server Error' });
  await sendLateSchedule(8004, '2026-12-08T02:23:00.000Z');
  f.state.runAOverrides.delete(5001);
  assert.equal(f.state.cancels.some(c => c.runId === 8004), false);
  assert.equal(copyGet(f.h.store, 'SELECT decision FROM actions_schedule_guard_cancels WHERE late_run_id=8004').decision, 'preserved_run_a_unconfirmed');

  // Case 5: runB belongs to NEXT cycle (2026-12-09T02:01:00Z >= nextCycleAt) -> MUST NOT cancel runB!
  runA.status = 'completed';
  runA.conclusion = 'success';
  await sendLateSchedule(8005, '2026-12-09T02:01:00.000Z');
  assert.equal(f.state.cancels.some(c => c.runId === 8005), false);
  assert.equal(copyGet(f.h.store, 'SELECT * FROM actions_schedule_guard_cancels WHERE late_run_id=8005'), undefined);

  // Case 6: runA is live-confirmed in_progress -> SAFE TO CANCEL runB!
  runA.status = 'in_progress';
  runA.conclusion = null;
  await sendLateSchedule(8006, '2026-12-08T02:24:00.000Z');
  assert.equal(f.state.cancels.some(c => c.runId === 8006), true);
  assert.equal(copyGet(f.h.store, 'SELECT decision FROM actions_schedule_guard_cancels WHERE late_run_id=8006').decision, 'cancelled');

  // Case 7: runA is live-confirmed queued -> SAFE TO CANCEL runB!
  runA.status = 'queued';
  runA.conclusion = null;
  await sendLateSchedule(8007, '2026-12-08T02:25:00.000Z');
  assert.equal(f.state.cancels.some(c => c.runId === 8007), true);
  assert.equal(copyGet(f.h.store, 'SELECT decision FROM actions_schedule_guard_cancels WHERE late_run_id=8007').decision, 'cancelled');

  // Case 8: runA is live-confirmed completed + success -> SAFE TO CANCEL runB!
  runA.status = 'completed';
  runA.conclusion = 'success';
  await sendLateSchedule(8008, '2026-12-08T02:26:00.000Z');
  assert.equal(f.state.cancels.some(c => c.runId === 8008), true);
  assert.equal(copyGet(f.h.store, 'SELECT decision FROM actions_schedule_guard_cancels WHERE late_run_id=8008').decision, 'cancelled');

  // Cases 9-11 (#87): runA still held by GitHub -> SAFE TO CANCEL runB, and the decision names runA's status. A fallback
  // waiting in a `queue: max` concurrency group is `pending`; `waiting` awaits an environment, `requested` scheduling.
  for (const [lateId, status, text, createdAt] of [
    [8010, 'pending', '在并发组中排队等待', '2026-12-08T02:28:00.000Z'],
    [8011, 'waiting', '等待环境保护规则放行', '2026-12-08T02:29:00.000Z'],
    [8012, 'requested', '已创建、等待调度', '2026-12-08T02:30:00.000Z'],
  ]) {
    runA.status = status;
    runA.conclusion = null;
    await sendLateSchedule(lateId, createdAt);
    assert.equal(f.state.cancels.some(c => c.runId === lateId), true, `runA ${status} must replace late runB`);
    const decided = copyGet(f.h.store, 'SELECT decision, detail, dispatch_run_status FROM actions_schedule_guard_cancels WHERE late_run_id=?', lateId);
    assert.equal(decided.decision, 'cancelled');
    assert.equal(decided.dispatch_run_status, status);
    assert.match(decided.detail, new RegExp(`补触发运行 #5001 为 ${status}（${text}）`));
  }

  // Case 12: runA in a status GitHub does not document -> unconfirmed, runB preserved.
  runA.status = 'paused_for_reasons';
  runA.conclusion = null;
  await sendLateSchedule(8013, '2026-12-08T02:31:00.000Z');
  assert.equal(f.state.cancels.some(c => c.runId === 8013), false);
  assert.equal(copyGet(f.h.store, 'SELECT decision FROM actions_schedule_guard_cancels WHERE late_run_id=8013').decision, 'preserved_run_a_unconfirmed');

  // Case 13: cancel_late_duplicate switched OFF -> preserves runB without calling cancel!
  const offRes = await f.command('actions_schedule_guard.update', { cancel_late_duplicate: false });
  assert.ok([200, 201].includes(offRes.status), `unexpected status ${offRes.status}`);
  assert.equal(offRes.value.state, 'succeeded');
  await sendLateSchedule(8009, '2026-12-08T02:27:00.000Z');
  assert.equal(f.state.cancels.some(c => c.runId === 8009), false);
  assert.equal(copyGet(f.h.store, 'SELECT decision FROM actions_schedule_guard_cancels WHERE late_run_id=8009').decision, 'preserved_cancel_disabled');
});

test('degrades quietly when ceiling < issue or actions: write is missing, supports exclude/include & management API, and cleans up on deleteProjectRecords', async t => {
  const f = await createGuardFixture(t, {
    ceiling: 'comment',
    permissions: { metadata: 'read', contents: 'read', actions: 'read' },
    startMs: Date.parse('2026-12-08T01:50:00.000Z'),
  });

  await f.guard.tick();
  f.setNow(Date.parse('2026-12-08T02:20:00.000Z'));
  await f.guard.tick();

  // Scans cleanly without errors, dispatches nothing, exposes exact preflight blockers.
  assert.equal(f.state.dispatches.length, 0);
  const blocked = await f.query('get_actions_schedule_guard');
  assert.equal(blocked.preflight.ready_for_dispatch, false);
  const blockerCodes = blocked.preflight.blockers.map(b => b.code);
  assert.ok(blockerCodes.includes('capability_ceiling_insufficient'));
  assert.ok(blockerCodes.includes('actions_write_missing'));
  assert.equal(blocked.workflows.find(w => w.workflow_path === '.github/workflows/nightly.yml').readiness, 'blocked_by_project_preflight');

  // Raise ceiling to issue + grant actions: write on GitHub; guard automatically refreshes incomplete permissions on next scan.
  await f.admin('/api/repositories/101/policy', 'PATCH', { capability_ceiling: 'issue' });
  f.state.permissions = { metadata: 'read', contents: 'read', actions: 'write' };
  const scanRes = await f.guard.scanRepository('101', { force: true });
  assert.equal(scanRes.scanned, true);

  const exRes = await f.command('actions_schedule_guard.update', {
    grace_minutes: 20,
    exclude_workflow: 'nightly.yml',
  });
  assert.ok([200, 201].includes(exRes.status), `unexpected status ${exRes.status}`);
  assert.equal(exRes.value.state, 'succeeded');
  assert.equal(exRes.value.result.configuration_url, '#/projects/101/automation');
  assert.deepEqual(exRes.value.result.settings.excluded_workflows, ['.github/workflows/nightly.yml']);
  assert.equal(exRes.value.result.settings.grace_minutes, 20);

  const scanCmdRes = await f.command('actions_schedule_guard.scan', {});
  assert.ok([200, 201].includes(scanCmdRes.status), `unexpected status ${scanCmdRes.status}`);
  assert.equal(scanCmdRes.value.state, 'succeeded');
  assert.equal(scanCmdRes.value.result.configuration_url, '#/projects/101/automation');

  await f.guard.tick();
  assert.equal(f.state.dispatches.length, 0); // Excluded!

  // Restore nightly.yml and trigger dispatch at 02:21 (> 20m grace).
  const inRes = await f.command('actions_schedule_guard.update', { include_workflow: '.github/workflows/nightly.yml' });
  assert.ok([200, 201].includes(inRes.status), `unexpected status ${inRes.status}`);
  assert.equal(inRes.value.state, 'succeeded');
  assert.deepEqual(inRes.value.result.settings.excluded_workflows, []);

  f.setNow(Date.parse('2026-12-08T02:21:00.000Z'));
  await f.guard.tick();
  assert.equal(f.state.dispatches.length, 1);

  const listRes = await f.query('list_actions_schedule_guard_dispatches', { limit: 10 });
  assert.equal(listRes.dispatches.length, 1);
  assert.equal(listRes.dispatches[0].state, 'dispatched');

  // Assistant permission mapping classifies actions_schedule_guard under 'schedules'.
  assert.equal(permitsManagement({ schedules: 'read' }, 'get_actions_schedule_guard', false), true);
  assert.equal(permitsManagement({ schedules: 'read' }, 'actions_schedule_guard.update', true), false);
  assert.equal(permitsManagement({ schedules: 'write' }, 'actions_schedule_guard.update', true), true);
  assert.equal(permitsManagement(fullPermissions(), 'actions_schedule_guard.scan', true), true);

  // Removing the project removes all guard tables cleanly without FK errors.
  await removeProjectRecords(f.h.store, '101', { files: false });
  for (const table of [
    'actions_schedule_guard_settings',
    'actions_schedule_guard_state',
    'actions_schedule_guard_workflows',
    'actions_schedule_guard_dispatches',
    'actions_schedule_guard_cancels',
  ]) {
    assert.equal(copyGet(f.h.store, `SELECT count(*) n FROM ${table}`).n, 0, `${table} must be empty after deleteProjectRecords`);
  }
});

test('correlates runA after 204 dispatch without workflow_run_id and preserves runB when runA remains unresolvable', async t => {
  // 1. GitHub returns 204 but materializes the run on workflow runs listing -> correlated and safely cancels runB.
  const f1 = await createGuardFixture(t, {
    dispatchMode: '204_with_run',
    startMs: Date.parse('2026-12-08T01:50:00.000Z'),
    filesBySha: { [SHA_A]: { '.github/workflows/nightly.yml': NIGHTLY_YAML } },
  });
  await f1.guard.tick();
  f1.setNow(Date.parse('2026-12-08T02:16:00.000Z'));
  await f1.guard.tick();
  const d1 = copyGet(f1.h.store, 'SELECT * FROM actions_schedule_guard_dispatches WHERE workflow_path=?', '.github/workflows/nightly.yml');
  assert.equal(d1.state, 'dispatched');
  assert.equal(d1.dispatch_run_id, 5001);

  // 2. GitHub returns 204 and runA cannot be found anywhere -> late runB MUST be preserved (fail-closed).
  const f2 = await createGuardFixture(t, {
    dispatchMode: '204_no_run',
    startMs: Date.parse('2026-12-08T01:50:00.000Z'),
    filesBySha: { [SHA_A]: { '.github/workflows/nightly.yml': NIGHTLY_YAML } },
  });
  await f2.guard.tick();
  f2.setNow(Date.parse('2026-12-08T02:16:00.000Z'));
  await f2.guard.tick();
  const d2 = copyGet(f2.h.store, 'SELECT * FROM actions_schedule_guard_dispatches WHERE workflow_path=?', '.github/workflows/nightly.yml');
  assert.equal(d2.state, 'dispatched');
  assert.equal(d2.dispatch_run_id, null);

  const lateRun = {
    id: 9101,
    repository: { id: 101 },
    workflow_basename: 'nightly.yml',
    path: '.github/workflows/nightly.yml',
    head_branch: 'main',
    event: 'schedule',
    status: 'queued',
    conclusion: null,
    created_at: '2026-12-08T02:20:00.000Z',
    html_url: 'https://github.com/fixture/project-101/actions/runs/9101',
  };
  f2.state.runs.push(lateRun);
  await f2.deliverHook('workflow_run', {
    action: 'requested',
    repository: { id: 101, default_branch: 'main' },
    workflow: { path: '.github/workflows/nightly.yml', name: 'Nightly Suite' },
    workflow_run: lateRun,
  });
  await f2.guard.tick();
  assert.equal(f2.state.cancels.length, 0);
  assert.equal(
    copyGet(f2.h.store, 'SELECT decision FROM actions_schedule_guard_cancels WHERE late_run_id=9101').decision,
    'preserved_run_a_unconfirmed',
  );
});

test('schedule guard fallback runs seamlessly trigger downstream workflow_run/workflow_job AI analysis & board_data updates while cancelling late schedule duplicates and still blocking AI reruns', async t => {
  const f = await createGuardFixture(t, {
    ceiling: 'issue',
    dispatchMode: '204_no_run', // Also proves 204 backfill runs inside Phase B BEFORE event trigger evaluation!
    startMs: Date.parse('2026-12-08T01:50:00.000Z'),
    filesBySha: { [SHA_A]: { '.github/workflows/nightly.yml': NIGHTLY_YAML } },
  });

  // Configure a board task-data rule + two downstream event triggers (workflow_run with trigger_events=['schedule'] and workflow_job),
  // both with default exclude_bot_dispatched: true.
  const boardRule = await createBoardTaskDataRule(f.h.store, '101', {
    name: 'Nightly AI Board',
    path_prefix: 'nightly-ai',
    allowed_extensions: ['.json', '.md'],
    allow_overwrite: true,
    trigger_extensions: [],
  }, 'admin');

  const runTriggerRes = await f.command('event_trigger.save', {
    name: 'Nightly Schedule AI Diagnosis',
    event: 'workflow_run',
    actor_id: 'auto',
    owner_id: 'self',
    maintainer_id: 'self',
    filters: {
      workflow: 'nightly.yml',
      branch: 'main',
      conclusions: ['success', 'failure'],
      trigger_events: ['schedule'],
    },
    guardrails: { exclude_bot_dispatched: true, cooldown_ms: 0, max_runs_per_day: 10 },
    task: {
      instruction: 'Analyze Nightly results and update the public board.',
      writes: ['workflow_dispatch', 'board_data'],
      workflow_dispatch_policy: { allowed_workflows: ['nightly.yml'], allowed_refs: ['main'], max_dispatches: 2 },
      board_data_rule_ids: [boardRule.id],
    },
  });
  assert.equal(runTriggerRes.status, 201);
  const runTriggerId = runTriggerRes.value.result.trigger.id;

  await seed(f.h.store,
    "UPDATE installed_repositories SET events=? WHERE account_id=? AND repository_id='101'",
    JSON.stringify(f.state.events),
    f.a.id,
  );
  const jobTriggerRes = await f.command('event_trigger.save', {
    name: 'Nightly Failed Job Diagnosis',
    event: 'workflow_job',
    actor_id: 'auto',
    owner_id: 'self',
    maintainer_id: 'self',
    filters: {
      workflow: '.github/workflows/nightly.yml',
      job_name: 'run*',
      branch: 'main',
      conclusions: ['failure'],
    },
    guardrails: { exclude_bot_dispatched: true, cooldown_ms: 0, max_runs_per_day: 10 },
    task: { instruction: 'Inspect failed Nightly job.' },
  });
  assert.equal(jobTriggerRes.status, 201);
  assert.equal(jobTriggerRes.value.result.preflight.workflow_job_webhook_ok, false);
  assert.deepEqual(
    jobTriggerRes.value.result.preflight.warnings.map(w => w.code),
    ['workflow_job_webhook_missing'],
  );

  // 1. Trigger delayed fallback at 02:16 UTC (GitHub returns 204 with no workflow_run_id).
  await f.guard.tick();
  f.setNow(Date.parse('2026-12-08T02:16:00.000Z'));
  await f.guard.tick();
  assert.equal(f.state.dispatches.length, 1);
  assert.equal(copyGet(f.h.store, "SELECT source FROM bot_workflow_dispatches WHERE repository_id='101'").source, 'schedule_guard');

  // 2. Fallback runA (#5001, event=workflow_dispatch) starts -> scheduleGuardWebhook backfills run_id=5001.
  const runA = {
    id: 5001,
    repository: { id: 101 },
    workflow_basename: 'nightly.yml',
    path: '.github/workflows/nightly.yml',
    name: 'Nightly Suite',
    head_branch: 'main',
    head_sha: SHA_A,
    event: 'workflow_dispatch',
    status: 'in_progress',
    conclusion: null,
    run_attempt: 1,
    created_at: '2026-12-08T02:16:02.000Z',
    html_url: 'https://github.com/fixture/project-101/actions/runs/5001',
    triggering_actor: { id: 97 },
  };
  f.state.runs.push(runA);
  await f.deliverHook('workflow_run', {
    action: 'in_progress',
    repository: { id: 101, default_branch: 'main' },
    workflow: { path: '.github/workflows/nightly.yml', name: 'Nightly Suite' },
    workflow_run: runA,
  });

  // 3. Late duplicate schedule runB (#5002) arrives -> safely cancelled (runA is in_progress), and cancelled runB does NOT fire AI triggers.
  const runB = {
    id: 5002,
    repository: { id: 101 },
    workflow_basename: 'nightly.yml',
    path: '.github/workflows/nightly.yml',
    name: 'Nightly Suite',
    head_branch: 'main',
    head_sha: SHA_A,
    event: 'schedule',
    status: 'queued',
    conclusion: null,
    run_attempt: 1,
    created_at: '2026-12-08T02:20:00.000Z',
    html_url: 'https://github.com/fixture/project-101/actions/runs/5002',
  };
  f.state.runs.push(runB);
  await f.deliverHook('workflow_run', {
    action: 'requested',
    repository: { id: 101, default_branch: 'main' },
    workflow: { path: '.github/workflows/nightly.yml', name: 'Nightly Suite' },
    workflow_run: runB,
  });
  await f.guard.tick();
  assert.deepEqual(f.state.cancels.map(c => c.runId), [5002]);
  await f.deliverHook('workflow_run', {
    action: 'completed',
    repository: { id: 101, default_branch: 'main' },
    workflow: { path: '.github/workflows/nightly.yml', name: 'Nightly Suite' },
    workflow_run: { ...runB, status: 'completed', conclusion: 'cancelled' },
  });
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM tasks').n, 0);

  // 4. Fallback runA completes (job failed, overall failure) -> BOTH workflow_job (real GitHub payload WITHOUT top-level workflow object!) AND workflow_run (trigger_events=['schedule']) triggers FIRE!
  await f.deliverHook('workflow_job', {
    action: 'completed',
    repository: { id: 101, default_branch: 'main' },
    workflow_job: {
      id: 88101,
      run_id: 5001,
      workflow_name: 'Nightly Suite',
      name: 'run-e2e',
      head_branch: 'main',
      head_sha: SHA_A,
      status: 'completed',
      conclusion: 'failure',
      html_url: 'https://github.com/fixture/project-101/actions/runs/5001/job/88101',
    },
  });
  await f.deliverHook('workflow_run', {
    action: 'completed',
    repository: { id: 101, default_branch: 'main' },
    workflow: { path: '.github/workflows/nightly.yml', name: 'Nightly Suite' },
    workflow_run: { ...runA, status: 'completed', conclusion: 'failure' },
  });

  const createdTasks = copyAll(f.h.store, 'SELECT id, input FROM tasks');
  assert.equal(createdTasks.length, 2, 'both workflow_job and schedule-filtered workflow_run event triggers must fire on fallback runA');
  // One task per trigger, told apart by the event that fired it.
  const byEvent = Object.fromEntries(createdTasks.map(row => [JSON.parse(row.input).trigger.event, row]));
  assert.deepEqual(Object.keys(byEvent).sort(), ['workflow_job', 'workflow_run']);
  const jobTask = JSON.parse(byEvent.workflow_job.input);
  const runTask = JSON.parse(byEvent.workflow_run.input);
  assert.equal(jobTask.trigger.workflow_path, '.github/workflows/nightly.yml');
  assert.equal(jobTask.trigger.schedule_guard_fallback, true);
  assert.equal(runTask.trigger.schedule_guard_fallback, true);
  assert.equal(runTask.trigger.trigger_event, 'workflow_dispatch');
  assert.equal(runTask.trigger.schedule_guard_cycle_key, '2026-12-08T02:00:00.000Z');
  assert.deepEqual(await grantedWrites(f.h.store, byEvent.workflow_run.id), ['workflow_dispatch', 'board_data']);

  // 5. AI task reruns nightly.yml via dispatch_workflow (source='task', run_id=5003) -> MUST STILL be skipped by exclude_bot_dispatched!
  await seed(f.h.store, "UPDATE tasks SET status='completed'");
  await recordBotWorkflowDispatch(f.h.store, {
    repositoryId: '101',
    taskId: byEvent.workflow_run.id,
    triggerId: runTriggerId,
    source: 'task',
    dispatchKey: 'ai-rerun-1',
    workflow: '.github/workflows/nightly.yml',
    ref: 'main',
    state: 'sent',
    runId: 5003,
    dispatchedAtMs: Date.parse('2026-12-08T02:35:00.000Z'),
  });
  await f.deliverHook('workflow_job', {
    action: 'completed',
    repository: { id: 101, default_branch: 'main' },
    workflow_job: {
      id: 88103,
      run_id: 5003,
      workflow_name: 'Nightly Suite',
      name: 'run-e2e',
      head_branch: 'main',
      head_sha: SHA_A,
      status: 'completed',
      conclusion: 'failure',
    },
  });
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM tasks').n, 2, 'AI task rerun must still be blocked against self-recursion');
  const skipped = copyGet(f.h.store, "SELECT status FROM project_event_trigger_runs WHERE dedup_key='workflow_job:88103'");
  assert.equal(skipped?.status, 'skipped_bot_dispatched');
});

test('auto-skips event_branch_mismatch workflows for both fallback dispatch and late-schedule cancellation, while keeping aligned nightly ready', async t => {
  const alignedNightly = `name: Aligned Nightly
on:
  schedule:
    - cron: '0 2 * * *'
  workflow_dispatch:
    inputs:
      skip_st:
        type: boolean
        default: false
      receipt:
        type: string
        default: ''
concurrency:
  group: nightly-\${{ github.ref }}
  cancel-in-progress: false
jobs:
  case-review:
    if: github.event_name == 'workflow_dispatch' && inputs.receipt != ''
    runs-on: ubuntu-latest
  st:
    if: vars.ENABLE_ST == 'true' && (github.event_name != 'workflow_dispatch' || inputs.skip_st != true) && inputs.receipt == ''
    runs-on: ubuntu-latest
`;
  const divergentCiOps = `name: CI Operations
on:
  schedule:
    - cron: '0 2 * * *'
  workflow_dispatch:
    inputs:
      rehearse_merge:
        type: boolean
        default: false
      pr_number:
        type: string
        required: false
jobs:
  arkts-lint:
    name: 2 · ArkTS Lint
    if: \${{ github.event_name == 'workflow_dispatch' && !inputs.rehearse_merge && inputs.pr_number == '' }}
    runs-on: ubuntu-latest
  automation-limits-audit:
    name: Automation Limits periodic audit
    if: \${{ github.event_name == 'schedule' && vars.DM_CI_AUTOMATION_LIMITS_ENABLED == 'true' }}
    runs-on: ubuntu-latest
`;
  const divergentBench = `name: Bench
on:
  schedule:
    - cron: '0 2 * * *'
  workflow_dispatch:
    inputs:
      profile:
        type: choice
        default: pi-bench
jobs:
  bench:
    if: github.event_name != 'schedule' && inputs.profile != 'gaia-main'
    runs-on: ubuntu-latest
  gaia-main:
    if: github.repository == 'org/repo' && (inputs.profile == 'gaia-main' || github.event_name == 'schedule')
    runs-on: ubuntu-latest
`;

  const f = await createGuardFixture(t, {
    ceiling: 'issue',
    startMs: Date.parse('2026-12-08T01:50:00.000Z'),
    filesBySha: {
      [SHA_A]: {
        '.github/workflows/nightly.yml': alignedNightly,
        '.github/workflows/ci-operations.yml': divergentCiOps,
        '.github/workflows/bench.yml': divergentBench,
      },
    },
  });

  await f.guard.tick();
  const view = await f.query('get_actions_schedule_guard');
  assert.equal(view.summary.total_workflows, 3);
  assert.equal(view.summary.ready_workflows, 1);
  assert.equal(view.summary.ineligible_workflows, 2);

  const byPath = Object.fromEntries(view.workflows.map(w => [w.workflow_path, w]));
  assert.equal(byPath['.github/workflows/nightly.yml'].readiness, 'ready');
  assert.deepEqual(byPath['.github/workflows/nightly.yml'].event_branch_mismatch_jobs, []);

  assert.equal(byPath['.github/workflows/ci-operations.yml'].readiness, 'event_branch_mismatch');
  assert.deepEqual(byPath['.github/workflows/ci-operations.yml'].event_branch_mismatch_jobs, [
    { job_id: 'arkts-lint', job_name: '2 · ArkTS Lint', kind: 'dispatch_only' },
    { job_id: 'automation-limits-audit', job_name: 'Automation Limits periodic audit', kind: 'schedule_only' },
  ]);
  assert.ok(byPath['.github/workflows/ci-operations.yml'].recommendations.some(r => r.code === 'event_branch_mismatch'));

  assert.equal(byPath['.github/workflows/bench.yml'].readiness, 'event_branch_mismatch');
  assert.deepEqual(byPath['.github/workflows/bench.yml'].event_branch_mismatch_jobs, [
    { job_id: 'bench', job_name: 'bench', kind: 'dispatch_only' },
    { job_id: 'gaia-main', job_name: 'gaia-main', kind: 'schedule_only' },
  ]);

  // Past 15m grace window -> ONLY aligned nightly.yml is fallback-dispatched!
  f.setNow(Date.parse('2026-12-08T02:16:00.000Z'));
  await f.guard.tick();
  assert.deepEqual(f.state.dispatches.map(d => d.workflow), ['nightly.yml']);

  // Even if a pre-upgrade dispatched row existed for ci-operations.yml, a real schedule webhook must NEVER be cancelled.
  await seed(f.h.store,
    `INSERT INTO actions_schedule_guard_dispatches
      (id, repository_id, workflow_path, workflow_basename, default_branch, cycle_key,
       cycle_at_ms, next_cycle_at_ms, grace_minutes, state, reason, dispatch_run_id,
       dispatched_at_ms, dispatched_at, created_at, updated_at)
     VALUES ('asgd_legacy_ops', '101', '.github/workflows/ci-operations.yml', 'ci-operations.yml', 'main', '2026-12-08T02:00:00.000Z',
             ?, ?, 15, 'dispatched', 'delayed_schedule_fallback', 6001, ?, '2026-12-08T02:15:00.000Z', '2026-12-08T02:15:00.000Z', '2026-12-08T02:15:00.000Z')`,
    Date.parse('2026-12-08T02:00:00.000Z'),
    Date.parse('2026-12-09T02:00:00.000Z'),
    Date.parse('2026-12-08T02:15:00.000Z'),
  );
  f.state.runs.push(
    { id: 6001, workflow_basename: 'ci-operations.yml', head_branch: 'main', event: 'workflow_dispatch', status: 'completed', conclusion: 'success', created_at: '2026-12-08T02:15:02.000Z' },
    { id: 6002, workflow_basename: 'ci-operations.yml', head_branch: 'main', event: 'schedule', status: 'queued', conclusion: null, created_at: '2026-12-08T02:20:00.000Z' },
  );
  await f.deliverHook('workflow_run', {
    action: 'requested',
    repository: { id: 101, default_branch: 'main' },
    workflow: { path: '.github/workflows/ci-operations.yml', name: 'CI Operations' },
    workflow_run: f.state.runs.find(r => r.id === 6002),
  });
  await f.guard.tick();
  assert.deepEqual(f.state.cancels, [], 'event_branch_mismatch workflow must never cancel native schedule runs');
});

test('never dispatches a workflow disabled on GitHub: lists it as disabled with its state, resumes after re-enabling without catching up missed cycles, and records a disable between check and dispatch as skipped / workflow_disabled; a cut-off state listing keeps the states it did not reach and a rate-limited 422 confirmation backs off', async t => {
  const GAIA = '.github/workflows/gaia-nightly.yml';
  const f = await createGuardFixture(t, {
    startMs: Date.parse('2026-12-08T01:50:00.000Z'),
    filesBySha: { [SHA_A]: { [GAIA]: NIGHTLY_YAML, '.github/workflows/nightly.yml': NIGHTLY_YAML } },
  });
  const disabledAt = '2026-12-07T03:10:27Z';
  f.state.workflowStates.set('gaia-nightly.yml', { state: 'disabled_manually', updated_at: disabledAt });
  const gaiaRows = () => copyAll(f.h.store, 'SELECT cycle_key, state, reason, bot_dispatch_id FROM actions_schedule_guard_dispatches WHERE workflow_path=? ORDER BY cycle_key', GAIA)
    .map(row => ({ ...row }));
  const gaiaOf = async () => (await f.query('get_actions_schedule_guard')).workflows.find(w => w.workflow_path === GAIA);
  const sent = workflow => f.state.dispatches.filter(d => d.workflow === workflow).length;

  // 1. The scan reads every workflow's state with one list call: the disabled one is listed as such, state and since when.
  await f.guard.tick();
  assert.equal(f.state.requests.filter(r => r.path === '/repos/fixture/project-101/actions/workflows').length, 1);
  const view = await f.query('get_actions_schedule_guard');
  const byPath = Object.fromEntries(view.workflows.map(w => [w.workflow_path, w]));
  assert.equal(byPath[GAIA].readiness, 'github_disabled');
  assert.equal(byPath[GAIA].github_state, 'disabled_manually');
  assert.equal(byPath[GAIA].github_state_at, '2026-12-07T03:10:27.000Z');
  assert.match(byPath[GAIA].readiness_reason, /^GitHub 上已停用（disabled_manually，2026-12-07 03:10 UTC 起）/);
  assert.equal(byPath['.github/workflows/nightly.yml'].readiness, 'ready');
  assert.equal(byPath['.github/workflows/nightly.yml'].github_state, 'active');
  assert.deepEqual(
    [view.summary.ready_workflows, view.summary.github_disabled_workflows, view.summary.ineligible_workflows],
    [1, 1, 0],
  );

  // 2. Past the grace period only nightly.yml is dispatched: no request, no dispatch row and no 422 for the disabled one.
  f.setNow(Date.parse('2026-12-08T02:16:00.000Z'));
  await f.guard.tick();
  assert.equal(sent('nightly.yml'), 1);
  assert.equal(sent('gaia-nightly.yml'), 0);
  assert.equal(f.state.refusedDispatches.length, 0);
  assert.equal(f.state.requests.filter(r => r.path.includes('/actions/workflows/gaia-nightly.yml')).length, 0);
  assert.deepEqual(gaiaRows(), []);

  // 3. Re-enabled on GitHub at 02:25: the next scan finds it active and manages it again, but the 02:00 cycle it missed
  //    while disabled is not caught up.
  f.state.workflowStates.set('gaia-nightly.yml', { state: 'active', updated_at: '2026-12-08T02:25:00Z' });
  f.setNow(Date.parse('2026-12-08T02:31:00.000Z'));
  await f.guard.tick();
  assert.equal((await gaiaOf()).readiness, 'ready');
  assert.equal((await gaiaOf()).github_state, 'active');
  assert.equal(sent('gaia-nightly.yml'), 0);
  assert.deepEqual(gaiaRows(), []);

  // 4. Its next late cycle is dispatched again.
  f.setNow(Date.parse('2026-12-09T02:16:00.000Z'));
  await f.guard.tick();
  assert.equal(sent('gaia-nightly.yml'), 1);
  assert.deepEqual(gaiaRows().map(r => [r.cycle_key, r.state]), [['2026-12-09T02:00:00.000Z', 'dispatched']]);

  // 5. Disabled on GitHub between the check and the dispatch: GitHub answers 422, the guard confirms the state and
  //    records the cycle as skipped / workflow_disabled, not failed, and drops the bot dispatch record of the refused call.
  f.state.disableOnDispatch.add('gaia-nightly.yml');
  f.setNow(Date.parse('2026-12-10T02:16:00.000Z'));
  await f.guard.tick();
  f.state.disableOnDispatch.clear();
  assert.equal(f.state.refusedDispatches.length, 1);
  assert.equal(sent('gaia-nightly.yml'), 1);
  assert.equal(sent('nightly.yml'), 3);
  assert.deepEqual(gaiaRows().at(-1), { cycle_key: '2026-12-10T02:00:00.000Z', state: 'skipped', reason: 'workflow_disabled', bot_dispatch_id: null });
  assert.equal(copyGet(f.h.store, "SELECT count(*) n FROM actions_schedule_guard_dispatches WHERE state='failed'").n, 0);
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM bot_workflow_dispatches WHERE workflow=?', GAIA).n, 1);
  assert.equal((await gaiaOf()).readiness, 'github_disabled');
  const listed = await f.query('list_actions_schedule_guard_dispatches', { limit: 20 });
  assert.equal(listed.dispatches.find(d => d.workflow_path === GAIA && d.cycle_key === '2026-12-10T02:00:00.000Z').reason, 'workflow_disabled');

  // 6. Re-enabled before the next day's scan, then disabled again after it: the check right before the dispatch finds it
  //    disabled, so nothing is sent and the cycle is skipped.
  f.state.workflowStates.set('gaia-nightly.yml', { state: 'active', updated_at: '2026-12-10T08:00:00Z' });
  f.setNow(Date.parse('2026-12-11T01:50:00.000Z'));
  await f.guard.tick();
  assert.equal((await gaiaOf()).readiness, 'ready');
  f.state.workflowStates.set('gaia-nightly.yml', { state: 'disabled_manually', updated_at: '2026-12-11T02:10:00Z' });
  const scansBefore = f.state.requests.filter(r => r.path === '/repos/fixture/project-101/actions/workflows').length;
  f.setNow(Date.parse('2026-12-11T02:16:00.000Z'));
  await f.guard.tick();
  assert.equal(f.state.requests.filter(r => r.path === '/repos/fixture/project-101/actions/workflows').length, scansBefore, 'no scan in this tick');
  assert.equal(f.state.refusedDispatches.length, 1);
  assert.equal(sent('gaia-nightly.yml'), 1);
  assert.deepEqual(gaiaRows().at(-1), { cycle_key: '2026-12-11T02:00:00.000Z', state: 'skipped', reason: 'workflow_disabled', bot_dispatch_id: null });
  const gaia = await gaiaOf();
  assert.equal(gaia.readiness, 'github_disabled');
  assert.equal(gaia.github_state_at, '2026-12-11T02:10:00.000Z');

  // 7. GitHub lists more workflows than the scan reads (three pages of 100), the managed ones on the fourth page. With or
  //    without total_count the cut-off listing is not taken as complete: the stored states it did not reach stay.
  f.state.extraListedWorkflows = 300;
  const listCalls = () => f.state.requests.filter(r => r.path === '/repos/fixture/project-101/actions/workflows');
  for (const [omitTotal, at] of [[false, '2026-12-11T06:00:00.000Z'], [true, '2026-12-11T07:00:00.000Z']]) {
    f.state.omitWorkflowTotal = omitTotal;
    const before = listCalls().length;
    f.setNow(Date.parse(at));
    await f.guard.tick();
    assert.deepEqual(listCalls().slice(before).map(r => new URLSearchParams(r.query).get('page')), ['1', '2', '3'], `total_count omitted: ${omitTotal}`);
    const cut = await gaiaOf();
    assert.deepEqual([cut.readiness, cut.github_state, cut.github_state_at], ['github_disabled', 'disabled_manually', '2026-12-11T02:10:00.000Z']);
  }
  f.state.extraListedWorkflows = 0;
  f.state.omitWorkflowTotal = false;

  // 8. Re-enabled, then disabled again as the next dispatch arrives, and GitHub rate-limits the read that would confirm
  //    it. The cycle is closed as failed (no inflight row left) and the rate limit backs the tick off rather than asking
  //    for a rescan at once.
  f.state.workflowStates.set('gaia-nightly.yml', { state: 'active', updated_at: '2026-12-11T09:00:00Z' });
  f.setNow(Date.parse('2026-12-12T01:50:00.000Z'));
  await f.guard.tick();
  assert.equal((await gaiaOf()).readiness, 'ready');
  f.state.disableOnDispatch.add('gaia-nightly.yml');
  f.state.rateLimitAfterRefusal = true;
  const refusedAtMs = Date.parse('2026-12-12T02:16:00.000Z');
  f.setNow(refusedAtMs);
  await f.guard.tick();
  assert.equal(f.state.refusedDispatches.length, 2);
  const refused = gaiaRows().at(-1);
  assert.deepEqual([refused.cycle_key, refused.state, refused.reason], ['2026-12-12T02:00:00.000Z', 'failed', 'github_http_422']);
  assert.equal(copyGet(f.h.store, "SELECT count(*) n FROM actions_schedule_guard_dispatches WHERE state='inflight'").n, 0);
  const scan = copyGet(f.h.store, 'SELECT last_error, scan_needed, next_scan_at_ms FROM actions_schedule_guard_state');
  assert.equal(scan.last_error, 'github_rate_limited');
  assert.equal(Number(scan.scan_needed), 0);
  assert.ok(Number(scan.next_scan_at_ms) >= refusedAtMs + 60_000, `backs off at least a minute: ${scan.next_scan_at_ms}`);
});
