import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
import { Redactor } from '../../../../dist/agent/common.js';
import { resolvePrincipalActor } from '../../../../dist/identity/authorization.js';
import {
  createBoardTaskDataRule,
  executeTaskBoardDataWrite,
  listBoardTaskDataWrites,
} from '../../../../dist/public-board/task-data.js';
import { createBoardExtension } from '../../../../dist/public-board/extensions.js';
import {
  saveEventTrigger,
  controlEventTrigger,
  listEventTriggers,
  listEventTriggerRuns,
  previewEventTriggerScript,
  runEventTriggerManagementQuery,
} from '../../../../dist/triggers/service.js';
import { evaluateWebhookEventTriggers, evaluateBoardDataUploadedTriggers } from '../../../../dist/triggers/engine.js';
import { recordWorkflowRunMetadata, resolveWorkflowJobMetadata } from '../../../../dist/triggers/storage.js';
import { removeProjectRecords } from '../../../../dist/projects/removal.js';
import {
  executeTaskWorkflowDispatch,
  matchBotDispatchedWebhook,
  recordBotWorkflowDispatch,
  validateWorkflowDispatchPolicy,
} from '../../../../dist/tasks/workflow-dispatch.js';
import {
  executeTaskSubscriptionTool,
  matchWebhookSubscriptions,
} from '../../../../dist/tasks/event-subscriptions.js';
import { grantedWrites, grantView, grantTaskWrites, setGrant } from '../../../../dist/tasks/grants.js';
import { liveRoleConfiguration } from '../../../../dist/roles/definition.js';
import { storedInput, taskInput } from '../../../../dist/storage/payloads.js';
import { closeEventFilterSandbox } from '../../../../dist/events/index.js';

async function createFixture(t, ceiling = 'issue') {
  const boardDir = mkdtempSync(join(tmpdir(), 'ut-ev-trig-'));
  t.after(() => rmSync(boardDir, { recursive: true, force: true }));
  const store = await openStore(':memory:', Buffer.alloc(32, 7));
  t.after(() => store.close());

  await seed(store,
    "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc-1','fixture','bot_account',NULL,?,'2026-12-01T00:00:00Z')",
    store.secrets.seal({ token: 'ghp_fixturetoken1234567890abcdef' }, 'account:acc-1'),
  );
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo-1','openJiuwen-ai/DigitalMate','9001','acc-1')");
  await seed(store, "INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at) VALUES('acc-1','repo-1',NULL,'openJiuwen-ai/DigitalMate','9001','openJiuwen-ai',0,1,'2026-12-01T00:00:00Z')");
  await seed(store,
    "INSERT INTO policies(repository_id,enabled,development_enabled,capability_ceiling) VALUES('repo-1',1,0,?)",
    ceiling,
  );
  await seed(store, "INSERT INTO github_actors(account_id,actor_id,login,updated_at) VALUES('acc-1','77777','launchpad[bot]','2026-12-01T00:00:00Z')");
  await store.settings.set('public_board.origin', { origin: 'https://boards.example.test', checked_at: '2026-12-01T00:00:00Z' });
  await seed(store, "INSERT INTO public_board_settings(repository_id,enabled,enabled_explicit,config_json,revision,updated_at,updated_by) VALUES('repo-1',1,1,'{}',1,'2026-12-01T00:00:00Z','u-admin')");
  await seed(store, "INSERT INTO users(id,username,password_hash,role,active) VALUES('u-admin','admin','hash','super_admin',1)");
  await seed(store, "INSERT INTO project_admin_assignments(user_id,repository_id) VALUES('u-admin','repo-1')");
  const adminActor = resolvePrincipalActor(store, 'u-admin', 'github.com:9001');
  const repo = copyGet(store, 'SELECT * FROM repositories WHERE id=?', 'repo-1');
  return { store, boardDir, adminActor, repo };
}

function makeWorkflowRunPayload(overrides = {}) {
  const wfName = overrides.name ?? 'GAIA Bench';
  const wfPath = overrides.path ?? '.github/workflows/bench.yml';
  return {
    action: 'completed',
    workflow: { id: 10, name: wfName, path: wfPath },
    workflow_run: {
      id: 50001,
      name: wfName,
      path: wfPath,
      workflow_id: 10,
      run_number: 42,
      run_attempt: 1,
      head_branch: 'bench-nullius',
      head_sha: 'a'.repeat(40),
      event: 'schedule',
      status: 'completed',
      conclusion: 'success',
      html_url: 'https://github.com/openJiuwen-ai/DigitalMate/actions/runs/50001',
      created_at: '2026-12-06T01:00:00Z',
      updated_at: '2026-12-06T02:00:00Z',
      actor: { id: 1234, login: 'human-dev', type: 'User' },
      ...overrides,
    },
    sender: { id: 1234, login: 'human-dev', type: 'User' },
  };
}

function makeWorkflowJobPayload(overrides = {}) {
  return {
    action: 'completed',
    workflow: { id: 10, name: 'GAIA Bench', path: '.github/workflows/bench.yml' },
    workflow_job: {
      id: 88001,
      run_id: 50001,
      workflow_name: 'GAIA Bench',
      name: 'bench-gaia-release',
      head_branch: 'bench-nullius',
      head_sha: 'b'.repeat(40),
      status: 'completed',
      conclusion: 'failure',
      html_url: 'https://github.com/openJiuwen-ai/DigitalMate/actions/runs/50001/job/88001',
      started_at: '2026-12-06T01:05:00Z',
      completed_at: '2026-12-06T01:55:00Z',
      runner_name: 'self-hosted-gaia-1',
      ...overrides,
    },
    sender: { id: 1234, login: 'human-dev', type: 'User' },
  };
}

