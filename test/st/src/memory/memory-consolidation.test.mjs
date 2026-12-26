import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { managerFixture } from '../../../fixtures/project-manager-fixture.mjs';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { ManagementService } from '../../../../dist/management/service.js';
import { ManagementAgent } from '../../../../dist/management/agent.js';
import { RuleService } from '../../../../dist/rules/service.js';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { ChannelService } from '../../../../dist/channels/service.js';
import { AssistantComputerService, ownerId } from '../../../../dist/service-roles/assistant-computers.js';
import { MemoryConsolidationService } from '../../../../dist/memory/consolidation-engine.js';
import { getConsolidationState, listConsolidationRuns, personalScopeId } from '../../../../dist/memory/consolidation-storage.js';
import { RetentionCleanup } from '../../../../dist/storage/retention.js';
import { removeProjectRecords } from '../../../../dist/projects/removal.js';
import { releaseModel } from '../../../../dist/service-roles/roles.js';
import { resolvePrincipalActor } from '../../../../dist/identity/authorization.js';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';

async function seedFeishuGroup(store, adminUserId, repoId, modelId, chatHex) {
  const connId = 'a'.repeat(48), credId = 'b'.repeat(48), chatId = chatHex || 'c'.repeat(48);
  const bindingId = 'd'.repeat(48), bindPrincipal = 'p-group-' + chatId.slice(0, 8);
  const now = Date.now();
  await seed(store, 'INSERT OR IGNORE INTO channel_credentials VALUES(?,?)', credId, store.secrets.seal({ app_secret: 'sec' }, 'channel-credential:' + credId));
  await seed(store, `INSERT OR IGNORE INTO channel_connectors(id,provider,app_id,installation_tenant,bot_open_id,application_type,transport,credential_ref,enabled,revision,created_at,owner_tenant,created_by)
    VALUES(?,'feishu','cli_app','tenant_1','ou_bot','enterprise','websocket',?,1,1,?,'',?)`, connId, credId, now, adminUserId);
  await seed(store, `INSERT OR IGNORE INTO channel_chats(id,connector_id,provider,app_id,installation_tenant,chat_id,chat_type,state,display_name,context_revision,revision,retained_after,created_at,last_received_at)
    VALUES(?,?,'feishu','cli_app','tenant_1','oc_group_1','group','active','研发协作群',1,1,0,?,?)`, chatId, connId, now, now);
  await seed(store, "INSERT OR IGNORE INTO principals(id,kind,active,authorization_revision,maintenance) VALUES(?,'service',1,1,?)", bindPrincipal, 'channel-binding:' + chatId);
  const tenantId = copyGet(store, 'SELECT tenant_id FROM identity_projects WHERE project_id=?', repoId)?.tenant_id || 't1';
  await seed(store, `INSERT OR IGNORE INTO channel_service_bindings(id,chat_id,service_role_id,scope,principal_id,configured_by,owner_id,participation,permissions,model_id,prompt,harness,enabled,revision,created_at,updated_at)
    VALUES(?,?,'group-assistant','repositories',?,?,?,'mentions',?,?,?,'pi',1,1,?,?)`,
    bindingId, chatId, bindPrincipal, adminUserId, adminUserId,
    JSON.stringify({ github_issues: 'read', github_pull_requests: 'read', github_actions: 'read', github_contents: 'read', github_checks: 'read', github_statuses: 'read', project_tasks: 'read', project_memory: 'read', project_configuration: 'none', schedules: 'none', delegation: 'deny' }),
    modelId, '', now, now);
  await seed(store, `INSERT OR IGNORE INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at)
    VALUES(?,?,?,?,'project','service',?,'explicit_delegation',?,'channel_service_binding',?,?)`,
    'grant-' + chatId.slice(0, 8), bindPrincipal, tenantId, repoId, JSON.stringify(['tasks.read', 'knowledge.read']), adminUserId, 'channel:' + chatId, now);
  return { connId, chatId, bindingId, bindPrincipal };
}

test('scheduler runs all three tracks with zero activity gate, respects overrides, defers to real-time work, and never silently downgrades models', async t => {
  const homesDir = mkdtempSync(join(tmpdir(), 'mc-sched-homes-'));
  const notesRoot = mkdtempSync(join(tmpdir(), 'mc-sched-notes-'));
  const mf = await managerFixture({ after: fn => t.after(fn) });
  t.after(() => {
    rmSync(homesDir, { recursive: true, force: true });
    rmSync(notesRoot, { recursive: true, force: true });
  });

  // Fixed clock inside default 02:00-05:00 Asia/Shanghai window (03:00 CST = 19:00 UTC prev day)
  const clockMs = Date.parse('2026-06-15T19:00:00Z');
  const executed = [];
  let consolidation;
  const h = await harness(t, mf.manager, {
    assistantHomes: homesDir,
    consolidation: {
      automatic: false,
      clock: () => clockMs,
      runner: async ctx => {
        executed.push({ kind: ctx.scope_kind, id: ctx.scope_id, model: ctx.model.id });
        // Exercise write tools on each track
        if (ctx.scope_kind === 'project') {
          await ctx.execute('save_project_note', { path: 'INDEX.md', content: '# Project Index\nConsolidated.' });
        } else {
          await ctx.execute('write_file', { path: '~/memory/INDEX.md', content: '# Private Index\nConsolidated.' });
        }
        return { summary: `Done ${ctx.scope_kind}` };
      },
    },
    onConsolidation: svc => { consolidation = svc; },
  });

  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');
  // Seed a shared model (with API key) and assign to project 101 + management assistant + group binding
  const shared = (await admin('/api/models', 'POST', {
    provider_name: 'Fixture', api_url: 'http://127.0.0.1:9999/v1', model_name: 'shared-nightly', api_key: 'sk-shared-key-123456',
  })).value.model;
  await admin('/api/repositories/101/policy', 'PATCH', { model_id: shared.id });
  const roleRow = copyGet(h.store, "SELECT revision FROM service_roles WHERE id='management-assistant'");
  const roleRes = await admin('/api/service-roles/management-assistant', 'PATCH', {
    name: '管理助手', responsibility: 'test', prompt: '', model_id: shared.id, expected_revision: roleRow.revision,
  });
  assert.equal(roleRes.status, 200, JSON.stringify(roleRes));

  const adminPrincipal = copyGet(h.store, "SELECT id FROM principals WHERE kind='human' LIMIT 1").id;
  const { chatId } = await seedFeishuGroup(h.store, adminPrincipal, '101', shared.id);

  // Set concurrency high enough for all 3 tracks, keep zero tasks/messages/conversations (NO activity gate!)
  await admin('/api/memory/consolidation/settings', 'PUT', { max_concurrency: 4 });

  // Simulate real-time activity on group chat -> group should defer while project & personal run
  await seed(h.store, `INSERT INTO channel_service_turns(id,chat_id,binding_id,binding_revision,service_role_id,source_message,fence,state,created_at,updated_at)
    VALUES('turn-1',?,?,1,'group-assistant','m1','f1','running',?,?)`, chatId, 'd'.repeat(48), Date.now(), Date.now());

  const firstTick = await consolidation.tick();
  assert.equal(firstTick.deferred, 1, 'active group turn defers nightly consolidation: ' + JSON.stringify({ firstTick, candidates: (await consolidation.enumerateCandidates()) }));
  assert.equal(firstTick.launched, 2, 'project and personal tracks launch with zero incremental activity: ' + JSON.stringify({ firstTick, candidates: (await consolidation.enumerateCandidates()), runs: (await listConsolidationRuns(h.store)) }));
  await Promise.allSettled([...consolidation.active.values()].map(e => e.promise));

  assert.ok(executed.some(e => e.kind === 'project' && e.id === '101'));
  assert.ok(executed.some(e => e.kind === 'personal_assistant' && e.id === personalScopeId(adminPrincipal, '')));
  assert.ok(!executed.some(e => e.kind === 'group_assistant'));

  // Finish the real-time group turn -> next tick launches the deferred group track
  await seed(h.store, "UPDATE channel_service_turns SET state='completed' WHERE id='turn-1'");
  const secondTick = await consolidation.tick();
  assert.equal(secondTick.launched, 1);
  await Promise.allSettled([...consolidation.active.values()].map(e => e.promise));
  assert.ok(executed.some(e => e.kind === 'group_assistant' && e.id === chatId));

  // Verify third tick on same logical day launches 0 (once per logical day)
  const thirdTick = await consolidation.tick();
  assert.equal(thirdTick.launched, 0);

  // Verify explicit scope model with revoked API key is skipped (NO silent downgrade to shared model!)
  const unkeyed = (await admin('/api/models', 'POST', {
    provider_name: 'NoKey', api_url: 'http://127.0.0.1:9999/v1', model_name: 'revoked-model', api_key: 'sk-temp-123456',
  })).value.model;
  await seed(h.store, 'UPDATE models SET api_key=NULL WHERE id=?', unkeyed.id);
  await admin('/api/repositories/101/memory-consolidation', 'PUT', { model_id: unkeyed.id });
  const manualRes = await admin('/api/repositories/101/memory-consolidation/run', 'POST', {});
  assert.equal(manualRes.status, 201);
  assert.equal(manualRes.value.run.status, 'skipped');
  assert.equal(manualRes.value.run.error_code, 'model_unavailable');

  // Releasing a deleted model clears both global & per-scope consolidation model references
  await admin('/api/memory/consolidation/settings', 'PUT', { model_id: shared.id });
  await releaseModel(h.store, shared.id, adminPrincipal);
  assert.equal((await admin('/api/memory/consolidation/settings')).value.settings.model_id, null);
  // A scope's reference is cleared in the transaction that deletes the model (the global setting stays in SQLite, above).
  const deleted = await admin(`/api/models/${unkeyed.id}`, 'DELETE', {});
  assert.equal(deleted.status, 200, JSON.stringify(deleted.value));
  assert.equal((await getConsolidationState(h.store, 'project', '101')).model_id, null);
});

