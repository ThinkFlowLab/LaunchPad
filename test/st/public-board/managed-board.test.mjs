import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../fixtures/store.mjs';
import { ManagementService } from '../../../dist/management/service.js';
import { ManagementAgent } from '../../../dist/management/agent.js';
import { RuleService } from '../../../dist/rules/service.js';
import { TaskCommands } from '../../../dist/tasks/commands.js';
import { PublicBoards } from '../../../dist/public-board/service.js';
import { publicBoardApi } from '../../../dist/public-board/api.js';
import { resolvePrincipalActor } from '../../../dist/identity/authorization.js';
import { removeProjectRecords } from '../../../dist/projects/removal.js';
import { renderManagedBoardSandboxPreview } from '../../../dist/public-board/managed.js';
import { registerManagedBoardScheduleHandler } from '../../../dist/public-board/managed-ai-steps.js';
import { ScheduleService } from '../../../dist/schedules/service.js';
import { defaultManagedBoardDocument, findManagedBoardBlock } from '../../../dist/public-board/managed-schema.js';
import { saveBoardData } from '../../../dist/public-board/data.js';
import { listEventTriggers } from '../../../dist/triggers/service.js';
import { listBoardTaskDataRules } from '../../../dist/public-board/task-data.js';

const testAppPrivateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });

async function createManagedFixture(t) {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  const boardDir = await mkdtemp(join(tmpdir(), 'managed-board-st-'));
  t.after(() => rm(boardDir, { recursive: true, force: true }));

  const readmeBuf = Buffer.from('# managed-board\n', 'utf8');
  const readmeSha = createHash('sha1').update(`blob ${readmeBuf.length}\0`).update(readmeBuf).digest('hex');
  const commitSha = 'a'.repeat(40);
  const treeSha = 'b'.repeat(40);
  const github = http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://fake').pathname;
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const send = (code, val) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(val == null ? '' : JSON.stringify(val)); };
    if (path === '/installation/token') return send(204);
    if (path === '/repos/acme/alpha/installation') return send(200, { id: 1, account: { id: 10, login: 'acme' }, permissions: { contents: 'read' } });
    if (path === '/app/installations/1/access_tokens') return send(201, { token: 'ghs_managed_fixture', expires_at: '2099-01-01T00:00:00Z', permissions: body?.permissions });
    if (path === '/repos/acme/alpha' || path === '/repositories/101') return send(200, { id: 101, full_name: 'acme/alpha', owner: { id: 10, login: 'acme' }, default_branch: 'main', private: false });
    if (path.endsWith('/git/ref/heads/main')) return send(200, { object: { sha: commitSha } });
    if (path.endsWith(`/git/commits/${commitSha}`)) return send(200, { sha: commitSha, tree: { sha: treeSha } });
    if (path.endsWith(`/git/trees/${treeSha}`)) return send(200, { sha: treeSha, truncated: false, tree: [{ path: 'README.md', mode: '100644', type: 'blob', sha: readmeSha }] });
    if (path.endsWith(`/git/blobs/${readmeSha}`)) return send(200, { sha: readmeSha, encoding: 'base64', content: readmeBuf.toString('base64') });
    if (path.endsWith('/actions/runs')) return send(200, { total_count: 0, workflow_runs: [] });
    if (path.endsWith('/issues') || path.endsWith('/pulls') || path.endsWith('/contributors') || path.endsWith('/releases') || path.endsWith('/branches') || path.endsWith('/commits')) return send(200, []);
    return send(404, {});
  });
  github.listen(0, '127.0.0.1');
  await once(github, 'listening');
  t.after(() => new Promise(resolve => { github.close(resolve); github.closeAllConnections?.(); }));
  const githubUrl = `http://127.0.0.1:${github.address().port}`;

  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc-1','fixture','github_app','1',?,'now')",
    store.secrets.seal({ private_key: String(testAppPrivateKey) }, 'account:acc-1'),
  );
  await seed(store, "INSERT INTO repositories VALUES('101','acme/alpha','10','acc-1')");
  await seed(store, "INSERT INTO repositories VALUES('102','acme/beta','10','acc-1')");
  await seed(store, "INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,private,installed,hidden,synced_at) VALUES('acc-1','101','1','acme/alpha','10',0,1,0,'now')");
  await seed(store, "INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,private,installed,hidden,synced_at) VALUES('acc-1','102','1','acme/beta','10',0,1,0,'now')");
  await seed(store, "INSERT INTO policies(repository_id,enabled) VALUES('101',1)");
  await seed(store, "INSERT INTO policies(repository_id,enabled) VALUES('102',1)");

  await seed(store, "INSERT INTO users(id,username,password_hash,role,active) VALUES('u-super','super','h','super_admin',1)");
  await seed(store, "INSERT INTO users(id,username,password_hash,role,active) VALUES('u-admin','projadmin','h','project_admin',1)");
  await seed(store, "INSERT INTO users(id,username,password_hash,role,active) VALUES('u-viewer','viewer','h','project_admin',1)");
  await seed(store, "INSERT INTO principals(id,kind,authorization_revision,active,project_id,tenant_id,maintenance) VALUES('p-group','service',1,1,NULL,'github.com:10','feishu-group-binding')");

  const now = Date.now();
  await seed(store, "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at) VALUES('g-admin','u-admin','github.com:10','101','project','project_admin',?,'console','u-super','direct','test',?)",
    JSON.stringify(['tasks.read', 'tasks.write', 'config.write', 'schedules.manage']), now);
  await seed(store, "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at) VALUES('g-viewer','u-viewer','github.com:10','101','project','collaborator',?,'console','u-super','direct','test',?)",
    JSON.stringify(['tasks.read']), now);
  await seed(store, "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at) VALUES('g-group','p-group','github.com:10','101','project','service',?,'explicit_delegation','u-super','channel_service_binding','chat:1',?)",
    JSON.stringify(['tasks.read', 'config.write']), now);

  const stubCollector = async input => {
    await mkdir(join(input.directory, 'board/data'), { recursive: true });
    await writeFile(join(input.directory, 'summary.json'), JSON.stringify({ repository: input.repository.full_name }), 'utf8');
    await writeFile(join(input.directory, 'config.json'), JSON.stringify({ bots: [], longOpenIssueDays: 30, internalContributors: {} }), 'utf8');
    await writeFile(join(input.directory, 'board/data/snapshot.json'), JSON.stringify({ repository: { name: input.repository.full_name }, generated_at: new Date().toISOString() }), 'utf8');
    await writeFile(join(input.directory, 'board/data/manifest.json'), JSON.stringify({ schema: 'launchpad.board-manifest/v1', revision: 1, builtin_tabs: [{ id: 'overview', enabled: true }] }), 'utf8');
  };
  const boards = new PublicBoards(store, boardDir, githubUrl, stubCollector, { cooldownMs: 0 });
  const rules = new RuleService(store, githubUrl);
  const commands = new TaskCommands(store);
  let woke = 0;
  const management = new ManagementService(store, rules, commands, () => { woke++; }, undefined, githubUrl, undefined, undefined, undefined, undefined, undefined, boards);
  const scheduleService = new ScheduleService(store, management);
  registerManagedBoardScheduleHandler(scheduleService, { wakeEngine: () => { woke++; } });
  const agent = new ManagementAgent(store, management);

  const superActor = resolvePrincipalActor(store, 'u-super');
  const adminActor = resolvePrincipalActor(store, 'u-admin');
  const viewerActor = resolvePrincipalActor(store, 'u-viewer');
  const groupActor = resolvePrincipalActor(store, 'p-group');

  const toUser = (ctx, role = 'project_admin') => ({
    id: ctx.principal_id,
    username: ctx.principal_id,
    role,
    csrf: 'test-csrf',
    repositories: ['101'],
    context: ctx,
  });
  const callApi = (ctx, method, path, body = {}, role = ctx.principal_id === 'u-super' ? 'super_admin' : 'project_admin') =>
    publicBoardApi(store, toUser(ctx, role), method, new URL(`http://local${path}`), body, boards, undefined, { management, wakeEngine: () => { woke++; } });

  return { store, boardDir, boards, management, agent, superActor, adminActor, viewerActor, groupActor, callApi, getWoke: () => woke };
}