test('event triggers match workflow_run/workflow_job/board_data.uploaded and enforce dedup, anti-self-recursion, cooldown, daily cap, and concurrency', async t => {
  const { store, adminActor } = await createFixture(t, 'issue');
  const rule = await createBoardTaskDataRule(store, 'repo-1', {
    name: 'GAIA Analysis',
    path_prefix: 'gaia-analysis',
    allowed_extensions: ['.json', '.md'],
    allow_overwrite: true,
    trigger_extensions: [],
  }, 'u-admin');

  // pull_request is allowed on deterministic task triggers only when project ceiling covers develop; under 'issue' ceiling it is blocked by capability_ceiling.
  await assert.rejects(() => saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'Pull Request Over Ceiling',
    event: 'workflow_run',
    actor_id: 'auto',
    task: { instruction: 'Nope', writes: ['pull_request'] },
  }), err => err.code === 'capability_ceiling');

  // Unknown write names are rejected with invalid_event_trigger_writes.
  await assert.rejects(() => saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'Bad Trigger',
    event: 'workflow_run',
    actor_id: 'auto',
    task: { instruction: 'Nope', writes: ['not_a_valid_write'] },
  }), err => err.code === 'invalid_event_trigger_writes');

  const saved = await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'GAIA-165 Daily Diagnosis',
    event: 'workflow_run',
    actor_id: 'auto',
    owner_id: 'self',
    maintainer_id: 'self',
    filters: {
      workflow: 'bench.yml',
      branch: 'bench-*',
      conclusions: ['success', 'failure'],
      trigger_events: ['schedule', 'workflow_dispatch'],
    },
    guardrails: {
      exclude_bot_dispatched: true,
      cooldown_ms: 60_000,
      max_runs_per_day: 2,
      concurrency: 1,
      overlap_policy: 'skip',
    },
    task: {
      instruction: 'Analyze GAIA-165 failures, rerun failed cases, and write board diagnosis JSON.',
      target_branch: 'trigger',
      writes: ['workflow_dispatch', 'board_data'],
      workflow_dispatch_policy: {
        allowed_workflows: ['bench.yml'],
        allowed_refs: ['bench-*'],
        max_dispatches: 2,
      },
      board_data_rule_ids: [rule.id],
    },
  });
  const triggerId = saved.trigger.id;
  assert.equal(saved.trigger.state, 'active');

  const baseNow = Date.parse('2026-12-06T03:00:00Z');

  // Non-matching branch / event / conclusion are ignored.
  assert.equal(
    (await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', makeWorkflowRunPayload({ head_branch: 'main' }), 'del-1', { now: baseNow })).matched,
    0,
  );
  assert.equal(
    (await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', makeWorkflowRunPayload({ conclusion: 'cancelled' }), 'del-2', { now: baseNow })).matched,
    0,
  );
  assert.equal(
    (await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', makeWorkflowRunPayload({ event: 'push' }), 'del-3', { now: baseNow })).matched,
    0,
  );

  // Matching run creates a generic task with narrow grants (NO pull_request) and structured trigger facts.
  const hit1 = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', makeWorkflowRunPayload({ id: 50001 }), 'del-hit-1', { now: baseNow });
  assert.equal(hit1.matched, 1);
  assert.equal(hit1.createdTaskIds.length, 1);
  const task1 = copyGet(store, 'SELECT * FROM tasks WHERE id=?', hit1.createdTaskIds[0]);
  assert.equal(task1.kind, 'task.request');
  assert.deepEqual(await grantedWrites(store, task1.id), ['workflow_dispatch', 'board_data']);
  const parsed1 = JSON.parse(task1.input);
  assert.equal(parsed1.trigger.run_id, 50001);
  assert.equal(parsed1.trigger.branch, 'bench-nullius');
  assert.equal(parsed1.trigger.conclusion, 'success');
  assert.deepEqual(parsed1.target, { type: 'branch', ref: 'bench-nullius' });

  // Duplicate webhook for same (run_id, run_attempt) is idempotent (no second task).
  const dup = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', makeWorkflowRunPayload({ id: 50001 }), 'del-hit-1-dup', { now: baseNow + 1000 });
  assert.equal(dup.createdTaskIds.length, 0);

  // Cooldown blocks a second distinct run within 60s.
  const cool = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', makeWorkflowRunPayload({ id: 50002 }), 'del-cool', { now: baseNow + 10_000 });
  assert.equal(cool.createdTaskIds.length, 0);
  assert.equal(cool.skipped[0].status, 'skipped_cooldown');

  // Concurrency overlap blocks after cooldown while task1 is still queued or waiting_event.
  const overlap = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', makeWorkflowRunPayload({ id: 50003 }), 'del-overlap', { now: baseNow + 120_000 });
  assert.equal(overlap.createdTaskIds.length, 0);
  assert.equal(overlap.skipped[0].status, 'skipped_overlap');

  await seed(store, "UPDATE tasks SET status='waiting_event' WHERE id=?", task1.id);
  const overlapWaitingEvent = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', makeWorkflowRunPayload({ id: 50004 }), 'del-overlap-event', { now: baseNow + 125_000 });
  assert.equal(overlapWaitingEvent.createdTaskIds.length, 0);
  assert.equal(overlapWaitingEvent.skipped[0].status, 'skipped_overlap');

  // Mark task1 completed -> now test anti-self-recursion!
  await seed(store, "UPDATE tasks SET status='completed' WHERE id=?", task1.id);

  // Case A: Exact run_id recorded in bot_workflow_dispatches -> skipped_bot_dispatched!
  await recordBotWorkflowDispatch(store, {
    repositoryId: 'repo-1',
    taskId: task1.id,
    triggerId,
    dispatchKey: 'rerun-exact',
    workflow: '.github/workflows/bench.yml',
    ref: 'bench-nullius',
    state: 'sent',
    runId: 50010,
    dispatchedAtMs: baseNow + 130_000,
  });
  const selfExact = await evaluateWebhookEventTriggers(
    store,
    'repo-1',
    'workflow_run',
    makeWorkflowRunPayload({ id: 50010, event: 'workflow_dispatch' }),
    'del-self-exact',
    { now: baseNow + 190_000 },
  );
  assert.equal(selfExact.createdTaskIds.length, 0);
  assert.equal(selfExact.skipped[0].status, 'skipped_bot_dispatched');

  // Case B: 204 fallback (run_id was NULL at dispatch time) + bot actor -> matched by correlation & backfills run_id!
  const dispatch204 = await recordBotWorkflowDispatch(store, {
    repositoryId: 'repo-1',
    taskId: task1.id,
    triggerId,
    dispatchKey: 'rerun-204',
    workflow: '.github/workflows/bench.yml',
    ref: 'bench-nullius',
    state: 'sent',
    runId: null,
    dispatchedAtMs: baseNow + 200_000,
  });
  const self204 = await evaluateWebhookEventTriggers(
    store,
    'repo-1',
    'workflow_run',
    makeWorkflowRunPayload({
      id: 50011,
      event: 'workflow_dispatch',
      created_at: new Date(baseNow + 205_000).toISOString(),
      actor: { id: 77777, login: 'launchpad[bot]', type: 'Bot' },
    }),
    'del-self-204',
    { now: baseNow + 260_000 },
  );
  assert.equal(self204.createdTaskIds.length, 0);
  assert.equal(self204.skipped[0].status, 'skipped_bot_dispatched');
  assert.equal(copyGet(store, 'SELECT run_id FROM bot_workflow_dispatches WHERE id=?', dispatch204).run_id, 50011);

  // Case C: Human manual workflow_dispatch MUST NOT be excluded by anti-self-recursion!
  const humanDispatch = await evaluateWebhookEventTriggers(
    store,
    'repo-1',
    'workflow_run',
    makeWorkflowRunPayload({
      id: 50012,
      event: 'workflow_dispatch',
      created_at: new Date(baseNow + 300_000).toISOString(),
      actor: { id: 9999, login: 'alice', type: 'User' },
    }),
    'del-human-dispatch',
    { now: baseNow + 360_000 },
  );
  assert.equal(humanDispatch.createdTaskIds.length, 1);
  await seed(store, "UPDATE tasks SET status='completed' WHERE id=?", humanDispatch.createdTaskIds[0]);

  // Daily budget cap (2/day reached: task1 + humanDispatch) -> 3rd eligible run skipped_budget!
  const overBudget = await evaluateWebhookEventTriggers(
    store,
    'repo-1',
    'workflow_run',
    makeWorkflowRunPayload({ id: 50013 }),
    'del-budget',
    { now: baseNow + 500_000 },
  );
  assert.equal(overBudget.createdTaskIds.length, 0);
  assert.equal(overBudget.skipped[0].status, 'skipped_budget');

  // Next day: a parked task (waiting_permission) must NOT permanently jam concurrency overlap.
  const day2 = baseNow + 86_400_000;
  const day2Run1 = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', makeWorkflowRunPayload({ id: 50020 }), 'del-day2-1', { now: day2 });
  assert.equal(day2Run1.createdTaskIds.length, 1);
  await seed(store, "UPDATE tasks SET status='waiting_permission', error_code='github_permission_403' WHERE id=?", day2Run1.createdTaskIds[0]);
  const day2Run2 = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', makeWorkflowRunPayload({ id: 50021 }), 'del-day2-2', { now: day2 + 120_000 });
  assert.equal(day2Run2.createdTaskIds.length, 1, 'waiting_permission task does not block next trigger event as skipped_overlap');
  await seed(store, "UPDATE tasks SET status='completed' WHERE id=?", day2Run2.createdTaskIds[0]);

  // workflow_job trigger matching.
  const jobTrig = await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'GAIA Job Failure',
    event: 'workflow_job',
    actor_id: 'auto',
    owner_id: 'self',
    maintainer_id: 'self',
    filters: { workflow: 'bench.yml', job_name: 'bench-gaia-*', branch: 'bench-*', conclusions: ['failure'] },
    guardrails: { cooldown_ms: 0 },
    task: { instruction: 'Diagnose job failure' },
  });
  const jobHit = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_job', makeWorkflowJobPayload(), 'del-job-1', { now: baseNow + 600_000 });
  assert.equal(jobHit.createdTaskIds.length, 1);
  const jobTask = JSON.parse(copyGet(store, 'SELECT input FROM tasks WHERE id=?', jobHit.createdTaskIds[0]).input);
  assert.equal(jobTask.trigger.job_name, 'bench-gaia-release');

  // board_data.uploaded trigger matching + unconditional self-trigger block!
  const boardTrig = await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'On Board Upload',
    event: 'board_data.uploaded',
    actor_id: 'auto',
    owner_id: 'self',
    maintainer_id: 'self',
    filters: { path_prefix: 'gaia-results', sources: ['oidc', 'task'] },
    guardrails: { exclude_bot_dispatched: false, cooldown_ms: 0 },
    task: { instruction: 'React to new board data' },
  });
  // Self-triggered write from the same trigger MUST be blocked even when exclude_bot_dispatched is false.
  const selfBoard = await evaluateBoardDataUploadedTriggers(store, {
    repository_id: 'repo-1',
    upload_id: 'btw_self_1',
    source: 'task',
    rule_id: rule.id,
    rule_name: rule.name,
    task_id: 't-self',
    source_trigger_id: boardTrig.trigger.id,
    paths: ['gaia-results/out.json'],
    total_bytes: 64,
    sha256: 'abc',
    created_at_ms: baseNow + 700_000,
  });
  assert.equal(selfBoard.createdTaskIds.length, 0);
  assert.equal(selfBoard.skipped[0].status, 'skipped_bot_dispatched');

  // External OIDC upload fires cleanly!
  const oidcBoard = await evaluateBoardDataUploadedTriggers(store, {
    repository_id: 'repo-1',
    upload_id: 'bup_oidc_1',
    source: 'oidc',
    rule_id: 'boidc_1',
    rule_name: 'OIDC Bench',
    paths: ['gaia-results/day1.json'],
    total_bytes: 128,
    sha256: 'def',
    run_id: '90123',
    created_at_ms: baseNow + 710_000,
  });
  assert.equal(oidcBoard.createdTaskIds.length, 1);

  // Pause & list checks.
  await controlEventTrigger(store, adminActor, 'repo-1', 'pause', jobTrig.trigger.id);
  const listed = await listEventTriggers(store, 'repo-1');
  assert.equal(listed.triggers.length, 3);
  assert.equal(listed.triggers.find(x => x.id === jobTrig.trigger.id).state, 'paused');
  assert.ok((await listEventTriggerRuns(store, 'repo-1', { triggerId })).runs.length >= 5);
});