test('real Pi SDK runs project consolidation end-to-end with full-history tools, redaction, soft-delete restore, billing, and zero git checkout', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mc-real-pi-'));
  const store = await openStore(':memory:', Buffer.alloc(32, 9));
  const manager = new LocalManager('101', root);
  const requests = [];
  let step = 0;
  const secretToken = 'ghp_RealPiConsolidationSecret987654321';

  const mockProvider = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    step++;
    res.setHeader('Content-Type', 'application/json');
    const reply = message => {
      if (body.stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        const chunk = {
          id: 'chatcmpl-' + step,
          object: 'chat.completion.chunk',
          choices: [{
            index: 0,
            delta: message.tool_calls
              ? { role: 'assistant', tool_calls: message.tool_calls.map((tc, i) => ({ index: i, ...tc })) }
              : { role: 'assistant', content: message.content },
            finish_reason: message.tool_calls ? 'tool_calls' : 'stop',
          }],
        };
        const usageChunk = {
          id: 'chatcmpl-' + step,
          object: 'chat.completion.chunk',
          choices: [],
          usage: { prompt_tokens: 120, completion_tokens: 45 },
        };
        res.end(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(usageChunk)}\n\ndata: [DONE]\n\n`);
      } else {
        res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 120, completion_tokens: 45 } }));
      }
    };

    if (step === 1) {
      return reply({
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'list_project_tasks', arguments: JSON.stringify({ limit: 10 }) } },
          { id: 'call_2', type: 'function', function: { name: 'list_dispatch_threads', arguments: JSON.stringify({ limit: 10 }) } },
        ],
      });
    }
    if (step === 2) {
      return reply({
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_3', type: 'function', function: { name: 'read_project_task', arguments: JSON.stringify({ task_id: 'task-hist-1' }) } },
          { id: 'call_4', type: 'function', function: { name: 'list_task_records', arguments: JSON.stringify({ task_id: 'task-hist-1', limit: 20 }) } },
        ],
      });
    }
    if (step === 3) {
      return reply({
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_5', type: 'function', function: { name: 'save_project_note', arguments: JSON.stringify({ path: 'INDEX.md', content: `# Project Memory\n\n- Port moved to 8791 (2026-06-15)\n- Branch v2 note preserved\n- Accidental secret: ${secretToken}\n` }) } },
          { id: 'call_6', type: 'function', function: { name: 'delete_project_note', arguments: JSON.stringify({ path: 'obsolete.md' }) } },
        ],
      });
    }
    return reply({
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_7', type: 'function', function: { name: 'finish_consolidation', arguments: JSON.stringify({ summary: 'Updated INDEX.md from task-hist-1 and removed obsolete.md.', changed_files: ['INDEX.md'], deleted_files: ['obsolete.md'] }) } },
      ],
    });
  });

  mockProvider.listen(0, '127.0.0.1');
  await once(mockProvider, 'listening');
  t.after(async () => {
    await manager.recover();
    await new Promise(r => { mockProvider.close(r); mockProvider.closeAllConnections(); });
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,?,'now')",
    store.secrets.seal({ token: secretToken }, 'account:a'));
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/real-pi','10','a')");
  await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m1','101',?,'pi-consolidation-model',?,'now')",
    `http://127.0.0.1:${mockProvider.address().port}/v1`, store.secrets.seal({ value: 'sk-pi-test-key' }, 'model:m1'));
  await seed(store, "INSERT INTO policies(repository_id,enabled,model_id) VALUES('101',1,'m1')");

  // Seed historical task, task_history, dispatch_thread, and initial project notes
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,result,created_at,updated_at)
    VALUES('task-hist-1','101','task.request','completed','done','Migrated listener to port 8791','{}','{"summary":"Single port 8791 verified"}','2026-06-14T10:00:00Z','2026-06-14T11:00:00Z')`);
  await seed(store, `INSERT INTO task_history(task_id,type,data,created_at) VALUES('task-hist-1','note',?,'2026-06-14T10:30:00Z')`,
    JSON.stringify({ detail: 'Verified port 8791 in production config' }));
  await seed(store, `INSERT INTO dispatch_threads VALUES('issue:42','101','issue',42,?,'Port 8791 confirmed',NULL,'2026-06-14T12:00:00Z')`,
    JSON.stringify([{ role: 'user', content: 'Confirm port 8791 on main and keep branch-v2 notes.' }]));

  await manager.call('POST', '/v1/projects/101/file-tree', { path: 'obsolete.md', content: 'Temporary scratchpad', actor: 'user:1' });
  await manager.call('POST', '/v1/projects/101/file-tree', { path: 'branch-v2.md', content: 'Branch v2 uses feature flag X', actor: 'user:1' });

  const managerCalls = [];
  const trackedManager = {
    call: async (method, path, body) => {
      managerCalls.push({ method, path, request: body?.request ?? null });
      return manager.call(method, path, body);
    },
  };
  const rules = new RuleService(store, trackedManager);
  const taskCommands = new TaskCommands(store);
  const management = new ManagementService(store, rules, taskCommands, trackedManager);
  const consolidation = new MemoryConsolidationService({ store, manager: trackedManager, management });

  const started = await consolidation.triggerManual('project', '101');
  assert.equal(started.status, 'running');
  await Promise.allSettled([...consolidation.active.values()].map(e => e.promise));

  // Verify run completed cleanly with ground-truth changed_files & deleted_files
  const runs = (await listConsolidationRuns(store, { scope_kind: 'project', scope_id: '101' })).runs;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'completed', JSON.stringify(runs[0]));
  assert.ok(runs[0].summary.includes('INDEX.md'));
  assert.equal(runs[0].changed_files.length, 1);
  assert.equal(runs[0].changed_files[0].path, 'INDEX.md');
  assert.ok(runs[0].changed_files[0].id);
  assert.equal(runs[0].deleted_files.length, 1);
  assert.equal(runs[0].deleted_files[0].path, 'obsolete.md');
  const deletedFileId = runs[0].deleted_files[0].id;
  assert.ok(deletedFileId);

  // Verify NO native bash/file/git tools were sent to the model & NO git worktree was created
  assert.ok(requests.length >= 4);
  const offeredTools = new Set(requests[0].tools.map(tool => tool.function.name));
  assert.ok(offeredTools.has('list_project_tasks'));
  assert.ok(offeredTools.has('read_task_record'));
  assert.ok(offeredTools.has('save_project_note'));
  assert.ok(offeredTools.has('delete_project_note'));
  assert.ok(offeredTools.has('finish_consolidation'));
  for (const forbidden of ['run_command', 'bash', 'edit', 'write', 'read', 'github_write', 'create_pull_request']) {
    assert.equal(offeredTools.has(forbidden), false, `Pi consolidation must not offer ${forbidden}`);
  }
  const executeCalls = managerCalls.filter(call => call.path.endsWith('/execute'));
  const executeTypes = executeCalls.map(call => call.request?.type).filter(Boolean);
  assert.ok(executeTypes.includes('workspace_init'), 'expected workspace_init for Pi session sandbox');
  assert.equal(
    executeTypes.every(type => type === 'workspace_init' || type === 'reap' || type.startsWith('workspace_agent_')),
    true,
    `project consolidation must only invoke workspace_init, workspace_agent_*, and reap runner calls, got: ${[...new Set(executeTypes)].join(', ')}`,
  );
  assert.equal(
    managerCalls.some(call => call.path.includes('/worktree')),
    false,
    'project consolidation must not invoke any worktree endpoint',
  );
  const configChunks = executeCalls
    .filter(call => call.request?.type === 'workspace_agent_config')
    .sort((a, b) => Number(a.request.offset ?? 0) - Number(b.request.offset ?? 0))
    .map(call => Buffer.from(String(call.request.base64 ?? ''), 'base64'));
  assert.ok(configChunks.length > 0, 'expected workspace_agent_config sent to Pi runner');
  const wireConfig = JSON.parse(Buffer.concat(configChunks).toString('utf8'));
  assert.deepEqual(
    {
      workspace: wireConfig.native_access?.workspace,
      fileTools: wireConfig.native_access?.fileTools,
      commands: wireConfig.native_access?.commands,
      network: wireConfig.native_access?.network,
    },
    { workspace: 'none', fileTools: 'none', commands: false, network: false },
  );
  assert.deepEqual(wireConfig.capabilities?.workspace, { read: false, write: false, notes: false, shell: false });

  // Verify written INDEX.md was redacted and branch-v2.md preserved
  const indexRes = await manager.call('GET', `/v1/projects/101/file-tree/${encodeURIComponent(runs[0].changed_files[0].id)}`);
  const indexNote = indexRes.file ?? indexRes;
  assert.ok(indexNote.content.includes('Port moved to 8791'));
  assert.ok(!indexNote.content.includes(secretToken), 'secret must be redacted before writing to ../notes/');
  const branchListing = await manager.call('GET', '/v1/projects/101/file-tree?directory=&query=branch-v2&include_deleted=0&deleted_only=0&recursive=1&preview=0');
  const branchRes = await manager.call('GET', `/v1/projects/101/file-tree/${encodeURIComponent(branchListing.files[0].id)}`);
  const branchNote = branchRes.file ?? branchRes;
  assert.ok(branchNote.content.includes('Branch v2'));

  // Verify soft-deleted obsolete.md can be restored cleanly from .write-history
  const versions = await manager.call('GET', `/v1/projects/101/file-tree/${encodeURIComponent(deletedFileId)}/versions`);
  assert.ok(versions.versions.some(v => v.deleted === true));
  const restoreRes = await manager.call('POST', `/v1/projects/101/file-tree/${encodeURIComponent(deletedFileId)}/restore`, {
    revision: 1, expected_revision: 2, actor: 'user:1',
  });
  const restore = restoreRes.file ?? restoreRes;
  assert.equal(restore.deleted, false);
  assert.equal(restore.content, 'Temporary scratchpad');

  // Verify model_requests recorded billable usage for memory.consolidation
  const billed = copyAll(store, "SELECT * FROM model_requests WHERE repository_id='101' AND role_id='memory-consolidation'");
  assert.ok(billed.length >= 4, 'every Pi gateway model request is billed to model_requests');
});

test('console APIs enforce permissions, ~/memory/ redaction, retention pruning, group unbind and project deletion cascade cleanup', async t => {
  const homesDir = mkdtempSync(join(tmpdir(), 'mc-api-homes-'));
  const mf = await managerFixture({ after: fn => t.after(fn) });
  t.after(() => rmSync(homesDir, { recursive: true, force: true }));

  let busyAssistantComputers = [];
  let failAssistantList = false;
  const wrappedManager = {
    call: (method, path, input, timeout) => {
      if (method === 'GET' && path === '/v1/assistant-computers') {
        if (failAssistantList) return Promise.reject(new Error('manager_unreachable'));
        return Promise.resolve({ computers: busyAssistantComputers });
      }
      return mf.manager.call(method, path, input, timeout);
    },
  };
  const h = await harness(t, wrappedManager, {
    assistantHomes: homesDir,
    consolidation: { automatic: false },
  });
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');
  const shared = (await admin('/api/models', 'POST', {
    provider_name: 'Shared', api_url: 'http://127.0.0.1:9999/v1', model_name: 'shared-m', api_key: 'sk-secret-api-key-abcdef123456',
  })).value.model;

  // 1. Personal ~/memory/ CRUD + automatic redaction + path traversal rejection
  const secretValue = acc.token;
  const putMem = await admin('/api/identity/memory-files/content', 'PUT', {
    path: 'prefs/style.md',
    content: `# My Style\nNever store ${secretValue}`,
  });
  assert.equal(putMem.status, 200);
  const listMem = await admin('/api/identity/memory-files');
  assert.equal(listMem.status, 200);
  assert.equal(listMem.value.available, true);
  assert.equal(listMem.value.files.length, 1);
  assert.equal(listMem.value.files[0].path, 'prefs/style.md');

  const getMem = await admin('/api/identity/memory-files/content?path=' + encodeURIComponent('prefs/style.md'));
  assert.equal(getMem.status, 200);
  assert.ok(!getMem.value.content.includes(secretValue), 'personal ~/memory/ API write must redact secrets');
  assert.ok(getMem.value.content.includes('# My Style'));

  // Traversal and sensitive path rejected
  const badPath = await admin('/api/identity/memory-files/content', 'PUT', { path: '../outside.md', content: 'nope' });
  assert.equal(badPath.status, 400);
  const badSensitive = await admin('/api/identity/memory-files/content', 'PUT', { path: '.env', content: 'A=1' });
  assert.equal(badSensitive.status, 400);

  // Active rw assistant container fails closed console manual PUT/DELETE with 409 assistant_computer_busy
  const adminPrincipal = copyGet(h.store, "SELECT id FROM principals WHERE kind='human' LIMIT 1").id;
  const adminOwner = ownerId({ kind: 'person', subject: adminPrincipal, tenant: '' });
  busyAssistantComputers = [{ owner: adminOwner, state: 'busy', home: { mode: 'rw' } }];
  const busyPut = await admin('/api/identity/memory-files/content', 'PUT', { path: 'prefs/style.md', content: 'conflict' });
  assert.equal(busyPut.status, 409);
  assert.equal(busyPut.value.error, 'assistant_computer_busy');
  const busyDel = await admin('/api/identity/memory-files/content', 'DELETE', { path: 'prefs/style.md' });
  assert.equal(busyDel.status, 409);
  assert.equal(busyDel.value.error, 'assistant_computer_busy');

  // Even when assistant_homes.over_limit flipped to 1 (prepared.mode='ro'), DELETE MUST still fail closed if a sibling
  // still holds the container mounted rw; once the container mounts ro (or exits), DELETE succeeds to recover quota.
  await seed(h.store, 'UPDATE assistant_homes SET over_limit=1 WHERE owner=?', adminOwner);
  const busyOverLimitDel = await admin('/api/identity/memory-files/content', 'DELETE', { path: 'prefs/style.md' });
  assert.equal(busyOverLimitDel.status, 409);
  assert.equal(busyOverLimitDel.value.error, 'assistant_computer_busy');
  // Unreachable manager also fails closed on both PUT and DELETE (never assumes idle).
  busyAssistantComputers = [];
  failAssistantList = true;
  const downDel = await admin('/api/identity/memory-files/content', 'DELETE', { path: 'prefs/style.md' });
  assert.equal(downDel.status, 409);
  assert.equal(downDel.value.error, 'assistant_computer_busy');
  await seed(h.store, 'UPDATE assistant_homes SET over_limit=0 WHERE owner=?', adminOwner);
  const downPut = await admin('/api/identity/memory-files/content', 'PUT', { path: 'prefs/style.md', content: 'while-down' });
  assert.equal(downPut.status, 409);
  assert.equal(downPut.value.error, 'assistant_computer_busy');
  failAssistantList = false;

  // Deleting works when over_limit=1 and the running container is mounted ro (quota recovery)
  await seed(h.store, 'UPDATE assistant_homes SET over_limit=1 WHERE owner=?', adminOwner);
  busyAssistantComputers = [{ owner: adminOwner, state: 'busy', home: { mode: 'ro' } }];
  const delMem = await admin('/api/identity/memory-files/content', 'DELETE', { path: 'prefs/style.md' });
  assert.equal(delMem.status, 200);
  assert.equal(delMem.value.deleted, true);
  busyAssistantComputers = [];
  await seed(h.store, 'UPDATE assistant_homes SET over_limit=0 WHERE owner=?', adminOwner);

  // 2. Group ~/memory/ + group consolidation settings + disable cascade cleanup
  const { chatId } = await seedFeishuGroup(h.store, adminPrincipal, '101', shared.id);

  const groupSettings = await admin(`/api/channels/chats/${chatId}/memory-consolidation`, 'PUT', {
    enabled_override: true, model_id: shared.id,
  });
  assert.equal(groupSettings.status, 200);
  assert.equal(groupSettings.value.state.enabled_override, true);

  const groupPut = await admin(`/api/channels/chats/${chatId}/memory-files/content`, 'PUT', {
    path: 'INDEX.md', content: 'Group memory index',
  });
  assert.equal(groupPut.status, 200);
  const groupList = await admin(`/api/channels/chats/${chatId}/memory-files`);
  assert.equal(groupList.value.files.length, 1);

  // Disabling the group binding cascades to delete its consolidation state/runs
  const disableRes = await admin(`/api/channels/chats/${chatId}/service-binding`, 'PUT', {
    enabled: false, expected_revision: 1,
  });
  assert.equal(disableRes.status, 200);
  assert.equal(copyGet(h.store, "SELECT 1 FROM memory_consolidation_state WHERE scope_kind='group_assistant' AND scope_id=?", chatId), undefined);

  // 3. RetentionCleanup prunes project-notes history and old memory_consolidation_runs
  await admin('/api/repositories/101/knowledge-files', 'POST', { name: 'history.md', content: 'v1' });
  const fileId = (await admin('/api/repositories/101/knowledge-files')).value.files[0].id;
  await admin(`/api/repositories/101/knowledge-files/${encodeURIComponent(fileId)}`, 'PUT', { content: 'v2', expected_revision: 1 });
  await admin(`/api/repositories/101/knowledge-files/${encodeURIComponent(fileId)}`, 'PUT', { content: 'v3', expected_revision: 2 });

  const retentionSave = await admin('/api/storage/retention', 'PUT', {
    trajectory_days: 30, manager_payload_days: 2, workspace_finished_days: 1, workspace_failed_days: 7,
    webhook_payload_days: 14, project_notes_keep_versions: 1, project_notes_keep_days: 1, trajectory_days_by_project: {},
  });
  assert.equal(retentionSave.status, 200);
  assert.equal(retentionSave.value.settings.project_notes_keep_versions, 1);
  assert.equal(retentionSave.value.settings.project_notes_keep_days, 1);

  // Insert an aged finished consolidation run older than 30 days
  await seed(h.store, `INSERT INTO memory_consolidation_runs(id,scope_kind,scope_id,logical_day,trigger,status,started_at,finished_at)
    VALUES('old-run','project','101','2025-01-01','nightly','completed','2025-01-01T02:00:00Z','2025-01-01T02:05:00Z')`);
  const cleanup = new RetentionCleanup(h.store, mf.manager);
  const summary = await cleanup.pass();
  assert.equal(summary.memory_consolidation_runs.count, 1);
  assert.equal(copyGet(h.store, "SELECT 1 FROM memory_consolidation_runs WHERE id='old-run'"), undefined);

  // 4. Project deletion cascade cleans up memory_consolidation_state & runs
  await admin('/api/repositories/101/memory-consolidation', 'PUT', { enabled_override: false });
  assert.ok(copyGet(h.store, "SELECT 1 FROM memory_consolidation_state WHERE scope_kind='project' AND scope_id='101'"));
  await removeProjectRecords(h.store, '101', { files: false });
  assert.equal(copyGet(h.store, "SELECT 1 FROM memory_consolidation_state WHERE scope_kind='project' AND scope_id='101'"), undefined);
});

