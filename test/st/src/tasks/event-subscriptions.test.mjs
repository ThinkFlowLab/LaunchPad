import '../../../fixtures/scripted-driver.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { acceptanceFixture } from '../../../fixtures/acceptance-fixture.mjs';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { authorizeKnowledgeTask } from '../../../fixtures/knowledge-fixture.mjs';
import { configureDispatch } from '../../../../dist/dispatch/worker.js';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { removeProjectRecords } from '../../../../dist/projects/removal.js';
import { roleConfiguration, saveConfiguration, liveRoleConfiguration } from '../../../../dist/roles/definition.js';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {
  executeTaskSubscriptionTool,
  matchWebhookSubscriptions,
  pruneEventSubscriptions,
  resumeExpiredEventSubscriptions,
  taskEventSubscriptionContext,
  taskEventSubscriptionsDetail,
} from '../../../../dist/tasks/event-subscriptions.js';
import { closeEventFilterSandbox, parseTaskWaitFilterDiagnostic } from '../../../../dist/events/index.js';
import { auditAll, copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';

// Exercise the real Manager dispatch loop for subscription fallback checks.
configureDispatch(null);

const gitObjHash = (type, data) => createHash('sha1').update(`${type} ${data.length}\0`).update(data).digest('hex');

async function createSubscriptionFixture(t, modelHandler) {
  const blobs = new Map();
  const trees = new Map();
  const commits = new Map();
  const putBlob = content => {
    const bytes = Buffer.from(content);
    const sha = gitObjHash('blob', bytes);
    blobs.set(sha, bytes);
    return sha;
  };
  const fileSha = putBlob('export const status = "ok";\n');
  const entries = [{ path: 'index.mjs', name: 'index.mjs', mode: '100644', type: 'blob', sha: fileSha, size: 28 }];
  const treeBuf = Buffer.concat([Buffer.from(`100644 index.mjs\0`), Buffer.from(fileSha, 'hex')]);
  const treeSha = gitObjHash('tree', treeBuf);
  trees.set(treeSha, entries);
  const headSha = gitObjHash('commit', Buffer.from(JSON.stringify({ treeSha })));
  commits.set(headSha, { sha: headSha, tree: { sha: treeSha }, parents: [] });

  const state = {
    headSha,
    handlerError: null,
    workflowRun: { id: 7001, status: 'in_progress', conclusion: null, html_url: 'https://github.invalid/101/actions/runs/7001' },
  };
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://github.fixture');
    const path = decodeURIComponent(url.pathname);
    const body = raw ? JSON.parse(raw) : {};
    const send = (val, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(val));
    };

    if (path === '/v1/chat/completions' && req.method === 'POST') {
      try {
        const reply = await modelHandler(body);
        return send({
          id: 'chatcmpl-1168',
          choices: [{ index: 0, message: reply, finish_reason: reply.tool_calls ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 60, completion_tokens: 30, total_tokens: 90 },
        });
      } catch (err) {
        state.handlerError ??= err;
        return send({ error: { message: err.message } }, 400);
      }
    }
    if (path === '/app') return send({ id: 77, slug: 'dept-bot', name: 'dept-bot' });
    if (path === '/users/dept-bot[bot]') return send({ id: 9001, login: 'dept-bot[bot]', type: 'Bot' });
    if (path === '/repos/fixture/project-101/installation') {
      return send({
        id: 55,
        account: { id: 10, login: 'fixture' },
        permissions: { contents: 'write', issues: 'write', pull_requests: 'write', actions: 'write', checks: 'read', statuses: 'read', metadata: 'read' },
        events: ['issues', 'pull_request', 'issue_comment', 'workflow_run', 'check_suite'],
      });
    }
    if (path === '/app/installations/55/access_tokens' && req.method === 'POST') {
      return send({
        token: 'ghs_fixture_' + Math.random().toString(36).slice(2, 10),
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        permissions: body.permissions || { metadata: 'read' },
      }, 201);
    }
    if (path === '/installation/token' && req.method === 'DELETE') {
      res.writeHead(204);
      return res.end();
    }
    if (path === '/repositories/101') {
      return send({ id: 101, name: 'project-101', full_name: 'fixture/project-101', default_branch: 'main', owner: { id: 10, login: 'fixture' }, clone_url: '' });
    }
    if (path === '/repos/fixture/project-101/git/ref/heads/main') return send({ ref: 'refs/heads/main', object: { sha: headSha } });
    const commitMatch = /^\/repos\/fixture\/project-101\/git\/commits\/([a-f0-9]{40})$/.exec(path);
    if (commitMatch) return send(commits.get(commitMatch[1]));
    const treeMatch = /^\/repos\/fixture\/project-101\/git\/trees\/([a-f0-9]{40})$/.exec(path);
    if (treeMatch) return send({ sha: treeMatch[1], truncated: false, tree: trees.get(treeMatch[1]) });
    const blobMatch = /^\/repos\/fixture\/project-101\/git\/blobs\/([a-f0-9]{40})$/.exec(path);
    if (blobMatch) return send({ sha: blobMatch[1], encoding: 'base64', content: blobs.get(blobMatch[1]).toString('base64') });
    if (path === '/repos/fixture/project-101/actions/workflows/ci.yml/dispatches' && req.method === 'POST') {
      return send({ workflow_run_id: 7001, run_url: `http://127.0.0.1:${server.address().port}/repos/fixture/project-101/actions/runs/7001`, html_url: state.workflowRun.html_url });
    }
    if (path === '/repos/fixture/project-101/actions/runs/7001') {
      return send(state.workflowRun);
    }
    send({ message: 'Not Found: ' + path }, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const apiUrl = `http://127.0.0.1:${server.address().port}`;

  let workspaceRoot, localManager, engine, h;
  // Register the cleanup before anything else can fail: when a later step fails (for example when no database is
  // available, or when the local manager rejects the project root) the server above must not stay listening, or
  // the set waits for its set timeout instead of failing. The server is closed in a finally block, so it is
  // released even if an earlier step throws.
  t.after(async () => {
    try {
      if (engine) await engine.close();
      if (localManager) await localManager.recover();
      if (h) await h.stop();
    } finally {
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
      if (h) rmSync(h.directory, { recursive: true, force: true });
      if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
  workspaceRoot = mkdtempSync(join(tmpdir(), 'sub-ws-'));
  localManager = new LocalManager('101', workspaceRoot);
  await localManager.call('PUT', '/v1/projects/101');
  h = await harness(undefined, localManager, store => ({
    githubUrl: apiUrl,
    engine: engine = new TaskEngine(store, localManager, apiUrl, undefined, acceptanceFixture),
  }));

  const { admin } = await setup(h);
  const acc = await account(admin, { name: 'app-1168', type: 'github_app', app_id: '77', private_key: privateKey, token: undefined });
  await repository(admin, acc.id, '101');
  const model = (await admin('/api/models', 'POST', { repository_id: '101', api_url: apiUrl + '/v1', api_key: 'test-model-key', model_name: 'fixture-model' })).value.model;
  await admin('/api/repositories/101/policy', 'PATCH', { model_id: model.id, task_concurrency: 1 });
  await seed(h.store, "UPDATE policies SET capability_ceiling='comment' WHERE repository_id='101'");
  await saveConfiguration(
    h.store,
    '101',
    {
      expected_revision: (await liveRoleConfiguration(h.store, '101')).revision,
      enabled: true,
      roles: [
        { role_id: 'manager', harness_ref: { id: 'scripted' } },
        { role_id: 'test', harness_ref: { id: 'scripted' } },
      ],
    },
    'fixture',
  );
  engine.start();

  const operator = { id: 'administrator', role: 'super_admin', repositories: [] };
  const commands = new TaskCommands(h.store);
  const createTask = async body => {
    const { id } = await commands.api(operator, 'POST', new URL('http://local/api/tasks'), { repository_id: '101', ...body });
    await authorizeKnowledgeTask(h.store, id);
    await engine.tick();
    return id;
  };

  let seq = 0;
  const sendWebhook = async (event, payload, { expectQueued = true } = {}) => {
    const { status, value, inbox } = await h.hook(
      acc.path,
      acc.secret,
      `deliv-1168-${++seq}`,
      { repository: { id: 101, full_name: 'fixture/project-101', owner: { id: 10 } }, ...payload },
      { 'X-GitHub-Event': event },
    );
    assert.equal(status, 200, JSON.stringify(value));
    if (expectQueued) {
      assert.equal(inbox?.state, 'completed', JSON.stringify({ inbox, value }));
    } else {
      assert.equal(value.queued, false, JSON.stringify({ inbox, value }));
      assert.equal(inbox, undefined, JSON.stringify({ inbox, value }));
    }
    return value;
  };

  const waitFor = async (id, expected, requireIdle = false) => {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      if (state.handlerError) throw state.handlerError;
      // Keep the event loop available for the running task instead of copying the entire task table on every poll.
      const [row] = await h.store.pg.sql`SELECT status FROM tasks WHERE id=${id}`;
      if (row?.status === expected && (!requireIdle || !engine.active.has(id))) return;
      if (!engine.active.has(id)) {
        await engine.tick();
        await engine.dispatcher.tick();
      }
      await new Promise(r => setTimeout(r, 40));
    }
    const snapshot = await h.store.pg.sql`SELECT id,status,phase,error_code FROM tasks`;
    throw new Error(`Timed out waiting for ${id} to reach ${expected}; tasks=${JSON.stringify(snapshot)}`);
  };

  return { h, admin, engine, state, headSha, createTask, sendWebhook, waitFor };
}

test('task registers subscribe_event, releases execution slot so another task can run, and resumes on direct webhook match (#1168)', async t => {
  const promptsSeen = [];
  const f = await createSubscriptionFixture(t, async body => {
    const userMsg = body.messages.findLast(m => m.role === 'user')?.content || '';
    const parsed = (() => { try { return JSON.parse(userMsg); } catch { return {}; } })();
    promptsSeen.push(parsed);

    // Secondary task runs while Task A is parked in waiting_event
    if (String(parsed.request || '').includes('Secondary quick check')) {
      return {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_secondary_done',
          type: 'function',
          function: {
            name: 'submit_report',
            arguments: JSON.stringify({
              summary: 'Secondary task executed immediately because waiting_event freed the concurrency=1 slot.',
              artifacts: [],
              evidence: [{ source: 'index.mjs', result: 'ok' }],
            }),
          },
        }],
      };
    }

    // Primary task: on first attempt, subscribe_event and release slot; after wakeup, submit_report!
    if (!parsed.event_subscriptions?.wakeups?.length) {
      return {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_sub_1',
          type: 'function',
          function: {
            name: 'subscribe_event',
            arguments: JSON.stringify({
              events: ['workflow_run'],
              run_id: 7001,
              workflow: 'ci.yml',
              head_sha: f.headSha.slice(0, 12),
              note: 'Wait for dispatched ci.yml run #7001 to finish.',
              timeout_seconds: 600,
            }),
          },
        }],
      };
    }

    const wakeup = parsed.event_subscriptions.wakeups.at(-1);
    return {
      role: 'assistant',
      content: null,
      tool_calls: [{
        id: 'call_primary_done',
        type: 'function',
        function: {
          name: 'submit_report',
          arguments: JSON.stringify({
            summary: `Woken by ${wakeup.wake_reason}: conclusion=${wakeup.payload_excerpt?.conclusion}`,
            artifacts: [],
            evidence: [{ source: 'webhook', result: wakeup.summary }],
          }),
        },
      }],
    };
  });

  const taskA = await f.createTask({
    request: 'Dispatch CI and wait for workflow_run 7001',
    executor_role: 'test',
    contract: { goal: 'Wait for workflow_run 7001', scope: ['index.mjs'], criteria: ['Report CI outcome'], endpoint: 'report' },
  });

  await f.waitFor(taskA, 'waiting_event');

  // Task Detail API exposes the active subscription with hints, note and timeout_at
  const detailBefore = (await f.admin(`/api/tasks/${taskA}`)).value;
  assert.equal(detailBefore.task.status, 'waiting_event');
  assert.equal(detailBefore.event_subscriptions.length, 1);
  assert.equal(detailBefore.event_subscriptions[0].state, 'active');
  assert.deepEqual(detailBefore.event_subscriptions[0].events, ['workflow_run']);
  assert.equal(detailBefore.event_subscriptions[0].hints.run_id, 7001);
  assert.match(detailBefore.event_subscriptions[0].note, /7001/);

  // Prove slot release: repository task_concurrency is 1, yet Task B runs and completes while Task A waits!
  const taskB = await f.createTask({
    request: 'Secondary quick check while Task A waits',
    executor_role: 'test',
    contract: { goal: 'Secondary quick check', scope: ['index.mjs'], criteria: ['Done'], endpoint: 'report' },
  });
  await f.waitFor(taskB, 'completed');
  assert.equal(copyGet(f.h.store, 'SELECT status FROM tasks WHERE id=?', taskA)?.status, 'waiting_event');

  // Non-terminal workflow_run.in_progress takes the Phase A fast-path (skips webhook_inbox) and does NOT prematurely
  // wake a completion subscription or queue Manager fallback
  const inProgressRes = await f.sendWebhook('workflow_run', {
    action: 'in_progress',
    sender: { id: 9001, login: 'dept-bot[bot]', type: 'Bot' },
    workflow_run: { id: 7001, name: 'CI', path: '.github/workflows/ci.yml', status: 'in_progress', conclusion: null, head_sha: f.headSha, head_branch: 'main' },
  }, { expectQueued: false });
  assert.equal(inProgressRes.subscriptions_matched, undefined);
  assert.equal(inProgressRes.subscription_fallback_queued, undefined);
  assert.equal(copyGet(f.h.store, 'SELECT status FROM tasks WHERE id=?', taskA)?.status, 'waiting_event');

  // Bot-dispatched workflow_run.completed matches directly even when sender.type === 'Bot'
  const completedRes = await f.sendWebhook('workflow_run', {
    action: 'completed',
    sender: { id: 9001, login: 'dept-bot[bot]', type: 'Bot' },
    workflow_run: {
      id: 7001,
      name: 'CI',
      path: '.github/workflows/ci.yml',
      status: 'completed',
      conclusion: 'success',
      head_sha: f.headSha,
      head_branch: 'main',
      html_url: 'https://github.invalid/101/actions/runs/7001',
    },
  });
  assert.equal(completedRes.subscriptions_matched, 1);

  await f.waitFor(taskA, 'completed');
  const finalResult = JSON.parse(copyGet(f.h.store, 'SELECT result FROM tasks WHERE id=?', taskA).result);
  assert.match(finalResult.summary, /Woken by webhook_matched: conclusion=success/);

  const subsAfter = (await taskEventSubscriptionsDetail(f.h.store, taskA));
  assert.equal(subsAfter[0].state, 'matched');
  assert.equal(subsAfter[0].wake_reason, 'webhook_matched');

  // Durable task_history & TaskRecords.facts() expose event_subscribed and event_woken transparently
  const records = new TaskRecords(f.h.store);
  const histTypes = (await records.tool(taskA, 'read_task_history', { offset: 0, limit: 20 })).observations.map(o => o.type);
  assert.ok(histTypes.includes('event_subscribed'), `read_task_history must include event_subscribed: ${JSON.stringify(histTypes)}`);
  assert.ok(histTypes.includes('event_woken'), `read_task_history must include event_woken: ${JSON.stringify(histTypes)}`);
  const stepTypes = (await records.facts(taskA)).recent_steps.map(s => s.type);
  assert.ok(stepTypes.includes('event_subscribed') && stepTypes.includes('event_woken'), `recent_steps must include event_subscribed & event_woken: ${JSON.stringify(stepTypes)}`);
});

