import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../fixtures/store.mjs';
import { ManagementService } from '../../../dist/management/service.js';
import { RuleService } from '../../../dist/rules/service.js';
import { TaskCommands } from '../../../dist/tasks/commands.js';
import { PublicBoards } from '../../../dist/public-board/service.js';
import { publicBoardApi } from '../../../dist/public-board/api.js';
import { resolvePrincipalActor } from '../../../dist/identity/authorization.js';
import { ChannelServiceBindings } from '../../../dist/channels/service-bindings.js';
import { ChannelEmployees } from '../../../dist/channels/employees.js';
import { BOARD_MANAGEMENT_COMMANDS, BOARD_MANAGEMENT_QUERIES } from '../../../dist/public-board/management.js';
import { resolveServiceRoleSkills, readSkill } from '../../../dist/service-roles/skills.js';
import { managementAssistant, groupAssistant } from '../../../dist/service-roles/roles.js';
import { createProjectSecretEnvironment } from '../../../dist/projects/secrets.js';
import { validateCall } from '../../../manager/project-runner-calls.mjs';
import { channelGet } from '../../../dist/channels/repo.js';
import { copyGet } from '../../fixtures/identity-copies.mjs';

const testAppPrivateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });

async function createFixture(t) {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());

  const readmeContent = '# board-mgmt\n';
  const readmeBuf = Buffer.from(readmeContent, 'utf8');
  const readmeSha = createHash('sha1').update(`blob ${readmeBuf.length}\0`).update(readmeBuf).digest('hex');
  const commitSha = 'a'.repeat(40);
  const treeSha = 'b'.repeat(40);
  const github = http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://fake').pathname;
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const send = (code, val) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(val == null ? '' : JSON.stringify(val)); };
    if (path === '/installation/token') return send(204);
    if (path === '/repos/acme/board-mgmt/installation') return send(200, { id: 1, account: { id: 10, login: 'acme' }, permissions: { contents: 'read' } });
    if (path === '/app/installations/1/access_tokens') return send(201, { token: 'ghs_mgmt_fixture', expires_at: '2099-01-01T00:00:00Z', permissions: body?.permissions });
    if (path === '/repos/acme/board-mgmt' || path === '/repositories/101') return send(200, { id: 101, full_name: 'acme/board-mgmt', owner: { id: 10, login: 'acme' }, default_branch: 'main', private: false });
    if (path.endsWith('/git/ref/heads/main')) return send(200, { object: { sha: commitSha } });
    if (path.endsWith(`/git/commits/${commitSha}`)) return send(200, { sha: commitSha, tree: { sha: treeSha } });
    if (path.endsWith(`/git/trees/${treeSha}`)) return send(200, { sha: treeSha, truncated: false, tree: [{ path: 'README.md', mode: '100644', type: 'blob', sha: readmeSha }] });
    if (path.endsWith(`/git/blobs/${readmeSha}`)) return send(200, { sha: readmeSha, encoding: 'base64', content: Buffer.from(readmeContent).toString('base64') });
    return send(404, {});
  });
  github.listen(0, '127.0.0.1');
  await once(github, 'listening');
  t.after(() => new Promise(resolve => { github.close(resolve); github.closeAllConnections?.(); }));
  const githubUrl = `http://127.0.0.1:${github.address().port}`;

  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc-1','fixture','github_app','1',?,'now')",
    store.secrets.seal({ private_key: String(testAppPrivateKey) }, 'account:acc-1'),
  );
  await seed(store, "INSERT INTO repositories VALUES('101','acme/board-mgmt','10','acc-1')");
  await seed(store, "INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,private,installed,hidden,synced_at) VALUES('acc-1','101','1','acme/board-mgmt','10',0,1,0,'now')");
  await seed(store, "INSERT INTO policies(repository_id,enabled) VALUES('101',1)");

  // Users: super_admin, project_admin (config.write), collaborator (tasks.write only), Feishu group service principal.
  await seed(store, "INSERT INTO users(id,username,password_hash,role,active) VALUES('u-super','super','h','super_admin',1)");
  await seed(store, "INSERT INTO users(id,username,password_hash,role,active) VALUES('u-admin','projadmin','h','project_admin',1)");
  await seed(store, "INSERT INTO users(id,username,password_hash,role,active) VALUES('u-collab','collab','h','project_admin',1)");
  await seed(store, "INSERT INTO principals(id,kind,authorization_revision,active,project_id,tenant_id,maintenance) VALUES('p-group','service',1,1,NULL,'github.com:10','feishu-group-binding')");

  const now = Date.now();
  await seed(store, "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at) VALUES('g-admin','u-admin','github.com:10','101','project','project_admin',?,'console','u-super','direct','test',?)",
    JSON.stringify(['tasks.read', 'tasks.write', 'config.write']),
    now,
  );
  await seed(store, "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at) VALUES('g-collab','u-collab','github.com:10','101','project','collaborator',?,'console','u-super','direct','test',?)",
    JSON.stringify(['tasks.read', 'tasks.write']),
    now,
  );
  // Even if a service principal somehow held config.write, human-only board admin guard must refuse it.
  await seed(store, "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at) VALUES('g-group','p-group','github.com:10','101','project','service',?,'explicit_delegation','u-super','channel_service_binding','chat:1',?)",
    JSON.stringify(['tasks.read', 'config.write']),
    now,
  );

  // Also test a human principal bound in channel_service_bindings (belt-and-suspenders guard).
  await seed(store, "INSERT INTO users(id,username,password_hash,role,active) VALUES('u-bound-svc','bound','h','project_admin',1)");
  await seed(store, "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at) VALUES('g-bound','u-bound-svc','github.com:10','101','project','project_admin',?,'console','u-super','direct','test',?)",
    JSON.stringify(['tasks.read', 'config.write']),
    now,
  );
  await seed(store, "INSERT INTO channel_connectors(id,provider,app_id,installation_tenant,bot_open_id,application_type,transport,credential_ref,enabled,revision,created_at) VALUES('conn-1','feishu','cli_1','github.com:10','ou_bot','self_built','websocket','cred',1,1,?)",
    now,
  );
  await seed(store, "INSERT INTO channel_chats(id,provider,app_id,installation_tenant,chat_id,chat_type,connector_id,state,revision,context_revision,created_at,last_received_at) VALUES('chat-1','feishu','cli_1','github.com:10','oc_1','group','conn-1','active',1,1,?,?)",
    now, now,
  );
  await seed(store, "INSERT INTO channel_service_bindings(id,chat_id,service_role_id,scope,principal_id,configured_by,participation,enabled,revision,created_at,updated_at,owner_id) VALUES('bind-1','chat-1','group-assistant','repositories','u-bound-svc','u-super','mentions',1,1,?,?,'u-super')",
    now, now,
  );

  // Mock manager simulating deterministic workspace execution for dry_run.
  const filesByWs = new Map();
  const blobs = new Map();
  const mockManager = {
    async call(method, path, body) {
      if (method === 'GET' && path === '/v1/projects/101') {
        return { state: 'ready', generation: 1, repository: 'acme/board-mgmt' };
      }
      if (method === 'POST' && path === '/v1/projects/101/execute') {
        validateCall(body.request);
        const req = body.request;
        const ws = filesByWs.get(req.workspace_id) || new Map();
        filesByWs.set(req.workspace_id, ws);
        if (req.type === 'workspace_init') return { ok: true, result: { workspace_id: req.workspace_id } };
        if (req.type === 'workspace_write' || req.type === 'workspace_context') {
          const prev = Number(req.offset || 0) > 0 ? (ws.get(req.path) || Buffer.alloc(0)) : Buffer.alloc(0);
          const chunk = Buffer.from(req.base64 || '', 'base64');
          ws.set(req.path, Buffer.concat([prev, chunk]));
          return { ok: true, result: { bytes: ws.get(req.path).length } };
        }
        if (req.type === 'workspace_command') {
          const indexBuf = Buffer.from('<!doctype html><html><body><h1>Dry-run static site</h1></body></html>', 'utf8');
          ws.set('../context/out/index.html', indexBuf);
          ws.set('../context/_runner/manifest.json', Buffer.from(JSON.stringify({
            out: [{ path: 'index.html', size: indexBuf.length }],
            state: [],
          }), 'utf8'));
          return { ok: true, result: { exit_code: 0, output: 'built static site\n', timed_out: false } };
        }
        if (req.type === 'workspace_export') {
          const data = ws.get(req.path);
          if (!data) return { ok: false, error: 'not_found' };
          const sha = createHash('sha1').update(data).digest('hex');
          blobs.set(sha, data);
          return { ok: true, result: { sha, size: data.length } };
        }
        if (req.type === 'workspace_blob') {
          const data = blobs.get(req.sha);
          if (!data) return { ok: false, error: 'blob_not_found' };
          const off = Number(req.offset || 0);
          const lim = Number(req.limit || data.length);
          return { ok: true, result: { base64: data.subarray(off, off + lim).toString('base64') } };
        }
        if (req.type === 'workspace_delete' || req.type === 'reap' || req.type === 'tasks_remove') {
          return { ok: true, result: {} };
        }
      }
      throw new Error(`Unexpected manager call: ${method} ${path}`);
    },
  };

  return { store, mockManager, githubUrl };
}