test('project consolidation stages all mutations until finish, rolls back on failure/cancel/conflict, and allows cleaning legacy drafts', async t => {
  const mf = await managerFixture({ after: fn => t.after(fn) });
  let mode = 'mid_run_fail';
  let consolidation;
  let stopPromise;

  const h = await harness(t, mf.manager, {
    consolidation: {
      automatic: false,
      runner: async ctx => {
        if (mode === 'mid_run_fail') {
          // Ephemeral write guard blocks creating/moving drafts during consolidation, while reading/deleting legacy drafts succeeds.
          const blockedSave = await ctx.execute('save_project_note', { path: 'pr-1333-body.md', content: 'draft' });
          assert.equal(blockedSave.error, 'ephemeral_note_artifact_forbidden');
          const blockedMove = await ctx.execute('move_project_note', { id: 'guides/ui.md', path: 'comment-patch.json', expected_revision: 1 });
          assert.equal(blockedMove.error, 'ephemeral_note_artifact_forbidden');

          // Stage create, update, move, and delete (including pre-existing legacy draft pr-1333-body.md).
          const created = await ctx.execute('save_project_note', { path: 'INDEX.md', content: '# Staged Index\n' });
          assert.equal(created.staged, true);
          const updated = await ctx.execute('save_project_note', { path: 'guides/ui.md', content: '# Poisoned mid-run edit\n', expected_revision: 1 });
          assert.equal(updated.staged, true);
          const moved = await ctx.execute('move_project_note', { id: 'keep.md', path: 'guides/keep-moved.md', expected_revision: 1 });
          assert.equal(moved.staged, true);
          const deleted = await ctx.execute('delete_project_note', { path: 'pr-1333-body.md' });
          assert.equal(deleted.staged, true);

          // Read-your-own-writes inside the consolidation session reflects all staged operations.
          const overlayList = await ctx.execute('list_project_notes', { recursive: true });
          const overlayPaths = overlayList.files.map(f => f.path).sort();
          assert.deepEqual(overlayPaths, ['INDEX.md', 'guides/keep-moved.md', 'guides/ui.md']);
          const overlayRead = await ctx.execute('read_project_memory', { id: 'guides/ui.md' });
          assert.equal(overlayRead.body, '# Poisoned mid-run edit\n');
          const overlaySearch = await ctx.execute('search_project_memory', { query: 'Staged Index' });
          assert.equal(overlaySearch.items.length, 1);
          assert.equal(overlaySearch.items[0].path, 'INDEX.md');

          // Live manager/file-tree MUST remain 100% untouched while the pass is still running!
          const liveTree = await mf.manager.call('GET', '/v1/projects/101/file-tree?directory=&query=&include_deleted=0&deleted_only=0&recursive=1&preview=0');
          assert.deepEqual(liveTree.files.map(f => f.path).sort(), ['guides/ui.md', 'keep.md', 'pr-1333-body.md']);

          throw new Error('simulated_mid_run_crash');
        }

        if (mode === 'cancel_mid_run') {
          await ctx.execute('save_project_note', { path: 'INDEX.md', content: '# Cancelled Index\n' });
          await ctx.execute('delete_project_note', { path: 'pr-1333-body.md' });
          stopPromise = consolidation.stopScope('project', '101');
          await stopPromise;
          await ctx.guard();
          return { summary: 'unreachable' };
        }

        if (mode === 'concurrent_conflict') {
          await ctx.execute('read_project_memory', { id: 'guides/ui.md' });
          await ctx.execute('save_project_note', { path: 'guides/ui.md', content: '# Stale nightly rewrite\n', expected_revision: 1 });
          await ctx.execute('save_project_note', { path: 'INDEX.md', content: '# Should not commit on conflict\n' });
          // Daytime task concurrently updates guides/ui.md to revision 2 before finish_consolidation commits!
          const liveUi = (await mf.manager.call('GET', '/v1/projects/101/file-tree?directory=&query=&include_deleted=0&deleted_only=0&recursive=1&preview=0')).files.find(f => f.path === 'guides/ui.md');
          await mf.manager.call('PUT', `/v1/projects/101/file-tree/${encodeURIComponent(liveUi.id)}`, {
            content: '# Daytime human-verified edit\n',
            expected_revision: 1,
            actor: 'agent:daytime-task',
          });
          return { summary: 'Attempt commit over concurrent edit' };
        }

        if (mode === 'clean_commit') {
          const ui = await ctx.execute('read_project_memory', { id: 'guides/ui.md' });
          await ctx.execute('save_project_note', { path: 'INDEX.md', content: '# Clean Index\n- guides/ui.md\n' });
          await ctx.execute('save_project_note', { path: 'guides/ui.md', content: ui.body + '\nVerified on 2026-12-21.\n', expected_revision: ui.revision });
          await ctx.execute('move_project_note', { id: 'keep.md', path: 'guides/keep.md', expected_revision: 1 });
          await ctx.execute('delete_project_note', { path: 'pr-1333-body.md' });
          return { summary: 'Committed verified notes and deleted unverified pr-1333-body.md.' };
        }
        return { summary: 'noop' };
      },
    },
    onConsolidation: svc => { consolidation = svc; },
  });

  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');
  const model = (await admin('/api/models', 'POST', {
    provider_name: 'Fixture', api_url: 'http://127.0.0.1:9999/v1', model_name: 'stage-test', api_key: 'sk-stage-key-123456',
  })).value.model;
  await admin('/api/repositories/101/policy', 'PATCH', { model_id: model.id });

  // Seed two durable notes plus one pre-existing legacy PR body draft directly on disk.
  await mf.manager.call('POST', '/v1/projects/101/file-tree', { path: 'guides/ui.md', content: '# Original UI Guide\n', actor: 'user:1', create_parents: true });
  await mf.manager.call('POST', '/v1/projects/101/file-tree', { path: 'keep.md', content: '# Keep\n', actor: 'user:1', create_parents: true });
  writeFileSync(join(mf.projects.notesRoot, '101', 'pr-1333-body.md'), 'Unverified static render draft');

  const liveFiles = async () => (await mf.manager.call('GET', '/v1/projects/101/file-tree?directory=&query=&include_deleted=0&deleted_only=0&recursive=1&preview=0')).files;
  const runOnce = async () => {
    const started = await consolidation.triggerManual('project', '101');
    await Promise.allSettled([...consolidation.active.values()].map(e => e.promise));
    const runs = (await listConsolidationRuns(h.store, { scope_kind: 'project', scope_id: '101', limit: 20 })).runs;
    return runs.find(r => r.id === started.id);
  };

  // 1. Mid-run failure: zero live mutations, run records status=failed, empty changed/deleted files, discarded notice.
  mode = 'mid_run_fail';
  const failedRun = await runOnce();
  assert.equal(failedRun.status, 'failed');
  assert.deepEqual(failedRun.changed_files, []);
  assert.deepEqual(failedRun.deleted_files, []);
  assert.match(failedRun.error_detail, /已丢弃 4 项未提交暂存变更/);
  const afterFail = await liveFiles();
  assert.deepEqual(afterFail.map(f => f.path).sort(), ['guides/ui.md', 'keep.md', 'pr-1333-body.md']);
  const uiAfterFail = await mf.manager.call('GET', `/v1/projects/101/file-tree/${encodeURIComponent(afterFail.find(f => f.path === 'guides/ui.md').id)}`);
  assert.equal((uiAfterFail.file ?? uiAfterFail).content, '# Original UI Guide\n');

  // 2. Cancellation mid-run: zero live mutations, status=cancelled, discarded notice recorded.
  mode = 'cancel_mid_run';
  const cancelledRun = await runOnce();
  assert.equal(cancelledRun.status, 'cancelled');
  assert.deepEqual(cancelledRun.changed_files, []);
  assert.deepEqual(cancelledRun.deleted_files, []);
  assert.match(cancelledRun.error_detail || '', /已丢弃 2 项未提交暂存变更/);
  assert.deepEqual((await liveFiles()).map(f => f.path).sort(), ['guides/ui.md', 'keep.md', 'pr-1333-body.md']);

  // 3. Concurrent revision conflict before commit: neither guides/ui.md nor INDEX.md is written!
  mode = 'concurrent_conflict';
  const conflictRun = await runOnce();
  assert.equal(conflictRun.status, 'failed');
  assert.equal(conflictRun.error_code, 'note_revision_changed');
  assert.deepEqual(conflictRun.changed_files, []);
  assert.deepEqual(conflictRun.deleted_files, []);
  assert.match(conflictRun.error_detail || '', /guides\/ui\.md/);
  const afterConflict = await liveFiles();
  assert.deepEqual(afterConflict.map(f => f.path).sort(), ['guides/ui.md', 'keep.md', 'pr-1333-body.md']);
  const uiAfterConflict = await mf.manager.call('GET', `/v1/projects/101/file-tree/${encodeURIComponent(afterConflict.find(f => f.path === 'guides/ui.md').id)}`);
  assert.equal((uiAfterConflict.file ?? uiAfterConflict).content, '# Daytime human-verified edit\n', 'daytime edit must never be overwritten');
  assert.equal((uiAfterConflict.file ?? uiAfterConflict).revision, 2);

  // 4. Clean finish commits create + update + move + delete (including legacy draft cleanup) atomically.
  mode = 'clean_commit';
  const okRun = await runOnce();
  assert.equal(okRun.status, 'completed', JSON.stringify(okRun));
  assert.deepEqual(okRun.changed_files.map(f => f.path).sort(), ['INDEX.md', 'guides/keep.md', 'guides/ui.md']);
  assert.deepEqual(okRun.deleted_files.map(f => f.path), ['pr-1333-body.md']);
  const afterCommit = await liveFiles();
  assert.deepEqual(afterCommit.map(f => f.path).sort(), ['INDEX.md', 'guides/keep.md', 'guides/ui.md']);
  const uiFinal = await mf.manager.call('GET', `/v1/projects/101/file-tree/${encodeURIComponent(afterCommit.find(f => f.path === 'guides/ui.md').id)}`);
  assert.ok((uiFinal.file ?? uiFinal).content.includes('# Daytime human-verified edit'));
  assert.ok((uiFinal.file ?? uiFinal).content.includes('Verified on 2026-12-21.'));
});