test('QuickJS filter_script wakes waiting task deterministically (webhook_script_matched) with zero Manager LLM calls and validates scripts before save (#1168, #309)', async t => {
  t.after(() => closeEventFilterSandbox());
  let managerCalls = 0;
  const f = await createSubscriptionFixture(t, async body => {
    const sys = body.messages[0]?.content || '';
    if (sys.includes('# Project Manager prompt')) {
      managerCalls++;
      return { role: 'assistant', content: null, tool_calls: [{ id: 'mgr_bad', type: 'function', function: { name: 'ignore_event', arguments: JSON.stringify({ reason: 'must not run' }) } }] };
    }

    const parsed = JSON.parse(body.messages.findLast(m => m.role === 'user').content);
    if (!parsed.event_subscriptions?.wakeups?.length) {
      return waitCall('sub_script', 'subscribe_event', {
        events: ['workflow_run'],
        workflow: 'e2e.yml',
        filter_script: `
          function filter(event, helpers) {
            if (event.data.conclusion === 'failure' && helpers.glob(event.data.display_title || '', '*PR #42*')) {
              return { decision: 'match', reason: 'Nightly E2E failure matched PR #42', tags: ['nightly', 'pr-42'] };
            }
            return { decision: 'ignore', reason: 'Different run' };
          }
        `,
        note: 'Waiting for nightly E2E workflow failure for PR #42.',
        timeout_seconds: 600,
      });
    }

    const wakeup = parsed.event_subscriptions.wakeups.at(-1);
    return waitCall('done_after_script', 'submit_report', {
      summary: `Resumed via ${wakeup.wake_reason} tags=${(wakeup.script_tags || []).join(',')}`,
      artifacts: [],
      evidence: [{ source: 'script', result: wakeup.summary }],
    });
  });

  // Invalid filter_script (syntax error, missing filter function, oversized >16KiB) is rejected before persistence.
  const dummyTask = { id: 't-validate', repository_id: '101', kind: 'task.request', status: 'running' };
  const badSyntax = await executeTaskSubscriptionTool(f.h.store, dummyTask, 'subscribe_event', {
    events: ['workflow_run'],
    filter_script: 'function filter(event { return { decision: "match", reason: "oops" }; }',
    timeout_seconds: 600,
    release_slot: false,
  });
  assert.equal(badSyntax.error, 'invalid_filter_script');
  assert.equal(badSyntax.error_code, 'syntax_error');

  const missingFn = await executeTaskSubscriptionTool(f.h.store, dummyTask, 'subscribe_event', {
    events: ['workflow_run'],
    filter_script: 'const x = 1;',
    timeout_seconds: 600,
    release_slot: false,
  });
  assert.equal(missingFn.error, 'invalid_filter_script');
  assert.equal(missingFn.error_code, 'missing_filter_function');

  const tooBig = await executeTaskSubscriptionTool(f.h.store, dummyTask, 'subscribe_event', {
    events: ['workflow_run'],
    filter_script: `function filter() { return { decision: 'ignore', reason: '${'a'.repeat(17 * 1024)}' }; }`,
    timeout_seconds: 600,
    release_slot: false,
  });
  assert.equal(tooBig.error, 'invalid_filter_script');
  assert.equal(tooBig.error_code, 'script_too_large');

  const taskId = await f.createTask({
    request: 'Wait for nightly workflow matching dynamic display_title via filter_script',
    executor_role: 'test',
    contract: { goal: 'Verify nightly', scope: ['index.mjs'], criteria: ['Verify'], endpoint: 'report' },
  });

  await f.waitFor(taskId, 'waiting_event', true);

  // 1) Unrelated workflow (lint.yml) rejected at Stage 1 fast path -> 0 dispatch_events, 0 LLM.
  const wrongWfRes = await f.sendWebhook('workflow_run', {
    action: 'completed',
    workflow_run: {
      id: 8801,
      name: 'Lint',
      display_title: 'Lint for PR #42',
      path: '.github/workflows/lint.yml',
      status: 'completed',
      conclusion: 'failure',
      head_sha: f.headSha,
      head_branch: 'main',
      pull_requests: [],
    },
  });
  assert.equal(wrongWfRes.subscriptions_matched, undefined);

  // 2) Same workflow (e2e.yml) for a different PR rejected by filter_script (ignore) -> 0 dispatch_events, 0 LLM.
  const ignoredRes = await f.sendWebhook('workflow_run', {
    action: 'completed',
    workflow_run: {
      id: 8802,
      name: 'Nightly E2E',
      display_title: 'Nightly E2E for PR #99',
      path: '.github/workflows/e2e.yml',
      status: 'completed',
      conclusion: 'failure',
      head_sha: f.headSha,
      head_branch: 'main',
      pull_requests: [],
    },
  });
  assert.equal(ignoredRes.subscriptions_matched, undefined);
  assert.equal(copyGet(f.h.store, 'SELECT status FROM tasks WHERE id=?', taskId)?.status, 'waiting_event');

  // 3) Matching workflow_run (e2e.yml + PR #42 in display_title, even with empty pull_requests[]) wakes deterministically via webhook_script_matched!
  const matchedRes = await f.sendWebhook('workflow_run', {
    action: 'completed',
    workflow_run: {
      id: 8803,
      name: 'Nightly E2E',
      display_title: 'Nightly E2E for PR #42',
      path: '.github/workflows/e2e.yml',
      status: 'completed',
      conclusion: 'failure',
      head_sha: f.headSha,
      head_branch: 'main',
      pull_requests: [],
    },
  });
  assert.equal(matchedRes.subscriptions_matched, 1);
  assert.equal(matchedRes.subscription_fallback_queued, undefined);

  await f.waitFor(taskId, 'completed');
  assert.equal(managerCalls, 0, 'filter_script matching must use ZERO Manager LLM calls');
  assert.equal(Number((await f.h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_events WHERE type='subscription.check'`)[0].n), 0);
  const result = JSON.parse(copyGet(f.h.store, 'SELECT result FROM tasks WHERE id=?', taskId).result);
  assert.equal(result.summary, 'Resumed via webhook_script_matched tags=nightly,pr-42');
  const [sub] = await taskEventSubscriptionsDetail(f.h.store, taskId);
  assert.equal(sub.state, 'matched');
  assert.equal(sub.wake_reason, 'webhook_script_matched');
  assert.equal(sub.last_filter_error, null);
});

test('filter_script error/unknown/timeout never invokes Manager LLM, records deduplicated sanitized last_filter_error, and surfaces diagnostics on timeout (#309)', async t => {
  t.after(() => closeEventFilterSandbox());
  let managerCalls = 0;
  let seenTimeoutWakeup = null;
  let seenTimeoutInstruction = '';
  const f = await createSubscriptionFixture(t, async body => {
    const sys = body.messages[0]?.content || '';
    if (sys.includes('# Project Manager prompt')) {
      managerCalls++;
      return { role: 'assistant', content: null, tool_calls: [{ id: 'mgr_bad', type: 'function', function: { name: 'ignore_event', arguments: JSON.stringify({ reason: 'must not run' }) } }] };
    }
    const parsed = JSON.parse(body.messages.findLast(m => m.role === 'user').content);
    if (!parsed.event_subscriptions?.wakeups?.length) {
      return waitCall('sub_broken_script', 'subscribe_event', {
        events: ['workflow_run'],
        workflow: 'e2e.yml',
        filter_script: `function filter(event) {\n  if (event.data.run_id === 9001) return { decision: 'unknown', reason: 'ambiguous run metadata' };\n  if (event.data.run_id === 9002) { while (true) {} }\n  throw new Error('bad path /home/secret/file.txt and test-model-key');\n}`,
        note: 'Wait for e2e run with flaky script',
        timeout_seconds: 120,
      });
    }
    seenTimeoutWakeup = parsed.event_subscriptions.wakeups.at(-1);
    seenTimeoutInstruction = parsed.event_subscriptions.instruction;
    return waitCall('done_diag', 'submit_report', {
      summary: `Timeout diagnostic received: ${seenTimeoutWakeup.filter_error?.error_code}`,
      artifacts: [],
      evidence: [{ source: 'diagnostic', result: seenTimeoutWakeup.summary }],
    });
  });

  const taskId = await f.createTask({
    request: 'Wait with faulty filter_script and inspect timeout diagnostic',
    executor_role: 'test',
    contract: { goal: 'Inspect diagnostic on timeout', scope: ['index.mjs'], criteria: ['Done'], endpoint: 'report' },
  });
  await f.waitFor(taskId, 'waiting_event', true);

  // 1) Script returns unknown -> 0 dispatch_events, 0 Manager LLM, diagnostic stored.
  await f.sendWebhook('workflow_run', {
    action: 'completed',
    workflow_run: { id: 9001, name: 'E2E', path: '.github/workflows/e2e.yml', status: 'completed', conclusion: 'success', head_sha: f.headSha, head_branch: 'main' },
  });
  let [sub] = await taskEventSubscriptionsDetail(f.h.store, taskId);
  let diag = parseTaskWaitFilterDiagnostic(sub.last_filter_error);
  assert.equal(diag?.decision, 'unknown');
  assert.equal(diag?.error_code, 'unknown');
  assert.match(diag?.reason ?? '', /ambiguous run metadata/);

  // 2) Script infinite loop -> QuickJS 50ms hard timeout -> 0 dispatch_events, 0 Manager LLM, timeout diagnostic stored.
  await f.sendWebhook('workflow_run', {
    action: 'completed',
    workflow_run: { id: 9002, name: 'E2E', path: '.github/workflows/e2e.yml', status: 'completed', conclusion: 'success', head_sha: f.headSha, head_branch: 'main' },
  });
  [sub] = await taskEventSubscriptionsDetail(f.h.store, taskId);
  diag = parseTaskWaitFilterDiagnostic(sub.last_filter_error);
  assert.equal(diag?.decision, 'error');
  assert.equal(diag?.error_code, 'timeout');

  // 3) Script runtime error leaking path & model key -> sanitized (path & secret redacted!), rate-limited on repeat.
  const baseMs = Date.now();
  const r1 = await matchWebhookSubscriptions(f.h.store, '101', 'workflow_run', {
    action: 'completed',
    workflow_run: { id: 9003, name: 'E2E', path: '.github/workflows/e2e.yml', status: 'completed', conclusion: 'failure', head_sha: f.headSha, head_branch: 'main' },
  }, 'del-err-1', baseMs);
  assert.equal(r1.diagnosticsRecorded, 1);

  const r2 = await matchWebhookSubscriptions(f.h.store, '101', 'workflow_run', {
    action: 'completed',
    workflow_run: { id: 9004, name: 'E2E', path: '.github/workflows/e2e.yml', status: 'completed', conclusion: 'failure', head_sha: f.headSha, head_branch: 'main' },
  }, 'del-err-2', baseMs + 5_000);
  assert.equal(r2.diagnosticsRecorded, 0, 'identical error fingerprint within 60s rate-limit window must skip redundant DB write');

  [sub] = await taskEventSubscriptionsDetail(f.h.store, taskId);
  diag = parseTaskWaitFilterDiagnostic(sub.last_filter_error);
  assert.equal(diag?.decision, 'error');
  assert.equal(diag?.error_code, 'runtime_error');
  assert.doesNotMatch(sub.last_filter_error, /\/home\/secret\/file\.txt/, 'local file paths must be scrubbed from last_filter_error');
  assert.doesNotMatch(sub.last_filter_error, /test-model-key/, 'registered secrets must be redacted from last_filter_error');

  // 4) Zero subscription.check rows and zero Manager LLM calls across all unknown/timeout/error deliveries.
  assert.equal(Number((await f.h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_events WHERE type='subscription.check'`)[0].n), 0);
  assert.equal(managerCalls, 0);

  // 5) Prompt context compacts large filter_script to bounded preview metadata while list_event_subscriptions returns full source.
  const largeComment = 'x'.repeat(10_000);
  const largeScript = `// ${largeComment}\nfunction filter(event) { return { decision: 'ignore', reason: 'large' }; }`;
  const taskRow = copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  const largeSubRes = await executeTaskSubscriptionTool(f.h.store, taskRow, 'subscribe_event', {
    events: ['workflow_run'],
    workflow: 'e2e.yml',
    filter_script: largeScript,
    note: 'Large script prompt compactness check',
    timeout_seconds: 120,
    release_slot: false,
  });
  assert.equal(largeSubRes.subscribed, true, JSON.stringify(largeSubRes));
  const promptCtx = await taskEventSubscriptionContext(f.h.store, taskId);
  const promptLarge = promptCtx.active.find(s => s.id === largeSubRes.subscription.id);
  assert.ok(promptLarge, 'large script subscription should appear in prompt active list');
  assert.equal('filter_script' in promptLarge, false, 'prompt context must omit full filter_script body');
  assert.equal(promptLarge.has_filter_script, true);
  assert.ok(promptLarge.filter_script_bytes > 10_000);
  assert.ok(promptLarge.filter_script_preview.length <= 240);
  const listed = await executeTaskSubscriptionTool(f.h.store, taskRow, 'list_event_subscriptions', { state: 'active' });
  assert.equal(listed.subscriptions.find(s => s.id === largeSubRes.subscription.id)?.filter_script, largeScript);
  // Cancel the extra active subscription before testing timeout wakeup of the faulty subscription.
  await executeTaskSubscriptionTool(f.h.store, taskRow, 'cancel_event_subscription', { subscription_id: largeSubRes.subscription.id });

  // 6) Timeout wakes the task with filter_error diagnostic attached for self-inspection.
  const woken = await resumeExpiredEventSubscriptions(f.h.store, id => f.engine.active.has(id), sub.timeout_at + 1000);
  assert.deepEqual(woken, [taskId]);
  await f.waitFor(taskId, 'completed');
  assert.equal(seenTimeoutWakeup?.wake_reason, 'timeout');
  assert.equal(seenTimeoutWakeup?.filter_error?.error_code, 'runtime_error');
  assert.match(seenTimeoutInstruction, /last_filter_error|filter_error/i);
  assert.equal(managerCalls, 0);
});

