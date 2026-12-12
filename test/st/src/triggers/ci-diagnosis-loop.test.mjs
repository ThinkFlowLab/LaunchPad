import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { PublicBoards } from '../../../../dist/public-board/service.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { grantedTaskWrite } from '../../../../dist/tasks/github-write.js';
import { executeTaskSubscriptionTool } from '../../../../dist/tasks/event-subscriptions.js';
import { grantedWrites } from '../../../../dist/tasks/grants.js';
import { copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';

async function agentFetch(base, path, token, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      Connection: 'close',
      ...headers,
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
  return { status: res.status, headers: res.headers, text, json };
}

test('E2E CI diagnosis loop (DigitalMate GAIA-165): Agent API config -> workflow_run trigger -> multi-round dispatch_workflow + subscribe_event -> anti-self-recursion -> write_board_data -> extension rebuild', async t => {
  const boardDir = mkdtempSync(join(tmpdir(), 'st-ci-diag-'));
  t.after(() => rmSync(boardDir, { recursive: true, force: true }));

  // Mock GitHub API server for workflow_dispatch (returns distinct run IDs 91001 & 91002).
  let dispatchSeq = 0;
  const githubServer = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url, 'http://gh.fixture');
    if (req.method === 'GET' && url.pathname === '/repositories/9001') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: '9001', full_name: 'fixture/project-9001', default_branch: 'main', owner: { id: '10' } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 77777, login: 'launchpad[bot]' }));
      return;
    }
    if (req.method === 'POST' && url.pathname.endsWith('/actions/workflows/bench.yml/dispatches')) {
      dispatchSeq += 1;
      const runId = 91000 + dispatchSeq;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        workflow_run_id: runId,
        html_url: `https://github.com/fixture/project-9001/actions/runs/${runId}`,
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  githubServer.listen(0, '127.0.0.1');
  await once(githubServer, 'listening');
  t.after(() => new Promise(resolve => { githubServer.close(resolve); githubServer.closeAllConnections(); }));
  const githubApiUrl = `http://127.0.0.1:${githubServer.address().port}`;

  let boards;
  let pokeCount = 0;
  const h = await harness(t, undefined, store => {
    boards = new PublicBoards(store, boardDir);
    const origPoke = boards.pokeExtensions.bind(boards);
    boards.pokeExtensions = () => {
      pokeCount += 1;
      origPoke();
    };
    return {
      boards,
      publicOrigin: 'https://bot.example.test',
      publicBoardOrigin: 'https://boards.example.test',
    };
  });

  const { admin } = await setup(h);
  const acc = await account(admin);
  const repo = await repository(admin, acc.id, '9001');
  // Set capability_ceiling to 'issue' (strictly below 'develop'!) to prove analysis + dispatch + board write need NO code-write permission!
  await seed(h.store, "UPDATE policies SET enabled=1, development_enabled=0, capability_ceiling='issue' WHERE repository_id=?", repo.id);
  await seed(h.store, "INSERT OR REPLACE INTO public_board_settings(repository_id,enabled,enabled_explicit,config_json,revision,updated_at,updated_by) VALUES(?,1,1,'{}',1,'2026-12-06T00:00:00Z','admin')", repo.id);
  await seed(h.store, "INSERT OR REPLACE INTO github_actors(account_id,actor_id,login,updated_at) VALUES(?,'77777','launchpad[bot]','2026-12-06T00:00:00Z')", acc.id);

  // Create full-scope & read-only Personal Agent API Tokens.
  const fullTokenRes = await admin('/api/identity/tokens', 'POST', { name: 'CI Admin Agent', expires_in_days: 30 });
  assert.equal(fullTokenRes.status, 201);
  const fullToken = fullTokenRes.value.token;

  const readTokenRes = await admin('/api/identity/tokens', 'POST', { name: 'CI Read Agent', scopes: ['read'], expires_in_days: 7 });
  assert.equal(readTokenRes.status, 201);
  const readToken = readTokenRes.value.token;

  // Create a user without admin grant on repo to verify RBAC refusal on board task-data rules.
  const memberPass = testPassword();
  const createdMember = await admin('/api/users', 'POST', { username: 'observer', password: memberPass, repository_ids: [] });
  assert.equal(createdMember.status, 201);
  const member = h.client();
  assert.equal((await member('/api/auth/login', 'POST', { username: 'observer', password: memberPass })).status, 200);
  const memberRuleDenied = await member(`/api/repositories/${repo.id}/board/task-data-rules`, 'POST', {
    name: 'Unauthorized Rule',
    path_prefix: 'gaia-analysis',
  });
  assert.ok([403, 404].includes(memberRuleDenied.status), `expected 403/404, got ${memberRuleDenied.status}`);

  // Read-only Agent API token is rejected on write endpoints.
  const readRuleDenied = await agentFetch(h.admin, `/api/agent/v1/projects/${repo.id}/board/task-data-rules`, readToken, {
    method: 'PUT',
    body: { name: 'ReadOnly Attempt', path_prefix: 'gaia-analysis' },
  });
  assert.equal(readRuleDenied.status, 403);
  assert.equal(readRuleDenied.json.error, 'token_scope_forbidden');

  // 1. Configure custom board tab 'bench' via Agent API v1.
  const extSave = await agentFetch(h.admin, `/api/agent/v1/projects/${repo.id}/board/extensions/bench`, fullToken, {
    method: 'PUT',
    body: {
      title: 'GAIA-165 评测面板',
      enabled: true,
      command: 'python3 "$BOARD_SCRIPTS_DIR/build_bench.py"',
      routing_mode: 'static',
      triggers: { cooldown_ms: 0 },
      runtime: { github_read: false, timeout_seconds: 120 },
    },
  });
  assert.equal(extSave.status, 200, JSON.stringify(extSave.json));

  // 2. Configure AI Task Board Data Rule via Agent API v1 (board_task_data_rule_save).
  const ruleSave = await agentFetch(h.admin, `/api/agent/v1/projects/${repo.id}/board/task-data-rules`, fullToken, {
    method: 'PUT',
    body: {
      name: 'GAIA Daily Diagnosis',
      path_prefix: 'gaia-analysis',
      allowed_extensions: ['.json', '.md'],
      allow_overwrite: true,
      max_file_bytes: 1024 * 1024,
      trigger_extensions: ['bench'],
    },
  });
  assert.equal(ruleSave.status, 200, JSON.stringify(ruleSave.json));
  const boardRuleId = ruleSave.json.result.rule.id;
  assert.ok(boardRuleId);

  // Verify HTTP console endpoint & Agent API list return the rule.
  const rulesHttp = await admin(`/api/repositories/${repo.id}/board/task-data-rules`);
  assert.equal(rulesHttp.status, 200);
  assert.equal(rulesHttp.value.rules.length, 1);
  assert.equal(rulesHttp.value.rules[0].id, boardRuleId);

  // 3. Configure a project schedule via Agent API v1 schedule_save (create + update).
  const schedCreate = await agentFetch(h.admin, `/api/agent/v1/projects/${repo.id}/schedules`, fullToken, {
    method: 'PUT',
    body: {
      plan: {
        name: 'Daily GAIA Nightly Trigger',
        kind: 'project',
        workflow: 'manager.check',
        cron: '0 2 * * *',
        timezone: 'Asia/Shanghai',
        actor_id: 'auto',
        owner_id: 'self',
        maintainer_id: 'self',
        parameters: { instruction: 'Check nightly status' },
      },
    },
  });
  assert.equal(schedCreate.status, 200, JSON.stringify(schedCreate.json));
  const sched = schedCreate.json.result.schedule;
  assert.ok(sched?.id);
  const schedUpdate = await agentFetch(h.admin, `/api/agent/v1/projects/${repo.id}/schedules`, fullToken, {
    method: 'PUT',
    body: {
      id: sched.id,
      revision: sched.revision,
      plan: {
        ...sched.spec,
        name: 'Daily GAIA Nightly Trigger v2',
      },
    },
  });
  assert.equal(schedUpdate.status, 200, JSON.stringify(schedUpdate.json));
  assert.equal(schedUpdate.json.result.schedule.spec.name, 'Daily GAIA Nightly Trigger v2');

  // 4. Configure Project Event Trigger via Agent API v1 (event_trigger_save).
  const triggerSave = await agentFetch(h.admin, `/api/agent/v1/projects/${repo.id}/event-triggers`, fullToken, {
    method: 'PUT',
    body: {
      name: 'GAIA-165 Auto Diagnosis',
      event: 'workflow_run',
      actor_id: 'auto',
      owner_id: 'self',
      maintainer_id: 'self',
      filters: {
        workflow: 'bench.yml',
        branch: 'bench-nullius',
        conclusions: ['success', 'failure'],
        trigger_events: ['schedule', 'workflow_dispatch'],
      },
      guardrails: {
        exclude_bot_dispatched: true,
        cooldown_ms: 0,
        max_runs_per_day: 10,
        concurrency: 1,
        overlap_policy: 'skip',
      },
      task: {
        instruction: 'Download GAIA-165 logs, rerun failed cases with dispatch_workflow + subscribe_event, then publish diagnosis via write_board_data.',
        target_branch: 'trigger',
        writes: ['workflow_dispatch', 'board_data'],
        workflow_dispatch_policy: {
          allowed_workflows: ['bench.yml'],
          allowed_refs: ['bench-nullius'],
          max_dispatches: 2,
        },
        board_data_rule_ids: [boardRuleId],
      },
    },
  });
  assert.equal(triggerSave.status, 200, JSON.stringify(triggerSave.json));
  const trigger = triggerSave.json.result.trigger;
  assert.equal(trigger.state, 'active');

  // Read-only Agent API token can inspect event triggers (view=triggers & view=runs), but cannot mutate.
  const readTriggers = await agentFetch(h.admin, `/api/agent/v1/projects/${repo.id}/event-triggers`, readToken);
  assert.equal(readTriggers.status, 200, JSON.stringify(readTriggers.json));
  assert.equal(readTriggers.json.result.triggers.length, 1);

  // 5. Deliver signed workflow_run.completed webhook for the scheduled GAIA full run (conclusion='success').
  const fullRunPayload = {
    action: 'completed',
    repository: { id: 9001, full_name: repo.full_name },
    workflow: { id: 101, name: 'GAIA Bench', path: '.github/workflows/bench.yml' },
    workflow_run: {
      id: 90001,
      name: 'GAIA Bench',
      path: '.github/workflows/bench.yml',
      workflow_id: 101,
      run_number: 100,
      run_attempt: 1,
      head_branch: 'bench-nullius',
      head_sha: 'c'.repeat(40),
      event: 'schedule',
      status: 'completed',
      conclusion: 'success',
      html_url: `https://github.com/${repo.full_name}/actions/runs/90001`,
      created_at: '2026-12-06T02:00:00Z',
      updated_at: '2026-12-06T03:00:00Z',
      actor: { id: 123, login: 'schedule-bot', type: 'User' },
    },
    sender: { id: 123, login: 'schedule-bot', type: 'User' },
  };
  const wh1 = await h.hook(acc.path, acc.secret, 'del-gaia-full-1', fullRunPayload, { 'X-GitHub-Event': 'workflow_run' });
  assert.equal(wh1.status, 200, JSON.stringify(wh1));

  // Verify exactly 1 AI diagnosis task was created with narrow grants & trigger facts.
  const tasksAfterWh1 = copyAll(h.store, 'SELECT * FROM tasks WHERE repository_id=?', repo.id);
  assert.equal(tasksAfterWh1.length, 1);
  const diagTask = tasksAfterWh1[0];
  assert.equal(diagTask.kind, 'task.request');
  assert.deepEqual(await grantedWrites(h.store, diagTask.id), ['workflow_dispatch', 'board_data']);
  assert.ok(!(await grantedWrites(h.store, diagTask.id)).includes('pull_request'));

  // 6. Simulate multi-round AI diagnosis loop using the real grantedTaskWrite & subscribe_event runtime!
  const redactor = new Redactor();
  redactor.add(fullToken);
  const callTool = (name, args) => grantedTaskWrite(
    h.store,
    copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', diagTask.id),
    redactor,
    async () => {},
    githubApiUrl,
    undefined,
    { boards },
  )(name, args);

  // Round 1: dispatch_workflow('rerun-1') -> run_id 91001 -> subscribe_event -> waiting_event
  await seed(h.store, "UPDATE tasks SET status='running' WHERE id=?", diagTask.id);
  const r1Dispatch = await callTool('dispatch_workflow', {
    workflow: 'bench.yml',
    ref: 'bench-nullius',
    inputs: { mode: 'rerun', cases: 'gaia-12,gaia-47' },
    key: 'rerun-1',
    reason: 'Rerun 2 failed GAIA-165 cases',
  });
  assert.equal(r1Dispatch.ok, true, JSON.stringify(r1Dispatch));
  assert.equal(r1Dispatch.run_id, 91001);
  assert.equal(r1Dispatch.remaining_dispatches, 1);

  await assert.rejects(
    () => executeTaskSubscriptionTool(h.store, copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', diagTask.id), 'subscribe_event', {
      ...r1Dispatch.subscribe_hint,
      note: 'Wait for GAIA rerun 1',
    }, { actor: 'role:manager' }),
    err => err.code === 'event_subscription_pending' && err.state === 'waiting_event',
  );
  await seed(h.store, "UPDATE tasks SET status='waiting_event' WHERE id=?", diagTask.id);

  // Deliver signed workflow_run.completed webhook for rerun 1 (run_id 91001):
  // MUST wake diagTask AND MUST be skipped by the event trigger (skipped_bot_dispatched)!
  const whRerun1 = await h.hook(acc.path, acc.secret, 'del-gaia-rerun-1', {
    ...fullRunPayload,
    workflow_run: {
      ...fullRunPayload.workflow_run,
      id: 91001,
      event: 'workflow_dispatch',
      conclusion: 'failure',
      created_at: new Date().toISOString(),
      actor: { id: 77777, login: 'launchpad[bot]', type: 'Bot' },
    },
  }, { 'X-GitHub-Event': 'workflow_run' });
  assert.equal(whRerun1.status, 200, JSON.stringify(whRerun1));
  assert.equal(copyGet(h.store, 'SELECT status FROM tasks WHERE id=?', diagTask.id).status, 'queued');
  assert.equal(copyAll(h.store, 'SELECT id FROM tasks WHERE repository_id=?', repo.id).length, 1);

  // Round 2: dispatch_workflow('rerun-2') -> run_id 91002 -> subscribe_event -> waiting_event -> webhook wakes!
  await seed(h.store, "UPDATE tasks SET status='running' WHERE id=?", diagTask.id);
  const r2Dispatch = await callTool('dispatch_workflow', {
    workflow: 'bench.yml',
    ref: 'bench-nullius',
    inputs: { mode: 'rerun', cases: 'gaia-47' },
    key: 'rerun-2',
    reason: 'Second verification rerun for gaia-47',
  });
  assert.equal(r2Dispatch.ok, true, JSON.stringify(r2Dispatch));
  assert.equal(r2Dispatch.run_id, 91002);
  assert.equal(r2Dispatch.remaining_dispatches, 0);

  await assert.rejects(
    () => executeTaskSubscriptionTool(h.store, copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', diagTask.id), 'subscribe_event', {
      ...r2Dispatch.subscribe_hint,
      note: 'Wait for GAIA rerun 2',
    }, { actor: 'role:manager' }),
    err => err.code === 'event_subscription_pending' && err.state === 'waiting_event',
  );
  await seed(h.store, "UPDATE tasks SET status='waiting_event' WHERE id=?", diagTask.id);

  const whRerun2 = await h.hook(acc.path, acc.secret, 'del-gaia-rerun-2', {
    ...fullRunPayload,
    workflow_run: {
      ...fullRunPayload.workflow_run,
      id: 91002,
      event: 'workflow_dispatch',
      conclusion: 'success',
      created_at: new Date().toISOString(),
      actor: { id: 77777, login: 'launchpad[bot]', type: 'Bot' },
    },
  }, { 'X-GitHub-Event': 'workflow_run' });
  assert.equal(whRerun2.status, 200, JSON.stringify(whRerun2));
  assert.equal(copyGet(h.store, 'SELECT status FROM tasks WHERE id=?', diagTask.id).status, 'queued');
  assert.equal(copyAll(h.store, 'SELECT id FROM tasks WHERE repository_id=?', repo.id).length, 1);

  // Round 3: 3rd dispatch blocked by budget; secret board write blocked fail-closed; clean JSON succeeds & triggers 'bench'!
  await seed(h.store, "UPDATE tasks SET status='running' WHERE id=?", diagTask.id);
  const r3Blocked = await callTool('dispatch_workflow', {
    workflow: 'bench.yml',
    ref: 'bench-nullius',
    key: 'rerun-3',
    reason: 'Should exceed max_dispatches=2',
  });
  assert.equal(r3Blocked.error, 'workflow_dispatch_budget_exhausted');

  const secretWriteBlocked = await callTool('write_board_data', {
    path: 'gaia-analysis/bad.json',
    content: JSON.stringify({ leak: fullToken }),
  });
  assert.equal(secretWriteBlocked.error, 'board_data_secret_blocked');

  const cleanDiagnosis = JSON.stringify({
    date: '2026-12-06',
    run_id: 90001,
    reruns: [91001, 91002],
    summary: { total: 165, first_pass: 128, flaky_recovered: 1, real_regressions: 1 },
  }, null, 2);
  const boardWriteOk = await callTool('write_board_data', {
    path: 'gaia-analysis/latest.json',
    content: cleanDiagnosis,
  });
  assert.equal(boardWriteOk.ok, true, JSON.stringify(boardWriteOk));
  assert.deepEqual(boardWriteOk.triggered_extensions, ['bench']);
  assert.ok(pokeCount >= 1);
  assert.equal(readFileSync(join(boardDir, 'data', repo.id, 'gaia-analysis', 'latest.json'), 'utf8'), cleanDiagnosis);

  // The board extensions live in PostgreSQL.
  const [extension] = await h.store.pg.sql`SELECT pending_trigger_json FROM public_board_extensions WHERE repository_id=${repo.id} AND slug='bench'`;
  const pendingExt = JSON.parse(extension.pending_trigger_json);
  assert.equal(pendingExt.triggerKind, 'task_board_data');

  // Verify audit trails via Agent API v1!
  const runsRes = await agentFetch(h.admin, `/api/agent/v1/projects/${repo.id}/event-triggers?view=runs`, readToken);
  assert.equal(runsRes.status, 200);
  const statuses = runsRes.json.result.runs.map(r => r.status);
  assert.ok(statuses.includes('created'));
  assert.equal(statuses.filter(s => s === 'skipped_bot_dispatched').length, 2);

  const writesRes = await agentFetch(h.admin, `/api/agent/v1/projects/${repo.id}/board/task-data-writes`, fullToken);
  assert.equal(writesRes.status, 200);
  assert.equal(writesRes.json.result.writes.length, 2);
  assert.deepEqual(writesRes.json.result.writes.map(w => w.status), ['written', 'rejected']);

  // Verify event_trigger_control (pause -> resume -> delete) via Agent API v1.
  const pauseRes = await agentFetch(h.admin, `/api/agent/v1/projects/${repo.id}/event-triggers/${trigger.id}/pause`, fullToken, { method: 'POST', body: {} });
  assert.equal(pauseRes.status, 200, JSON.stringify(pauseRes.json));
  assert.equal(pauseRes.json.result.trigger.state, 'paused');

  const resumeRes = await agentFetch(h.admin, `/api/agent/v1/projects/${repo.id}/event-triggers/${trigger.id}/resume`, fullToken, { method: 'POST', body: {} });
  assert.equal(resumeRes.status, 200);
  assert.equal(resumeRes.json.result.trigger.state, 'active');

  const deleteRes = await agentFetch(h.admin, `/api/agent/v1/projects/${repo.id}/event-triggers/${trigger.id}/delete`, fullToken, { method: 'POST', body: {} });
  assert.equal(deleteRes.status, 200);
  assert.equal(deleteRes.json.result.trigger.state, 'deleted');
});