test('project consolidation mid-commit race rolls back already-applied writes cleanly', async t => {
  const mf = await managerFixture({ after: fn => t.after(fn) });
  // Intercept the 2nd write during commit (PUT on second.md) to simulate a concurrent race after first.md already committed.
  let injectRace = false;
  let injectedOnce = false;
  const racingManager = {
    call: async (method, path, body, timeout) => {
      if (injectRace && !injectedOnce && method === 'PUT' && path.includes('/file-tree/') && String(body?.content || '').includes('SECOND_NEW')) {
        injectedOnce = true;
        throw Object.assign(new Error('note_revision_changed'), { status: 409, code: 'note_revision_changed' });
      }
      return mf.manager.call(method, path, body, timeout);
    },
  };

  let consolidation;
  const h = await harness(t, racingManager, {
    consolidation: {
      automatic: false,
      runner: async ctx => {
        await ctx.execute('save_project_note', { path: 'first.md', content: '# FIRST_NEW\n', expected_revision: 1 });
        await ctx.execute('save_project_note', { path: 'second.md', content: '# SECOND_NEW\n', expected_revision: 1 });
        injectRace = true;
        return { summary: 'Attempt two-file commit' };
      },
    },
    onConsolidation: svc => { consolidation = svc; },
  });

  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');
  const model = (await admin('/api/models', 'POST', {
    provider_name: 'Fixture', api_url: 'http://127.0.0.1:9999/v1', model_name: 'race-test', api_key: 'sk-race-key-123456',
  })).value.model;
  await admin('/api/repositories/101/policy', 'PATCH', { model_id: model.id });

  const f1 = await mf.manager.call('POST', '/v1/projects/101/file-tree', { path: 'first.md', content: '# FIRST_ORIGINAL\n', actor: 'user:1' });
  const f2 = await mf.manager.call('POST', '/v1/projects/101/file-tree', { path: 'second.md', content: '# SECOND_ORIGINAL\n', actor: 'user:1' });

  const started = await consolidation.triggerManual('project', '101');
  await Promise.allSettled([...consolidation.active.values()].map(e => e.promise));
  const run = (await listConsolidationRuns(h.store, { scope_kind: 'project', scope_id: '101' })).runs.find(r => r.id === started.id);
  assert.equal(run.status, 'failed');
  assert.equal(run.error_code, 'note_revision_changed');
  assert.deepEqual(run.changed_files, []);
  assert.deepEqual(run.deleted_files, []);

  // Verify first.md was rolled back to its exact original content and second.md stayed untouched!
  const after1 = await mf.manager.call('GET', `/v1/projects/101/file-tree/${encodeURIComponent(f1.id)}`);
  const after2 = await mf.manager.call('GET', `/v1/projects/101/file-tree/${encodeURIComponent(f2.id)}`);
  assert.equal((after1.file ?? after1).content, '# FIRST_ORIGINAL\n');
  assert.equal((after2.file ?? after2).content, '# SECOND_ORIGINAL\n');
});