test('controlled dispatch_workflow works at issue ceiling without develop, enforces allowlist/budget/idempotency/secret-refusal, and blocks AI role self-grant', async t => {
  const { store, repo } = await createFixture(t, 'issue');

  // Verify AI roles cannot grant workflow_dispatch or board_data via grant_writes or see them in grantView.
  const managerPerms = (await liveRoleConfiguration(store, 'repo-1')).roles.find(r => r.role_id === 'manager').permissions;
  await seed(store,
    "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t-plain','repo-1','task.request','running','Plain','{}')",
  );
  await setGrant(store, { id: 't-plain', repository_id: 'repo-1' }, [], 'user:u-admin', 'init');
  const view = await grantView(store, copyGet(store, 'SELECT * FROM tasks WHERE id=?', 't-plain'), [managerPerms]);
  assert.ok(!view.grantable.includes('workflow_dispatch'));
  assert.ok(!view.grantable.includes('board_data'));
  await assert.rejects(
    () => grantTaskWrites(store, copyGet(store, 'SELECT * FROM tasks WHERE id=?', 't-plain'), { writes: ['board_data'], reason: 'escalate' }, 'role:manager', [managerPerms]),
    err => err.code === 'task_external_write_forbidden',
  );
  await assert.rejects(
    () => grantTaskWrites(store, copyGet(store, 'SELECT * FROM tasks WHERE id=?', 't-plain'), { writes: ['workflow_dispatch'], reason: 'escalate' }, 'role:manager', [managerPerms]),
    err => err.code === 'task_external_write_forbidden',
  );

  // Mock GitHub API supporting both return_run_details (200) and legacy 204 + reverse run lookup.
  const dispatchedCalls = [];
  let mode = 'details';
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url, 'http://gh.local');
    if (req.method === 'GET' && url.pathname === '/repositories/repo-1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'repo-1', full_name: 'openJiuwen-ai/DigitalMate', default_branch: 'main', owner: { id: '9001' } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 77777, login: 'launchpad[bot]' }));
      return;
    }
    if (req.method === 'POST' && url.pathname.endsWith('/actions/workflows/bench.yml/dispatches')) {
      const body = JSON.parse(raw);
      dispatchedCalls.push(body);
      if (mode === 'details') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          workflow_run_id: 77001,
          html_url: 'https://github.com/openJiuwen-ai/DigitalMate/actions/runs/77001',
        }));
      } else {
        res.writeHead(204);
        res.end();
      }
      return;
    }
    if (req.method === 'GET' && url.pathname.endsWith('/actions/workflows/bench.yml/runs')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        workflow_runs: [
          {
            id: 77002,
            head_branch: 'bench-nullius',
            event: 'workflow_dispatch',
            created_at: new Date(Date.parse('2026-12-06T05:00:00Z') + 1000).toISOString(),
            html_url: 'https://github.com/openJiuwen-ai/DigitalMate/actions/runs/77002',
            actor: { id: 77777, login: 'launchpad[bot]', type: 'Bot' },
          },
        ],
      }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const apiUrl = `http://127.0.0.1:${server.address().port}`;

  // Policy validation rejects wildcards in allowed_workflows.
  assert.throws(
    () => validateWorkflowDispatchPolicy({ allowed_workflows: ['*.yml'], max_dispatches: 2 }),
    err => err.code === 'invalid_workflow_dispatch_policy',
  );

  // Create task with narrow workflow_dispatch grant (at 'issue' ceiling — NO develop / NO pull_request!).
  const taskId = 't-dispatch-1';
  await seed(store,
    "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES(?,'repo-1','task.request','running','Bench rerun',?)",
    taskId,
    await storedInput(store, {
      generic: true,
      workflow_dispatch_policy: {
        allowed_workflows: ['.github/workflows/bench.yml'],
        allowed_refs: ['bench-*'],
        max_dispatches: 2,
      },
    }, 'repo-1'),
  );
  await setGrant(store, { id: taskId, repository_id: 'repo-1' }, ['workflow_dispatch'], 'service:svc-1', 'event_trigger');
  const task = copyGet(store, 'SELECT * FROM tasks WHERE id=?', taskId);
  const redactor = new Redactor();
  redactor.add('ghp_supersecret_value_12345');

  const runDispatch = (args, nowMs) => executeTaskWorkflowDispatch({
    store,
    task,
    repository: repo,
    redactor,
    guard: async () => {},
    apiUrl,
    args,
    now: () => nowMs,
    lookupDelayMs: 0,
  });

  // 1. Refuses unapproved workflow & ref & secret inputs.
  assert.equal((await runDispatch({ workflow: 'deploy.yml', ref: 'bench-nullius', key: 'k0', reason: 'test' }, 1000)).error, 'workflow_dispatch_workflow_forbidden');
  assert.equal((await runDispatch({ workflow: 'bench.yml', ref: 'main', key: 'k0', reason: 'test' }, 1000)).error, 'workflow_dispatch_ref_forbidden');
  assert.equal(
    (await runDispatch({ workflow: 'bench.yml', ref: 'bench-nullius', inputs: { token: 'ghp_supersecret_value_12345' }, key: 'k0', reason: 'test' }, 1000)).error,
    'workflow_dispatch_secret_in_inputs',
  );
  assert.equal(dispatchedCalls.length, 0);

  // 2. First dispatch (return_run_details=true returns run_id 77001).
  const t1 = Date.parse('2026-12-06T04:00:00Z');
  const d1 = await runDispatch({ workflow: 'bench.yml', ref: 'bench-nullius', inputs: { cases: '12,34' }, key: 'rerun-1', reason: 'Re-run 2 failed GAIA cases' }, t1);
  assert.equal(d1.ok, true, JSON.stringify(d1));
  assert.equal(d1.run_id, 77001);
  assert.equal(d1.remaining_dispatches, 1);
  assert.equal(d1.subscribe_hint.run_id, 77001);
  assert.equal(dispatchedCalls.length, 1);
  assert.equal(dispatchedCalls[0].return_run_details, true);

  // 3. Reusing key 'rerun-1' replays idempotently without calling GitHub again or consuming budget!
  const d1Replay = await runDispatch({ workflow: 'bench.yml', ref: 'bench-nullius', key: 'rerun-1', reason: 'retry' }, t1 + 5000);
  assert.equal(d1Replay.ok, true);
  assert.equal(d1Replay.replayed, true);
  assert.equal(d1Replay.run_id, 77001);
  assert.equal(dispatchedCalls.length, 1);

  // 4. Second dispatch (GitHub returns 204 -> reverse lookup discovers run_id 77002!).
  mode = '204';
  const t2 = Date.parse('2026-12-06T05:00:00Z');
  const d2 = await runDispatch({ workflow: 'bench.yml', ref: 'bench-nullius', key: 'rerun-2', reason: 'Second round verification' }, t2);
  assert.equal(d2.ok, true);
  assert.equal(d2.run_id, 77002);
  assert.equal(d2.remaining_dispatches, 0);
  assert.equal(dispatchedCalls.length, 2);

  // 5. Third dispatch blocked by persistent max_dispatches=2 budget!
  const d3 = await runDispatch({ workflow: 'bench.yml', ref: 'bench-nullius', key: 'rerun-3', reason: 'Over budget' }, t2 + 1000);
  assert.equal(d3.error, 'workflow_dispatch_budget_exhausted');
  assert.equal(dispatchedCalls.length, 2);

  // 6. Verify matchBotDispatchedWebhook recognizes both 77001 and 77002.
  assert.ok(await matchBotDispatchedWebhook(store, 'repo-1', 'workflow_run', makeWorkflowRunPayload({ id: 77001, event: 'workflow_dispatch' }), t2));
  assert.ok(await matchBotDispatchedWebhook(store, 'repo-1', 'workflow_run', makeWorkflowRunPayload({ id: 77002, event: 'workflow_dispatch' }), t2));
});

test('subscribe_event filters by job_name, trigger_event, created_after (with clock skew tolerance), and supports multi-round waiting_event wakeups', async t => {
  const { store } = await createFixture(t, 'issue');
  const taskId = 't-sub-multi';
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES(?,'repo-1','task.request','running','Multi-round','{}')", taskId);

  const dispatchedAt = '2026-12-06T06:00:00.000Z';
  await assert.rejects(
    () => executeTaskSubscriptionTool(store, copyGet(store, 'SELECT * FROM tasks WHERE id=?', taskId), 'subscribe_event', {
      events: ['workflow_run'],
      workflow: 'bench.yml',
      branch: 'bench-nullius',
      trigger_event: 'workflow_dispatch',
      created_after: dispatchedAt,
      note: 'Wait for rerun 1',
    }, { actor: 'role:manager' }),
    err => err.code === 'event_subscription_pending' && err.state === 'waiting_event',
  );
  // TaskEngine transitions the task to waiting_event upon catching TaskError('event_subscription_pending', 'waiting_event').
  await seed(store, "UPDATE tasks SET status='waiting_event' WHERE id=?", taskId);

  // An older run (created 10 minutes before dispatchedAt) must NOT match!
  const oldWake = await matchWebhookSubscriptions(store, 'repo-1', 'workflow_run', makeWorkflowRunPayload({
    id: 80001,
    event: 'workflow_dispatch',
    created_at: '2026-12-06T05:50:00.000Z',
  }), 'del-old');
  assert.equal(oldWake.tasksWoken.length, 0);

  // A schedule run (wrong trigger_event) must NOT match!
  const wrongEvWake = await matchWebhookSubscriptions(store, 'repo-1', 'workflow_run', makeWorkflowRunPayload({
    id: 80002,
    event: 'schedule',
    created_at: '2026-12-06T06:01:00.000Z',
  }), 'del-wrong-ev');
  assert.equal(wrongEvWake.tasksWoken.length, 0);

  // Matching workflow_dispatch run created after dispatchedAt wakes the task!
  const hit1 = await matchWebhookSubscriptions(store, 'repo-1', 'workflow_run', makeWorkflowRunPayload({
    id: 80003,
    event: 'workflow_dispatch',
    created_at: '2026-12-06T06:00:05.000Z',
  }), 'del-hit-1');
  assert.deepEqual(hit1.tasksWoken, [taskId]);
  assert.equal(copyGet(store, 'SELECT status FROM tasks WHERE id=?', taskId).status, 'queued');

  // Round 2: task subscribes to workflow_job with job_name wildcard and wakes again!
  await seed(store, "UPDATE tasks SET status='running' WHERE id=?", taskId);
  await assert.rejects(
    () => executeTaskSubscriptionTool(store, copyGet(store, 'SELECT * FROM tasks WHERE id=?', taskId), 'subscribe_event', {
      events: ['workflow_job'],
      workflow: 'bench.yml',
      job_name: 'bench-gaia-*',
      branch: 'bench-nullius',
      note: 'Wait for rerun 2 job',
    }, { actor: 'role:manager' }),
    err => err.code === 'event_subscription_pending' && err.state === 'waiting_event',
  );
  await seed(store, "UPDATE tasks SET status='waiting_event' WHERE id=?", taskId);

  assert.equal(
    (await matchWebhookSubscriptions(store, 'repo-1', 'workflow_job', makeWorkflowJobPayload({ id: 99001, name: 'lint-only' }), 'del-job-miss')).tasksWoken.length,
    0,
  );
  const hit2 = await matchWebhookSubscriptions(store, 'repo-1', 'workflow_job', makeWorkflowJobPayload({ id: 99002, name: 'bench-gaia-release' }), 'del-job-hit');
  assert.deepEqual(hit2.tasksWoken, [taskId]);
  assert.equal(copyGet(store, 'SELECT status FROM tasks WHERE id=?', taskId).status, 'queued');
});