test('expired timeout_at wakes waiting task with wake_reason="timeout" so agent inspects real GitHub state (#1168)', async t => {
  let checkedGithubAfterTimeout = false;
  const f = await createSubscriptionFixture(t, async body => {
    const readRunReply = body.messages.find(m => m.role === 'tool' && m.tool_call_id === 'read_run_state');
    const parsed = JSON.parse(body.messages.findLast(m => m.role === 'user').content);

    if (!parsed.event_subscriptions?.wakeups?.length) {
      return {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'sub_timeout',
          type: 'function',
          function: {
            name: 'subscribe_event',
            arguments: JSON.stringify({
              events: ['workflow_run'],
              run_id: 7001,
              note: 'Wait for run 7001 or inspect on timeout',
              timeout_seconds: 60,
            }),
          },
        }],
      };
    }

    assert.equal(parsed.event_subscriptions.wakeups.at(-1).wake_reason, 'timeout');
    assert.match(parsed.event_subscriptions.instruction, /timed out/i);

    if (!readRunReply) {
      return {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'read_run_state',
          type: 'function',
          function: { name: 'github_read', arguments: JSON.stringify({ path: '/actions/runs/7001' }) },
        }],
      };
    }

    const runState = JSON.parse(readRunReply.content);
    checkedGithubAfterTimeout = runState.conclusion === 'success';
    return {
      role: 'assistant',
      content: null,
      tool_calls: [{
        id: 'done_timeout',
        type: 'function',
        function: {
          name: 'submit_report',
          arguments: JSON.stringify({
            summary: `Timeout fallback checked GitHub directly: run ${runState.id} ${runState.conclusion}`,
            artifacts: [],
            evidence: [{ source: '/actions/runs/7001', result: runState.conclusion }],
          }),
        },
      }],
    };
  });

  const taskId = await f.createTask({
    request: 'Wait for run 7001 with timeout fallback',
    executor_role: 'test',
    contract: { goal: 'Check run 7001', scope: ['index.mjs'], criteria: ['Check'], endpoint: 'report' },
  });

  // The run writes waiting_event before it ends; the sweep below passes over a task whose run is still active.
  await f.waitFor(taskId, 'waiting_event', true);

  // Simulate missed webhook: run finished on GitHub, and subscription timeout_at elapsed
  f.state.workflowRun = { id: 7001, status: 'completed', conclusion: 'success', html_url: 'https://github.invalid/101/actions/runs/7001' };
  const sub = (await taskEventSubscriptionsDetail(f.h.store, taskId))[0];
  const woken = await resumeExpiredEventSubscriptions(f.h.store, id => f.engine.active.has(id), sub.timeout_at + 1000);
  assert.deepEqual(woken, [taskId]);

  await f.waitFor(taskId, 'completed');
  assert.equal(checkedGithubAfterTimeout, true);
  assert.equal((await taskEventSubscriptionsDetail(f.h.store, taskId))[0].state, 'timed_out');
  const timeoutWoken = copyAll(f.h.store, "SELECT data FROM task_history WHERE task_id=? AND type='event_woken'", taskId).map(r => JSON.parse(r.data));
  assert.ok(timeoutWoken.some(e => e.wake_reason === 'timeout'), 'timeout wakeup must be recorded as event_woken with wake_reason="timeout"');
});