test('real Pi session ending without finish_consolidation discards staged project notes and fails with consolidation_not_finished', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mc-real-pi-unfin-'));
  const store = await openStore(':memory:', Buffer.alloc(32, 11));
  const manager = new LocalManager('101', root);
  let step = 0;

  const mockProvider = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    step++;
    res.setHeader('Content-Type', 'application/json');
    const message = step === 1
      ? {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_stage_1', type: 'function', function: { name: 'save_project_note', arguments: JSON.stringify({ path: 'INDEX.md', content: '# Unfinished Staged Edit\n' }) } },
          ],
        }
      : { role: 'assistant', content: 'Stopped early without calling finish_consolidation.' };

    if (body.stream) {
      res.setHeader('Content-Type', 'text/event-stream');
      const chunk = {
        id: 'chatcmpl-' + step,
        object: 'chat.completion.chunk',
        choices: [{
          index: 0,
          delta: message.tool_calls
            ? { role: 'assistant', tool_calls: message.tool_calls.map((tc, i) => ({ index: i, ...tc })) }
            : { role: 'assistant', content: message.content },
          finish_reason: message.tool_calls ? 'tool_calls' : 'stop',
        }],
      };
      res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    } else {
      res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 50, completion_tokens: 20 } }));
    }
  });

  mockProvider.listen(0, '127.0.0.1');
  await once(mockProvider, 'listening');
  t.after(async () => {
    await manager.recover();
    await new Promise(r => { mockProvider.close(r); mockProvider.closeAllConnections(); });
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/unfin','10','a')");
  await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m1','101',?,'pi-unfin',?,'now')",
    `http://127.0.0.1:${mockProvider.address().port}/v1`, store.secrets.seal({ value: 'sk-pi-unfin' }, 'model:m1'));
  await seed(store, "INSERT INTO policies(repository_id,enabled,model_id) VALUES('101',1,'m1')");
  await manager.call('POST', '/v1/projects/101/file-tree', { path: 'INDEX.md', content: '# Original Index\n', actor: 'user:1' });

  const rules = new RuleService(store, manager);
  const taskCommands = new TaskCommands(store);
  const management = new ManagementService(store, rules, taskCommands, manager);
  const consolidation = new MemoryConsolidationService({ store, manager, management });

  const started = await consolidation.triggerManual('project', '101');
  await Promise.allSettled([...consolidation.active.values()].map(e => e.promise));
  const run = (await listConsolidationRuns(store, { scope_kind: 'project', scope_id: '101' })).runs.find(r => r.id === started.id);
  assert.equal(run.status, 'failed');
  assert.equal(run.error_code, 'consolidation_not_finished');
  assert.deepEqual(run.changed_files, []);
  assert.deepEqual(run.deleted_files, []);

  // Original INDEX.md must remain completely untouched!
  const tree = await manager.call('GET', '/v1/projects/101/file-tree?directory=&query=&include_deleted=0&deleted_only=0&recursive=1&preview=0');
  const idx = await manager.call('GET', `/v1/projects/101/file-tree/${encodeURIComponent(tree.files[0].id)}`);
  assert.equal((idx.file ?? idx).content, '# Original Index\n');
});