test('managed board lifecycle: draft locking, RBAC, scoped patch preview/apply, sandbox preview, publish, history, and independent origin serving', async t => {
  const f = await createManagedFixture(t);

  // 1. First GET returns auto-seeded default draft with draft_revision=1.
  const initial = await f.callApi(f.adminActor, 'GET', '/api/repositories/101/board/managed');
  assert.equal(initial.can_configure, true);
  assert.equal(initial.managed_board.draft_revision, 1);
  assert.equal(initial.managed_board.published_revision, null);
  assert.ok(initial.managed_board.draft.blocks.length >= 3);

  // Read-only viewer (tasks.read) can read and preview patches, but cannot save/apply/publish/restore/run.
  const viewerView = await f.callApi(f.viewerActor, 'GET', '/api/repositories/101/board/managed');
  assert.equal(viewerView.can_configure, false);
  assert.equal(viewerView.managed_board.draft_revision, 1);

  // Put two similar trend charts into the draft so we can verify #120 scoped targeting.
  const doc = defaultManagedBoardDocument('acme/alpha');
  doc.blocks.push(
    {
      id: 'chart-first',
      type: 'trend_chart',
      title: '构建通过率趋势（图一）',
      chart_type: 'line',
      y_unit: '%',
      series: [{ name: 'main', tone: 'brand', points: [{ label: 'Mon', value: 96 }, { label: 'Tue', value: 97 }] }],
    },
    {
      id: 'chart-second',
      type: 'trend_chart',
      title: '发布耗时趋势（图二）',
      chart_type: 'bar',
      y_unit: 'm',
      series: [{ name: 'release', tone: 'warning', points: [{ label: 'Mon', value: 12 }, { label: 'Tue', value: 15 }] }],
    },
  );

  // Viewer cannot PUT draft.
  await assert.rejects(
    () => f.callApi(f.viewerActor, 'PUT', '/api/repositories/101/board/managed', { expected_revision: 1, draft: doc }),
    err => err.status === 403 && err.code === 'capability_forbidden',
  );
  // Group service principal is denied even GET /board/managed and management read queries.
  await assert.rejects(
    () => f.callApi(f.groupActor, 'GET', '/api/repositories/101/board/managed'),
    err => err.status === 403 && err.code === 'capability_forbidden',
  );
  await assert.rejects(
    () => f.management.query(f.groupActor, { operation: 'get_managed_board', target: { project_id: '101' }, arguments: {} }),
    err => err.status === 403 && err.code === 'capability_forbidden',
  );

  // Admin saves draft -> draft_revision increments to 2.
  const saved1 = await f.callApi(f.adminActor, 'PUT', '/api/repositories/101/board/managed', {
    expected_revision: 1,
    draft: doc,
  });
  assert.equal(saved1.managed_board.draft_revision, 2);

  // Stale expected_revision fails with 409 board_revision_conflict.
  await assert.rejects(
    () => f.callApi(f.adminActor, 'PUT', '/api/repositories/101/board/managed', { expected_revision: 1, draft: doc }),
    err => err.status === 409 && err.code === 'board_revision_conflict',
  );

  // 2. Scoped patch preview via ManagementService (read-only allowed for viewer AND admin, writes nothing to DB).
  const previewRes = await f.management.query(f.viewerActor, {
    operation: 'preview_managed_board_patch',
    target: { project_id: '101' },
    arguments: {
      base_revision: 2,
      target_block_id: 'chart-second',
      summary: '将图二改为按周折线图',
      operations: [{ op: 'update_block', block_id: 'chart-second', patch: { title: '按周发布耗时趋势（图二）', chart_type: 'line' } }],
    },
  });
  assert.equal(previewRes.preview.base_revision, 2);
  assert.equal(previewRes.preview.target_block_id, 'chart-second');
  assert.equal(previewRes.preview.diff.changes.length, 1);
  assert.equal(previewRes.preview.diff.changes[0].block_id, 'chart-second');
  // DB was NOT modified by preview.
  assert.equal((await f.callApi(f.adminActor, 'GET', '/api/repositories/101/board/managed')).managed_board.draft_revision, 2);

  // Viewer cannot apply the preview.
  await assert.rejects(
    () => f.callApi(f.viewerActor, 'POST', '/api/repositories/101/board/managed/apply-patch', {
      expected_revision: 2,
      target_block_id: 'chart-second',
      operations: previewRes.preview.operations,
      summary: previewRes.preview.summary,
    }),
    err => err.status === 403 && err.code === 'capability_forbidden',
  );

  // Admin confirms apply -> ONLY chart-second changes, chart-first stays intact, revision becomes 3.
  const applied = await f.callApi(f.adminActor, 'POST', '/api/repositories/101/board/managed/apply-patch', {
    expected_revision: 2,
    target_block_id: 'chart-second',
    operations: previewRes.preview.operations,
    summary: previewRes.preview.summary,
  });
  assert.equal(applied.managed_board.draft_revision, 3);
  const blocksAfter = applied.managed_board.draft.blocks;
  assert.equal(blocksAfter.find(b => b.id === 'chart-first').title, '构建通过率趋势（图一）');
  assert.equal(blocksAfter.find(b => b.id === 'chart-second').title, '按周发布耗时趋势（图二）');
  assert.equal(blocksAfter.find(b => b.id === 'chart-second').chart_type, 'line');

  // Re-applying with stale base_revision=2 is refused with 409 board_revision_conflict.
  await assert.rejects(
    () => f.callApi(f.adminActor, 'POST', '/api/repositories/101/board/managed/apply-patch', {
      expected_revision: 2,
      target_block_id: 'chart-second',
      operations: previewRes.preview.operations,
    }),
    err => err.status === 409 && err.code === 'board_revision_conflict',
  );

  // 3. Sandbox preview renders zero <script> tags and passes fail-closed secret worker scan.
  const sandbox = await renderManagedBoardSandboxPreview(f.store, '101', f.boardDir);
  assert.equal(sandbox.revision, 3);
  assert.equal(/<script\b/i.test(sandbox.html), false);
  assert.match(sandbox.html, /按周发布耗时趋势（图二）/);

  // 4. Publishing enforces independent board origin & enabled state.
  await assert.rejects(
    () => f.callApi(f.adminActor, 'POST', '/api/repositories/101/board/managed/publish', { expected_revision: 3 }),
    err => err.status === 409 && err.code === 'board_origin_required',
  );

  await f.store.settings.set('public_board.origin', { origin: 'https://boards.example.com', checked_at: new Date().toISOString() });
  await f.callApi(f.adminActor, 'PATCH', '/api/repositories/101/board', { enabled: false });
  await assert.rejects(
    () => f.callApi(f.adminActor, 'POST', '/api/repositories/101/board/managed/publish', { expected_revision: 3 }),
    err => err.status === 409 && err.code === 'board_not_enabled',
  );

  // Enable board, publish managed board, verify independent origin serves /boards/acme/alpha/managed/ AND manifest.json has managed_board.
  await f.callApi(f.adminActor, 'PATCH', '/api/repositories/101/board', { enabled: true });
  await f.boards.drain();

  const pub1 = await f.callApi(f.adminActor, 'POST', '/api/repositories/101/board/managed/publish', {
    expected_revision: 3,
    summary: '首次发布结构化公开看板',
  });
  assert.equal(pub1.managed_board.published_revision, 3);
  assert.equal(pub1.managed_board.has_unpublished_changes, false);

  const serveRequest = async (urlStr, independentHost = true) => {
    const chunks = [];
    const res = new PassThrough();
    res.statusCode = 200;
    res.headers = {};
    res.writeHead = (code, headers = {}) => { res.statusCode = code; res.headers = headers; return res; };
    res.on('data', c => chunks.push(Buffer.from(c)));
    const handled = await f.boards.serve({ method: 'GET', headers: {} }, res, new URL(urlStr), { independentHost });
    return { handled, status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') };
  };

  // Serve check on independent board origin.
  const served = await serveRequest('https://boards.example.com/boards/acme/alpha/managed/', true);
  assert.equal(served.handled, true);
  assert.equal(served.status, 200);
  assert.match(served.body, /按周发布耗时趋势（图二）/);

  // Console/shared origin MUST NOT serve published managed board.
  await assert.rejects(
    () => serveRequest('https://console.example.com/boards/acme/alpha/managed/', false),
    err => err.status === 404 && err.code === 'not_found',
  );

  // manifest.json carries managed_board entry cleanly.
  const manifestRes = await serveRequest('https://boards.example.com/boards/acme/alpha/data/manifest.json', true);
  assert.equal(manifestRes.status, 200);
  const manifest = JSON.parse(manifestRes.body);
  assert.equal(manifest.managed_board?.enabled, true);
  assert.equal(manifest.managed_board?.app_path, './managed/');
  assert.equal(manifest.managed_board?.revision, 3);

  // 5. Revision history and restore.
  const revList = await f.callApi(f.adminActor, 'GET', '/api/repositories/101/board/managed/revisions');
  assert.equal(revList.revisions.length, 1);
  assert.equal(revList.revisions[0].revision, 3);

  const editedDoc = JSON.parse(JSON.stringify(pub1.managed_board.draft));
  editedDoc.title = '临时修改标题';
  const saved3 = await f.callApi(f.adminActor, 'PUT', '/api/repositories/101/board/managed', {
    expected_revision: 3,
    draft: editedDoc,
  });
  assert.equal(saved3.managed_board.draft_revision, 4);
  assert.equal(saved3.managed_board.has_unpublished_changes, true);

  const restored = await f.callApi(
    f.adminActor,
    'POST',
    `/api/repositories/101/board/managed/revisions/${revList.revisions[0].id}/restore`,
    { expected_revision: 4 },
  );
  assert.equal(restored.managed_board.draft_revision, 5);
  assert.notEqual(restored.managed_board.draft.title, '临时修改标题');
});

test('managed board AI refresh steps reconcile schedules, event triggers, narrow board_data rules, manual run, auto-refresh, board_context validation, and project removal cleanup', async t => {
  const f = await createManagedFixture(t);
  await f.store.settings.set('public_board.origin', { origin: 'https://boards.example.com', checked_at: new Date().toISOString() });
  await f.callApi(f.adminActor, 'PATCH', '/api/repositories/101/board', { enabled: true });
  await f.boards.drain();

  const doc = defaultManagedBoardDocument('acme/alpha');
  doc.ai_steps = [
    {
      id: 'step-cron',
      name: '每日交付复盘',
      enabled: true,
      prompt: 'Summarize recent PR throughput and CI stability.',
      target_block_ids: ['blk_ai_root_cause'],
      output_path: 'ai-board/daily-summary.json',
      trigger: { kind: 'schedule', cron: '0 9 * * *', timezone: 'Asia/Shanghai', cooldown_ms: 300000, max_runs_per_day: 10 },
    },
    {
      id: 'step-ci',
      name: 'CI 结束后归因',
      enabled: true,
      prompt: 'Analyze workflow failure causes and write structured root causes.',
      target_block_ids: ['blk_ai_root_cause'],
      output_path: 'ai-board/ci-triage.json',
      trigger: { kind: 'workflow_run', workflow: 'CI', conclusions: ['failure'], cooldown_ms: 120000, max_runs_per_day: 20 },
    },
  ];
  const aiBlock = findManagedBoardBlock(doc, 'blk_ai_root_cause')?.block;
  assert.ok(aiBlock);
  aiBlock.step_id = 'step-ci';
  aiBlock.data_path = 'ai-board/ci-triage.json';

  const saved = await f.callApi(f.adminActor, 'PUT', '/api/repositories/101/board/managed', {
    expected_revision: 1,
    draft: doc,
  });
  assert.equal(saved.managed_board.draft_revision, 2);

  // Verify reconciled schedules, event triggers, and narrow task board_data rules!
  const schedules = (await f.store.pg.sql`SELECT * FROM schedules WHERE project_id='101' AND state='active'`)
    .filter(row => JSON.parse(String(row.spec)).workflow === 'board.ai_step');
  assert.equal(schedules.length, 1);
  const { triggers } = await listEventTriggers(f.store, '101');
  assert.equal(triggers.filter(tr => tr.spec.event === 'workflow_run').length, 1);
  const dataRules = await listBoardTaskDataRules(f.store, '101');
  assert.ok(dataRules.length >= 2);
  for (const r of dataRules) {
    assert.deepEqual(r.allowed_extensions, ['.json', '.md', '.txt']);
  }

  // Manual run creates a narrow task with writes: ['board_data'].
  const runRes = await f.callApi(f.adminActor, 'POST', '/api/repositories/101/board/managed/ai-steps/step-ci/run', {});
  assert.equal(runRes.run.triggered, true);
  assert.ok(runRes.run.task_id);
  const [taskRow] = await f.store.pg.sql`SELECT id, kind, status, input FROM tasks WHERE id=${runRes.run.task_id}`;
  assert.equal(taskRow.kind, 'task.request');
  const [grantRow] = await f.store.pg.sql`SELECT writes FROM task_write_grants WHERE task_id=${runRes.run.task_id}`;
  assert.ok(grantRow);
  const writes = Array.isArray(grantRow.writes) ? grantRow.writes : JSON.parse(String(grantRow.writes));
  assert.deepEqual(writes, ['board_data']);
  assert.match(typeof taskRow.input === 'string' ? taskRow.input : JSON.stringify(taskRow.input), /ai-board\/ci-triage\.json/);

  // Publish managed board, then simulate AI step writing ai-board/ci-triage.json -> auto-refreshes published HTML!
  await f.callApi(f.adminActor, 'POST', '/api/repositories/101/board/managed/publish', { expected_revision: 2 });
  await saveBoardData(
    f.store,
    f.boardDir,
    '101',
    {
      path: 'ai-board/ci-triage.json',
      content: JSON.stringify({ headline: '自动刷新归因：测试依赖镜像超时', summary: '已定位到上游镜像拉取慢。' }),
      encoding: 'utf8',
    },
    'u-admin',
  );
  await f.boards.onBoardDataUpdated('101', ['ai-board/ci-triage.json'], { source: 'task', taskId: runRes.run.task_id });

  const servedChunks = [];
  const servedRes = new PassThrough();
  servedRes.writeHead = () => servedRes;
  servedRes.on('data', c => servedChunks.push(Buffer.from(c)));
  await f.boards.serve(
    { method: 'GET', headers: {} },
    servedRes,
    new URL('https://boards.example.com/boards/acme/alpha/managed/'),
    { independentHost: true },
  );
  const servedHtml = Buffer.concat(servedChunks).toString('utf8');
  assert.match(servedHtml, /自动刷新归因：测试依赖镜像超时/);

  // Removing AI steps cleans up managed schedules and event triggers.
  const noSteps = JSON.parse(JSON.stringify(doc));
  noSteps.ai_steps = [];
  await f.callApi(f.adminActor, 'PUT', '/api/repositories/101/board/managed', { expected_revision: 2, draft: noSteps });
  const schedulesAfter = (await f.store.pg.sql`SELECT * FROM schedules WHERE project_id='101' AND state='active'`)
    .filter(row => JSON.parse(String(row.spec)).workflow === 'board.ai_step');
  assert.equal(schedulesAfter.length, 0);
  const { triggers: triggersAfter } = await listEventTriggers(f.store, '101');
  assert.equal(triggersAfter.filter(tr => tr.spec.event === 'workflow_run').length, 0);

  // ManagementAgent.send() validates board_context scope strictly.
  const conv = await f.agent.create(f.adminActor, { scope: 'project:101', topic_key: 'board-editor:101' });
  await assert.rejects(
    () => f.agent.send(f.adminActor, conv.conversation.id, {
      source_message: 'bad-scope-1',
      content: '这里怎么改？',
      board_context: { project_id: '102', board_revision: 2, selected_block: null },
    }),
    err => err.status === 400 && err.code === 'board_context_scope_mismatch',
  );

  // Project removal cleans up all 3 managed board tables cleanly.
  await removeProjectRecords(f.store, '101');
  assert.equal(Number((await f.store.pg.sql`SELECT count(*) AS n FROM public_board_managed WHERE repository_id='101'`)[0].n), 0);
  assert.equal(Number((await f.store.pg.sql`SELECT count(*) AS n FROM public_board_managed_revisions WHERE repository_id='101'`)[0].n), 0);
  assert.equal(Number((await f.store.pg.sql`SELECT count(*) AS n FROM public_board_managed_step_bindings WHERE repository_id='101'`)[0].n), 0);
});