test('write_board_data works at read ceiling, enforces prefix/ext/overwrite/size/fail-closed secrets, audits writes, and triggers extension rebuild', async t => {
  const { store, boardDir } = await createFixture(t, 'read');

  // Create custom board extension 'bench' so trigger_extensions can enqueue it.
  await createBoardExtension(store, 'repo-1', {
    slug: 'bench',
    title: 'GAIA Benchmark',
    command: 'python3 build.py',
    enabled: true,
    routing_mode: 'static',
    triggers: { cooldown_ms: 0 },
  }, 'u-admin');

  // Rule validation rejects empty path_prefix and executable extensions like .html/.js/.sh.
  await assert.rejects(
    () => createBoardTaskDataRule(store, 'repo-1', { name: 'Bad Prefix', path_prefix: '' }, 'u-admin'),
    err => err.code === 'invalid_board_task_data_prefix',
  );
  await assert.rejects(
    () => createBoardTaskDataRule(store, 'repo-1', { name: 'Bad Ext', path_prefix: 'gaia', allowed_extensions: ['.html'] }, 'u-admin'),
    err => err.code === 'invalid_board_task_data_extensions',
  );

  const rule = await createBoardTaskDataRule(store, 'repo-1', {
    name: 'GAIA Analysis',
    path_prefix: 'gaia-analysis',
    allowed_extensions: ['.json', '.md'],
    allow_overwrite: false,
    max_file_bytes: 4096,
    trigger_extensions: ['bench'],
  }, 'u-admin');

  const taskId = 't-board-write';
  await seed(store,
    "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES(?,'repo-1','task.request','running','Board write',?)",
    taskId,
    await storedInput(store, { generic: true, board_data_rule_ids: [rule.id] }, 'repo-1'),
  );
  await setGrant(store, { id: taskId, repository_id: 'repo-1' }, ['board_data'], 'user:u-admin', 'init');
  const task = copyGet(store, 'SELECT * FROM tasks WHERE id=?', taskId);

  let poked = 0;
  let uploadedNotice = null;
  const runWrite = args => executeTaskBoardDataWrite({
    store,
    task,
    boardDirectory: boardDir,
    args,
    pokeExtensions: () => { poked++; },
    onUploaded: notice => { uploadedNotice = notice; },
  });

  // 1. Out-of-prefix, forbidden extension, oversized payload rejected before disk touch.
  assert.equal((await runWrite({ path: 'other/a.json', content: '{}' })).error, 'board_task_data_path_forbidden');
  assert.equal((await runWrite({ path: 'gaia-analysis/evil.html', content: '<script>1</script>' })).error, 'board_task_data_extension_forbidden');
  assert.equal((await runWrite({ path: 'gaia-analysis/big.json', content: 'x'.repeat(5000) })).error, 'board_data_file_too_large');

  // 2. Secret / private key / bpat_ token rejected fail-closed AND recorded as 'rejected' audit row with nothing on disk.
  const secretAttempt = await runWrite({
    path: 'gaia-analysis/leaked.json',
    content: JSON.stringify({ token: 'bpat_0123456789ab.0123456789abcdef0123456789abcdef0123456789abcdef' }),
  });
  assert.equal(secretAttempt.error, 'board_data_secret_blocked');
  assert.equal(existsSync(join(boardDir, 'data', 'repo-1', 'gaia-analysis', 'leaked.json')), false);

  // 3. Clean JSON succeeds, persists under $BOARD_DATA_DIR, queues 'bench' with triggerKind='task_board_data', and pokes scheduler!
  const payload = JSON.stringify({ date: '2026-12-06', pass_rate: 0.782, flaky_cases: ['gaia-42'] }, null, 2);
  const ok = await runWrite({ path: 'gaia-analysis/2026-12-06.json', content: payload });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.triggered_extensions, ['bench']);
  assert.equal(poked, 1);
  assert.equal(uploadedNotice?.source, 'task');
  assert.deepEqual(uploadedNotice?.paths, ['gaia-analysis/2026-12-06.json']);
  assert.equal(readFileSync(join(boardDir, 'data', 'repo-1', 'gaia-analysis', '2026-12-06.json'), 'utf8'), payload);

  const [extRow] = await store.pg.sql`SELECT pending_trigger_json FROM public_board_extensions WHERE repository_id='repo-1' AND slug='bench'`;
  const pending = JSON.parse(extRow.pending_trigger_json);
  assert.equal(pending.triggerKind, 'task_board_data');

  // 4. allow_overwrite: false rejects overwriting the same file and records 'rejected' audit row.
  const overwrite = await runWrite({ path: 'gaia-analysis/2026-12-06.json', content: '{"v":2}' });
  assert.equal(overwrite.error, 'board_data_already_exists');

  const writes = (await listBoardTaskDataWrites(store, 'repo-1')).writes;
  assert.equal(writes.length, 3);
  assert.deepEqual(writes.map(w => w.status), ['rejected', 'written', 'rejected']);
});

test('schedule_guard fallback dispatches trigger workflow_run/workflow_job AI analysis even with exclude_bot_dispatched and trigger_events=["schedule"], while task reruns remain blocked', async t => {
  const { store, adminActor } = await createFixture(t, 'issue');
  const rule = await createBoardTaskDataRule(store, 'repo-1', {
    name: 'GAIA Daily Board',
    path_prefix: 'gaia-daily',
    allowed_extensions: ['.json', '.md'],
    allow_overwrite: true,
    trigger_extensions: [],
  }, 'u-admin');

  // Trigger 1: workflow_run with exclude_bot_dispatched: true AND trigger_events strictly ['schedule'].
  const runTrig = await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'GAIA Schedule-Only AI Analysis',
    event: 'workflow_run',
    actor_id: 'auto',
    owner_id: 'self',
    maintainer_id: 'self',
    filters: {
      workflow: 'bench.yml',
      branch: 'main',
      conclusions: ['success', 'failure'],
      trigger_events: ['schedule'],
    },
    guardrails: {
      exclude_bot_dispatched: true,
      cooldown_ms: 0,
      max_runs_per_day: 10,
      concurrency: 2,
      overlap_policy: 'skip',
    },
    task: {
      instruction: 'Analyze scheduled GAIA run and update board.',
      writes: ['workflow_dispatch', 'board_data'],
      workflow_dispatch_policy: { allowed_workflows: ['bench.yml'], allowed_refs: ['main'], max_dispatches: 2 },
      board_data_rule_ids: [rule.id],
    },
  });

  // Trigger 2: workflow_run strictly filtering ['push'] -> must NOT match schedule_guard fallback.
  await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'Push-Only Trigger',
    event: 'workflow_run',
    actor_id: 'auto',
    owner_id: 'self',
    maintainer_id: 'self',
    filters: {
      workflow: 'bench.yml',
      branch: 'main',
      conclusions: ['success', 'failure'],
      trigger_events: ['push'],
    },
    guardrails: { exclude_bot_dispatched: true, cooldown_ms: 0 },
    task: { instruction: 'Only for push runs' },
  });

  // Trigger 3: workflow_job with exclude_bot_dispatched: true.
  await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'GAIA Job AI Analysis',
    event: 'workflow_job',
    actor_id: 'auto',
    owner_id: 'self',
    maintainer_id: 'self',
    filters: {
      workflow: 'bench.yml',
      job_name: 'bench-gaia-*',
      branch: 'main',
      conclusions: ['failure'],
    },
    guardrails: { exclude_bot_dispatched: true, cooldown_ms: 0 },
    task: { instruction: 'Analyze failed GAIA job' },
  });

  const baseNow = Date.parse('2026-12-08T02:15:00Z');
  const bwdId = await recordBotWorkflowDispatch(store, {
    repositoryId: 'repo-1',
    taskId: null,
    triggerId: null,
    source: 'schedule_guard',
    dispatchKey: 'schedule_guard:.github/workflows/bench.yml:2026-12-08T02:00:00.000Z',
    workflow: '.github/workflows/bench.yml',
    ref: 'main',
    state: 'sent',
    runId: 61001,
    dispatchedAtMs: baseNow,
  });
  assert.equal(copyGet(store, 'SELECT source FROM bot_workflow_dispatches WHERE id=?', bwdId).source, 'schedule_guard');

  await seed(store,
    `INSERT INTO actions_schedule_guard_dispatches
      (id, repository_id, workflow_path, workflow_basename, default_branch, cycle_key,
       cycle_at_ms, next_cycle_at_ms, grace_minutes, state, reason, bot_dispatch_id,
       dispatch_run_id, dispatched_at_ms, dispatched_at, created_at, updated_at)
     VALUES ('asgd_ut_1','repo-1','.github/workflows/bench.yml','bench.yml','main','2026-12-08T02:00:00.000Z',
       ?,?,?, 'dispatched', 'delayed_schedule_fallback', ?, 61001, ?, ?, ?, ?)`,
    Date.parse('2026-12-08T02:00:00Z'),
    Date.parse('2026-12-09T02:00:00Z'),
    15,
    bwdId,
    baseNow,
    new Date(baseNow).toISOString(),
    new Date(baseNow).toISOString(),
    new Date(baseNow).toISOString(),
  );

  // 1. matchBotDispatchedWebhook MUST return null for schedule_guard run_id (both workflow_run and workflow_job).
  const runPayload = makeWorkflowRunPayload({
    id: 61001,
    head_branch: 'main',
    event: 'workflow_dispatch',
    conclusion: 'success',
    created_at: new Date(baseNow + 2000).toISOString(),
    actor: { id: 77777, login: 'launchpad[bot]', type: 'Bot' },
  });
  const jobPayload = makeWorkflowJobPayload({
    id: 91001,
    run_id: 61001,
    head_branch: 'main',
    conclusion: 'failure',
  });
  assert.equal(await matchBotDispatchedWebhook(store, 'repo-1', 'workflow_run', runPayload, baseNow + 60_000), null);
  assert.equal(await matchBotDispatchedWebhook(store, 'repo-1', 'workflow_job', jobPayload, baseNow + 60_000), null);

  // 2. workflow_run trigger (trigger_events=['schedule'] + exclude_bot_dispatched=true) FIRES; push-only trigger does NOT.
  const runOutcome = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', runPayload, 'del-sg-run', { now: baseNow + 60_000 });
  assert.equal(runOutcome.matched, 1);
  assert.equal(runOutcome.createdTaskIds.length, 1);
  const runTask = JSON.parse(copyGet(store, 'SELECT input FROM tasks WHERE id=?', runOutcome.createdTaskIds[0]).input);
  assert.equal(runTask.trigger.trigger_event, 'workflow_dispatch');
  assert.equal(runTask.trigger.schedule_guard_fallback, true);
  assert.equal(runTask.trigger.schedule_guard_dispatch_id, 'asgd_ut_1');
  assert.equal(runTask.trigger.schedule_guard_cycle_key, '2026-12-08T02:00:00.000Z');
  assert.deepEqual(await grantedWrites(store, runOutcome.createdTaskIds[0]), ['workflow_dispatch', 'board_data']);

  // 3. workflow_job trigger (exclude_bot_dispatched=true) ALSO FIRES with schedule_guard_fallback metadata.
  const jobOutcome = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_job', jobPayload, 'del-sg-job', { now: baseNow + 61_000 });
  assert.equal(jobOutcome.matched, 1);
  assert.equal(jobOutcome.createdTaskIds.length, 1);
  const jobTask = JSON.parse(copyGet(store, 'SELECT input FROM tasks WHERE id=?', jobOutcome.createdTaskIds[0]).input);
  assert.equal(jobTask.trigger.schedule_guard_fallback, true);
  assert.equal(jobTask.trigger.schedule_guard_cycle_key, '2026-12-08T02:00:00.000Z');

  // 4. Unmatched 204 schedule_guard dispatch (run_id IS NULL) MUST NOT trigger fallback bot-dispatch suppression either.
  await recordBotWorkflowDispatch(store, {
    repositoryId: 'repo-1',
    taskId: null,
    triggerId: null,
    source: 'schedule_guard',
    dispatchKey: 'schedule_guard:.github/workflows/bench.yml:2026-12-09T02:00:00.000Z',
    workflow: '.github/workflows/bench.yml',
    ref: 'main',
    state: 'sent',
    runId: null,
    dispatchedAtMs: baseNow + 86_400_000,
  });
  const unmatchedPayload = makeWorkflowRunPayload({
    id: 61099,
    head_branch: 'main',
    event: 'workflow_dispatch',
    created_at: new Date(baseNow + 86_402_000).toISOString(),
    actor: { id: 77777, login: 'launchpad[bot]', type: 'Bot' },
  });
  assert.equal(await matchBotDispatchedWebhook(store, 'repo-1', 'workflow_run', unmatchedPayload, baseNow + 86_410_000), null);

  // 5. AI task rerun (source='task') MUST STILL be blocked by exclude_bot_dispatched: true!
  await seed(store, "UPDATE tasks SET status='completed' WHERE id IN (?,?)", runOutcome.createdTaskIds[0], jobOutcome.createdTaskIds[0]);
  await recordBotWorkflowDispatch(store, {
    repositoryId: 'repo-1',
    taskId: runOutcome.createdTaskIds[0],
    triggerId: runTrig.trigger.id,
    source: 'task',
    dispatchKey: 'gaia-rerun-1',
    workflow: '.github/workflows/bench.yml',
    ref: 'main',
    state: 'sent',
    runId: 61002,
    dispatchedAtMs: baseNow + 120_000,
  });
  const rerunJobOutcome = await evaluateWebhookEventTriggers(
    store,
    'repo-1',
    'workflow_job',
    makeWorkflowJobPayload({ id: 91002, run_id: 61002, head_branch: 'main', conclusion: 'failure' }),
    'del-rerun-job',
    { now: baseNow + 180_000 },
  );
  assert.equal(rerunJobOutcome.createdTaskIds.length, 0);
  assert.equal(rerunJobOutcome.skipped[0].status, 'skipped_bot_dispatched');
});