test('assistant ~/memory/ consolidation stages edits until finish, protects against mid-run failures and concurrent disk edits', async t => {
  const homesDir = mkdtempSync(join(tmpdir(), 'mc-asst-stage-homes-'));
  const mf = await managerFixture({ after: fn => t.after(fn) });
  t.after(() => rmSync(homesDir, { recursive: true, force: true }));

  let mode = 'mid_run_fail';
  let consolidation;
  let memoryDir;

  const h = await harness(t, mf.manager, {
    assistantHomes: homesDir,
    consolidation: {
      automatic: false,
      runner: async ctx => {
        if (mode === 'mid_run_fail') {
          await ctx.execute('write_file', { path: '~/memory/INDEX.md', content: '# Staged Private Index\n' });
          await ctx.execute('write_file', { path: '~/memory/prefs.md', content: '# Overwritten mid-run\n' });
          await ctx.execute('delete_file', { path: '~/memory/old.md' });

          // Overlay inside session sees staged writes/deletes.
          const listed = await ctx.execute('list_files', { path: '~/memory', recursive: true });
          assert.deepEqual(listed.entries.map(e => e.path).sort(), ['INDEX.md', 'prefs.md']);
          const readBack = await ctx.execute('read_file', { path: '~/memory/prefs.md' });
          assert.equal(readBack.content, '# Overwritten mid-run\n');

          // Disk ~/memory/ is still untouched mid-run!
          assert.equal(existsSync(join(memoryDir, 'INDEX.md')), false);
          assert.equal(readFileSync(join(memoryDir, 'prefs.md'), 'utf8'), '# Original Prefs\n');
          assert.equal(existsSync(join(memoryDir, 'old.md')), true);

          throw new Error('assistant_mid_run_error');
        }

        if (mode === 'concurrent_conflict') {
          await ctx.execute('read_file', { path: '~/memory/prefs.md' });
          await ctx.execute('write_file', { path: '~/memory/prefs.md', content: '# Stale consolidation write\n' });
          await ctx.execute('write_file', { path: '~/memory/INDEX.md', content: '# Should not persist\n' });
          // Simulate concurrent live edit on disk before commit.
          writeFileSync(join(memoryDir, 'prefs.md'), '# Concurrent human edit\n');
          return { summary: 'Attempt commit over concurrent edit' };
        }

        if (mode === 'clean_commit') {
          const prefs = await ctx.execute('read_file', { path: '~/memory/prefs.md' });
          await ctx.execute('write_file', { path: '~/memory/INDEX.md', content: '# Final Private Index\n' });
          await ctx.execute('write_file', { path: '~/memory/prefs.md', content: prefs.content + 'Verified.\n' });
          await ctx.execute('delete_file', { path: '~/memory/old.md' });
          return { summary: 'Committed ~/memory/ cleanly.' };
        }
        return { summary: 'noop' };
      },
    },
    onConsolidation: svc => { consolidation = svc; },
  });

  const { admin } = await setup(h);
  const shared = (await admin('/api/models', 'POST', {
    provider_name: 'Fixture', api_url: 'http://127.0.0.1:9999/v1', model_name: 'asst-stage', api_key: 'sk-asst-stage-123456',
  })).value.model;
  const roleRow = copyGet(h.store, "SELECT revision FROM service_roles WHERE id='management-assistant'");
  await admin('/api/service-roles/management-assistant', 'PATCH', {
    name: '管理助手', responsibility: 'test', prompt: '', model_id: shared.id, expected_revision: roleRow.revision,
  });

  const adminPrincipal = copyGet(h.store, "SELECT id FROM principals WHERE kind='human' LIMIT 1").id;
  const scopeId = personalScopeId(adminPrincipal, '');
  const adminOwner = ownerId({ kind: 'person', subject: adminPrincipal, tenant: '' });
  // Seed initial ~/memory/ files through the API so HOME generation is initialized.
  await admin('/api/identity/memory-files/content', 'PUT', { path: 'prefs.md', content: '# Original Prefs\n' });
  await admin('/api/identity/memory-files/content', 'PUT', { path: 'old.md', content: 'Obsolete scratchpad\n' });
  memoryDir = join(homesDir, adminOwner, 'home-1', 'memory');

  const runPersonal = async () => {
    const started = await consolidation.triggerManual('personal_assistant', scopeId);
    await Promise.allSettled([...consolidation.active.values()].map(e => e.promise));
    return (await listConsolidationRuns(h.store, { scope_kind: 'personal_assistant', scope_id: scopeId, limit: 20 })).runs.find(r => r.id === started.id);
  };

  // 1. Mid-run failure: disk untouched, changed/deleted empty, discarded notice present.
  mode = 'mid_run_fail';
  const failed = await runPersonal();
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.changed_files, []);
  assert.deepEqual(failed.deleted_files, []);
  assert.match(failed.error_detail || '', /已丢弃 3 项未提交暂存变更/);
  assert.equal(existsSync(join(memoryDir, 'INDEX.md')), false);
  assert.equal(readFileSync(join(memoryDir, 'prefs.md'), 'utf8'), '# Original Prefs\n');
  assert.equal(existsSync(join(memoryDir, 'old.md')), true);

  // 2. Concurrent disk edit: commit aborted with memory_revision_changed, concurrent edit preserved, INDEX.md not written.
  mode = 'concurrent_conflict';
  const conflicted = await runPersonal();
  assert.equal(conflicted.status, 'failed');
  assert.equal(conflicted.error_code, 'memory_revision_changed');
  assert.deepEqual(conflicted.changed_files, []);
  assert.deepEqual(conflicted.deleted_files, []);
  assert.equal(existsSync(join(memoryDir, 'INDEX.md')), false);
  assert.equal(readFileSync(join(memoryDir, 'prefs.md'), 'utf8'), '# Concurrent human edit\n');

  // 3. Clean finish: staged writes and delete commit atomically.
  mode = 'clean_commit';
  const ok = await runPersonal();
  assert.equal(ok.status, 'completed', JSON.stringify(ok));
  assert.deepEqual(ok.changed_files.map(f => f.path).sort(), ['INDEX.md', 'prefs.md']);
  assert.deepEqual(ok.deleted_files.map(f => f.path), ['old.md']);
  assert.equal(readFileSync(join(memoryDir, 'INDEX.md'), 'utf8'), '# Final Private Index\n');
  assert.equal(readFileSync(join(memoryDir, 'prefs.md'), 'utf8'), '# Concurrent human edit\nVerified.\n');
  assert.equal(existsSync(join(memoryDir, 'old.md')), false);
});