test('subscription cancel, terminal task trigger, retention pruning and deleteProjectRecords work cleanly (#1168)', async t => {
  const f = await createSubscriptionFixture(t, async () => ({ role: 'assistant', content: '{}' }));
  await seed(f.h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,created_at,updated_at) VALUES('t-life','101','task.request','running','Lifecycle','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')",
  );
  const task = copyGet(f.h.store, "SELECT * FROM tasks WHERE id='t-life'");

  const s1 = await executeTaskSubscriptionTool(f.h.store, task, 'subscribe_event', {
    events: ['check_suite'],
    head_sha: f.headSha,
    release_slot: false,
    timeout_seconds: 120,
  });
  const s2 = await executeTaskSubscriptionTool(f.h.store, task, 'subscribe_event', {
    events: ['issue_comment'],
    object_number: 12,
    release_slot: false,
    timeout_seconds: 120,
  });
  assert.equal(s1.subscribed, true);
  assert.equal(s2.subscribed, true);

  // Agent query & cancel
  const listed = await executeTaskSubscriptionTool(f.h.store, task, 'list_event_subscriptions', { state: 'active' });
  assert.equal(listed.subscriptions.length, 2);
  const cancelled = await executeTaskSubscriptionTool(f.h.store, task, 'cancel_event_subscription', { subscription_id: s1.subscription.id, reason: 'no longer needed' });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.subscription.state, 'cancelled');

  // Genuine bot comment recorded in github_writes is ignored as self-echo, while a spoofed HTML comment marker from another user still matches!
  const realMarker = 'a1b2c3d4e5f60718293a4b5c';
  await seed(f.h.store, "INSERT INTO github_writes(id,scope,key,actor,repository_id,method,path,request_digest,marker,state,created_at,updated_at) VALUES('gw-1','task:t-life','k1','{}','101','POST','/issues/12/comments','{}',?,'sent','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')", realMarker);
  assert.deepEqual(
    (await matchWebhookSubscriptions(f.h.store, '101', 'issue_comment', {
      action: 'created',
      issue: { number: 12 },
      comment: { id: 901, user: { id: 9001, login: 'dept-bot' }, body: `Bot status\n<!-- dept-bot-write:${realMarker} -->` },
    }, 'deliv-echo-1')).matched,
    [],
  );
  const spoofMatch = await matchWebhookSubscriptions(f.h.store, '101', 'issue_comment', {
    action: 'created',
    issue: { number: 12 },
    comment: { id: 902, user: { id: 777, login: 'alice' }, body: 'Spoofed marker <!-- dept-bot-write:deadbeefdeadbeefdeadbeef -->' },
  }, 'deliv-spoof-1');
  assert.deepEqual(spoofMatch.matched, [s2.subscription.id]);

  // Re-register one active subscription to verify terminal task status trigger cancels it automatically
  await executeTaskSubscriptionTool(f.h.store, task, 'subscribe_event', { events: ['issues'], object_number: 12, release_slot: false, timeout_seconds: 120 });
  await seed(f.h.store, "UPDATE tasks SET status='cancelled' WHERE id='t-life'");
  const afterCancel = (await taskEventSubscriptionsDetail(f.h.store, 't-life'));
  assert.ok(afterCancel.some(row => row.state === 'cancelled' && row.wake_reason === 'task_cancelled'));

  // Retention pruning deletes old terminal rows while preserving active ones
  await seed(f.h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,created_at,updated_at) VALUES('t-active','101','task.request','waiting_event','Active sub','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')",
  );
  await executeTaskSubscriptionTool(
    f.h.store,
    copyGet(f.h.store, "SELECT * FROM tasks WHERE id='t-active'"),
    'subscribe_event',
    { events: ['workflow_run'], release_slot: false, timeout_seconds: 600 },
  );
  await seed(f.h.store, "UPDATE event_subscriptions SET resolved_at='2025-01-01T00:00:00Z', updated_at='2025-01-01T00:00:00Z' WHERE task_id='t-life'");
  const pruned = (await pruneEventSubscriptions(f.h.store, '101', '2026-01-01T00:00:00Z'));
  assert.equal(pruned, 3);
  assert.equal((await taskEventSubscriptionsDetail(f.h.store, 't-active')).length, 1);

  // Project deletion handles non-empty event_subscriptions without FK constraint errors
  await removeProjectRecords(f.h.store, '101', { files: false });
  assert.equal(copyGet(f.h.store, "SELECT count(*) AS n FROM event_subscriptions WHERE repository_id='101'").n, 0);
});