test('real GitHub workflow_job payloads (without payload.workflow) resolve .github/workflows/*.yml across event triggers, subscribe_event, and matchBotDispatchedWebhook', async t => {
  const { store, adminActor } = await createFixture(t, 'issue');
  const baseNow = Date.parse('2026-12-09T02:00:00Z');

  // Authentic GitHub workflow_job payloads NEVER include a top-level `workflow` object.
  const makeRealGitHubJobPayload = (overrides = {}) => ({
    action: 'completed',
    workflow_job: {
      id: 99001,
      run_id: 70001,
      workflow_name: 'Nightly',
      name: 'Bench Nullius (GAIA full) / Bench Nullius GAIA',
      head_branch: 'main',
      head_sha: 'c'.repeat(40),
      status: 'completed',
      conclusion: 'success',
      html_url: 'https://github.com/openJiuwen-ai/DigitalMate/actions/runs/70001/job/99001',
      started_at: '2026-12-09T01:05:00Z',
      completed_at: '2026-12-09T01:55:00Z',
      ...overrides,
    },
    sender: { id: 77777, login: 'digitalmate-bot[bot]', type: 'Bot' },
  });

  await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'GAIA Nightly Path Trigger',
    event: 'workflow_job',
    actor_id: 'auto',
    owner_id: 'self',
    maintainer_id: 'self',
    filters: {
      workflow: '.github/workflows/nightly.yml',
      job_name: 'Bench Nullius*',
      branch: 'main',
      conclusions: ['success', 'failure'],
    },
    guardrails: { exclude_bot_dispatched: true, cooldown_ms: 0, max_runs_per_day: 20, concurrency: 3 },
    task: { instruction: 'Analyze Nightly GAIA job.' },
  });

  await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'GAIA Main Bench Path Trigger',
    event: 'workflow_job',
    actor_id: 'auto',
    owner_id: 'self',
    maintainer_id: 'self',
    filters: {
      workflow: '.github/workflows/bench-gaia-main.yml',
      job_name: 'Bench Nullius GAIA (main)',
      branch: 'main',
      conclusions: ['success', 'failure'],
    },
    guardrails: { exclude_bot_dispatched: true, cooldown_ms: 0, max_runs_per_day: 20, concurrency: 3 },
    task: { instruction: 'Analyze Main GAIA job.' },
  });

  // 1. Resolution via workflow_run_metadata populated from an earlier workflow_run.in_progress webhook.
  await recordWorkflowRunMetadata(store, 'repo-1', 'workflow_run', {
    action: 'in_progress',
    workflow: { id: 101, name: 'Nightly', path: '.github/workflows/nightly.yml' },
    workflow_run: {
      id: 70001,
      name: 'Nightly',
      path: '.github/workflows/nightly.yml',
      event: 'schedule',
      head_branch: 'main',
      status: 'in_progress',
    },
  }, baseNow);

  const realJob1 = makeRealGitHubJobPayload({ id: 99001, run_id: 70001, workflow_name: 'Nightly' });
  assert.equal('workflow' in realJob1, false);
  const resolved1 = await resolveWorkflowJobMetadata(store, 'repo-1', realJob1);
  assert.equal(resolved1.workflow_path, '.github/workflows/nightly.yml');
  assert.equal(resolved1.trigger_event, 'schedule');
  assert.equal(resolved1.source, 'workflow_run_metadata');

  const out1 = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_job', realJob1, 'del-real-1', { now: baseNow + 1000 });
  assert.equal(out1.createdTaskIds.length, 1);
  const task1 = JSON.parse(copyGet(store, 'SELECT input FROM tasks WHERE id=?', out1.createdTaskIds[0]).input);
  assert.equal(task1.trigger.workflow_path, '.github/workflows/nightly.yml');
  assert.equal(task1.trigger.trigger_event, 'schedule');

  // 2. Resolution via actions_schedule_guard_dispatches (even if no workflow_run webhook arrived first).
  await seed(store,
    `INSERT INTO actions_schedule_guard_dispatches
      (id, repository_id, workflow_path, workflow_basename, default_branch, cycle_key,
       cycle_at_ms, next_cycle_at_ms, grace_minutes, state, reason, dispatch_run_id,
       dispatched_at_ms, dispatched_at, created_at, updated_at)
     VALUES ('asgd_real_2','repo-1','.github/workflows/nightly.yml','nightly.yml','main','2026-12-09T01:00:00.000Z',
       ?,?,?, 'dispatched', 'delayed_schedule_fallback', 70002, ?, ?, ?, ?)`,
    baseNow - 3600_000,
    baseNow + 82800_000,
    15,
    baseNow - 2700_000,
    new Date(baseNow - 2700_000).toISOString(),
    new Date(baseNow - 2700_000).toISOString(),
    new Date(baseNow - 2700_000).toISOString(),
  );
  const realJob2 = makeRealGitHubJobPayload({ id: 99002, run_id: 70002, workflow_name: 'Nightly' });
  const resolved2 = await resolveWorkflowJobMetadata(store, 'repo-1', realJob2);
  assert.equal(resolved2.workflow_path, '.github/workflows/nightly.yml');
  assert.equal(resolved2.source, 'schedule_guard_dispatch');
  const out2 = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_job', realJob2, 'del-real-2', { now: baseNow + 2000 });
  assert.equal(out2.createdTaskIds.length, 1);
  const task2 = JSON.parse(copyGet(store, 'SELECT input FROM tasks WHERE id=?', out2.createdTaskIds[0]).input);
  assert.equal(task2.trigger.workflow_path, '.github/workflows/nightly.yml');
  assert.equal(task2.trigger.schedule_guard_fallback, true);

  // 3. Resolution via unambiguous workflow_name in actions_schedule_guard_workflows; ambiguous duplicates stay fail-closed.
  const nowIso = new Date(baseNow).toISOString();
  await seed(store,
    `INSERT INTO actions_schedule_guard_workflows
      (repository_id, workflow_path, workflow_basename, workflow_name, crons_json, invalid_crons_json,
       has_workflow_dispatch, required_inputs_missing_default_json, event_branch_mismatch_jobs_json,
       has_concurrency, concurrency_group, cancel_in_progress, has_schedule_guard, parse_error,
       first_seen_at_ms, last_seen_sha, updated_at)
     VALUES
      ('repo-1','.github/workflows/bench-gaia-main.yml','bench-gaia-main.yml','Bench Nullius GAIA (main)','["0 19 * * *"]','[]',1,'[]','[]',0,NULL,'unset',0,NULL,?,?,?),
      ('repo-1','.github/workflows/dup-a.yml','dup-a.yml','Shared CI','["0 1 * * *"]','[]',1,'[]','[]',0,NULL,'unset',0,NULL,?,?,?),
      ('repo-1','.github/workflows/dup-b.yml','dup-b.yml','Shared CI','["0 2 * * *"]','[]',1,'[]','[]',0,NULL,'unset',0,NULL,?,?,?)`,
    baseNow, 'a'.repeat(40), nowIso,
    baseNow, 'a'.repeat(40), nowIso,
    baseNow, 'a'.repeat(40), nowIso,
  );
  const realJob3 = makeRealGitHubJobPayload({
    id: 99003,
    run_id: 70003,
    workflow_name: 'Bench Nullius GAIA (main)',
    name: 'Bench Nullius GAIA (main)',
  });
  assert.equal((await resolveWorkflowJobMetadata(store, 'repo-1', realJob3)).source, 'schedule_guard_workflow_name');
  const out3 = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_job', realJob3, 'del-real-3', { now: baseNow + 3000 });
  assert.equal(out3.createdTaskIds.length, 1);

  const ambiguousJob = makeRealGitHubJobPayload({ id: 99004, run_id: 70004, workflow_name: 'Shared CI', name: 'lint' });
  const ambiguousResolved = await resolveWorkflowJobMetadata(store, 'repo-1', ambiguousJob);
  assert.equal(ambiguousResolved.workflow_path, null);
  assert.equal(ambiguousResolved.source, 'none');

  // 4. subscribe_event wakes cleanly on real GitHub workflow_job payload (no payload.workflow) using workflow_run_metadata.
  await seed(store,
    `INSERT INTO tasks(id,repository_id,kind,summary,input,status,phase,attempt,wait_count,next_run_at,created_at,updated_at)
     VALUES('task-sub-wfj','repo-1','task.request','wait job',?,'waiting_event','model',1,0,0,?,?)`,
    await storedInput(store, { target: { type: 'repo' } }, 'repo-1'),
    nowIso,
    nowIso,
  );
  await assert.rejects(
    () => executeTaskSubscriptionTool(
      store,
      copyGet(store, "SELECT * FROM tasks WHERE id='task-sub-wfj'"),
      'subscribe_event',
      {
        events: ['workflow_job'],
        workflow: '.github/workflows/nightly.yml',
        job_name: 'Bench Nullius*',
        trigger_event: 'schedule',
        note: 'Wait for Nightly GAIA job',
        timeout_seconds: 600,
      },
    ),
    err => err.code === 'event_subscription_pending',
  );
  await seed(store, "UPDATE tasks SET status='waiting_event' WHERE id='task-sub-wfj'");
  const wake = await matchWebhookSubscriptions(store, 'repo-1', 'workflow_job', realJob1, 'del-sub-wfj');
  assert.equal(wake.matched.length, 1);
  assert.deepEqual(wake.tasksWoken, ['task-sub-wfj']);
  const wokenInput = JSON.parse(copyGet(store, "SELECT input FROM tasks WHERE id='task-sub-wfj'").input);
  assert.equal(wokenInput.event_wakeups[0].payload_excerpt.workflow_job.workflow_path, '.github/workflows/nightly.yml');

  // 5. matchBotDispatchedWebhook fallback (run_id IS NULL) resolves real workflow_job path AND skips when trigger_event is 'schedule'.
  await recordBotWorkflowDispatch(store, {
    repositoryId: 'repo-1',
    taskId: out1.createdTaskIds[0],
    triggerId: null,
    source: 'task',
    dispatchKey: 'rerun-204-no-run',
    workflow: '.github/workflows/nightly.yml',
    ref: 'main',
    state: 'sent',
    runId: null,
    dispatchedAtMs: baseNow + 10_000,
  });
  // Run 70001 has cached trigger_event='schedule' -> must NOT be false-positive suppressed as bot workflow_dispatch!
  assert.equal(await matchBotDispatchedWebhook(store, 'repo-1', 'workflow_job', realJob1, baseNow + 20_000), null);
  // Run 70005 has cached trigger_event='workflow_dispatch' and path='.github/workflows/nightly.yml' -> matched & correlated!
  await recordWorkflowRunMetadata(store, 'repo-1', 'workflow_run', {
    action: 'requested',
    workflow: { id: 101, name: 'Nightly', path: '.github/workflows/nightly.yml' },
    workflow_run: {
      id: 70005,
      name: 'Nightly',
      path: '.github/workflows/nightly.yml',
      event: 'workflow_dispatch',
      head_branch: 'main',
    },
  }, baseNow + 15_000);
  const rerunRealJob = makeRealGitHubJobPayload({
    id: 99005,
    run_id: 70005,
    workflow_name: 'Nightly',
    started_at: new Date(baseNow + 16_000).toISOString(),
  });
  const botMatch = await matchBotDispatchedWebhook(store, 'repo-1', 'workflow_job', rerunRealJob, baseNow + 25_000);
  assert.ok(botMatch, '204 fallback must correlate real workflow_job payload via cached workflow_run_metadata');
  assert.equal(botMatch.task_id, out1.createdTaskIds[0]);

  // 6. deleteProjectRecords cleans up workflow_run_metadata rows for the deleted project.
  assert.ok(copyGet(store, "SELECT COUNT(*) n FROM workflow_run_metadata WHERE repository_id='repo-1'").n >= 2);
  await removeProjectRecords(store, 'repo-1');
  assert.equal(copyGet(store, "SELECT COUNT(*) n FROM workflow_run_metadata WHERE repository_id='repo-1'").n, 0);
});

