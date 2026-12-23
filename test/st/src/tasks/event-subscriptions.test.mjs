import '../../../fixtures/scripted-driver.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { seed } from '../../../fixtures/store.mjs';
import {
  configureSubscriptionFallback,
  executeTaskSubscriptionTool,
  matchWebhookSubscriptions,
  pruneEventSubscriptions,
  resetSubscriptionFallbackConfig,
  resumeExpiredEventSubscriptions,
  taskEventSubscriptionsDetail,
} from '../../../../dist/tasks/event-subscriptions.js';
import { queueSubscriptionFallbackEvent } from '../../../../dist/dispatch/store.js';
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

  const workspaceRoot = mkdtempSync(join(tmpdir(), 'sub-ws-'));
  const localManager = new LocalManager('101', workspaceRoot);
  await localManager.call('PUT', '/v1/projects/101');
  let engine;
  const h = await harness(undefined, localManager, store => ({
    githubUrl: apiUrl,
    engine: engine = new TaskEngine(store, localManager, apiUrl, undefined, acceptanceFixture),
  }));

  t.after(async () => {
    await engine.close();
    await localManager.recover();
    await h.stop();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    rmSync(h.directory, { recursive: true, force: true });
    rmSync(workspaceRoot, { recursive: true, force: true });
  });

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
  const sendWebhook = async (event, payload) => {
    const { status, value, inbox } = await h.hook(
      acc.path,
      acc.secret,
      `deliv-1168-${++seq}`,
      { repository: { id: 101, full_name: 'fixture/project-101', owner: { id: 10 } }, ...payload },
      { 'X-GitHub-Event': event },
    );
    assert.equal(status, 200, JSON.stringify(value));
    assert.equal(inbox?.state, 'completed', JSON.stringify({ inbox, value }));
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

  // Non-terminal workflow_run.in_progress does NOT prematurely wake a completion subscription or queue Manager fallback
  const inProgressRes = await f.sendWebhook('workflow_run', {
    action: 'in_progress',
    sender: { id: 9001, login: 'dept-bot[bot]', type: 'Bot' },
    workflow_run: { id: 7001, name: 'CI', path: '.github/workflows/ci.yml', status: 'in_progress', conclusion: null, head_sha: f.headSha, head_branch: 'main' },
  });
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

test('when webhook misses filter hints on a repository with active subscriptions, Manager AI fallback queries subscriptions and continues the task (#1168)', async t => {
  let managerQueriedSubscriptions = false;
  const f = await createSubscriptionFixture(t, async body => {
    const sys = body.messages[0]?.content || '';
    const lastMsg = body.messages.at(-1);

    // Manager dispatch turn
    if (sys.includes('# Project Manager prompt')) {
      if (lastMsg.role === 'user') {
        const payload = JSON.parse(lastMsg.content);
        assert.equal(payload.pending_subscriptions?.length, 1);
        assert.equal(payload.event.object, null);
        assert.equal(payload.object_thread.thread_key, '101:subcheck');
        assert.equal(payload.event.facts.coalesced, true);
        assert.equal(payload.event.facts.batch?.length, 1);
        const waitingTaskId = payload.pending_subscriptions[0].task_id;
        return {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'mgr_list_subs',
            type: 'function',
            function: { name: 'list_event_subscriptions', arguments: JSON.stringify({ state: 'active', task_id: waitingTaskId }) },
          }],
        };
      }
      if (lastMsg.role === 'tool') {
        const listed = JSON.parse(lastMsg.content);
        managerQueriedSubscriptions = listed.subscriptions?.length === 1;
        return {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'mgr_continue',
            type: 'function',
            function: {
              name: 'continue_task',
              arguments: JSON.stringify({
                task_id: listed.subscriptions[0].task_id,
                reason: 'Webhook workflow Nightly E2E corresponds to the task waiting on PR #42.',
              }),
            },
          }],
        };
      }
    }

    // Worker task turn
    const parsed = JSON.parse(body.messages.findLast(m => m.role === 'user').content);
    if (!parsed.event_subscriptions?.wakeups?.length) {
      return {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'sub_imprecise',
          type: 'function',
          function: {
            name: 'subscribe_event',
            arguments: JSON.stringify({
              events: ['workflow_run'],
              workflow: 'e2e.yml',
              object_number: 42,
              note: 'Waiting for nightly E2E workflow for PR #42.',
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
        id: 'done_after_mgr',
        type: 'function',
        function: {
          name: 'submit_report',
          arguments: JSON.stringify({
            summary: `Resumed via ${wakeup.wake_reason}`,
            artifacts: [],
            evidence: [{ source: 'manager', result: wakeup.summary }],
          }),
        },
      }],
    };
  });

  const taskId = await f.createTask({
    request: 'Wait for nightly workflow with imprecise name hint',
    executor_role: 'test',
    contract: { goal: 'Verify nightly', scope: ['index.mjs'], criteria: ['Verify'], endpoint: 'report' },
  });

  await f.waitFor(taskId, 'waiting_event');

  // Unrelated workflow_run (lint.yml) is strictly rejected by hints.workflow without queuing subscription.check (#300).
  const wrongWfRes = await f.sendWebhook('workflow_run', {
    action: 'completed',
    workflow_run: {
      id: 8801,
      name: 'Lint',
      path: '.github/workflows/lint.yml',
      status: 'completed',
      conclusion: 'success',
      head_sha: f.headSha,
      head_branch: 'main',
      pull_requests: [],
    },
  });
  assert.equal(wrongWfRes.subscriptions_matched, undefined);
  assert.equal(wrongWfRes.subscription_fallback_queued, undefined);

  // Matching workflow_run (e2e.yml) with empty pull_requests[] misses direct object_number check and enters coalesced Manager fallback.
  const res = await f.sendWebhook('workflow_run', {
    action: 'completed',
    workflow_run: {
      id: 8802,
      name: 'Nightly E2E',
      path: '.github/workflows/e2e.yml',
      status: 'completed',
      conclusion: 'failure',
      head_sha: f.headSha,
      head_branch: 'main',
      pull_requests: [],
    },
  });
  assert.equal(res.subscriptions_matched, undefined);
  assert.equal(res.subscription_fallback_queued, 1);

  await f.waitFor(taskId, 'completed');
  assert.equal(managerQueriedSubscriptions, true);
  const result = JSON.parse(copyGet(f.h.store, 'SELECT result FROM tasks WHERE id=?', taskId).result);
  assert.equal(result.summary, 'Resumed via manager_assigned');
  const sub = (await taskEventSubscriptionsDetail(f.h.store, taskId))[0];
  assert.equal(sub.state, 'matched');
  assert.equal(sub.wake_reason, 'manager_assigned');
  assert.equal(sub.fallback_eval_count, 1);
  assert.equal(Number((await f.h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_threads`)[0].n), 0);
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

test('exact-key pull_request + object_number + action subscription and pure timers never queue subscription.check, wake deterministically on match, and stale queued checks ignore without LLM or dispatch_threads (#263, #300)', async t => {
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

  // 1) Pure timer task alone: no webhook may ever queue subscription.check.
  const timerTask = await f.createTask({
    request: 'Pure timer task',
    executor_role: 'test',
    contract: { goal: 'Wait via timer', scope: ['index.mjs'], criteria: ['Done'], endpoint: 'report' },
  });
  await f.waitFor(timerTask, 'waiting_event', true);

  for (const [ev, payload] of [
    ['check_run', { action: 'completed', check_run: { id: 9101, name: 'unit', status: 'completed', conclusion: 'success', pull_requests: [{ number: 7817 }] } }],
    ['workflow_job', { action: 'completed', workflow_job: { id: 9102, run_id: 9200, name: 'build', status: 'completed', conclusion: 'success' } }],
    ['workflow_run', { action: 'completed', workflow_run: { id: 9200, name: 'CI', path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success', head_sha: f.headSha, head_branch: 'main', pull_requests: [] } }],
    ['pull_request', { action: 'closed', pull_request: { number: 7817, state: 'closed', merged: true, title: 'PR #7817', head: { sha: f.headSha, ref: 'feat/7817' }, base: { ref: 'main' } } }],
  ]) {
    const res = await f.sendWebhook(ev, payload);
    assert.equal(res.subscription_fallback_queued, undefined, `pure timer must not queue subscription.check for ${ev}`);
  }
  assert.equal(Number((await f.h.store.pg.sql`SELECT count(*) n FROM dispatch_events WHERE type='subscription.check'`)[0].n), 0);
  assert.equal(managerCalls, 0);

  // 2) Add an exact-key task watching PR #7817 (`events: ["pull_request"], hints: { object_number: 7817, action: "merged" }`).
  const prTask = await f.createTask({
    request: 'Watch PR #7817 close/merge',
    executor_role: 'test',
    contract: { goal: 'Watch PR #7817', scope: ['index.mjs'], criteria: ['Done'], endpoint: 'report' },
  });
  await f.waitFor(prTask, 'waiting_event', true);

  // Unrelated event types, other PR numbers, and non-matching actions on PR #7817 must NOT queue subscription.check or invoke Manager.
  for (const [ev, payload] of [
    ['check_run', { action: 'completed', check_run: { id: 9301, name: 'lint', status: 'completed', conclusion: 'success', pull_requests: [{ number: 7817 }] } }],
    ['workflow_job', { action: 'completed', workflow_job: { id: 9302, run_id: 9400, name: 'test', status: 'completed', conclusion: 'success' } }],
    ['workflow_run', { action: 'completed', workflow_run: { id: 9400, name: 'CI', path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success', head_sha: f.headSha, head_branch: 'main', pull_requests: [{ number: 7817 }] } }],
    ['issues', { action: 'closed', issue: { number: 7817, state: 'closed', title: 'Issue #7817' } }],
    ['pull_request', { action: 'closed', pull_request: { number: 7818, state: 'closed', merged: true, title: 'Other PR #7818', head: { sha: f.headSha, ref: 'feat/7818' }, base: { ref: 'main' } } }],
    ['pull_request', { action: 'edited', pull_request: { number: 7817, state: 'open', title: 'PR #7817 edited', head: { sha: f.headSha, ref: 'feat/7817' }, base: { ref: 'main' } } }],
    ['pull_request', { action: 'closed', pull_request: { number: 7817, state: 'closed', merged: false, title: 'PR #7817 unmerged', head: { sha: f.headSha, ref: 'feat/7817' }, base: { ref: 'main' } } }],
  ]) {
    const res = await f.sendWebhook(ev, payload);
    assert.equal(res.subscription_fallback_queued, undefined, `exact-key pull_request #7817 subscription must not queue subscription.check for ${ev}`);
  }
  assert.equal(Number((await f.h.store.pg.sql`SELECT count(*) n FROM dispatch_events WHERE type='subscription.check'`)[0].n), 0);
  assert.equal(managerCalls, 0);

  // 3) Pre-existing stale/mismatched subscription.check rows must be deterministically ignored at worker time without LLM,
  //    without writing dispatch_threads, and without enqueueing bot_pr_outcome.
  const now = new Date().toISOString();
  await seed(
    f.h.store,
    `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,error,next_run_at,created_at)
     VALUES('stale-cr','101','subscription.check:stale-cr','subscription.check','github',NULL,NULL,'stale check_run',?,'[]','101:event:stale-cr','pending',?,0,?),
           ('stale-pr','101','subscription.check:stale-pr','subscription.check','github','pr',7818,'stale other PR',?,'[]','101:pr:7818','pending',NULL,0,?)`,
    JSON.stringify({ webhook_event: 'check_run', action: 'completed', object_numbers: [7817] }),
    JSON.stringify({ code: 'dispatch_runtime_failure', detail: 'transient 503', attempts: 1 }),
    now,
    JSON.stringify({ webhook_event: 'pull_request', action: 'closed', object_numbers: [7818] }),
    now,
  );
  await f.engine.dispatcher.tick();
  await f.engine.dispatcher.idle();
  const staleRows = await f.h.store.pg.sql`SELECT id,state,decision,model FROM dispatch_events WHERE id IN ('stale-cr','stale-pr') ORDER BY id`;
  assert.deepEqual(
    staleRows.map(r => ({ id: r.id, state: r.state, decision: r.decision, model: r.model })),
    [
      { id: 'stale-cr', state: 'decided', decision: 'ignore', model: null },
      { id: 'stale-pr', state: 'decided', decision: 'ignore', model: null },
    ],
  );
  assert.equal(managerCalls, 0, 'stale/mismatched subscription.check must never invoke Manager LLM');
  assert.equal(Number((await f.h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_threads`)[0].n), 0);
  assert.equal(Number((await f.h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_handoffs WHERE kind='bot_pr_outcome'`)[0].n), 0);

  // 4) PR #7817 closed+merged matches deterministically via webhook_matched with ZERO Manager calls!
  const matchedRes = await f.sendWebhook('pull_request', {
    action: 'closed',
    pull_request: { number: 7817, state: 'closed', merged: true, title: 'PR #7817', head: { sha: f.headSha, ref: 'feat/7817' }, base: { ref: 'main' } },
  });
  assert.equal(matchedRes.subscriptions_matched, 1);
  assert.equal(matchedRes.subscription_fallback_queued, undefined);
  await f.waitFor(prTask, 'completed');
  assert.equal(managerCalls, 0);
  const prResult = JSON.parse(copyGet(f.h.store, 'SELECT result FROM tasks WHERE id=?', prTask).result);
  assert.equal(prResult.summary, 'Woken on PR #7817 via webhook_matched');

  // 5) Once PR #7817 subscription is resolved, a late queued subscription.check for PR #7817 is deterministically ignored with 0 LLM calls.
  await seed(
    f.h.store,
    `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,next_run_at,created_at)
     VALUES('stale-after-done','101','subscription.check:after-done','subscription.check','github','pr',7817,'late PR #7817',?,'[]','101:pr:7817','pending',0,?)`,
    JSON.stringify({ webhook_event: 'pull_request', action: 'closed', object_numbers: [7817] }),
    now,
  );
  await f.engine.dispatcher.tick();
  await f.engine.dispatcher.idle();
  const [lateRow] = await f.h.store.pg.sql`SELECT state,decision,model FROM dispatch_events WHERE id='stale-after-done'`;
  assert.deepEqual({ state: lateRow.state, decision: lateRow.decision, model: lateRow.model }, { state: 'decided', decision: 'ignore', model: null });
  assert.equal(managerCalls, 0, 'late subscription.check after subscription ended must not call Manager LLM');
  assert.equal(Number((await f.h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_threads`)[0].n), 0);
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

  // Unrelated workflow_run on the same workflow (different run_id) must NOT generate subscription.check or call Manager!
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

  // Target workflow_run #7001 arrives with empty pull_requests[] (e.g. fork PR / dispatch run): matches directly!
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

test('fuzzy subscriptions coalesce into a single time-windowed batch, preserve tail events across overflow, wake multiple tasks in one Manager call, enforce cooldown and budget without filtered rows (#300)', async t => {
  t.after(() => {
    resetSubscriptionFallbackConfig();
    configureSubscriptionFallback({ debounceMs: 0, cooldownMs: 0 });
  });

  const baseNow = Date.now();
  let fakeNow = baseNow;
  configureSubscriptionFallback({
    debounceMs: 20_000,
    cooldownMs: 30_000,
    maxBatchSize: 5,
    maxEvalsPerSubscription: 2,
    now: () => fakeNow,
  });

  const seenBatches = [];
  let managerCalls = 0;
  const f = await createSubscriptionFixture(t, async body => {
    const sys = body.messages[0]?.content || '';
    if (sys.includes('# Project Manager prompt')) {
      managerCalls++;
      const payload = JSON.parse(body.messages.at(-1).content);
      assert.equal(payload.event.object, null);
      assert.equal(payload.object_thread.thread_key, '101:subcheck');
      seenBatches.push({
        batch: payload.event.facts.batch,
        overflow_count: payload.event.facts.overflow_count,
        deduped_count: payload.event.facts.deduped_count,
        total_received: payload.event.facts.total_received,
        subs: payload.pending_subscriptions,
      });

      // First Manager call evaluates the coalesced batch containing both workflow_run and check_run candidates:
      // wake both waiting tasks in one Manager decision via task_ids!
      if (managerCalls === 1) {
        const taskIds = payload.pending_subscriptions.map(s => s.task_id);
        return {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'mgr_wake_both',
            type: 'function',
            function: {
              name: 'continue_task',
              arguments: JSON.stringify({
                task_ids: taskIds,
                reason: '聚合批次末尾事件命中两条等待订阅，一次唤醒对应任务。',
              }),
            },
          }],
        };
      }
      // Subsequent Manager calls (for budget/cooldown phase) return ignore_event.
      return {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: `mgr_ignore_${managerCalls}`,
          type: 'function',
          function: {
            name: 'ignore_event',
            arguments: JSON.stringify({ reason: '批次中暂无目标运行，忽略本次核对。' }),
          },
        }],
      };
    }

    const parsed = JSON.parse(body.messages.findLast(m => m.role === 'user').content);
    const req = String(parsed.request || '');
    if (!parsed.event_subscriptions?.wakeups?.length) {
      if (req.includes('Fuzzy workflow watcher')) {
        return waitCall('sub_fuzzy_wf', 'subscribe_event', {
          events: ['workflow_run'],
          workflow: 'ci.yml',
          object_number: 42,
          note: 'Wait for ci.yml on PR #42',
          timeout_seconds: 1800,
        });
      }
      if (req.includes('Fuzzy check watcher')) {
        return waitCall('sub_fuzzy_cr', 'subscribe_event', {
          events: ['check_run'],
          branch: 'feat/x',
          object_number: 55,
          note: 'Wait for check_run on feat/x PR #55',
          timeout_seconds: 1800,
        });
      }
      return waitCall('sub_budget_watcher', 'subscribe_event', {
        events: ['workflow_run'],
        workflow: 'budget.yml',
        object_number: 88,
        note: 'Wait for budget.yml on PR #88',
        timeout_seconds: 1800,
      });
    }

    const wakeup = parsed.event_subscriptions.wakeups.at(-1);
    return waitCall('done_fuzzy', 'submit_report', {
      summary: `${req} woken via ${wakeup.wake_reason} event=${wakeup.event} run=${wakeup.payload_excerpt?.run_id ?? ''}`,
      artifacts: [],
      evidence: [{ source: 'wakeup', result: wakeup.summary }],
    });
  });

  // Part 1: Coalescing + dedup + overflow keep-latest + multi-task wakeup in one Manager turn.
  const wfTask = await f.createTask({
    request: 'Fuzzy workflow watcher',
    executor_role: 'test',
    contract: { goal: 'Wait for ci.yml', scope: ['index.mjs'], criteria: ['Report'], endpoint: 'report' },
  });
  await f.waitFor(wfTask, 'waiting_event', true);

  const crTask = await f.createTask({
    request: 'Fuzzy check watcher',
    executor_role: 'test',
    contract: { goal: 'Wait for check_run', scope: ['index.mjs'], criteria: ['Report'], endpoint: 'report' },
  });
  await f.waitFor(crTask, 'waiting_event', true);

  // Send 7 workflow_run webhooks (runs 1..6 + duplicate of run 2) and 1 tail check_run webhook inside the 20s window.
  for (const runId of [1, 2, 2, 3, 4, 5, 6]) {
    fakeNow += 1000;
    const res = await f.sendWebhook('workflow_run', {
      action: 'completed',
      workflow_run: {
        id: 6000 + runId,
        name: 'CI',
        path: '.github/workflows/ci.yml',
        run_attempt: 1,
        status: 'completed',
        conclusion: 'success',
        head_sha: f.headSha,
        head_branch: 'main',
        pull_requests: [],
      },
    });
    assert.equal(res.subscription_fallback_queued, 1);
  }
  fakeNow += 1000;
  const tailCrRes = await f.sendWebhook('check_run', {
    action: 'completed',
    check_run: {
      id: 6999,
      name: 'deep-check',
      status: 'completed',
      conclusion: 'success',
      head_sha: f.headSha,
      pull_requests: [],
    },
  });
  assert.equal(tailCrRes.subscription_fallback_queued, 1);

  // Only 1 pending subscription.check row exists, and it is NOT claimed before the 20s debounce window expires.
  await f.engine.dispatcher.tick();
  await f.engine.dispatcher.idle();
  assert.equal(managerCalls, 0, 'coalescing window must hold pending slot until debounceMs elapses');
  const pendingSlots = await f.h.store.pg.sql`SELECT * FROM dispatch_events WHERE type='subscription.check' AND state='pending'`;
  assert.equal(pendingSlots.length, 1);
  assert.equal(pendingSlots[0].thread_key, '101:subcheck');
  assert.equal(pendingSlots[0].object_type, null);
  assert.equal(pendingSlots[0].object_number, null);
  const slotFacts = JSON.parse(String(pendingSlots[0].facts));
  assert.equal(slotFacts.batch.length, 5);
  assert.equal(slotFacts.overflow_count, 2);
  assert.equal(slotFacts.deduped_count, 1);
  assert.equal(slotFacts.total_received, 8);
  assert.equal(slotFacts.batch.at(-1).webhook_event, 'check_run', 'tail event must be preserved after overflow eviction');
  assert.equal(slotFacts.batch.at(-1).run_id, 6999);

  // Advance virtual clock past the 20s window: one Manager call wakes BOTH tasks!
  fakeNow = baseNow + 25_000;
  await f.engine.dispatcher.tick();
  await f.engine.dispatcher.idle();
  await f.waitFor(wfTask, 'completed');
  await f.waitFor(crTask, 'completed');
  assert.equal(managerCalls, 1, 'entire coalesced burst must trigger only 1 Manager call');
  assert.equal(seenBatches.length, 1);
  assert.equal(seenBatches[0].batch.length, 5);
  assert.equal(seenBatches[0].overflow_count, 2);
  const wfRes = JSON.parse(copyGet(f.h.store, 'SELECT result FROM tasks WHERE id=?', wfTask).result);
  const crRes = JSON.parse(copyGet(f.h.store, 'SELECT result FROM tasks WHERE id=?', crTask).result);
  assert.match(wfRes.summary, /woken via manager_assigned event=workflow_run run=6006/);
  assert.match(crRes.summary, /woken via manager_assigned event=check_run run=6999/);
  assert.equal(Number((await f.h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_threads`)[0].n), 0);

  // Part 2: Per-repo cooldown (30s) & per-subscription budget (maxEvalsPerSubscription=2) with zero filtered rows.
  const budgetTask = await f.createTask({
    request: 'Budget watcher',
    executor_role: 'test',
    contract: { goal: 'Test budget', scope: ['index.mjs'], criteria: ['Report'], endpoint: 'report' },
  });
  await f.waitFor(budgetTask, 'waiting_event', true);

  // Eval #1: webhook arrives 5s after Manager call #1 (at baseNow + 30_000): cooldown requires >= baseNow + 25_000 + 30_000 = baseNow + 55_000!
  fakeNow = baseNow + 30_000;
  const b1 = await f.sendWebhook('workflow_run', {
    action: 'completed',
    workflow_run: { id: 8101, name: 'Budget', path: '.github/workflows/budget.yml', status: 'completed', conclusion: 'success', head_sha: f.headSha, head_branch: 'main', pull_requests: [] },
  });
  assert.equal(b1.subscription_fallback_queued, 1);
  const [slot1] = await f.h.store.pg.sql`SELECT next_run_at FROM dispatch_events WHERE type='subscription.check' AND state='pending'`;
  assert.equal(Number(slot1.next_run_at), baseNow + 55_000, 'per-repo cooldown (30s) must gate next_run_at beyond 20s debounce');

  // Still held at baseNow + 54_000; runs at baseNow + 55_000 (eval #1 of budgetTask).
  fakeNow = baseNow + 54_000;
  await f.engine.dispatcher.tick();
  await f.engine.dispatcher.idle();
  assert.equal(managerCalls, 1);

  fakeNow = baseNow + 55_000;
  await f.engine.dispatcher.tick();
  await f.engine.dispatcher.idle();
  assert.equal(managerCalls, 2);
  assert.equal((await taskEventSubscriptionsDetail(f.h.store, budgetTask))[0].fallback_eval_count, 1);

  // Eval #2: arrives at baseNow + 90_000 (cooldown satisfied -> debounce 20s -> baseNow + 110_000).
  fakeNow = baseNow + 90_000;
  const b2 = await f.sendWebhook('workflow_run', {
    action: 'completed',
    workflow_run: { id: 8102, name: 'Budget', path: '.github/workflows/budget.yml', status: 'completed', conclusion: 'success', head_sha: f.headSha, head_branch: 'main', pull_requests: [] },
  });
  assert.equal(b2.subscription_fallback_queued, 1);
  fakeNow = baseNow + 110_000;
  await f.engine.dispatcher.tick();
  await f.engine.dispatcher.idle();
  assert.equal(managerCalls, 3);
  assert.equal((await taskEventSubscriptionsDetail(f.h.store, budgetTask))[0].fallback_eval_count, 2);

  // Budget exhausted (2/2): further fuzzy webhooks must NOT queue subscription.check AND must NOT write state='filtered' garbage rows!
  fakeNow = baseNow + 200_000;
  const b3 = await f.sendWebhook('workflow_run', {
    action: 'completed',
    workflow_run: { id: 8103, name: 'Budget', path: '.github/workflows/budget.yml', status: 'completed', conclusion: 'success', head_sha: f.headSha, head_branch: 'main', pull_requests: [] },
  });
  assert.equal(b3.subscription_fallback_queued, undefined);
  assert.equal(await queueSubscriptionFallbackEvent(f.h.store, '101', 'workflow_run', {
    action: 'completed',
    workflow_run: { id: 8104, name: 'Budget', path: '.github/workflows/budget.yml', status: 'completed', conclusion: 'success', head_sha: f.headSha, head_branch: 'main', pull_requests: [] },
  }, 'deliv-direct-budget-over', fakeNow), 0);
  assert.equal(Number((await f.h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_events WHERE type='subscription.check' AND state IN ('pending','filtered')`)[0].n), 0);
  assert.equal(Number((await f.h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_events WHERE state='filtered'`)[0].n), 0);
  assert.equal(Number((await f.h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_threads`)[0].n), 0);

  // Even after fallback budget is exhausted, deterministic webhook_matched STILL wakes the task cleanly!
  const directAfterBudget = await f.sendWebhook('workflow_run', {
    action: 'completed',
    workflow_run: {
      id: 8105,
      name: 'Budget',
      path: '.github/workflows/budget.yml',
      status: 'completed',
      conclusion: 'success',
      head_sha: f.headSha,
      head_branch: 'main',
      pull_requests: [{ number: 88 }],
    },
  });
  assert.equal(directAfterBudget.subscriptions_matched, 1);
  await f.waitFor(budgetTask, 'completed');
  assert.equal(managerCalls, 3);
  const budgetRes = JSON.parse(copyGet(f.h.store, 'SELECT result FROM tasks WHERE id=?', budgetTask).result);
  assert.match(budgetRes.summary, /woken via webhook_matched event=workflow_run run=8105/);

  // Budget-exhausted subscription also still wakes cleanly via timeout when no directly matching webhook arrives.
  const timeoutBudgetTask = await f.createTask({
    request: 'Budget timeout watcher',
    executor_role: 'test',
    contract: { goal: 'Test timeout after budget', scope: ['index.mjs'], criteria: ['Report'], endpoint: 'report' },
  });
  await f.waitFor(timeoutBudgetTask, 'waiting_event', true);
  await f.h.store.pg.sql`UPDATE event_subscriptions SET fallback_eval_count=2 WHERE task_id=${timeoutBudgetTask}`;
  const exhaustedRes = await f.sendWebhook('workflow_run', {
    action: 'completed',
    workflow_run: { id: 8106, name: 'Budget', path: '.github/workflows/budget.yml', status: 'completed', conclusion: 'success', head_sha: f.headSha, head_branch: 'main', pull_requests: [] },
  });
  assert.equal(exhaustedRes.subscription_fallback_queued, undefined);
  const [exhaustedSub] = await taskEventSubscriptionsDetail(f.h.store, timeoutBudgetTask);
  assert.deepEqual(
    await resumeExpiredEventSubscriptions(f.h.store, id => f.engine.active.has(id), exhaustedSub.timeout_at + 1000),
    [timeoutBudgetTask],
  );
  await f.waitFor(timeoutBudgetTask, 'completed');
  const timeoutBudgetRes = JSON.parse(copyGet(f.h.store, 'SELECT result FROM tasks WHERE id=?', timeoutBudgetTask).result);
  assert.match(timeoutBudgetRes.summary, /woken via timeout/);
});