function waitCall(id, name, args) {
  return { role: 'assistant', content: null, tool_calls: [
    { id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ] };
}

const waitReport = { summary: 'Inspected the result', artifacts: [], evidence: [{ source: 'index.mjs', result: 'ok' }] };
const waitRequest = {
  request: 'Check the result after waiting', executor_role: 'test',
  contract: { goal: 'Wait and check', scope: ['index.mjs'], criteria: ['Check result'], endpoint: 'report' },
};

test('agent one-shot timer releases the slot, restores the memo once and bounds consecutive waits (#196)', async t => {
  const turns = [];
  const f = await createSubscriptionFixture(t, async body => {
    const prompt = JSON.parse(body.messages.findLast(m => m.role === 'user').content);
    turns.push(prompt.event_subscriptions);
    if (turns.length === 5) return waitCall('done', 'submit_report', waitReport);
    return waitCall('timer_' + turns.length, 'subscribe_event', { events: [], note: 'Inspect run ' + turns.length, timeout_seconds: 90000 });
  });
  const taskId = await f.createTask(waitRequest);
  const store = f.h.store;
  for (let i = 1; i <= 3; i++) {
    await f.waitFor(taskId, 'waiting_event', true);
    const [sub] = await taskEventSubscriptionsDetail(store, taskId);
    assert.deepEqual(sub.events, []);
    assert.equal(sub.hints.agent_timer, true);
    assert.equal(sub.note, 'Inspect run ' + i);
    const sweep = now => resumeExpiredEventSubscriptions(store, id => f.engine.active.has(id), now);
    assert.deepEqual(await sweep(sub.timeout_at - 1), []);
    assert.equal(turns.length, i);
    assert.deepEqual(await sweep(sub.timeout_at), [taskId]);
    assert.deepEqual(await sweep(sub.timeout_at), []);
  }
  await f.waitFor(taskId, 'completed');
  assert.equal(turns.length, 5);
  assert.equal(turns[3].wakeups.at(-1).wake_reason, 'scheduled');
  assert.equal(turns[3].wakeups.at(-1).note, 'Inspect run 3');
  assert.match(turns[3].instruction, /one-shot/);
  assert.equal((await taskEventSubscriptionsDetail(store, taskId)).length, 3);
  assert.equal((await auditAll(store, "SELECT action FROM audit WHERE action='task.event_woken'")).length, 3);
});

test('one-shot timers reject short or implicit waits, filters, empty notes and retained slots (#196)', async t => {
  const f = await createSubscriptionFixture(t, async () => ({ role: 'assistant', content: '{}' }));
  const args = { events: [], note: 'Check CI', timeout_seconds: 300 };
  for (const patch of [{ timeout_seconds: 299 }, { timeout_seconds: undefined }, { timeout_seconds: 604801 },
    { note: ' ' }, { release_slot: false }, { hints: { scheduled: true } }, { action: 'opened' }]) {
    const result = await executeTaskSubscriptionTool(f.h.store, {}, 'subscribe_event', { ...args, ...patch });
    assert.equal(result.error, 'invalid_arguments');
  }
});

test('an unfinished listener defers early delivery until the deadline (#196)', async t => {
  let calls = 0;
  const f = await createSubscriptionFixture(t, async () => {
    if (++calls === 1) return waitCall('watch', 'subscribe_event', {
      events: ['workflow_run'], run_id: 7001, note: 'Check the outcome', timeout_seconds: 3600, release_slot: false,
    });
    return waitCall('report_' + calls, 'submit_report', waitReport);
  });
  const taskId = await f.createTask(waitRequest);
  await f.waitFor(taskId, 'waiting_event', true);
  assert.equal(calls, 2);
  const store = f.h.store;
  const [sub] = await taskEventSubscriptionsDetail(store, taskId);
  assert.equal(sub.state, 'active');
  assert.equal(copyAll(store, "SELECT data FROM task_history WHERE task_id=? AND type='event_delivery_deferred'", taskId).length, 1);
  assert.deepEqual(await resumeExpiredEventSubscriptions(store, () => false, sub.timeout_at), [taskId]);
  await f.waitFor(taskId, 'completed');
  assert.equal(calls, 3);
});

test('arbitrary broad event_subscriptions and pure timers produce zero dispatch_events and zero Manager LLM calls under webhook storm (#263, #300, #309)', async t => {
  t.after(() => closeEventFilterSandbox());
  let managerCalls = 0;
  const f = await createSubscriptionFixture(t, async body => {
    const sys = body.messages[0]?.content || '';
    if (sys.includes('# Project Manager prompt')) {
      managerCalls++;
      return {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'mgr_ignore', type: 'function', function: { name: 'ignore_event', arguments: JSON.stringify({ reason: 'unexpected' }) } }],
      };
    }

    const parsed = JSON.parse(body.messages.findLast(m => m.role === 'user').content);
    if (String(parsed.request || '').includes('Pure timer task')) {
      if (!parsed.event_subscriptions?.wakeups?.length) {
        return waitCall('sub_timer_only', 'subscribe_event', {
          events: [],
          note: 'Wait 15 minutes before checking again',
          timeout_seconds: 900,
        });
      }
      return waitCall('done_timer', 'submit_report', waitReport);
    }

    if (!parsed.event_subscriptions?.wakeups?.length) {
      return waitCall('sub_pr_7817', 'subscribe_event', {
        events: ['pull_request'],
        object_number: 7817,
        action: 'merged',
        note: 'Wait for PR #7817 to be merged.',
        timeout_seconds: 600,
      });
    }

    const wakeup = parsed.event_subscriptions.wakeups.at(-1);
    return waitCall('done_pr_7817', 'submit_report', {
      summary: `Woken on PR #7817 via ${wakeup.wake_reason}`,
      artifacts: [],
      evidence: [{ source: 'webhook', result: wakeup.summary }],
    });
  });

  // 1) Seed a pure timer task, an exact-key PR task, plus multiple broad/fuzzy tasks holding wide subscriptions
  //    (wildcard `*`, workflow_run with object_number mismatch, script returning ignore/unknown).
  const timerTask = await f.createTask({
    request: 'Pure timer task',
    executor_role: 'test',
    contract: { goal: 'Wait via timer', scope: ['index.mjs'], criteria: ['Done'], endpoint: 'report' },
  });
  await f.waitFor(timerTask, 'waiting_event', true);

  const prTask = await f.createTask({
    request: 'Watch PR #7817 close/merge',
    executor_role: 'test',
    contract: { goal: 'Watch PR #7817', scope: ['index.mjs'], criteria: ['Done'], endpoint: 'report' },
  });
  await f.waitFor(prTask, 'waiting_event', true);

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  // Seed the broad tasks as queued with a future next_run_at so no waiting_event task ever exists without an active
  // subscription. Seeding waiting_event here let the engine's stranded safety net wake them during a background tick,
  // making the shared model stub register an extra PR #7817 subscription (#346).
  const futureRunAt = nowMs + 24 * 60 * 60 * 1000;
  await seed(
    f.h.store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,created_at,updated_at,next_run_at)
     VALUES('t-broad-1','101','task.request','queued','Broad watcher 1','{}',?,?,?),
           ('t-broad-2','101','task.request','queued','Broad watcher 2','{}',?,?,?)`,
    nowIso, nowIso, futureRunAt, nowIso, nowIso, futureRunAt,
  );
  const broadTask1 = copyGet(f.h.store, "SELECT * FROM tasks WHERE id='t-broad-1'");
  const broadTask2 = copyGet(f.h.store, "SELECT * FROM tasks WHERE id='t-broad-2'");
  // Deterministic regression for #346: an engine tick before any broad subscription exists must not wake these tasks.
  // With the old waiting_event seed the stranded safety net requeued and ran one here, creating an extra PR #7817
  // subscription that made the final match count 2 instead of 1.
  await f.engine.tick();
  await Promise.all(f.engine.working('101'));
  await executeTaskSubscriptionTool(f.h.store, broadTask1, 'subscribe_event', {
    events: ['workflow_run'],
    workflow: 'ci.yml',
    object_number: 9999,
    note: 'Fuzzy workflow_run missing object_number in empty pull_requests[]',
    timeout_seconds: 1800,
    release_slot: false,
  });
  await executeTaskSubscriptionTool(f.h.store, broadTask1, 'subscribe_event', {
    events: ['*'],
    filter_script: `function filter() { return { decision: 'ignore', reason: 'not matching' }; }`,
    note: 'Broad wildcard script ignore',
    timeout_seconds: 1800,
    release_slot: false,
  });
  await executeTaskSubscriptionTool(f.h.store, broadTask2, 'subscribe_event', {
    events: ['*'],
    filter_script: `function filter() { return { decision: 'unknown', reason: 'uncertain' }; }`,
    note: 'Broad wildcard script unknown',
    timeout_seconds: 1800,
    release_slot: false,
  });
  // Only after all broad subscriptions exist do the tasks park in waiting_event.
  await seed(
    f.h.store,
    "UPDATE tasks SET status='waiting_event', next_run_at=0 WHERE id IN ('t-broad-1','t-broad-2')",
  );

  // 2) Fire a burst of webhooks across CI, PR, Issue, push, status, deployment_status.
  //    ZERO subscription.check rows may be written into dispatch_events and ZERO Manager LLM calls may occur!
  const beforeDispatchCount = Number((await f.h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_events`)[0].n);
  for (const [ev, payload] of [
    ['check_run', { action: 'completed', check_run: { id: 9301, name: 'lint', status: 'completed', conclusion: 'success', pull_requests: [{ number: 7817 }] } }],
    ['check_suite', { action: 'completed', check_suite: { id: 9303, status: 'completed', conclusion: 'success', head_sha: f.headSha, head_branch: 'main', pull_requests: [] } }],
    ['workflow_job', { action: 'completed', workflow_job: { id: 9302, run_id: 9400, name: 'test', status: 'completed', conclusion: 'success' } }],
    ['workflow_run', { action: 'completed', workflow_run: { id: 9400, name: 'CI', path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success', head_sha: f.headSha, head_branch: 'main', pull_requests: [] } }],
    ['workflow_run', { action: 'completed', workflow_run: { id: 9401, name: 'CI', path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'failure', head_sha: f.headSha, head_branch: 'main', pull_requests: [] } }],
    ['status', { id: 9402, context: 'ci/ext', state: 'success', sha: f.headSha, branches: [{ name: 'main' }] }],
    ['deployment_status', { deployment: { id: 9403, environment: 'staging', ref: 'refs/heads/main', sha: f.headSha }, deployment_status: { id: 9404, environment: 'staging', state: 'success' } }],
    ['pull_request', { action: 'closed', pull_request: { number: 7818, state: 'closed', merged: true, title: 'Other PR #7818', head: { sha: f.headSha, ref: 'feat/7818' }, base: { ref: 'main' } } }],
    ['pull_request', { action: 'closed', pull_request: { number: 7817, state: 'closed', merged: false, title: 'PR #7817 unmerged', head: { sha: f.headSha, ref: 'feat/7817' }, base: { ref: 'main' } } }],
  ]) {
    const res = await f.sendWebhook(ev, payload);
    assert.equal(res.subscription_fallback_queued, undefined, `must never queue subscription.check for ${ev}`);
  }
  const afterDispatchCount = Number((await f.h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_events`)[0].n);
  assert.equal(afterDispatchCount, beforeDispatchCount, 'broad event_subscriptions must create ZERO dispatch_events rows under webhook storm');
  assert.equal(Number((await f.h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_events WHERE type='subscription.check'`)[0].n), 0);
  assert.equal(managerCalls, 0);

  // 3) PR #7817 closed+merged still matches deterministically via webhook_matched with ZERO Manager calls!
  const matchedRes = await f.sendWebhook('pull_request', {
    action: 'closed',
    pull_request: { number: 7817, state: 'closed', merged: true, title: 'PR #7817', head: { sha: f.headSha, ref: 'feat/7817' }, base: { ref: 'main' } },
  });
  const matchedSubs = await f.h.store.pg.sql`SELECT id, task_id, events FROM event_subscriptions
    WHERE repository_id='101' AND state='matched' ORDER BY seq`;
  assert.equal(
    matchedRes.subscriptions_matched,
    1,
    `matched subscriptions: ${JSON.stringify(matchedSubs.map(s => ({ id: s.id, task_id: s.task_id, events: s.events })))}`,
  );
  assert.equal(matchedRes.subscription_fallback_queued, undefined);
  await f.waitFor(prTask, 'completed');
  assert.equal(managerCalls, 0);
  const prResult = JSON.parse(copyGet(f.h.store, 'SELECT result FROM tasks WHERE id=?', prTask).result);
  assert.equal(prResult.summary, 'Woken on PR #7817 via webhook_matched');
});