test('event trigger preflight reports missing workflow_job and workflow_run GitHub App webhook subscriptions and clears once subscribed', async t => {
  const { store, adminActor } = await createFixture(t, 'issue');
  await seed(store, "UPDATE accounts SET type='github_app', app_id='6067921' WHERE id='acc-1'");
  await seed(store,
    "UPDATE installed_repositories SET installation_id='189231147', events=? WHERE account_id='acc-1' AND repository_id='repo-1'",
    JSON.stringify(['push', 'workflow_run']),
  );

  // Before any active workflow_job trigger exists, capability flag is false and warnings list is empty.
  const initial = await listEventTriggers(store, 'repo-1');
  assert.equal(initial.preflight.account_type, 'github_app');
  assert.equal(initial.preflight.workflow_run_webhook_ok, true);
  assert.equal(initial.preflight.workflow_job_webhook_ok, false);
  assert.deepEqual(initial.preflight.warnings, []);

  // Saving an enabled workflow_job trigger immediately returns workflow_job_webhook_missing warning.
  const savedJob = await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'GAIA Job Trigger',
    event: 'workflow_job',
    actor_id: 'auto',
    owner_id: 'self',
    maintainer_id: 'self',
    filters: { workflow: '.github/workflows/nightly.yml', job_name: 'Bench*' },
    task: { instruction: 'Analyze GAIA job' },
  });
  assert.equal(savedJob.preflight.workflow_job_webhook_ok, false);
  assert.deepEqual(savedJob.preflight.warnings.map(w => w.code), ['workflow_job_webhook_missing']);

  const afterSave = await listEventTriggers(store, 'repo-1');
  assert.deepEqual(afterSave.preflight.warnings.map(w => w.code), ['workflow_job_webhook_missing']);

  // Pausing clears active-trigger warning; resuming surfaces it again.
  const paused = await controlEventTrigger(store, adminActor, 'repo-1', 'pause', savedJob.trigger.id, savedJob.trigger.revision);
  assert.deepEqual(paused.preflight.warnings, []);
  const resumed = await controlEventTrigger(store, adminActor, 'repo-1', 'resume', savedJob.trigger.id, paused.trigger.revision);
  assert.deepEqual(resumed.preflight.warnings.map(w => w.code), ['workflow_job_webhook_missing']);

  // Once the GitHub App installation subscribes to workflow_job (in github_installations), warning clears.
  await seed(store,
    `INSERT INTO github_installations
      (ref, github_host, app_id, installation_id, account_id, target_id, target_type, target_login,
       repository_selection, permissions, events, status, completeness, scope_pending, updated_at)
     VALUES('github.com:6067921:189231147','github.com','6067921','189231147','acc-1','9001','Organization','openJiuwen-ai',
       'selected',?,?,'active','complete',0,'2026-12-09T01:16:04Z')`,
    JSON.stringify({ actions: 'write', contents: 'read' }),
    JSON.stringify(['push', 'workflow_run', 'workflow_job']),
  );
  await seed(store,
    `INSERT INTO installation_repositories
      (installation_ref, repository_id, full_name, owner_id, owner_login, private, present, last_success_at)
     VALUES('github.com:6067921:189231147','repo-1','openJiuwen-ai/DigitalMate','9001','openJiuwen-ai',0,1,'2026-12-09T01:16:04Z')`,
  );
  const afterSubscribe = await listEventTriggers(store, 'repo-1');
  assert.equal(afterSubscribe.preflight.workflow_job_webhook_ok, true);
  assert.deepEqual(afterSubscribe.preflight.warnings, []);

  // Missing workflow_run warning triggers when workflow_run is removed from installation events.
  await seed(store,
    "UPDATE github_installations SET events=? WHERE account_id='acc-1' AND installation_id='189231147'",
    JSON.stringify(['push', 'workflow_job']),
  );
  const savedRun = await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'GAIA Run Trigger',
    event: 'workflow_run',
    actor_id: 'auto',
    owner_id: 'self',
    maintainer_id: 'self',
    filters: { workflow: '.github/workflows/nightly.yml' },
    task: { instruction: 'Analyze GAIA run' },
  });
  assert.equal(savedRun.preflight.workflow_run_webhook_ok, false);
  assert.deepEqual(savedRun.preflight.warnings.map(w => w.code), ['workflow_run_webhook_missing']);
});