test('ManagementService supports board config, independent scripts, static-site tabs, secret scanning, optimistic locking, and strict RBAC', async t => {
  const { store, mockManager, githubUrl } = await createFixture(t);
  const boardDir = await mkdtemp(join(tmpdir(), 'board-mgmt-'));
  t.after(() => rm(boardDir, { recursive: true, force: true }));

  const boards = new PublicBoards(store, boardDir, githubUrl, undefined, { manager: mockManager });
  const service = new ManagementService(store, new RuleService(store), new TaskCommands(store), undefined);
  service.boards = boards;

  const adminActor = resolvePrincipalActor(store, 'u-admin', 'github.com:10', undefined, 'web');
  const collabActor = resolvePrincipalActor(store, 'u-collab', 'github.com:10', undefined, 'web');
  const groupActor = resolvePrincipalActor(store, 'p-group', 'github.com:10', undefined, 'im');
  const boundActor = resolvePrincipalActor(store, 'u-bound-svc', 'github.com:10', undefined, 'im');

  await createProjectSecretEnvironment(store, '101', {
    name: 'board-obs',
    variables: [{ name: 'OBS_SK', is_secret: true, value: 'SUPER_SECRET_OBS_VALUE_987654' }],
  }, 'u-admin');

  // 1. Query initial board config & update basic settings.
  const cfg1 = await service.query(adminActor, { operation: 'get_board_config', target: { project_id: '101' }, arguments: {} });
  assert.equal(cfg1.project_id, '101');
  assert.equal(cfg1.can_configure, true);
  assert.equal(cfg1.can_toggle_visibility, true);
  assert.equal(cfg1.console_path, '#/projects/101/integrations?tab=board');

  const settingsReceipt = await service.submit(adminActor, {
    operation: 'board.settings.update',
    target: { project_id: '101' },
    arguments: {
      title_label: 'Nightly 看板',
      stale_days: 21,
      branch_lines: [
        {
          key: 'rel-1',
          ref: 'release/1.0',
          historical_refs: [{ ref: 'release/0.9', before: '2026-01-01T00:00:00Z' }],
        },
      ],
      builtin_tabs: [
        { id: 'overview', enabled: true },
        { id: 'management', enabled: true },
        { id: 'issues', enabled: true },
        { id: 'prs', enabled: true },
        { id: 'ci', enabled: false },
      ],
    },
    expected_revision: cfg1.revision,
    idempotency_key: 'board-settings-1',
    source_conversation: 'c-1',
    source_message: 'm-1',
  });
  assert.equal(settingsReceipt.state, 'succeeded');
  assert.equal(settingsReceipt.result.config.title_label, 'Nightly 看板');
  assert.equal(settingsReceipt.result.config.stale_days, 21);

  // Stale revision fails with 409 management_revision_conflict.
  await assert.rejects(
    () => service.submit(adminActor, {
      operation: 'board.settings.update',
      target: { project_id: '101' },
      arguments: { stale_days: 15 },
      expected_revision: cfg1.revision,
      idempotency_key: 'board-settings-stale',
      source_conversation: 'c-1',
      source_message: 'm-2',
    }),
    err => err.status === 409 && err.code === 'management_revision_conflict',
  );

  // 2. Project independent board scripts directory: list, secret-blocked save (never stored in management_commands!), clean save, read, delete.
  const scripts0 = await service.query(adminActor, { operation: 'list_board_scripts', target: { project_id: '101' }, arguments: {} });
  assert.deepEqual(scripts0.files, []);

  const leakedScriptReceipt = await service.submit(adminActor, {
    operation: 'board.script.save',
    target: { project_id: '101' },
    arguments: {
      path: 'build.py',
      content: 'SECRET = "SUPER_SECRET_OBS_VALUE_987654"\n',
      executable: true,
    },
    expected_revision: scripts0.revision,
    idempotency_key: 'script-save-secret',
    source_conversation: 'c-1',
    source_message: 'm-s1',
  });
  assert.equal(leakedScriptReceipt.state, 'failed');
  assert.equal(leakedScriptReceipt.result.error, 'board_script_secret_blocked');
  const scriptAuditRow = copyGet(store, 'SELECT arguments, result FROM management_commands WHERE id=?', leakedScriptReceipt.id);
  assert.doesNotMatch(String(scriptAuditRow.arguments), /SUPER_SECRET_OBS_VALUE_987654/);
  assert.doesNotMatch(String(scriptAuditRow.result), /SUPER_SECRET_OBS_VALUE_987654/);
  const persistedScriptArgs = JSON.parse(scriptAuditRow.arguments);
  assert.equal(persistedScriptArgs.content, undefined);
  assert.ok(typeof persistedScriptArgs.sha256 === 'string' && persistedScriptArgs.sha256.length === 64);

  const savedScript = await service.submit(adminActor, {
    operation: 'board.script.save',
    target: { project_id: '101' },
    arguments: {
      path: 'scripts/build.sh',
      content: '#!/usr/bin/env bash\necho "<h1>Hi</h1>" > "$BOARD_OUT_DIR/index.html"\n',
      executable: true,
    },
    expected_revision: scripts0.revision,
    idempotency_key: 'script-save-ok',
    source_conversation: 'c-1',
    source_message: 'm-s2',
  });
  assert.equal(savedScript.state, 'succeeded');
  assert.equal(savedScript.result.script.path, 'scripts/build.sh');
  assert.equal(savedScript.result.script.executable, true);

  const scripts1 = await service.query(adminActor, { operation: 'list_board_scripts', target: { project_id: '101' }, arguments: {} });
  assert.notEqual(scripts1.revision, scripts0.revision, 'saving a board script must bump project revision');
  assert.equal(scripts1.files.length, 1);
  assert.equal(scripts1.files[0].path, 'scripts/build.sh');

  const readScript = await service.query(adminActor, {
    operation: 'read_board_script',
    target: { project_id: '101' },
    arguments: { path: 'scripts/build.sh' },
  });
  assert.match(readScript.script.content, /BOARD_OUT_DIR\/index\.html/);
  assert.equal(readScript.script.executable, true);

  // 3. Static-site tab lifecycle: enabling without independent origin fails with board_origin_required;
  //    configuring independent origin unlocks enabled static tabs.
  const noOriginReceipt = await service.submit(adminActor, {
    operation: 'board.extension.save',
    target: { project_id: '101' },
    arguments: {
      slug: 'docs',
      title: '项目文档',
      enabled: true,
      command: 'bash "$BOARD_SCRIPTS_DIR/scripts/build.sh"',
    },
    expected_revision: scripts1.revision,
    idempotency_key: 'ext-no-origin',
    source_conversation: 'c-1',
    source_message: 'm-3a',
  });
  assert.equal(noOriginReceipt.state, 'failed');
  assert.equal(noOriginReceipt.result.error, 'board_origin_required');

  await store.settings.set('public_board.origin', { origin: 'https://boards.mgmt.test', checked_at: new Date().toISOString() });

  // Secret in command is rejected fail-closed and NEVER stored in management_commands.
  const leakedCmdReceipt = await service.submit(adminActor, {
    operation: 'board.extension.save',
    target: { project_id: '101' },
    arguments: {
      slug: 'docs',
      title: '项目文档',
      command: 'python3 build.py --token SUPER_SECRET_OBS_VALUE_987654',
    },
    expected_revision: scripts1.revision,
    idempotency_key: 'ext-save-secret',
    source_conversation: 'c-1',
    source_message: 'm-3',
  });
  assert.equal(leakedCmdReceipt.state, 'failed');
  assert.equal(leakedCmdReceipt.result.error, 'board_extension_secret_in_source');
  const rawAuditRow = copyGet(store, 'SELECT arguments, result FROM management_commands WHERE id=?', leakedCmdReceipt.id);
  assert.doesNotMatch(String(rawAuditRow.arguments), /SUPER_SECRET_OBS_VALUE_987654/);
  assert.doesNotMatch(String(rawAuditRow.result), /SUPER_SECRET_OBS_VALUE_987654/);

  // Create & update custom static-site tab.
  const saveTab = await service.submit(adminActor, {
    operation: 'board.extension.save',
    target: { project_id: '101' },
    arguments: {
      slug: 'docs',
      title: '项目文档',
      command: 'bash "$BOARD_SCRIPTS_DIR/scripts/build.sh"',
      output_dir: null,
      routing_mode: 'spa',
      triggers: { webhooks: [{ event: 'push', branch: 'main', paths: ['docs/**'] }], cooldown_ms: 0 },
      runtime: { secret_environment: 'board-obs', timeout_seconds: 120 },
    },
    expected_revision: scripts1.revision,
    idempotency_key: 'ext-save-1',
    source_conversation: 'c-1',
    source_message: 'm-4',
  });
  assert.equal(saveTab.state, 'succeeded');
  assert.equal(saveTab.result.created, true);
  assert.equal(saveTab.result.extension.routing_mode, 'spa');
  assert.equal(saveTab.result.extension.command, 'bash "$BOARD_SCRIPTS_DIR/scripts/build.sh"');

  const list1 = await service.query(adminActor, { operation: 'list_board_extensions', target: { project_id: '101' }, arguments: {} });
  assert.equal(list1.extensions.length, 1);
  assert.equal(list1.extensions[0].slug, 'docs');

  const detail = await service.query(adminActor, { operation: 'get_board_extension', target: { project_id: '101' }, arguments: { slug: 'docs' } });
  assert.equal(detail.extension.routing_mode, 'spa');

  // Embedded secret in draft override command rejected identically via REST API and ManagementService.
  const secretDraft = { command: 'echo SUPER_SECRET_OBS_VALUE_987654' };
  const restAdmin = { id: 'u-admin', username: 'projadmin', role: 'project_admin', repositories: ['101'], context: adminActor };
  await assert.rejects(
    () => publicBoardApi(
      store,
      restAdmin,
      'POST',
      new URL('http://local/api/repositories/101/board/extensions/docs/runs'),
      { mode: 'dry_run', draft: secretDraft },
      boards,
    ),
    err => err.status === 400 && err.code === 'board_extension_secret_in_source',
  );
  const draftLeakReceipt = await service.submit(adminActor, {
    operation: 'board.extension.run',
    target: { project_id: '101' },
    arguments: { slug: 'docs', mode: 'dry_run', draft: secretDraft },
    expected_revision: detail.revision,
    idempotency_key: 'ext-dryrun-secret-draft',
    source_conversation: 'c-1',
    source_message: 'm-5b',
  });
  assert.equal(draftLeakReceipt.state, 'failed');
  assert.equal(draftLeakReceipt.result.error, 'board_extension_secret_in_source');

  // Dry-run executes deterministically with trigger_kind='assistant' and returns file preview.
  const dryRunReceipt = await service.submit(adminActor, {
    operation: 'board.extension.run',
    target: { project_id: '101' },
    arguments: { slug: 'docs', mode: 'dry_run' },
    expected_revision: detail.revision,
    idempotency_key: 'ext-dryrun-1',
    source_conversation: 'c-1',
    source_message: 'm-6',
  });
  assert.equal(dryRunReceipt.state, 'succeeded', JSON.stringify(dryRunReceipt.result));
  assert.equal(dryRunReceipt.result.run.status, 'succeeded', JSON.stringify(dryRunReceipt.result.run));
  assert.equal(dryRunReceipt.result.run.trigger_kind, 'assistant');
  assert.equal(dryRunReceipt.result.run.preview.has_index_html, true);
  assert.equal(dryRunReceipt.result.run.preview.total_files, 1);

  const runs = await service.query(adminActor, { operation: 'list_board_extension_runs', target: { project_id: '101' }, arguments: { slug: 'docs' } });
  assert.equal(runs.runs.length, 1);
  assert.equal(runs.runs[0].mode, 'dry_run');

  // 4. RBAC boundaries: collaborator (no config.write), group service principal, channel-bound principal, and ChannelServiceBindings are ALL refused.
  const bindings = new ChannelServiceBindings(store, new ChannelEmployees(store));
  const bindingRow = (await channelGet(store, "SELECT * FROM channel_service_bindings WHERE id='bind-1'"));
  for (const op of BOARD_MANAGEMENT_QUERIES) {
    await assert.rejects(
      async () => bindings.checkOperation(bindingRow, op, false),
      err => err.status === 403 && err.code === 'operation_not_allowed',
      `ChannelServiceBindings.checkOperation must reject query ${op}`,
    );
  }
  for (const op of BOARD_MANAGEMENT_COMMANDS) {
    await assert.rejects(
      async () => bindings.checkOperation(bindingRow, op, true),
      err => err.status === 403 && err.code === 'operation_not_allowed',
      `ChannelServiceBindings.checkOperation must reject command ${op}`,
    );
  }
  const latestRev = (await service.query(adminActor, { operation: 'list_board_extensions', target: { project_id: '101' }, arguments: {} })).revision;
  for (const [label, forbiddenActor] of [
    ['collaborator without config.write', collabActor],
    ['Feishu group service principal', groupActor],
    ['channel_service_bindings principal', boundActor],
  ]) {
    for (const [qOp, qArgs] of [
      ['get_board_config', {}],
      ['list_board_scripts', {}],
      ['read_board_script', { path: 'scripts/build.sh' }],
      ['list_board_extensions', {}],
      ['get_board_extension', { slug: 'docs' }],
      ['list_board_extension_runs', { slug: 'docs' }],
    ]) {
      await assert.rejects(
        () => service.query(forbiddenActor, { operation: qOp, target: { project_id: '101' }, arguments: qArgs }),
        err => err.status === 403 && err.code === 'capability_forbidden',
        `${label} must be denied ${qOp}`,
      );
    }
    for (const [cOp, cArgs] of [
      ['board.script.save', { path: 'x.sh', content: 'echo 1' }],
      ['board.script.delete', { path: 'scripts/build.sh' }],
      ['board.extension.delete', { slug: 'docs' }],
    ]) {
      await assert.rejects(
        () => service.submit(forbiddenActor, {
          operation: cOp,
          target: { project_id: '101' },
          arguments: cArgs,
          expected_revision: latestRev,
          idempotency_key: `forbid-${label}-${cOp}`,
          source_conversation: 'c-forbid',
          source_message: 'm-forbid',
        }),
        err => err.status === 403 && err.code === 'capability_forbidden',
        `${label} must be denied ${cOp}`,
      );
    }
  }

  // Admin can delete both the static tab and the script cleanly.
  const delExt = await service.submit(adminActor, {
    operation: 'board.extension.delete',
    target: { project_id: '101' },
    arguments: { slug: 'docs' },
    expected_revision: latestRev,
    idempotency_key: 'ext-del-1',
    source_conversation: 'c-1',
    source_message: 'm-8',
  });
  assert.equal(delExt.state, 'succeeded');
  assert.equal(delExt.result.deleted, true);

  const afterExtDel = await service.query(adminActor, { operation: 'list_board_scripts', target: { project_id: '101' }, arguments: {} });
  assert.equal(afterExtDel.files.length, 1, 'deleting static tab must not delete project board scripts');

  const delScript = await service.submit(adminActor, {
    operation: 'board.script.delete',
    target: { project_id: '101' },
    arguments: { path: 'scripts/build.sh' },
    expected_revision: afterExtDel.revision,
    idempotency_key: 'script-del-1',
    source_conversation: 'c-1',
    source_message: 'm-9',
  });
  assert.equal(delScript.state, 'succeeded');
  assert.equal(delScript.result.deleted, true);
  assert.deepEqual((await service.query(adminActor, { operation: 'list_board_scripts', target: { project_id: '101' }, arguments: {} })).files, []);

  // 5. Management report queries & commands (Roadmap, period save with secret scan, partial patch, rollover, delete, RBAC).
  const rep0 = await service.query(adminActor, { operation: 'get_board_report', target: { project_id: '101' }, arguments: {} });
  assert.equal(rep0.project_id, '101');
  assert.deepEqual(rep0.roadmap, []);
  assert.deepEqual(rep0.periods, []);
  assert.equal(rep0.console_path, '#/projects/101/board-editor?tab=management');

  const rmReceipt = await service.submit(adminActor, {
    operation: 'board.report.roadmap.save',
    target: { project_id: '101' },
    arguments: {
      roadmap: [
        { id: 'rm_m1', title: 'M1 · 统一调度引擎', target_date: '2026-12', status: 'done', progress: 100, summary: '已完成压测' },
      ],
    },
    expected_revision: rep0.revision,
    idempotency_key: 'report-rm-1',
    source_conversation: 'c-1',
    source_message: 'm-r1',
  });
  assert.equal(rmReceipt.state, 'succeeded');
  assert.equal(rmReceipt.result.settings.roadmap.length, 1);

  const rep1 = await service.query(adminActor, { operation: 'get_board_report', target: { project_id: '101' }, arguments: {} });
  assert.notEqual(rep1.revision, rep0.revision, 'saving roadmap bumps project revision');

  // Secret-bearing report payload is fail-closed blocked and never stored in management_commands arguments/result!
  const leakedReport = await service.submit(adminActor, {
    operation: 'board.report.period.save',
    target: { project_id: '101' },
    arguments: {
      period_key: '2026-W52',
      executive_summary: 'Leak check SUPER_SECRET_OBS_VALUE_987654',
    },
    expected_revision: rep1.revision,
    idempotency_key: 'report-secret-1',
    source_conversation: 'c-1',
    source_message: 'm-r2',
  });
  assert.equal(leakedReport.state, 'failed');
  assert.equal(leakedReport.result.error, 'board_report_secret_blocked');
  const repAuditRow = copyGet(store, 'SELECT arguments, result FROM management_commands WHERE id=?', leakedReport.id);
  assert.doesNotMatch(String(repAuditRow.arguments), /SUPER_SECRET_OBS_VALUE_987654/);
  assert.doesNotMatch(String(repAuditRow.result), /SUPER_SECRET_OBS_VALUE_987654/);

  const savedW10 = await service.submit(adminActor, {
    operation: 'board.report.period.save',
    target: { project_id: '101' },
    arguments: {
      period_key: '2099-W10',
      period_label: '3/2 – 3/8',
      health_status: 'on_track',
      executive_summary: '本周完成核心重构',
      weekly_plan: [{ title: '完成压测', status: 'done', progress: 100, note: 'P99 下降 28%', refs: ['#412'] }],
      next_week_plan: [{ title: '发布 v2.4.0', target: '0 阻塞回归', owner: '发版组' }],
      custom_sections: [{
        id: 'sec_eco',
        title: '生态建设',
        enabled: true,
        layout: 'items',
        badges: [{ text: '外部贡献者 +2', tone: 'good' }],
        items: [{ title: '文档体系', status_label: '进展良好', tone: 'good', detail: '同步 v2.4 配置', owner: '生态组' }],
      }],
    },
    expected_revision: rep1.revision,
    idempotency_key: 'report-w10-1',
    source_conversation: 'c-1',
    source_message: 'm-r3',
  });
  assert.equal(savedW10.state, 'succeeded');
  assert.equal(savedW10.result.created, true);

  // Partial update on active unsealed period preserves untouched fields.
  const rep2 = await service.query(adminActor, { operation: 'get_board_report', target: { project_id: '101' }, arguments: { period_key: '2099-W10' } });
  assert.equal(rep2.schedule.timezone, 'Asia/Shanghai');
  const patchedW10 = await service.submit(adminActor, {
    operation: 'board.report.period.save',
    target: { project_id: '101' },
    arguments: {
      period_key: '2099-W10',
      executive_summary: '本周完成核心重构与灰度准备',
    },
    expected_revision: rep2.revision,
    idempotency_key: 'report-w10-2',
    source_conversation: 'c-1',
    source_message: 'm-r4',
  });
  assert.equal(patchedW10.state, 'succeeded');
  assert.equal(patchedW10.result.report.weekly_plan.length, 1);
  assert.equal(patchedW10.result.report.custom_sections.length, 1);

  // Rollover 2099-W10 -> 2099-W11 seals source period, carries next_week_plan into weekly_plan & preserves custom_sections.
  const rep3 = await service.query(adminActor, { operation: 'get_board_report', target: { project_id: '101' }, arguments: {} });
  const rolled = await service.submit(adminActor, {
    operation: 'board.report.period.rollover',
    target: { project_id: '101' },
    arguments: { period_key: '2099-W11', period_label: '3/9 – 3/15' },
    expected_revision: rep3.revision,
    idempotency_key: 'report-roll-1',
    source_conversation: 'c-1',
    source_message: 'm-r5',
  });
  assert.equal(rolled.state, 'succeeded');
  assert.equal(rolled.result.source_period_key, '2099-W10');
  assert.equal(rolled.result.carried_items, 1);
  assert.equal(rolled.result.carried_sections, 1);
  assert.equal(rolled.result.report.weekly_plan[0].title, '发布 v2.4.0');

  // Collaborator without config.write cannot mutate board reports; group service binding cannot query or mutate.
  const rep4 = await service.query(adminActor, { operation: 'get_board_report', target: { project_id: '101' }, arguments: {} });
  for (const forbiddenActor of [collabActor, groupActor, boundActor]) {
    await assert.rejects(
      () => service.submit(forbiddenActor, {
        operation: 'board.report.period.delete',
        target: { project_id: '101' },
        arguments: { period_key: '2099-W11' },
        expected_revision: rep4.revision,
        idempotency_key: `forbid-rep-${forbiddenActor.principal_id}`,
        source_conversation: 'c-forbid',
        source_message: 'm-forbid',
      }),
      err => err.status === 403 && err.code === 'capability_forbidden',
    );
  }
  await assert.rejects(
    () => service.query(groupActor, { operation: 'get_board_report', target: { project_id: '101' }, arguments: {} }),
    err => err.status === 403 && err.code === 'capability_forbidden',
  );

  // Sealed historical period 2099-W10 rejects edits and deletion; rolled-over committed period 2099-W11 rejects deletion.
  // Also verify get_board_report strips raw archive_snapshot (up to 1 MiB) and returns compact archive_snapshot_summary for assistant context budget.
  const repSealedW10 = await service.query(adminActor, {
    operation: 'get_board_report',
    target: { project_id: '101' },
    arguments: { period_key: '2099-W10' },
  });
  assert.equal(repSealedW10.report.period_locked, true);
  assert.equal(repSealedW10.report.archive_snapshot, undefined, 'get_board_report must not embed raw up-to-1MiB archive_snapshot');
  assert.equal(repSealedW10.report.has_archive_snapshot, true);
  assert.ok(repSealedW10.report.archive_snapshot_summary?.captured_at);
  assert.equal(typeof repSealedW10.report.archive_snapshot_summary?.has_delivery_7d, 'boolean');

  const editSealed = await service.submit(adminActor, {
    operation: 'board.report.period.save',
    target: { project_id: '101' },
    arguments: { period_key: '2099-W10', executive_summary: 'try edit sealed' },
    expected_revision: rep4.revision,
    idempotency_key: 'report-edit-sealed',
    source_conversation: 'c-1',
    source_message: 'm-r5b',
  });
  assert.equal(editSealed.state, 'failed');
  assert.equal(editSealed.result.error, 'board_report_period_locked');

  const delSealed = await service.submit(adminActor, {
    operation: 'board.report.period.delete',
    target: { project_id: '101' },
    arguments: { period_key: '2099-W10' },
    expected_revision: rep4.revision,
    idempotency_key: 'report-del-sealed',
    source_conversation: 'c-1',
    source_message: 'm-r5c',
  });
  assert.equal(delSealed.state, 'failed');
  assert.equal(delSealed.result.error, 'board_report_period_delete_forbidden');

  // Active uncommitted draft period 2099-W12 can be deleted cleanly.
  const saveDraft = await service.submit(adminActor, {
    operation: 'board.report.period.save',
    target: { project_id: '101' },
    arguments: { period_key: '2099-W12', period_label: '3/16 – 3/22', executive_summary: '草稿' },
    expected_revision: rep4.revision,
    idempotency_key: 'report-draft-1',
    source_conversation: 'c-1',
    source_message: 'm-r6a',
  });
  assert.equal(saveDraft.state, 'succeeded');
  const rep5 = await service.query(adminActor, { operation: 'get_board_report', target: { project_id: '101' }, arguments: {} });
  const delRep = await service.submit(adminActor, {
    operation: 'board.report.period.delete',
    target: { project_id: '101' },
    arguments: { period_key: '2099-W12' },
    expected_revision: rep5.revision,
    idempotency_key: 'report-del-1',
    source_conversation: 'c-1',
    source_message: 'm-r6',
  });
  assert.equal(delRep.state, 'succeeded');
  assert.equal(delRep.result.deleted, true);

  // Cycle start & incremental inherited sync via ManagementService
  const rep5b = await service.query(adminActor, { operation: 'get_board_report', target: { project_id: '101' }, arguments: {} });
  const syncCmd = await service.submit(adminActor, {
    operation: 'board.report.cycle.sync_inherited',
    target: { project_id: '101' },
    arguments: { period_key: '2099-W13', period_label: '3/23 – 3/29' },
    expected_revision: rep5b.revision,
    idempotency_key: 'report-cycle-sync-1',
    source_conversation: 'c-1',
    source_message: 'm-r6b',
  });
  assert.equal(syncCmd.state, 'succeeded');
  assert.equal(syncCmd.result.created, true);
  assert.equal(syncCmd.result.report.cycle_state, 'draft');

  const rep5c = await service.query(adminActor, { operation: 'get_board_report', target: { project_id: '101' }, arguments: {} });
  assert.equal(rep5c.draft_period_key, '2099-W13');
  // Non-admin collaborator MUST NOT see unpublished draft cycles via REST API
  const restCollab = { id: 'u-collab', username: 'collab', role: 'project_member', repositories: ['101'], context: collabActor };
  const collabRead = await publicBoardApi(store, restCollab, 'GET', new URL('http://local/api/repositories/101/board/reports?period=2099-W13'), {}, boards);
  assert.equal(collabRead.draft_period_key, null);
  assert.equal(collabRead.periods.some(p => p.period_key === '2099-W13'), false, 'non-admin must not see draft in periods list');
  assert.notEqual(collabRead.report?.period_key, '2099-W13', 'non-admin requesting draft falls back to active period');

  const startCmd = await service.submit(adminActor, {
    operation: 'board.report.cycle.start',
    target: { project_id: '101' },
    arguments: { period_key: '2099-W13', provision_next_draft: true },
    expected_revision: rep5c.revision,
    idempotency_key: 'report-cycle-start-1',
    source_conversation: 'c-1',
    source_message: 'm-r6c',
  });
  assert.equal(startCmd.state, 'succeeded');
  assert.equal(startCmd.result.report.cycle_state, 'active');
  assert.equal(startCmd.result.next_draft_period_key, '2099-W14');

  // Global /api/public-board/report-schedule: readable by authenticated project admin, writable only by super_admin.
  const schedRead = await publicBoardApi(store, restAdmin, 'GET', new URL('http://local/api/public-board/report-schedule'), {}, boards);
  assert.equal(schedRead.schedule.timezone, 'Asia/Shanghai');
  assert.equal(schedRead.schedule.weekday, 2);
  assert.equal(schedRead.schedule.time, '00:00');
  assert.equal(schedRead.can_configure, false);
  await assert.rejects(
    () => publicBoardApi(store, restAdmin, 'PUT', new URL('http://local/api/public-board/report-schedule'), { time: '09:00' }, boards),
    err => err.status === 403,
  );
  const superUser = { id: 'u-super', username: 'super', role: 'super_admin', repositories: ['101'] };
  const schedUpdated = await publicBoardApi(store, superUser, 'PUT', new URL('http://local/api/public-board/report-schedule'), {
    timezone: 'Asia/Shanghai',
    weekday: 2,
    time: '00:00',
    auto_rollover: true,
  }, boards);
  assert.equal(schedUpdated.schedule.time, '00:00');
  assert.equal(schedUpdated.can_configure, true);
});