test('run_id + object_number subscription directly matches workflow_run with empty pull_requests[] and never triggers Manager fallback for other runs (#300)', async t => {
  let managerCalls = 0;
  const f = await createSubscriptionFixture(t, async body => {
    const sys = body.messages[0]?.content || '';
    if (sys.includes('# Project Manager prompt')) {
      managerCalls++;
      return { role: 'assistant', content: null, tool_calls: [{ id: 'mgr_bad', type: 'function', function: { name: 'ignore_event', arguments: JSON.stringify({ reason: 'must not run' }) } }] };
    }
    const parsed = JSON.parse(body.messages.findLast(m => m.role === 'user').content);
    if (!parsed.event_subscriptions?.wakeups?.length) {
      return waitCall('sub_run_pr', 'subscribe_event', {
        events: ['workflow_run'],
        run_id: 7001,
        object_number: 42,
        workflow: 'ci.yml',
        note: 'Wait for dispatched workflow_run #7001 for PR #42.',
        timeout_seconds: 600,
      });
    }
    const wakeup = parsed.event_subscriptions.wakeups.at(-1);
    return waitCall('done_run_pr', 'submit_report', {
      summary: `Direct run_id wakeup: ${wakeup.wake_reason} run=${wakeup.payload_excerpt?.run_id}`,
      artifacts: [],
      evidence: [{ source: 'webhook', result: wakeup.summary }],
    });
  });

  const taskId = await f.createTask({
    request: 'Wait for run_id 7001 on PR 42 with empty pull_requests',
    executor_role: 'test',
    contract: { goal: 'Wait for run 7001', scope: ['index.mjs'], criteria: ['Report outcome'], endpoint: 'report' },
  });
  await f.waitFor(taskId, 'waiting_event', true);

  for (const runId of [7002, 7003, 7004]) {
    const otherRes = await f.sendWebhook('workflow_run', {
      action: 'completed',
      workflow_run: {
        id: runId,
        name: 'CI',
        path: '.github/workflows/ci.yml',
        status: 'completed',
        conclusion: 'success',
        head_sha: f.headSha,
        head_branch: 'main',
        pull_requests: [],
      },
    });
    assert.equal(otherRes.subscriptions_matched, undefined);
    assert.equal(otherRes.subscription_fallback_queued, undefined);
  }
  assert.equal(Number((await f.h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_events WHERE type='subscription.check'`)[0].n), 0);
  assert.equal(managerCalls, 0);

  const hitRes = await f.sendWebhook('workflow_run', {
    action: 'completed',
    workflow_run: {
      id: 7001,
      name: 'CI',
      path: '.github/workflows/ci.yml',
      status: 'completed',
      conclusion: 'success',
      head_sha: f.headSha,
      head_branch: 'main',
      pull_requests: [],
    },
  });
  assert.equal(hitRes.subscriptions_matched, 1);
  assert.equal(hitRes.subscription_fallback_queued, undefined);

  await f.waitFor(taskId, 'completed');
  assert.equal(managerCalls, 0);
  const result = JSON.parse(copyGet(f.h.store, 'SELECT result FROM tasks WHERE id=?', taskId).result);
  assert.equal(result.summary, 'Direct run_id wakeup: webhook_matched run=7001');
});

test('migration 0087 retires legacy non-terminal subscription.check rows smoothly and EXPLAIN ANALYZE confirms indexed event_subscriptions lookups (#309)', async t => {
  // This migration owns the dispatch rows and queued tasks. No live worker should claim the synthetic data.
  const store = await openStore(':memory:', Buffer.alloc(32, 1));
  t.after(() => store.closeAsync());
  const sql = store.pg.sql;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  await sql`INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('a1','Fixture','bot_account','{}',${nowIso})`;
  await sql`INSERT INTO repositories(id,account_id,full_name,owner_id) VALUES('101','a1','fixture/project-101','10')`;

  // 1) Seed legacy non-terminal subscription.check rows (pending, dispatching, failed), a normal pending event,
  //    and an active task subscription to verify upgrade safety.
  // Recovery may run at any time. Never publish a waiting task without its active subscription.
  await store.pg.transaction(async tx => {
    const [task] = await tx`
      INSERT INTO tasks(id,repository_id,kind,status,summary,input,created_at,updated_at)
      VALUES('t-mig-active','101','task.request','waiting_event','Active pre-upgrade wait','{}',${nowIso},${nowIso})
      RETURNING *`;
    const wait = await executeTaskSubscriptionTool(store, task, 'subscribe_event', {
      events: ['workflow_run'], run_id: 7777, timeout_seconds: 1800, release_slot: false, note: 'pre-upgrade wait',
    });
    assert.equal(wait.subscribed, true);
  });
  assert.deepEqual(await resumeExpiredEventSubscriptions(store, () => false, nowMs), []);
  await sql`
    INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,lease,lease_owner,lease_until,next_run_at,error,created_at)
    VALUES
      ('mig-sub-pending','101','subscription.check:mig-1','subscription.check','github',NULL,NULL,'legacy pending','{}','[]','101:subcheck','pending',NULL,NULL,NULL,${nowMs + 1000},NULL,${nowIso}),
      ('mig-sub-dispatching','101','subscription.check:mig-2','subscription.check','github',NULL,NULL,'legacy dispatching','{}','[]','101:subcheck','dispatching','lease-1','owner-1',${nowMs + 60000},0,NULL,${nowIso}),
      ('mig-sub-failed','101','subscription.check:mig-3','subscription.check','github',NULL,NULL,'legacy failed','{}','[]','101:subcheck','failed',NULL,NULL,NULL,0,'{"code":"err"}',${nowIso}),
      ('mig-core-pending','101','issue.opened:mig-4','issue.opened','github','issue',99,'normal issue','{}','[]','101:issue:99','pending',NULL,NULL,NULL,0,NULL,${nowIso})
  `;

  // Re-run migration 0087 idempotently to verify transition.
  const migrationSql = readFileSync(resolve('db/migrations/control/0087_task_wait_unified_matcher.sql'), 'utf8');
  await sql.unsafe(migrationSql).simple();

  const retired = await sql`SELECT id, state, decision, reason, result, lease, lease_owner, error, next_run_at, decided_at
    FROM dispatch_events WHERE id IN ('mig-sub-pending','mig-sub-dispatching','mig-sub-failed') ORDER BY id`;
  assert.equal(retired.length, 3);
  for (const row of retired) {
    assert.equal(row.state, 'filtered');
    assert.equal(row.decision, 'ignore');
    assert.equal(row.reason, 'subscription_fallback_retired');
    assert.deepEqual(JSON.parse(String(row.result)), { filtered: 'subscription_fallback_retired' });
    assert.equal(row.lease, null);
    assert.equal(row.lease_owner, null);
    assert.equal(row.error, null);
    assert.equal(Number(row.next_run_at), 0);
    assert.ok(row.decided_at);
  }
  const [coreRow] = await sql`SELECT state FROM dispatch_events WHERE id='mig-core-pending'`;
  assert.equal(coreRow.state, 'pending', 'normal dispatch_events must remain untouched by migration 0087');

  // Pre-upgrade active event_subscription still wakes deterministically via webhook!
  const wakeRes = await matchWebhookSubscriptions(store, '101', 'workflow_run', {
    action: 'completed',
    workflow_run: { id: 7777, name: 'CI', path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success', head_sha: 'a'.repeat(40), head_branch: 'main' },
  }, 'del-post-mig', nowMs);
  assert.deepEqual(wakeRes.tasksWoken, ['t-mig-active']);

  // 2) EXPLAIN (ANALYZE, FORMAT JSON) index regression test at scale (3,000 rows across 50 repos).
  await store.pg.transaction(async tx => {
    await tx`
      INSERT INTO repositories (id, full_name, owner_id, account_id)
      SELECT ('repo-' || g), ('fixture/repo-' || g), '10', 'a1'
      FROM generate_series(1, 50) AS g
      ON CONFLICT (id) DO NOTHING`;
    await tx`
      INSERT INTO tasks (id, repository_id, kind, status, summary, input, created_at, updated_at)
      SELECT ('t-idx-' || g), ('repo-' || g), 'task.request', 'waiting_event', 'Idx task', '{}', ${nowIso}, ${nowIso}
      FROM generate_series(1, 50) AS g
      ON CONFLICT (id) DO NOTHING`;
    await tx`
      INSERT INTO event_subscriptions (id, repository_id, task_id, events, hints, note, state, timeout_at, created_at, updated_at)
      SELECT
        'sub-idx-' || g,
        'repo-' || (((g - 1) % 50) + 1),
        't-idx-' || (((g - 1) % 50) + 1),
        CASE WHEN g % 4 = 0 THEN '[]' ELSE '["workflow_run"]' END,
        '{}',
        'seed',
        CASE
          WHEN g % 5 = 0 THEN 'matched'
          WHEN g % 7 = 0 THEN 'cancelled'
          ELSE 'active'
        END,
        CASE WHEN g % 13 = 0 THEN ${nowMs - 60_000}::bigint ELSE ${nowMs + 600_000}::bigint + g END,
        ${new Date(nowMs)},
        ${new Date(nowMs)}
      FROM generate_series(1, 3000) AS g`;
  });
  await sql`ANALYZE event_subscriptions`;

  const collectPlanNodes = (plan, out = []) => {
    if (!plan || typeof plan !== 'object') return out;
    if (typeof plan['Node Type'] === 'string') {
      out.push({ type: plan['Node Type'], relation: plan['Relation Name'] ?? null, index: plan['Index Name'] ?? null });
    }
    if (Array.isArray(plan.Plans)) for (const child of plan.Plans) collectPlanNodes(child, out);
    return out;
  };
  const explain = async (queryText, params) => {
    const [row] = await sql.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) ${queryText}`, params);
    const root = Array.isArray(row['QUERY PLAN']) ? row['QUERY PLAN'][0].Plan : JSON.parse(String(row['QUERY PLAN']))[0].Plan;
    return collectPlanNodes(root);
  };

  // Webhook hot-path scan uses partial index `event_subscriptions_repo_webhook_active` with zero Seq Scan.
  const webhookQuery = `SELECT * FROM event_subscriptions
     WHERE repository_id = $1 AND state = 'active' AND timeout_at > $2 AND events <> '[]'
     ORDER BY timeout_at, seq`;
  const webhookNodes = await explain(webhookQuery, ['repo-1', nowMs]);
  assert.equal(webhookNodes.some(n => n.type === 'Seq Scan'), false, `webhook lookup must not Seq Scan: ${JSON.stringify(webhookNodes)}`);
  assert.ok(
    webhookNodes.some(n => n.index === 'event_subscriptions_repo_webhook_active'),
    `expected event_subscriptions_repo_webhook_active index, got: ${JSON.stringify(webhookNodes)}`,
  );
  // Also prove the index key order `(repository_id, timeout_at, seq)` directly satisfies `ORDER BY timeout_at, seq`
  // without an extra Sort when PostgreSQL chooses an ordered Index Scan over a Bitmap Index Scan.
  const orderedWebhookNodes = await store.pg.transaction(async tx => {
    await tx.unsafe('SET LOCAL enable_bitmapscan = off');
    const [row] = await tx.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) ${webhookQuery}`, ['repo-1', nowMs]);
    const root = Array.isArray(row['QUERY PLAN']) ? row['QUERY PLAN'][0].Plan : JSON.parse(String(row['QUERY PLAN']))[0].Plan;
    return collectPlanNodes(root);
  });
  assert.equal(orderedWebhookNodes.some(n => n.type === 'Seq Scan'), false, `ordered webhook lookup must not Seq Scan: ${JSON.stringify(orderedWebhookNodes)}`);
  assert.equal(orderedWebhookNodes.some(n => n.type === 'Sort'), false, `ordered webhook lookup must not Sort: ${JSON.stringify(orderedWebhookNodes)}`);
  assert.ok(
    orderedWebhookNodes.some(n => n.index === 'event_subscriptions_repo_webhook_active'),
    `expected ordered event_subscriptions_repo_webhook_active index, got: ${JSON.stringify(orderedWebhookNodes)}`,
  );

  // Timeout sweep uses partial index `event_subscriptions_due` with zero Seq Scan.
  const dueNodes = await explain(
    `SELECT * FROM event_subscriptions
     WHERE state = 'active' AND timeout_at <= $1
     ORDER BY timeout_at, seq LIMIT 100`,
    [nowMs],
  );
  assert.equal(dueNodes.some(n => n.type === 'Seq Scan'), false, `timeout sweep must not Seq Scan: ${JSON.stringify(dueNodes)}`);
  assert.ok(
    dueNodes.some(n => n.index === 'event_subscriptions_due'),
    `expected event_subscriptions_due index, got: ${JSON.stringify(dueNodes)}`,
  );
});