test('concurrent firings of one trigger take turns: a daily budget of one and a concurrency of one each let one task through', async t => {
  const { store, adminActor } = await createFixture(t, 'issue');
  const save = async (name, workflow, guardrails) => (await saveEventTrigger(store, adminActor, 'repo-1', {
    name,
    event: 'workflow_run',
    actor_id: 'auto',
    owner_id: 'self',
    maintainer_id: 'self',
    filters: { workflow },
    guardrails: { exclude_bot_dispatched: false, cooldown_ms: 0, ...guardrails },
    task: { instruction: 'Diagnose the run' },
  })).trigger.id;
  const budget = await save('Budget of one', 'bench-budget.yml', { max_runs_per_day: 1, concurrency: 10 });
  const overlap = await save('Concurrency of one', 'bench-overlap.yml', { max_runs_per_day: 10, concurrency: 1, overlap_policy: 'skip' });

  // Test each trigger's concurrent firings (2 simultaneous deliveries + 1 lock holder = 3 PG connections, well inside test pool limit).
  const runConcurrentPair = async (triggerId, runIds, path, name) => {
    let release, entered;
    const held = new Promise(resolve => { release = resolve; }), inside = new Promise(resolve => { entered = resolve; });
    const holder = store.pg.transaction(async sql => {
      await sql`SELECT id FROM project_event_triggers WHERE id = ${triggerId} FOR UPDATE`;
      entered();
      await held;
    });
    await inside;
    const now = Date.parse('2026-12-10T03:00:00Z');
    const firings = runIds.map(id =>
      evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', makeWorkflowRunPayload({ id, path, name }), `del-race-${id}`, { now }));
    const waiting = async () => Number((await store.pg.sql`SELECT count(*) AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`)[0].n);
    for (const end = Date.now() + 5_000; await waiting() < 2;) {
      if (Date.now() > end) throw new Error('the firings never waited for the trigger');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    release();
    await holder;
    return await Promise.all(firings);
  };

  const results = [
    ...(await runConcurrentPair(budget, [60001, 60002], '.github/workflows/bench-budget.yml', 'Bench Budget')),
    ...(await runConcurrentPair(overlap, [60003, 60004], '.github/workflows/bench-overlap.yml', 'Bench Overlap')),
  ];

  assert.deepEqual(results.map(r => r.matched), [1, 1, 1, 1]);
  assert.equal(results.flatMap(r => r.createdTaskIds).length, 2);
  assert.deepEqual(
    results.flatMap(r => r.skipped).map(s => `${s.triggerId}:${s.status}`).sort(),
    [`${budget}:skipped_budget`, `${overlap}:skipped_overlap`].sort(),
  );
  const created = await store.pg.sql`SELECT trigger_id, count(*)::int AS n FROM project_event_trigger_runs
    WHERE status = 'created' GROUP BY trigger_id ORDER BY trigger_id`;
  assert.deepEqual(Object.fromEntries(created.map(r => [r.trigger_id, r.n])), { [budget]: 1, [overlap]: 1 });
  assert.equal((await store.pg.sql`SELECT count(*)::int AS n FROM tasks WHERE repository_id = 'repo-1'`)[0].n, 2);
});

test('event triggers pass PR context through workflow_run/workflow_job into PR review tasks and skip with skipped_no_pr when unassociated', async t => {
  const { store, adminActor } = await createFixture(t, 'comment');
  const now = Date.parse('2026-12-21T08:00:00Z');

  // Validation: pull_request target_mode is invalid on board_data.uploaded or combined with explicit target_branch.
  await assert.rejects(() => saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'Invalid Board PR Mode',
    event: 'board_data.uploaded',
    actor_id: 'auto',
    task: { instruction: 'Nope', target_mode: 'pull_request' },
  }), err => err.code === 'invalid_event_trigger_task');
  await assert.rejects(() => saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'Invalid Combined Target',
    event: 'workflow_run',
    actor_id: 'auto',
    task: { instruction: 'Nope', target_mode: 'pull_request', target_branch: 'main' },
  }), err => err.code === 'invalid_event_trigger_task');

  await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'L1 Passed -> PR Review',
    event: 'workflow_run',
    actor_id: 'auto',
    owner_id: 'self',
    maintainer_id: 'self',
    filters: {
      workflow: 'lint-l1.yml',
      conclusions: ['success'],
      trigger_events: ['pull_request'],
    },
    guardrails: { exclude_bot_dispatched: true, cooldown_ms: 0, max_runs_per_day: 20, concurrency: 5 },
    task: {
      instruction: 'L1 passed; run general PR review.',
      target_mode: 'pull_request',
      writes: ['review'],
    },
  });

  await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'L1 Job Passed -> PR Review',
    event: 'workflow_job',
    actor_id: 'auto',
    owner_id: 'self',
    maintainer_id: 'self',
    filters: {
      workflow: 'lint-l1.yml',
      job_name: 'lint-*',
      conclusions: ['success'],
    },
    guardrails: { exclude_bot_dispatched: true, cooldown_ms: 0, max_runs_per_day: 20, concurrency: 5 },
    task: {
      instruction: 'L1 job passed; run PR review.',
      target_mode: 'pull_request',
      writes: ['review'],
    },
  });

  // 1. workflow_run with pull_requests creates a PR-targeted review task.
  const makeLintRunPayload = overrides => ({
    ...makeWorkflowRunPayload({
      name: 'Lint L1',
      path: '.github/workflows/lint-l1.yml',
      event: 'pull_request',
      conclusion: 'success',
      ...overrides,
    }),
    workflow: { id: 22, name: 'Lint L1', path: '.github/workflows/lint-l1.yml' },
  });
  const shaPr42 = '4'.repeat(40);
  const runHit = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', makeLintRunPayload({
    id: 92001,
    head_branch: 'feat/demo',
    head_sha: shaPr42,
    pull_requests: [{ number: 42 }],
  }), 'del-pr-42', { now });
  assert.equal(runHit.createdTaskIds.length, 1);
  const taskPr42 = copyGet(store, 'SELECT * FROM tasks WHERE id=?', runHit.createdTaskIds[0]);
  assert.equal(taskPr42.object_number, 42);
  assert.equal(taskPr42.head_sha, shaPr42);
  const inputPr42 = JSON.parse(taskPr42.input);
  assert.equal(inputPr42.intent, 'review');
  assert.equal(inputPr42.contract?.endpoint, 'review');
  assert.deepEqual(inputPr42.target, { type: 'pr', number: 42, ref: shaPr42 });
  assert.equal(inputPr42.trigger.pr_number, 42);
  assert.deepEqual(await grantedWrites(store, taskPr42.id), ['review']);

  // 2. workflow_job resolves pr_number from workflow_run_metadata recorded when workflow_run arrived.
  await recordWorkflowRunMetadata(store, 'repo-1', 'workflow_run', {
    action: 'in_progress',
    workflow: { id: 22, name: 'Lint L1', path: '.github/workflows/lint-l1.yml' },
    workflow_run: {
      id: 92002,
      name: 'Lint L1',
      path: '.github/workflows/lint-l1.yml',
      event: 'pull_request',
      head_branch: 'feat/job',
      head_sha: '5'.repeat(40),
      pull_requests: [{ number: 43 }],
    },
  }, now + 1000);
  const resolvedJob = await resolveWorkflowJobMetadata(store, 'repo-1', {
    action: 'completed',
    workflow_job: { id: 93002, run_id: 92002, workflow_name: 'Lint L1', name: 'lint-check', head_branch: 'feat/job', head_sha: '5'.repeat(40), conclusion: 'success' },
  });
  assert.equal(resolvedJob.pr_number, 43);
  const jobHit = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_job', {
    action: 'completed',
    workflow_job: { id: 93002, run_id: 92002, workflow_name: 'Lint L1', name: 'lint-check', head_branch: 'feat/job', head_sha: '5'.repeat(40), conclusion: 'success' },
    sender: { id: 1234, login: 'human-dev', type: 'User' },
  }, 'del-job-pr-43', { now: now + 2000 });
  assert.equal(jobHit.createdTaskIds.length, 1);
  const taskPr43 = copyGet(store, 'SELECT * FROM tasks WHERE id=?', jobHit.createdTaskIds[0]);
  assert.equal(taskPr43.object_number, 43);
  assert.deepEqual(JSON.parse(taskPr43.input).target, { type: 'pr', number: 43, ref: '5'.repeat(40) });

  // 3. Fork PR where GitHub leaves workflow_run.pull_requests=[] falls back via pr_lifecycle_metrics by head_sha.
  const shaFork = '6'.repeat(40);
  await store.pg.sql`
    INSERT INTO pr_lifecycle_metrics(repository_id, pr_number, state, head_sha, created_at, updated_at)
    VALUES ('repo-1', 44, 'open', ${shaFork}, '2026-12-21T07:50:00Z', '2026-12-21T07:55:00Z')
  `;
  const forkHit = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', makeLintRunPayload({
    id: 92003,
    head_branch: 'fork-branch',
    head_sha: shaFork,
    pull_requests: [],
  }), 'del-fork-44', { now: now + 3000 });
  assert.equal(forkHit.createdTaskIds.length, 1);
  assert.equal(copyGet(store, 'SELECT object_number FROM tasks WHERE id=?', forkHit.createdTaskIds[0]).object_number, 44);

  // 4. Unassociated commit with target_mode='pull_request' is skipped cleanly with status 'skipped_no_pr'.
  const noPr = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', makeLintRunPayload({
    id: 92004,
    head_branch: 'orphan',
    head_sha: '7'.repeat(40),
    pull_requests: [],
  }), 'del-no-pr', { now: now + 4000 });
  assert.equal(noPr.createdTaskIds.length, 0);
  assert.equal(noPr.skipped[0].status, 'skipped_no_pr');
});