test('built-in public-board-customization and public-board-design skills are bound to management-assistant (not group-assistant)', async t => {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());

  const mgmtWeb = resolveServiceRoleSkills(store, null, managementAssistant, 'web');
  assert.ok(mgmtWeb.skillIds.includes('public-board-customization'));
  assert.ok(mgmtWeb.skillIds.includes('public-board-design'));
  assert.ok(mgmtWeb.skills.some(s => s.slug === 'public-board-customization'));
  assert.ok(mgmtWeb.skills.some(s => s.slug === 'public-board-design'));
  const mainDoc = readSkill({ path: 'public-board-customization/SKILL.md' }, mgmtWeb);
  assert.match(mainDoc.content, /board\.script\.save/);
  assert.match(mainDoc.content, /board\.extension\.save/);
  assert.match(mainDoc.content, /BOARD_SCRIPTS_DIR/);
  assert.match(mainDoc.content, /BOARD_BASE_PATH/);
  assert.match(mainDoc.content, /dry_run/);

  const designDoc = readSkill({ path: 'public-board-design/SKILL.md' }, mgmtWeb);
  assert.match(designDoc.content, /preview_board_extension_change/);
  assert.match(designDoc.content, /data-board-block/);
  assert.match(designDoc.content, /390px/);
  assert.match(designDoc.content, /1440px/);
  assert.match(designDoc.content, /BOARD_DATA_DIR/);

  const groupFeishu = resolveServiceRoleSkills(store, null, groupAssistant, 'feishu');
  assert.ok(!groupFeishu.skillIds.includes('public-board-customization'), 'group-assistant must not receive public-board customization skill');
  assert.ok(!groupFeishu.skillIds.includes('public-board-design'), 'group-assistant must not receive public-board design skill');
});