test('#432 project consolidation surfaces event-only filtered threads, effective last_activity_at, shorthand keys, retention cutoffs, and run pagination', async t => {
  const mf = await managerFixture({ after: fn => t.after(fn) });
  const clockMs = Date.parse('2026-12-26T00:00:00.000Z');
  let consolidation;
  let capturedPrompt = null;
  let capturedChecks = null;

  const h = await harness(t, mf.manager, {
    consolidation: {
      automatic: false,
      clock: () => clockMs,
      runner: async ctx => {
        capturedPrompt = JSON.parse(ctx.prompt);
        const allThreads = await ctx.execute('list_dispatch_threads', { limit: 20 });
        const recentOnly = await ctx.execute('list_dispatch_threads', { updated_after: '2026-12-20T00:00:00Z', limit: 20 });
        const byNumber = await ctx.execute('list_dispatch_threads', { object_number: 177, limit: 20 });
        const pagedThreads = await ctx.execute('list_dispatch_threads', { limit: 2, offset: 0 });
        const pagedThreads2 = await ctx.execute('list_dispatch_threads', { limit: 2, offset: 2 });
        const readStoredShorthand = await ctx.execute('read_dispatch_thread', { thread_key: 'issue:91' });
        const readEventOnlyShorthand = await ctx.execute('read_dispatch_thread', { thread_key: 'issue:177' });
        const readEventOnlyNoEvents = await ctx.execute('read_dispatch_thread', { thread_key: '101:issue:177', include_events: false });
        const readMissingAged = await ctx.execute('read_dispatch_thread', { thread_key: 'issue:252' });
        const readCrossRepoFull = await ctx.execute('read_dispatch_thread', { thread_key: '202:issue:888' });
        const readCrossRepoShort = await ctx.execute('read_dispatch_thread', { thread_key: 'issue:888' });
        const runsPage1 = await ctx.execute('list_consolidation_runs', { limit: 2, offset: 0 });
        const runsPage2 = await ctx.execute('list_consolidation_runs', { limit: 2, offset: 2 });
        capturedChecks = {
          allThreads,
          recentOnly,
          byNumber,
          pagedThreads,
          pagedThreads2,
          readStoredShorthand,
          readEventOnlyShorthand,
          readEventOnlyNoEvents,
          readMissingAged,
          readCrossRepoFull,
          readCrossRepoShort,
          runsPage1,
          runsPage2,
        };
        return { summary: 'Verified dispatch thread fallback and retention metadata.' };
      },
    },
    onConsolidation: svc => { consolidation = svc; },
  });

  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');
  await repository(admin, acc.id, '202');
  const model = (await admin('/api/models', 'POST', {
    provider_name: 'Fixture', api_url: 'http://127.0.0.1:9999/v1', model_name: 'mc-432', api_key: 'sk-mc-432-key-123456',
  })).value.model;
  await admin('/api/repositories/101/policy', 'PATCH', { model_id: model.id });
  await admin('/api/storage/retention', 'PUT', { trajectory_days: 14 });

  const sql = h.store.pg.sql;
  // 1) Stored thread #91 with stale header updated_at (Dec 01) but fresh filtered event (Dec 23)
  await sql`INSERT INTO dispatch_threads(thread_key,repository_id,object_type,object_number,messages,summary,active_task_id,updated_at)
    VALUES('101:issue:91','101','issue',91,'[{"event_id":"e0","decision":"ignore"}]','Tracker summary',NULL,'2026-12-01T00:00:00.000Z')`;
  await sql`INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,decision,reason,thread_key,created_at,decided_at)
    VALUES('ev-91-fresh','101','ev-91-fresh','issue.updated','github','issue',91,'Body refreshed #91','{"ref":"main"}','[]','filtered','ignore','read-only','101:issue:91','2026-12-23T09:00:00.000Z','2026-12-23T09:00:00.000Z')`;

  // 2) Event-only thread #177 (no dispatch_threads row at all, e.g., header pruned or read-only repo) with 2 filtered events
  await sql`INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,decision,reason,thread_key,created_at,decided_at) VALUES
    ('ev-177-1','101','ev-177-1','issue.comment','github','issue',177,'Radar 12-22','{}','[]','filtered','ignore','read-only','101:issue:177','2026-12-22T09:00:00.000Z','2026-12-22T09:00:00.000Z'),
    ('ev-177-2','101','ev-177-2','issue.comment','github','issue',177,'Radar 12-24','{}','[]','filtered','ignore','read-only','101:issue:177','2026-12-24T09:00:00.000Z','2026-12-24T09:00:00.000Z')`;

  // 3) Event-only thread #316 mixing an issue #316 event and a linked bot PR #500 event (must stay issue:316, not pr:500)
  await sql`INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,decision,reason,thread_key,created_at,decided_at) VALUES
    ('ev-316-issue','101','ev-316-issue','issue.comment','github','issue',316,'Roadmap #316','{}','[]','filtered','ignore','read-only','101:issue:316','2026-12-21T08:00:00.000Z','2026-12-21T08:00:00.000Z'),
    ('ev-316-pr','101','ev-316-pr','pull_request.updated','github','pr',500,'Bot PR #500 for #316','{}','[]','filtered','ignore','read-only','101:issue:316','2026-12-21T09:00:00.000Z','2026-12-21T09:00:00.000Z')`;

  // 4) Cross-repository thread in repo 202 (must stay strictly isolated)
  await sql`INSERT INTO dispatch_threads(thread_key,repository_id,object_type,object_number,messages,summary,active_task_id,updated_at)
    VALUES('202:issue:888','202','issue',888,'[]','Other repo secret',NULL,'2026-12-25T00:00:00.000Z')`;
  await sql`INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,decision,reason,thread_key,created_at,decided_at)
    VALUES('ev-202-888','202','ev-202-888','issue.opened','github','issue',888,'Secret 202','{}','[]','filtered','ignore','read-only','202:issue:888','2026-12-25T00:00:00.000Z','2026-12-25T00:00:00.000Z')`;

  // 5) Seed 3 prior completed consolidation runs on repo 101 so current manual run makes 4 total for pagination checks
  for (const [id, dayStr] of [['hist-r1', '2026-12-01'], ['hist-r2', '2026-12-10'], ['hist-r3', '2026-12-20']]) {
    await sql`INSERT INTO memory_consolidation_runs(id,scope_kind,scope_id,logical_day,trigger,status,started_at,finished_at,summary)
      VALUES(${id},'project','101',${dayStr},'nightly','completed',${dayStr + 'T02:00:00.000Z'},${dayStr + 'T02:02:00.000Z'},${'Summary ' + id})`;
  }

  const started = await consolidation.triggerManual('project', '101');
  await Promise.allSettled([...consolidation.active.values()].map(e => e.promise));
  assert.ok(started.id);
  assert.ok(capturedPrompt && capturedChecks);

  // Verify overview exposes unified thread count, stored count, event count, and exact rolling retention cutoffs.
  assert.equal(capturedPrompt.overview.total_dispatch_threads, 3);
  assert.equal(capturedPrompt.overview.stored_dispatch_threads, 1);
  assert.equal(capturedPrompt.overview.total_dispatch_events, 5);
  assert.equal(capturedPrompt.overview.retention.dispatch_threads_retention_days, 14);
  assert.equal(capturedPrompt.overview.retention.dispatch_threads_pruned_before, '2026-12-12T00:00:00.000Z');
  assert.equal(capturedPrompt.overview.retention.dispatch_events_decided_retention_days, 14);
  assert.equal(capturedPrompt.overview.retention.dispatch_events_filtered_retention_days, 7);
  assert.equal(capturedPrompt.overview.retention.consolidation_runs_retention_days, 90);

  // Verify list_dispatch_threads combines stored + event-only threads sorted by last_activity_at DESC.
  assert.equal(capturedChecks.allThreads.total, 3);
  assert.equal(capturedChecks.allThreads.has_more, false);
  assert.equal(capturedChecks.allThreads.stored_threads_total, 1);
  assert.equal(capturedChecks.allThreads.event_only_threads_total, 2);
  assert.deepEqual(
    capturedChecks.allThreads.threads.map(th => [th.thread_key, th.object_type, th.object_number, th.header_present, th.last_activity_at, th.event_count]),
    [
      ['101:issue:177', 'issue', 177, false, '2026-12-24T09:00:00.000Z', 2],
      ['101:issue:91', 'issue', 91, true, '2026-12-23T09:00:00.000Z', 1],
      ['101:issue:316', 'issue', 316, false, '2026-12-21T09:00:00.000Z', 2],
    ],
  );
  assert.equal(capturedChecks.recentOnly.total, 3, 'updated_after compares against last_activity_at, so stale-header #91 with fresh event matches');
  assert.equal(capturedChecks.byNumber.total, 1);
  assert.equal(capturedChecks.byNumber.threads[0].thread_key, '101:issue:177');
  assert.equal(capturedChecks.pagedThreads.has_more, true);
  assert.equal(capturedChecks.pagedThreads.next_offset, 2);
  assert.equal(capturedChecks.pagedThreads2.has_more, false);
  assert.equal(capturedChecks.pagedThreads2.next_offset, null);

  // Verify read_dispatch_thread resolves shorthand keys, returns event-only threads, and blocks cross-repo reads.
  assert.equal(capturedChecks.readStoredShorthand.header_present, true);
  assert.equal(capturedChecks.readStoredShorthand.thread.thread_key, '101:issue:91');
  assert.equal(capturedChecks.readStoredShorthand.latest_event_at, '2026-12-23T09:00:00.000Z');
  assert.equal(capturedChecks.readStoredShorthand.events_total, 1);

  assert.equal(capturedChecks.readEventOnlyShorthand.header_present, false);
  assert.equal(capturedChecks.readEventOnlyShorthand.thread.thread_key, '101:issue:177');
  assert.equal(capturedChecks.readEventOnlyShorthand.thread.object_type, 'issue');
  assert.equal(capturedChecks.readEventOnlyShorthand.thread.object_number, 177);
  assert.equal(capturedChecks.readEventOnlyShorthand.events_total, 2);
  assert.equal(capturedChecks.readEventOnlyShorthand.events[0].id, 'ev-177-2');
  assert.match(capturedChecks.readEventOnlyShorthand.note, /dispatch_threads header is absent/i);

  assert.equal(capturedChecks.readEventOnlyNoEvents.header_present, false);
  assert.equal(capturedChecks.readEventOnlyNoEvents.events_total, 2);
  assert.deepEqual(capturedChecks.readEventOnlyNoEvents.events, []);

  assert.equal(capturedChecks.readMissingAged.error, 'dispatch_thread_not_found');
  assert.equal(capturedChecks.readMissingAged.reason, 'no_matching_thread_or_events_within_retention');
  assert.equal(capturedChecks.readMissingAged.retention.dispatch_threads_retention_days, 14);
  assert.match(capturedChecks.readMissingAged.hint, /2026-12-12T00:00:00\.000Z/);

  assert.equal(capturedChecks.readCrossRepoFull.error, 'dispatch_thread_not_found');
  assert.equal(capturedChecks.readCrossRepoShort.error, 'dispatch_thread_not_found');

  // Verify list_consolidation_runs pagination + 90-day retention metadata.
  assert.equal(capturedChecks.runsPage1.total, 4);
  assert.equal(capturedChecks.runsPage1.has_more, true);
  assert.equal(capturedChecks.runsPage1.next_offset, 2);
  assert.equal(capturedChecks.runsPage1.retention.retention_days, 90);
  assert.equal(capturedChecks.runsPage2.has_more, false);
  assert.equal(capturedChecks.runsPage2.next_offset, null);

  // Verify console API exposes runs_has_more, runs_retention_days, and has_more.
  const scopeApi = await admin('/api/repositories/101/memory-consolidation');
  assert.equal(scopeApi.status, 200);
  assert.equal(scopeApi.value.runs_total, 4);
  assert.equal(scopeApi.value.runs_has_more, false);
  assert.equal(scopeApi.value.runs_retention_days, 90);
  const runsApi = await admin('/api/memory/consolidation/runs?scope_kind=project&scope_id=101&limit=2&offset=0');
  assert.equal(runsApi.status, 200);
  assert.equal(runsApi.value.total, 4);
  assert.equal(runsApi.value.has_more, true);
  assert.equal(runsApi.value.next_offset, 2);
});