test('event triggers execute QuickJS WASM four-state filter_script with schema escalation, folding, circuit breaker, and 7-day dry-run', async t => {
  const { store, adminActor } = await createFixture(t);
  t.after(() => closeEventFilterSandbox());
  const now = Date.parse('2026-12-22T08:00:00Z');

  // Invalid filter_script (syntax error / missing filter function) is rejected at save time.
  await assert.rejects(
    () => saveEventTrigger(store, adminActor, 'repo-1', {
      name: 'Bad Script Trigger',
      event: 'workflow_run',
      actor_id: 'auto',
      owner_id: 'self',
      maintainer_id: 'self',
      filter_script: 'function filter( { broken',
      task: { instruction: 'Analyze CI' },
    }),
    err => err?.code === 'invalid_event_trigger_filter_script',
  );
  await assert.rejects(
    () => saveEventTrigger(store, adminActor, 'repo-1', {
      name: 'No Filter Fn',
      event: 'workflow_run',
      actor_id: 'auto',
      owner_id: 'self',
      maintainer_id: 'self',
      filter_script: 'const x = 1;',
      task: { instruction: 'Analyze CI' },
    }),
    err => err?.code === 'invalid_event_trigger_filter_script',
  );

  // Save trigger with four-state filter_script covering ignore / match / unknown / error (line-numbered throws).
  const script = [
    'function filter(event, helpers) {',
    '  const title = helpers.str(event.data.display_title || event.data.workflow_name);',
    '  if (title.includes("IGNORE_ME")) return { decision: "ignore", reason: "noise run" };',
    '  if (title.includes("MATCH_ME")) return { decision: "match", reason: "critical bench", tags: ["bench", "p0"] };',
    '  if (title.includes("UNKNOWN_ME")) return { decision: "unknown", reason: "ambiguous pattern" };',
    '  if (title.includes("ERR_A")) throw new Error("boom_alpha");',
    '  if (title.includes("ERR_B")) {',
    '    throw new Error("boom_beta");',
    '  }',
    '  return { decision: "ignore", reason: "default" };',
    '}',
  ].join('\n');

  const saved = await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'Scripted Bench Diagnosis',
    event: 'workflow_run',
    actor_id: 'auto',
    owner_id: 'self',
    maintainer_id: 'self',
    filters: { workflow: 'bench.yml', conclusions: ['success', 'failure'] },
    filter_script: script,
    max_script_error_escalations_per_day: 1,
    guardrails: { exclude_bot_dispatched: true, cooldown_ms: 0, max_runs_per_day: 20, concurrency: 10 },
    task: { instruction: 'Diagnose workflow run.' },
  });
  assert.equal(saved.trigger.spec.filter_script, script);
  assert.equal(saved.trigger.spec.max_script_error_escalations_per_day, 1);

  // 1. ignore -> skipped_script (0 tasks created)
  const ignored = await evaluateWebhookEventTriggers(
    store, 'repo-1', 'workflow_run',
    makeWorkflowRunPayload({ id: 70001, display_title: 'IGNORE_ME run' }),
    'del-scr-ign', { now },
  );
  assert.equal(ignored.createdTaskIds.length, 0);
  assert.equal(ignored.skipped[0].status, 'skipped_script');

  // 2. match -> created task with script metadata
  const matched = await evaluateWebhookEventTriggers(
    store, 'repo-1', 'workflow_run',
    makeWorkflowRunPayload({ id: 70002, display_title: 'MATCH_ME run' }),
    'del-scr-mat', { now: now + 1000 },
  );
  assert.equal(matched.createdTaskIds.length, 1);
  const matchedRun = (await listEventTriggerRuns(store, 'repo-1', { limit: 10 })).runs.find(r => r.task_id === matched.createdTaskIds[0]);
  assert.equal(matchedRun.script_decision, 'match');
  assert.deepEqual(matchedRun.script_tags, ['bench', 'p0']);

  // 3. unknown -> created task carrying filter_script_context + canonical Draft 2020-12 event_schema
  const unknown = await evaluateWebhookEventTriggers(
    store, 'repo-1', 'workflow_run',
    makeWorkflowRunPayload({ id: 70003, display_title: 'UNKNOWN_ME run' }),
    'del-scr-unk', { now: now + 2000 },
  );
  assert.equal(unknown.createdTaskIds.length, 1);
  const unkTaskInput = taskInput(store, copyGet(store, 'SELECT input FROM tasks WHERE id=?', unknown.createdTaskIds[0]).input);
  assert.equal(unkTaskInput.trigger.filter_script_context.decision, 'unknown');
  assert.equal(unkTaskInput.trigger.filter_script_context.reason, 'ambiguous pattern');
  assert.equal(unkTaskInput.trigger.filter_script_context.current_filter_script, script);
  assert.equal(unkTaskInput.trigger.filter_script_context.event_schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(unkTaskInput.trigger.filter_script_context.event_schema.properties.event_type.const, 'workflow_run.completed');

  // 4. error -> first occurrence escalates with line number + schema; same fingerprint folds; second distinct fingerprint trips circuit breaker!
  const err1 = await evaluateWebhookEventTriggers(
    store, 'repo-1', 'workflow_run',
    makeWorkflowRunPayload({ id: 70004, display_title: 'ERR_A first' }),
    'del-scr-err1', { now: now + 3000 },
  );
  assert.equal(err1.createdTaskIds.length, 1);
  const err1Input = taskInput(store, copyGet(store, 'SELECT input FROM tasks WHERE id=?', err1.createdTaskIds[0]).input);
  assert.equal(err1Input.trigger.filter_script_context.decision, 'error');
  assert.equal(err1Input.trigger.filter_script_context.error_code, 'runtime_error');
  assert.equal(err1Input.trigger.filter_script_context.line, 6);
  assert.ok(err1Input.trigger.filter_script_context.event_schema);

  const err1Folded = await evaluateWebhookEventTriggers(
    store, 'repo-1', 'workflow_run',
    makeWorkflowRunPayload({ id: 70005, display_title: 'ERR_A second' }),
    'del-scr-err2', { now: now + 4000 },
  );
  assert.equal(err1Folded.createdTaskIds.length, 0);
  assert.equal(err1Folded.skipped[0].status, 'skipped_script_error_folded');

  const err2Circuit = await evaluateWebhookEventTriggers(
    store, 'repo-1', 'workflow_run',
    makeWorkflowRunPayload({ id: 70006, display_title: 'ERR_B tripped' }),
    'del-scr-err3', { now: now + 5000 },
  );
  assert.equal(err2Circuit.createdTaskIds.length, 0);
  assert.equal(err2Circuit.skipped[0].status, 'skipped_script_error_circuit_open');

  // 5. board_data.uploaded also executes filter_script (ignore skips without creating task)
  await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'Board Upload Scripted',
    event: 'board_data.uploaded',
    actor_id: 'auto',
    owner_id: 'self',
    maintainer_id: 'self',
    filters: { path_prefix: 'gaia', sources: ['oidc'] },
    filter_script: 'function filter(event, helpers) { return helpers.anyPathMatch(helpers.arr(event.data.paths), ["gaia/heartbeat.json"]) ? { decision: "ignore", reason: "heartbeat" } : { decision: "match", reason: "real upload" }; }',
    guardrails: { cooldown_ms: 0 },
    task: { instruction: 'Analyze board upload.' },
  });
  const bdIgnored = await evaluateBoardDataUploadedTriggers(store, {
    repository_id: 'repo-1',
    upload_id: 'upl-scr-1',
    source: 'oidc',
    rule_id: 'rule-1',
    rule_name: 'GAIA OIDC',
    paths: ['gaia/heartbeat.json'],
    total_bytes: 128,
    sha256: 'a'.repeat(64),
    run_id: '80001',
    git_ref: 'refs/heads/main',
    created_at_ms: now + 6000,
  });
  assert.equal(bdIgnored.createdTaskIds.length, 0);
  assert.equal(bdIgnored.skipped[0].status, 'skipped_script');

  // 6. Management queries: describe_event_schemas + preview_event_trigger_script (7-day 0-LLM dry-run)
  const schemasDoc = await runEventTriggerManagementQuery(
    store, adminActor, 'describe_event_schemas', 'repo-1', { surface: 'project_trigger' }, 'rev-1',
  );
  assert.equal(schemasDoc.schema_version, '1.0');
  assert.ok(schemasDoc.events.some(e => e.event_type === 'workflow_run.completed'));
  assert.ok(schemasDoc.events.some(e => e.event_type === 'board_data.uploaded'));

  // Seed recent channel_event_feed items for 7-day dry-run preview.
  for (const [idx, title] of [[1, 'IGNORE_ME'], [2, 'MATCH_ME'], [3, 'UNKNOWN_ME'], [4, 'ERR_A']]) {
    await store.pg.sql`
      INSERT INTO channel_event_feed (event_key, project_id, event_type, dedup_key, payload, created_at)
      VALUES (
        ${'ev-feed-wf-' + idx},
        'repo-1',
        'workflow_run.completed',
        ${'feed-wf-' + idx},
        ${JSON.stringify({
          repository: 'openJiuwen-ai/DigitalMate',
          event_type: 'workflow_run.completed',
          workflow_name: 'GAIA Bench',
          workflow_path: '.github/workflows/bench.yml',
          display_title: title,
          branch: 'bench-nullius',
          conclusion: 'failure',
        })},
        ${now - idx * 60_000}
      )
    `;
  }
  const preview = await previewEventTriggerScript(store, 'repo-1', {
    event: 'workflow_run',
    filters: { workflow: 'bench.yml', conclusions: ['failure'] },
    filter_script: script,
    window_days: 7,
  }, () => now + 60_000);
  // 4 from channel_event_feed (conclusion=failure) + 6 from project_event_trigger_runs above (conclusion=success)
  assert.equal(preview.scanned_events, 10);
  assert.equal(preview.structured_matched, 4);
  assert.equal(preview.script_counts.ignore, 1);
  assert.equal(preview.script_counts.match, 1);
  assert.equal(preview.script_counts.unknown, 1);
  assert.equal(preview.script_counts.error, 1);
  assert.equal(preview.estimated_triggers, 3);
  const errSample = preview.samples.find(s => s.script_decision === 'error');
  assert.equal(errSample.script_error_line, 6);
});
