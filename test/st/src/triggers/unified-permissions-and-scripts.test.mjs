import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
import { Redactor } from '../../../../dist/agent/common.js';
import { resolvePrincipalActor } from '../../../../dist/identity/authorization.js';
import { channelRun } from '../../../../dist/channels/repo.js';
import {
  applyEventTriggerScriptProposal,
  executeAutomationScriptAssist,
  listEventTriggerScriptRevisions,
  rollbackEventTriggerScript,
} from '../../../../dist/triggers/script-assist.js';
import {
  listEventTriggerRuns,
  listEventTriggers,
  previewEventTriggerScript,
  runEventTriggerManagementQuery,
  saveEventTrigger,
} from '../../../../dist/triggers/service.js';
import { evaluateWebhookEventTriggers } from '../../../../dist/triggers/engine.js';
import { effectiveTaskGithubWriteTier, grantedPermission, setGrant } from '../../../../dist/tasks/grants.js';
import { taskGithubWrite } from '../../../../dist/tasks/github-write.js';
import { applyDecision, checkDecision, dispatchContext, recordEvent } from '../../../../dist/dispatch/store.js';
import { claimDispatchEvent } from '../../../../dist/dispatch/repo.js';
import { closeEventFilterSandbox } from '../../../../dist/events/index.js';
import { taskInput } from '../../../../dist/storage/payloads.js';

async function createFixture(t, ceiling = 'merge', extraPolicy = {}) {
  const boardDir = mkdtempSync(join(tmpdir(), 'st-m1-trig-'));
  t.after(() => rmSync(boardDir, { recursive: true, force: true }));
  const store = await openStore(':memory:', Buffer.alloc(32, 9));
  t.after(async () => {
    await closeEventFilterSandbox();
    await store.close();
  });

  await seed(store,
    "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc-1','fixture','bot_account',NULL,?,'2026-12-01T00:00:00Z')",
    store.secrets.seal({ token: 'ghp_fixturetoken1234567890abcdef' }, 'account:acc-1'),
  );
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo-1','openJiuwen-ai/DigitalMate','9001','acc-1')");
  await seed(store, "INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at) VALUES('acc-1','repo-1',NULL,'openJiuwen-ai/DigitalMate','9001','openJiuwen-ai',0,1,'2026-12-01T00:00:00Z')");
  await seed(store,
    "INSERT INTO policies(repository_id,enabled,development_enabled,capability_ceiling,auto_merge_policy) VALUES('repo-1',1,1,?,?)",
    ceiling,
    extraPolicy.autoMergePolicy ?? 'allow_all',
  );
  await seed(store, "INSERT INTO github_actors(account_id,actor_id,login,updated_at) VALUES('acc-1','77777','launchpad[bot]','2026-12-01T00:00:00Z')");
  await seed(store, "INSERT INTO users(id,username,password_hash,role,active) VALUES('u-admin','admin','hash','super_admin',1)");
  await seed(store, "INSERT INTO project_admin_assignments(user_id,repository_id) VALUES('u-admin','repo-1')");
  const adminActor = resolvePrincipalActor(store, 'u-admin', 'github.com:9001');
  const repo = copyGet(store, 'SELECT * FROM repositories WHERE id=?', 'repo-1');
  return { store, boardDir, adminActor, repo };
}

async function startMockGithub(t, options = {}) {
  const requests = [];
  const headSha = options.headSha ?? 'a'.repeat(40);
  const prNumber = options.prNumber ?? 7;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://gh.local');
    const body = raw ? (() => { try { return JSON.parse(raw); } catch { return raw; } })() : null;
    requests.push({ method: req.method, path: url.pathname, query: url.search, body });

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
    if (req.method === 'GET' && url.pathname === `/repos/openJiuwen-ai/DigitalMate/commits/${headSha}/pulls`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ number: prNumber, state: 'open', draft: false, head: { sha: headSha }, base: { ref: 'main' } }]));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/repos/openJiuwen-ai/DigitalMate/pulls/${prNumber}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        number: prNumber,
        state: 'open',
        draft: false,
        mergeable: true,
        mergeable_state: 'clean',
        user: { id: 77777, login: 'launchpad[bot]' },
        head: { sha: headSha, ref: 'bot/fix-7' },
        base: { ref: 'main' },
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/repos/openJiuwen-ai/DigitalMate/issues/${prNumber}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        number: prNumber,
        state: 'open',
        pull_request: { url: `https://api.github.com/repos/openJiuwen-ai/DigitalMate/pulls/${prNumber}` },
        html_url: `https://github.com/openJiuwen-ai/DigitalMate/pull/${prNumber}`,
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/repos/openJiuwen-ai/DigitalMate/rules/branches/main') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/graphql') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { repository: { mergeQueue: null } } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/repos/openJiuwen-ai/DigitalMate/pulls/${prNumber}/files`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(options.prFiles ?? [{ filename: 'src/app.ts' }]));
      return;
    }
    if (req.method === 'PUT' && url.pathname === `/repos/openJiuwen-ai/DigitalMate/pulls/${prNumber}/merge`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sha: 'm'.repeat(40), merged: true, message: 'Pull Request successfully merged' }));
      return;
    }
    if (req.method === 'POST' && url.pathname.endsWith('/comments')) {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 901, html_url: 'https://github.com/openJiuwen-ai/DigitalMate/issues/7#issuecomment-901' }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/repos/openJiuwen-ai/DigitalMate/issues') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 902, number: 99, html_url: 'https://github.com/openJiuwen-ai/DigitalMate/issues/99' }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not Found' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return { apiUrl: `http://127.0.0.1:${server.address().port}`, requests };
}

test('M1 unified GithubPermissionGrant enforces save-time double-cap, runtime min(ceiling, rule tier), legacy writes leak fix, and controlled pull_request task triggers', async t => {
  const { store, adminActor, repo } = await createFixture(t, 'merge');
  const gh = await startMockGithub(t);

  // Seed project service identity delegated by human admin so a Feishu group binding can reuse it via actor_id:'auto'.
  await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'Seed Project Service Identity',
    event: 'workflow_run',
    actor_id: 'auto',
    filters: { workflow: 'seed-only-never-matches.yml' },
    task: { instruction: 'Seed trigger' },
  });

  // 1. Save-time double-cap: Feishu group binding with tier='comment' CANNOT save a trigger requesting github_write_tier='issue' or 'merge'.
  await seed(store,
    "INSERT INTO principals(id,kind,active,project_id,tenant_id,maintenance) VALUES('pr_feishu_grp','service',1,NULL,'github.com:9001','channel:csb_1')",
  );
  await seed(store,
    "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,policy,evidence,verified_at) VALUES('sg_fg_1','pr_feishu_grp','github.com:9001','repo-1','project','service',?,'channel_binding','default','test','2026-12-01T00:00:00Z')",
    JSON.stringify(['schedules.manage', 'config.write', 'project.read']),
  );
  await store.directory.refresh();
  await channelRun(
    store,
    `INSERT INTO channel_chats(id,provider,app_id,installation_tenant,chat_id,chat_type,connector_id,state,revision,context_revision,created_at,last_received_at)
     VALUES('oc_grp_1','feishu','cli_1','github.com:9001','oc_grp_1','group','conn_1','active',1,1,1,1)`,
  );
  await channelRun(
    store,
    `INSERT INTO channel_service_bindings(id,chat_id,service_role_id,scope,principal_id,configured_by,participation,enabled,revision,created_at,updated_at,owner_id,permissions)
     VALUES('csb_1','oc_grp_1','svc_1','project:repo-1','pr_feishu_grp','u-admin','mention',1,1,1,1,'u-admin',?)`,
    JSON.stringify({ github_write: 'comment', management: ['list_event_triggers', 'event_trigger.save'] }),
  );
  const feishuGroupActor = resolvePrincipalActor(store, 'pr_feishu_grp', null, 'repo-1', 'service');

  await assert.rejects(
    () => saveEventTrigger(store, feishuGroupActor, 'repo-1', {
      name: 'Over Group Tier',
      event: 'workflow_run',
      actor_id: 'auto',
      permissions: { github_write_tier: 'issue', capabilities: [] },
      task: { instruction: 'Create issue' },
    }),
    err => err.code === 'event_trigger_actor_tier_insufficient',
  );

  // Saving within group binding tier ('comment') succeeds and returns explicit Chinese permission_display!
  const withinGroup = await saveEventTrigger(store, feishuGroupActor, 'repo-1', {
    name: 'Comment Only From Group',
    event: 'workflow_run',
    actor_id: 'auto',
    owner_id: 'u-admin',
    maintainer_id: 'u-admin',
    filters: { workflow: 'ci.yml' },
    permissions: { github_write_tier: 'comment', capabilities: [] },
    task: { instruction: 'Comment on PR' },
  });
  assert.equal(withinGroup.trigger.spec.permissions.github_write_tier, 'comment');
  assert.match(withinGroup.trigger.permission_display.summary_zh, /可评论 \(comment\)/);

  // 2. Runtime min(project capability_ceiling, rule github_write_tier) fixes legacy writes:["github"] -> merge leak!
  // Project ceiling is 'merge', but rule declares github_write_tier='comment'.
  const commentHit = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', {
    action: 'completed',
    workflow: { id: 1, name: 'CI', path: '.github/workflows/ci.yml' },
    workflow_run: {
      id: 1001, name: 'CI', path: '.github/workflows/ci.yml', run_number: 1, run_attempt: 1,
      head_branch: 'main', head_sha: 'a'.repeat(40), event: 'push', status: 'completed', conclusion: 'failure',
      html_url: 'https://github.com/openJiuwen-ai/DigitalMate/actions/runs/1001',
      created_at: '2026-12-26T01:00:00Z', updated_at: '2026-12-26T01:01:00Z',
    },
    sender: { id: 123, login: 'alice', type: 'User' },
  }, 'del-comment-tier', { now: Date.parse('2026-12-26T01:02:00Z') });
  assert.equal(commentHit.createdTaskIds.length, 1);
  const commentTask = copyGet(store, 'SELECT * FROM tasks WHERE id=?', commentHit.createdTaskIds[0]);
  assert.equal(await effectiveTaskGithubWriteTier(store, commentTask), 'comment');

  const redactor = new Redactor();
  const commentWrite = taskGithubWrite(store, commentTask, redactor, async () => {}, gh.apiUrl);
  // Comment write succeeds:
  const postComment = await commentWrite({ method: 'POST', path: '/issues/7/comments', body: { body: 'ci failed' }, key: 'k-comment' });
  assert.equal(postComment.error, undefined, JSON.stringify(postComment));
  assert.equal(postComment.status, 201, JSON.stringify(postComment));
  // Creating an Issue requires 'issue' tier -> REFUSED with github_write_tier_insufficient!
  const postIssue = await commentWrite({ method: 'POST', path: '/issues', body: { title: 'escalate' }, key: 'k-issue' });
  assert.equal(postIssue.error, 'github_write_tier_insufficient');
  assert.equal(postIssue.tier, 'comment');
  assert.equal(postIssue.needed, 'issue');
  // Merging a PR requires 'merge' tier -> REFUSED even though project ceiling is 'merge' and manager role has 'merge'!
  const mergePr = await commentWrite({ method: 'PUT', path: '/pulls/7/merge', body: { sha: 'a'.repeat(40) }, key: 'k-merge' });
  assert.equal(mergePr.error, 'github_write_tier_insufficient');
  assert.equal(mergePr.tier, 'comment');
  assert.equal(mergePr.needed, 'merge');

  // Legacy writes:["github"] (without explicit permissions) defaults to 'issue' tier, NOT 'merge'!
  const legacySaved = await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'Legacy Github Write Trigger',
    event: 'workflow_run',
    actor_id: 'auto',
    filters: { workflow: 'legacy.yml' },
    guardrails: { cooldown_ms: 0 },
    task: { instruction: 'Legacy issue triage', writes: ['github'] },
  });
  assert.equal(legacySaved.trigger.spec.permissions.github_write_tier, 'issue');
  const legacyHit = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', {
    action: 'completed',
    workflow: { id: 2, name: 'Legacy', path: '.github/workflows/legacy.yml' },
    workflow_run: {
      id: 1002, name: 'Legacy', path: '.github/workflows/legacy.yml', run_number: 2, run_attempt: 1,
      head_branch: 'main', head_sha: 'b'.repeat(40), event: 'push', status: 'completed', conclusion: 'failure',
      html_url: 'https://github.com/openJiuwen-ai/DigitalMate/actions/runs/1002',
      created_at: '2026-12-26T01:05:00Z', updated_at: '2026-12-26T01:06:00Z',
    },
    sender: { id: 123, login: 'alice', type: 'User' },
  }, 'del-legacy-tier', { now: Date.parse('2026-12-26T01:07:00Z') });
  assert.equal(legacyHit.createdTaskIds.length, 1);
  const legacyTask = copyGet(store, 'SELECT * FROM tasks WHERE id=?', legacyHit.createdTaskIds[0]);
  assert.equal(await effectiveTaskGithubWriteTier(store, legacyTask), 'issue');
  const legacyWrite = taskGithubWrite(store, legacyTask, redactor, async () => {}, gh.apiUrl);
  assert.equal((await legacyWrite({ method: 'PUT', path: '/pulls/7/merge', body: { sha: 'b'.repeat(40) }, key: 'k-leg-merge' })).error, 'github_write_tier_insufficient');
  const legIssue = await legacyWrite({ method: 'POST', path: '/issues', body: { title: 'allowed' }, key: 'k-leg-issue' });
  assert.equal(legIssue.error, undefined, JSON.stringify(legIssue));
  assert.equal(legIssue.status, 201, JSON.stringify(legIssue));

  // 3. Controlled pull_request on deterministic task trigger: non-bot PR forbidden + single active dev lock + bot PR allowed!
  const devTrig = await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'CI Fail Auto Fix Bot PR',
    event: 'workflow_run',
    actor_id: 'auto',
    filters: { workflow: 'unit.yml', conclusions: ['failure'] },
    guardrails: { cooldown_ms: 0, concurrency: 5, max_runs_per_day: 20 },
    permissions: { github_write_tier: 'issue', capabilities: ['pull_request'] },
    task: { instruction: 'Fix failing unit test on bot PR.', target_mode: 'pull_request', writes: ['pull_request'] },
  });
  assert.ok(devTrig.trigger.spec.permissions.capabilities.includes('pull_request'));

  // PR #50 is NOT a bot PR (no bot_pull_requests row) -> skipped_auth (non_bot_pr_write_forbidden)!
  const nonBotPr = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', {
    action: 'completed',
    workflow: { id: 3, name: 'Unit', path: '.github/workflows/unit.yml' },
    workflow_run: {
      id: 1003, name: 'Unit', path: '.github/workflows/unit.yml', run_number: 3, run_attempt: 1,
      head_branch: 'human/feat', head_sha: 'c'.repeat(40), event: 'pull_request', status: 'completed', conclusion: 'failure',
      pull_requests: [{ number: 50 }],
      html_url: 'https://github.com/openJiuwen-ai/DigitalMate/actions/runs/1003',
      created_at: '2026-12-26T01:10:00Z', updated_at: '2026-12-26T01:11:00Z',
    },
    sender: { id: 123, login: 'alice', type: 'User' },
  }, 'del-nonbot-pr', { now: Date.parse('2026-12-26T01:12:00Z') });
  assert.equal(nonBotPr.createdTaskIds.length, 0);
  assert.equal(nonBotPr.skipped[0].status, 'skipped_auth');
  assert.equal(nonBotPr.skipped[0].reason, 'non_bot_pr_write_forbidden');

  // Register PR #51 as an open bot PR -> first trigger succeeds, second concurrent firing skips with skipped_dev_active!
  await store.pg.sql`
    INSERT INTO bot_pull_requests(repository_id, number, pr_id, author_id, head_repository_id, branch, sha, source_task_id)
    VALUES('repo-1', 51, 'pr-51', '77777', 'repo-1', 'bot/pr-51', ${'d'.repeat(40)}, 't-seed-51')
  `;
  await store.pg.sql`
    INSERT INTO bot_pr_states(repository_id, number, state, head_sha, updated_at)
    VALUES('repo-1', 51, 'open', ${'d'.repeat(40)}, '2026-12-26T00:00:00Z')
  `;
  const botPr1 = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', {
    action: 'completed',
    workflow: { id: 3, name: 'Unit', path: '.github/workflows/unit.yml' },
    workflow_run: {
      id: 1004, name: 'Unit', path: '.github/workflows/unit.yml', run_number: 4, run_attempt: 1,
      head_branch: 'bot/pr-51', head_sha: 'd'.repeat(40), event: 'pull_request', status: 'completed', conclusion: 'failure',
      pull_requests: [{ number: 51 }],
      html_url: 'https://github.com/openJiuwen-ai/DigitalMate/actions/runs/1004',
      created_at: '2026-12-26T01:15:00Z', updated_at: '2026-12-26T01:16:00Z',
    },
    sender: { id: 123, login: 'alice', type: 'User' },
  }, 'del-bot-pr-1', { now: Date.parse('2026-12-26T01:17:00Z') });
  assert.equal(botPr1.createdTaskIds.length, 1);

  const botPr2 = await evaluateWebhookEventTriggers(store, 'repo-1', 'workflow_run', {
    action: 'completed',
    workflow: { id: 3, name: 'Unit', path: '.github/workflows/unit.yml' },
    workflow_run: {
      id: 1005, name: 'Unit', path: '.github/workflows/unit.yml', run_number: 5, run_attempt: 1,
      head_branch: 'bot/pr-51', head_sha: 'd'.repeat(40), event: 'pull_request', status: 'completed', conclusion: 'failure',
      pull_requests: [{ number: 51 }],
      html_url: 'https://github.com/openJiuwen-ai/DigitalMate/actions/runs/1005',
      created_at: '2026-12-26T01:18:00Z', updated_at: '2026-12-26T01:19:00Z',
    },
    sender: { id: 123, login: 'alice', type: 'User' },
  }, 'del-bot-pr-2', { now: Date.parse('2026-12-26T01:20:00Z') });
  assert.equal(botPr2.createdTaskIds.length, 0);
  assert.equal(botPr2.skipped[0].status, 'skipped_dev_active');

  // Verify `.github/workflows/` redline remains blocked on github_write even for a task with develop/merge tier!
  const botPrTask = copyGet(store, 'SELECT * FROM tasks WHERE id=?', botPr1.createdTaskIds[0]);
  await setGrant(store, botPrTask, ['github'], 'user:u-admin', 'test', { githubWriteTier: 'merge' });
  const wfBlocked = await taskGithubWrite(store, botPrTask, redactor, async () => {}, gh.apiUrl)({
    method: 'PUT',
    path: '/contents/.github/workflows/ci.yml',
    body: { message: 'evil', content: 'eA==' },
    key: 'k-wf-redline',
  });
  assert.equal(wfBlocked.error, 'github_workflow_write_forbidden');
});

test('M1 LLM event dispatch create_task maps task_type to minimum default permissions, allows narrowing, refuses cross-class escalation, and persists github_write_tier', async t => {
  const { store } = await createFixture(t, 'merge');
  const evSeq = await recordEvent(store, {
    repositoryId: 'repo-1',
    key: 'issue:42:opened',
    type: 'issue.opened',
    source: 'github',
    summary: 'Issue #42 opened',
    facts: { issue: { number: 42, title: 'Need triage' } },
    object: { type: 'issue', number: 42 },
    delivery: 'del-disp-1',
    options: [{ id: 'reply', work: 'reply', title: 'Reply', spec: { type: 'generic', number: 42 } }],
  });
  const [evRow] = await store.pg.sql`SELECT * FROM dispatch_events WHERE repository_id = 'repo-1' AND event_key = 'issue:42:opened' ORDER BY seq DESC LIMIT 1`;
  assert.ok(evRow, `expected dispatch_events row for seq=${evSeq}`);
  const ctx = await dispatchContext(store, evRow);

  // 1. research -> defaults to tier='none', writes=[]
  const researchDec = await checkDecision(store, ctx, {
    decision: 'create',
    task_type: 'research',
    reason: 'Research the question.',
  });
  assert.equal(researchDec.github_write_tier, 'none');
  assert.deepEqual(researchDec.writes, []);

  // 2. triage narrowed to 'comment' -> succeeds and persists github_write_tier='comment' in task_write_grants!
  const triageNarrow = await checkDecision(store, ctx, {
    decision: 'create',
    task_type: 'triage',
    github_write_tier: 'comment',
    reason: 'Reply only on issue #42.',
  });
  assert.equal(triageNarrow.github_write_tier, 'comment');
  assert.deepEqual(triageNarrow.writes, ['github']);
  const claimedEvRow = await claimDispatchEvent(store, [], Date.now() + 60_000);
  assert.ok(claimedEvRow && String(claimedEvRow.id) === String(evRow.id));
  const applied = await applyDecision(store, claimedEvRow, triageNarrow, String(claimedEvRow.lease));
  assert.equal(applied.created.length, 1);
  const grantRow = await grantedPermission(store, applied.created[0]);
  assert.equal(grantRow.github_write_tier, 'comment');
  assert.equal(await effectiveTaskGithubWriteTier(store, copyGet(store, 'SELECT * FROM tasks WHERE id=?', applied.created[0])), 'comment');

  // 3. Cross-class escalation (research requesting pull_request OR triage requesting merge) is refused!
  await assert.rejects(
    () => checkDecision(store, ctx, {
      decision: 'create',
      task_type: 'research',
      writes: ['pull_request'],
      reason: 'Escalate research to dev',
    }),
    err => err.code === 'dispatch_task_type_escalation_forbidden',
  );
  await assert.rejects(
    () => checkDecision(store, ctx, {
      decision: 'create',
      task_type: 'triage',
      github_write_tier: 'merge',
      reason: 'Escalate triage to merge',
    }),
    err => err.code === 'dispatch_task_type_escalation_forbidden',
  );
});

test('M1 supports status & check_run triggers, 4 action_modes (ignore/dispatch_ai/script/task), PR Gate SHA-locked auto-merge (0 LLM), and zero-write 7-day dry-run', async t => {
  const headSha = 'e'.repeat(40);
  const { store, adminActor } = await createFixture(t, 'merge', { autoMergePolicy: 'allow_all' });
  const gh = await startMockGithub(t, { headSha, prNumber: 7 });
  const now = Date.parse('2026-12-26T04:00:00Z');

  // 1. action_mode: 'ignore' on check_run
  await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'Ignore Docs Check',
    event: 'check_run',
    action_mode: 'ignore',
    actor_id: 'auto',
    filters: { check_name: 'docs-*', conclusions: ['neutral', 'skipped'] },
    guardrails: { cooldown_ms: 0 },
  });
  const ignoreOut = await evaluateWebhookEventTriggers(store, 'repo-1', 'check_run', {
    action: 'completed',
    check_run: {
      id: 2001, name: 'docs-preview', status: 'completed', conclusion: 'neutral',
      head_sha: headSha, check_suite: { head_branch: 'main' }, pull_requests: [],
      html_url: 'https://github.com/openJiuwen-ai/DigitalMate/runs/2001',
    },
    sender: { id: 10, login: 'github-actions[bot]' },
  }, 'del-cr-ignore', { now, githubUrl: gh.apiUrl });
  assert.equal(ignoreOut.matched, 1);
  assert.equal(ignoreOut.createdTaskIds.length, 0);
  assert.equal(ignoreOut.skipped[0].status, 'ignored');

  // 2. action_mode: 'dispatch_ai' on check_run
  await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'Unit Check Failure -> Manager AI',
    event: 'check_run',
    action_mode: 'dispatch_ai',
    actor_id: 'auto',
    filters: { check_name: 'unit*', conclusions: ['failure'], branch: 'feat/*' },
    guardrails: { cooldown_ms: 0 },
    dispatch_ai: { instruction: 'Inspect failing unit check and decide next step.' },
  });
  const dispOut = await evaluateWebhookEventTriggers(store, 'repo-1', 'check_run', {
    action: 'completed',
    check_run: {
      id: 2002, name: 'unit-linux', status: 'completed', conclusion: 'failure',
      head_sha: headSha, check_suite: { head_branch: 'feat/demo' }, pull_requests: [{ number: 7 }],
      html_url: 'https://github.com/openJiuwen-ai/DigitalMate/runs/2002',
    },
    sender: { id: 10, login: 'github-actions[bot]' },
  }, 'del-cr-disp', { now: now + 1000, githubUrl: gh.apiUrl });
  assert.equal(dispOut.matched, 1);
  assert.equal(dispOut.createdTaskIds.length, 0);
  const dispRuns = (await listEventTriggerRuns(store, 'repo-1', { limit: 10 })).runs;
  const dispRun = dispRuns.find(r => r.status === 'dispatched_ai');
  assert.ok(dispRun?.dispatch_event_id, 'dispatch_ai exit must enqueue a dispatch_events row');
  const dispEv = copyGet(store, 'SELECT * FROM dispatch_events WHERE id=?', dispRun.dispatch_event_id);
  assert.equal(dispEv.object_number, 7);

  // 3. action_mode: 'script' on status ('Gate / Merge' -> success) executes DigitalMate SHA-locked PR auto-merge with 0 LLM / 0 tasks!
  const mergeScript = `
    async function run(event, ctx) {
      if (event.data.state !== 'success') return { outcome: 'skip', summary: 'not green' };
      const sha = event.data.sha;
      const prs = await ctx.github.read('/commits/' + sha + '/pulls');
      if (!prs.ok) return { outcome: 'escalate', reason: 'list_pulls_failed:' + prs.error };
      const openPr = (prs.data || []).find(p => p.state === 'open' && !p.draft);
      if (!openPr) return { outcome: 'skip', summary: 'no open PR for sha' };
      const detail = await ctx.github.read('/pulls/' + openPr.number);
      if (!detail.ok) return { outcome: 'escalate', reason: 'get_pr_failed:' + detail.error };
      if (detail.data.head.sha !== sha) return { outcome: 'skip', summary: 'sha moved' };
      const merged = await ctx.github.write({
        method: 'PUT',
        path: '/pulls/' + openPr.number + '/merge',
        body: { sha, merge_method: 'squash' },
        key: 'gate-merge:' + openPr.number + ':' + sha,
      });
      if (!merged.ok) return { outcome: 'escalate', reason: 'merge_failed:' + merged.error };
      return { outcome: 'done', summary: 'Auto-merged PR #' + openPr.number + ' @ ' + sha.slice(0, 7) };
    }
  `;
  const scriptTrig = await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'DigitalMate Gate / Merge Auto-Merge',
    event: 'status',
    action_mode: 'script',
    actor_id: 'auto',
    filters: { context: 'Gate / Merge', states: ['success'] },
    permissions: { github_write_tier: 'merge', capabilities: [] },
    guardrails: { cooldown_ms: 0, max_runs_per_day: 50 },
    script: { code: mergeScript, self_heal_mode: 'auto_apply', max_auto_heals_per_day: 3, fallback_role: 'dev' },
  });
  assert.equal(scriptTrig.trigger.script_revision, 1);

  const statusPayload = {
    id: 3001,
    context: 'Gate / Merge',
    state: 'success',
    description: 'All required checks passed',
    sha: headSha,
    branches: [{ name: 'bot/fix-7' }],
    target_url: 'https://ci.example/3001',
    sender: { id: 99, login: 'gate-bot' },
    created_at: '2026-12-26T04:01:00Z',
    updated_at: '2026-12-26T04:01:00Z',
  };
  const mergeOut = await evaluateWebhookEventTriggers(store, 'repo-1', 'status', statusPayload, 'del-status-merge', {
    now: now + 2000,
    githubUrl: gh.apiUrl,
  });
  assert.equal(mergeOut.matched, 1);
  assert.equal(mergeOut.createdTaskIds.length, 0, 'happy-path script must NOT create an LLM task');
  const mergeCall = gh.requests.find(r => r.method === 'PUT' && r.path === '/repos/openJiuwen-ai/DigitalMate/pulls/7/merge');
  assert.ok(mergeCall, 'expected real PUT /pulls/7/merge call');
  assert.equal(mergeCall.body.sha, headSha);

  // Audited in github_writes with actor.kind === 'script' and trigger_id!
  const [writeLedger] = await store.pg.sql`SELECT * FROM github_writes WHERE repository_id = 'repo-1' AND method = 'PUT' ORDER BY created_at DESC LIMIT 1`;
  assert.ok(writeLedger);
  assert.equal(writeLedger.state, 'sent');
  assert.match(String(writeLedger.scope), new RegExp(`^event_trigger:${scriptTrig.trigger.id}:`));
  const auditActor = JSON.parse(String(writeLedger.actor || '{}'));
  assert.equal(auditActor.kind, 'script');
  assert.equal(auditActor.trigger_id, scriptTrig.trigger.id);

  // Verify 7-day action_script dry-run sends ZERO write HTTP calls and reports planned_writes!
  await store.pg.sql`
    INSERT INTO channel_event_feed (event_key, project_id, event_type, dedup_key, payload, created_at)
    VALUES (
      'ev-feed-status-1',
      'repo-1',
      'status',
      'status:3002',
      ${JSON.stringify({
        repository: 'openJiuwen-ai/DigitalMate',
        event_type: 'status',
        status_id: 3002,
        context: 'Gate / Merge',
        state: 'success',
        sha: headSha,
        branches: ['bot/fix-7'],
      })},
      ${Date.now() - 60_000}
    )
  `;
  const writesBeforeDryRun = gh.requests.filter(r => r.method !== 'GET').length;
  const dryPreview = await previewEventTriggerScript(store, 'repo-1', {
    event: 'status',
    action_mode: 'script',
    filters: { context: 'Gate / Merge', states: ['success'] },
    permissions: { github_write_tier: 'merge', capabilities: [] },
    script: { code: mergeScript },
    window_days: 7,
  }, Date.now, { githubUrl: gh.apiUrl });
  assert.equal(gh.requests.filter(r => r.method !== 'GET').length, writesBeforeDryRun, 'dry-run must perform ZERO write HTTP calls');
  assert.ok(dryPreview.action_script_counts.done >= 1, JSON.stringify(dryPreview));
  assert.ok(dryPreview.samples.some(s => s.planned_writes?.some(w => w.method === 'PUT' && w.path === '/pulls/7/merge' && w.allowed === true)));

  // Verify describe_automation_script_sdk management query works as single source of truth!
  const sdkDoc = await runEventTriggerManagementQuery(store, adminActor, 'describe_automation_script_sdk', 'repo-1', {}, 'rev-1');
  assert.equal(sdkDoc.sdk_version, '1');
  assert.ok(sdkDoc.templates.some(tpl => tpl.id === 'pr_gate_auto_merge'));
});

test('M1 script failure creates direct dev fallback task with write_receipts deduplication, enforces 5 anti-escalation hard boundaries in automation_script_assist, and supports one-click rollback', async t => {
  const headSha = 'f'.repeat(40);
  const { store, adminActor } = await createFixture(t, 'merge');
  const gh = await startMockGithub(t, { headSha, prNumber: 7 });
  const now = Date.now();

  // Buggy v1 script: posts one comment (which persists into github_writes!) and then throws on null property.
  const buggyScript = [
    'async function run(event, ctx) {',
    '  const c = await ctx.github.write({',
    '    method: "POST",',
    '    path: "/issues/7/comments",',
    '    body: { body: "Starting automated check for " + event.data.sha.slice(0, 7) },',
    '    key: "comment-start:" + event.data.sha,',
    '  });',
    '  if (!c.ok) return { outcome: "escalate", reason: c.error };',
    '  if (event.data.description === "TRIGGER_BUG") {',
    '    const missing = null;',
    '    return { outcome: "done", summary: missing.label };',
    '  }',
    '  return { outcome: "skip", reason: "healthy event" };',
    '}',
  ].join('\n');

  const saved = await saveEventTrigger(store, adminActor, 'repo-1', {
    name: 'Comment Then Check Script',
    event: 'status',
    action_mode: 'script',
    actor_id: 'auto',
    filters: { context: 'Gate / Check', states: ['success'] },
    permissions: { github_write_tier: 'comment', capabilities: [] },
    max_script_error_escalations_per_day: 1,
    guardrails: { cooldown_ms: 0, max_runs_per_day: 20, concurrency: 5 },
    script: { code: buggyScript, self_heal_mode: 'auto_apply', max_auto_heals_per_day: 1, fallback_role: 'dev' },
  }, () => now);
  const triggerId = saved.trigger.id;

  // Seed one healthy historical sample in channel_event_feed for 7-day regression gate!
  await store.pg.sql`
    INSERT INTO channel_event_feed (event_key, project_id, event_type, dedup_key, payload, created_at)
    VALUES (
      'ev-feed-healthy-1',
      'repo-1',
      'status',
      'status:4000',
      ${JSON.stringify({
        repository: 'openJiuwen-ai/DigitalMate',
        event_type: 'status',
        status_id: 4000,
        context: 'Gate / Check',
        state: 'success',
        description: 'HEALTHY',
        sha: headSha,
        branches: ['main'],
      })},
      ${Date.now() - 120_000}
    )
  `;

  // 1. Trigger buggy script -> creates direct dev fallback task with write_receipts + strictly inherited 'comment' tier!
  const failOut = await evaluateWebhookEventTriggers(store, 'repo-1', 'status', {
    id: 4001, context: 'Gate / Check', state: 'success', description: 'TRIGGER_BUG',
    sha: headSha, branches: [{ name: 'main' }], sender: { id: 99, login: 'gate-bot' },
  }, 'del-fb-1', { now, githubUrl: gh.apiUrl });
  assert.equal(failOut.createdTaskIds.length, 1);
  const fbTask = copyGet(store, 'SELECT * FROM tasks WHERE id=?', failOut.createdTaskIds[0]);
  const fbInput = taskInput(store, fbTask.input);
  assert.equal(fbInput.source_rule_id, triggerId);
  assert.equal(fbInput.direct_executor_role, 'dev');
  assert.equal(fbInput.script_fallback_context.error_code, 'runtime_error', JSON.stringify(fbInput.script_fallback_context));
  assert.ok(
    typeof fbInput.script_fallback_context.error_line === 'number' && fbInput.script_fallback_context.error_line >= 9 && fbInput.script_fallback_context.error_line <= 11,
    `unexpected error_line=${fbInput.script_fallback_context.error_line} msg=${fbInput.script_fallback_context.error_message} stack=${fbInput.script_fallback_context.error_stack}`,
  );
  assert.equal(fbInput.script_fallback_context.write_receipts.length, 1, 'must inject write_receipts from github_writes ledger');
  assert.equal(fbInput.script_fallback_context.write_receipts[0].method, 'POST');
  assert.equal(fbInput.script_fallback_context.write_receipts[0].path, '/issues/7/comments');
  assert.equal(await effectiveTaskGithubWriteTier(store, fbTask), 'comment', 'fallback task must strictly inherit rule permission without escalation');

  // 2. Identical error fingerprint folds (skipped_script_error_folded)!
  const foldedOut = await evaluateWebhookEventTriggers(store, 'repo-1', 'status', {
    id: 4002, context: 'Gate / Check', state: 'success', description: 'TRIGGER_BUG',
    sha: '1'.repeat(40), branches: [{ name: 'main' }], sender: { id: 99, login: 'gate-bot' },
  }, 'del-fb-2', { now: now + 1000, githubUrl: gh.apiUrl });
  assert.equal(foldedOut.createdTaskIds.length, 0);
  assert.equal(foldedOut.skipped[0].status, 'skipped_script_error_folded');

  // 3. automation_script_assist 5 Anti-Escalation Hard Boundaries:
  // Boundary 1: Non-fallback task cannot call automation_script_assist.
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t-normal','repo-1','task.request','running','Normal','{}')");
  const unauth = await executeAutomationScriptAssist({
    store,
    task: copyGet(store, "SELECT * FROM tasks WHERE id='t-normal'"),
    args: { script: 'async function run() { return { outcome: "skip", summary: "x" }; }', summary: 'hijack', expected_revision: 1 },
    githubUrl: gh.apiUrl,
  });
  assert.equal(unauth.ok, false);
  assert.equal(unauth.error, 'script_assist_not_authorized');

  // Boundary 2: Physical field whitelist rejects permissions/filters/guardrails/rule_id!
  const extraField = await executeAutomationScriptAssist({
    store,
    task: fbTask,
    args: {
      script: 'async function run() { return { outcome: "done", summary: "fixed" }; }',
      summary: 'Try escalate',
      expected_revision: 1,
      permissions: { github_write_tier: 'merge', capabilities: [] },
    },
    githubUrl: gh.apiUrl,
  });
  assert.equal(extraField.ok, false);
  assert.equal(extraField.error, 'script_assist_forbidden_field');

  // Boundary 3a: Failed event replay must turn green (still buggy script is rejected!).
  const stillRed = await executeAutomationScriptAssist({
    store,
    task: fbTask,
    args: { script: buggyScript, summary: 'No actual fix', expected_revision: 1 },
    githubUrl: gh.apiUrl,
  });
  assert.equal(stillRed.ok, false);
  assert.equal(stillRed.error, 'script_assist_failed_event_not_green');

  // Boundary 3b: Historical 7-day dry-run regression gate rejects fix that breaks healthy historical events!
  const breaksHistory = await executeAutomationScriptAssist({
    store,
    task: fbTask,
    args: {
      script: `
        async function run(event, ctx) {
          if (event.data.description === 'HEALTHY') throw new Error('broke healthy sample!');
          return { outcome: 'done', summary: 'fixed only failing event' };
        }
      `,
      summary: 'Regresses healthy sample',
      expected_revision: 1,
    },
    githubUrl: gh.apiUrl,
  });
  assert.equal(breaksHistory.ok, false);
  assert.equal(breaksHistory.error, 'script_assist_historical_regression');

  // Boundary 4: Valid fix passes both gates, commits v1 -> v2 under auto_apply, preserves permissions/filters/guardrails verbatim!
  const fixedScript = [
    'async function run(event, ctx) {',
    '  const c = await ctx.github.write({',
    '    method: "POST",',
    '    path: "/issues/7/comments",',
    '    body: { body: "Checked " + event.data.sha.slice(0, 7) },',
    '    key: "comment-start:" + event.data.sha,',
    '  });',
    '  if (!c.ok) return { outcome: "escalate", reason: c.error };',
    '  return { outcome: "done", summary: "Handled " + (event.data.description || "ok") };',
    '}',
  ].join('\n');
  const [beforeRow] = await store.pg.sql`SELECT spec, github_write_tier FROM project_event_triggers WHERE id = ${triggerId}`;
  const applied = await executeAutomationScriptAssist({
    store,
    task: fbTask,
    args: { script: fixedScript, summary: 'Guard null description safely', expected_revision: 1 },
    githubUrl: gh.apiUrl,
    now: () => now + 5000,
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.applied, true);
  assert.equal(applied.script_revision, 2);
  assert.equal(applied.self_heal_notification?.mode, 'auto_apply');
  assert.equal(applied.self_heal_notification?.permissions_unchanged, true);
  assert.equal(applied.self_heal_notification?.console_path, '#/projects/repo-1/automation');
  assert.match(applied.self_heal_notification?.summary_zh || '', /v1 → v2/);

  // Verify persisted script_self_heal_notification is readable for task completion & Feishu direct templates!
  const { readTaskScriptSelfHealNotification } = await import('../../../../dist/triggers/script-assist.js');
  const { renderDirectTemplatePayload } = await import('../../../../dist/schedules/direct-template.js');
  const persistedHeal = await readTaskScriptSelfHealNotification(store, fbTask.id);
  assert.equal(persistedHeal?.mode, 'auto_apply');
  assert.equal(persistedHeal?.script_revision, 2);
  const directPayload = renderDirectTemplatePayload({
    repo: 'acme/app',
    projectId: 'repo-1',
    subscriptionId: 'sub-1',
    subscriptionName: '脚本自愈通知',
    eventType: 'task.completed',
    incident: `task:${fbTask.id}`,
    timezone: 'Asia/Shanghai',
    origin: 'https://console.example.test',
    events: [{
      sequence: 1,
      type: 'task.completed',
      at: now + 5000,
      evidence: {
        task_id: fbTask.id,
        summary: '已处理失败事件并完成脚本自愈',
        script_self_heal: persistedHeal,
      },
    }],
  });
  assert.match(directPayload.text, /v1 → v2/);
  assert.match(directPayload.text, /规则权限（未变更）/);
  assert.match(JSON.stringify(directPayload.card), /v1 → v2/);
  assert.match(JSON.stringify(directPayload.card), /规则权限（未变更）/);

  const [afterRow] = await store.pg.sql`SELECT spec, github_write_tier, script_revision FROM project_event_triggers WHERE id = ${triggerId}`;
  assert.equal(Number(afterRow.script_revision), 2);
  assert.equal(afterRow.github_write_tier, beforeRow.github_write_tier);
  assert.deepEqual(JSON.parse(String(afterRow.spec)).permissions, JSON.parse(String(beforeRow.spec)).permissions);
  assert.deepEqual(JSON.parse(String(afterRow.spec)).filters, JSON.parse(String(beforeRow.spec)).filters);
  assert.deepEqual(JSON.parse(String(afterRow.spec)).guardrails, JSON.parse(String(beforeRow.spec)).guardrails);

  // Daily auto-heal cap (max_auto_heals_per_day = 1) blocks a second auto-apply on the same UTC day!
  const dailyCapHit = await executeAutomationScriptAssist({
    store,
    task: fbTask,
    args: { script: fixedScript + '\n// v3', summary: 'Second auto heal same day', expected_revision: 2 },
    githubUrl: gh.apiUrl,
    now: () => now + 6000,
  });
  assert.equal(dailyCapHit.ok, false);
  assert.equal(dailyCapHit.error, 'script_auto_heal_daily_limit_reached');

  // Verify persisted daily_limit_reached notification is readable from task_logs and rendered in Feishu direct template!
  const dailyLimitHeal = await readTaskScriptSelfHealNotification(store, fbTask.id, 'https://console.example.test');
  assert.equal(dailyLimitHeal?.mode, 'daily_limit_reached');
  assert.equal(dailyLimitHeal?.console_url, 'https://console.example.test/#/projects/repo-1/automation');
  assert.match(dailyLimitHeal?.summary_zh || '', /已达今日自动自愈上限/);
  const limitDirect = renderDirectTemplatePayload({
    repo: 'acme/app',
    projectId: 'repo-1',
    subscriptionId: 'sub-1',
    subscriptionName: '脚本自愈上限通知',
    eventType: 'task.completed',
    incident: `task:${fbTask.id}:limit`,
    timezone: 'Asia/Shanghai',
    origin: 'https://console.example.test',
    events: [{
      sequence: 1,
      type: 'task.completed',
      at: now + 6000,
      evidence: {
        task_id: fbTask.id,
        summary: '脚本自愈达到每日上限',
        script_self_heal: dailyLimitHeal,
      },
    }],
  });
  assert.match(limitDirect.text, /已达今日自动自愈上限/);
  assert.match(limitDirect.text, /规则权限（未变更）/);

  // 4. propose_only mode stores status='proposed' without mutating live script, then human approves via applyEventTriggerScriptProposal!
  const liveSpec = JSON.parse(afterRow.spec);
  liveSpec.script.self_heal_mode = 'propose_only';
  await store.pg.sql`
    UPDATE project_event_triggers
       SET script_self_heal_mode = 'propose_only', spec = ${JSON.stringify(liveSpec)}
     WHERE id = ${triggerId}
  `;
  const proposed = await executeAutomationScriptAssist({
    store,
    task: fbTask,
    args: { script: fixedScript + '\n// proposed v3', summary: 'Proposed refinement', expected_revision: 2 },
    githubUrl: gh.apiUrl,
    now: () => now + 7000,
  });
  assert.equal(proposed.ok, true, JSON.stringify(proposed));
  assert.equal(proposed.applied, false);
  assert.equal(proposed.mode, 'propose_only');
  assert.ok(proposed.revision_id);
  assert.equal(Number((await store.pg.sql`SELECT script_revision FROM project_event_triggers WHERE id = ${triggerId}`)[0].script_revision), 2);
  const persistedProposal = await readTaskScriptSelfHealNotification(store, fbTask.id);
  assert.equal(persistedProposal?.mode, 'propose_only');
  assert.equal(persistedProposal?.revision_id, proposed.revision_id);

  const approvedProposal = await applyEventTriggerScriptProposal(store, adminActor, 'repo-1', {
    id: triggerId,
    revision_id: proposed.revision_id,
    reason: 'Approved by maintainer',
  }, () => now + 9000);
  assert.equal(approvedProposal.script_revision, 3);
  // After human approval, reading task self-heal notification must return `proposal_applied` (v2 -> v3), never stale `propose_only`!
  const persistedApplied = await readTaskScriptSelfHealNotification(store, fbTask.id, 'https://console.example.test');
  assert.equal(persistedApplied?.mode, 'proposal_applied');
  assert.equal(persistedApplied?.previous_script_revision, 2);
  assert.equal(persistedApplied?.script_revision, 3);
  assert.equal(persistedApplied?.console_url, 'https://console.example.test/#/projects/repo-1/automation');

  // 5. One-click rollback back to v1 creates v4 (source_kind='rollback') while keeping permissions/filters/guardrails untouched!
  const rolledBack = await rollbackEventTriggerScript(store, adminActor, 'repo-1', {
    id: triggerId,
    target_script_revision: 1,
    reason: 'Emergency rollback to v1',
  }, () => now + 10_000);
  assert.equal(rolledBack.rolled_back_to, 1);
  assert.equal(rolledBack.script_revision, 4);

  const revs = await listEventTriggerScriptRevisions(store, 'repo-1', triggerId);
  assert.ok(revs.revisions.length >= 4);
  assert.equal(revs.revisions[0].source_kind, 'rollback');
  assert.equal(revs.revisions[0].script_revision, 4);
  assert.equal(revs.revisions[0].script, buggyScript);
  assert.equal(
    (await listEventTriggers(store, 'repo-1')).triggers.find(tr => tr.id === triggerId).script_revision,
    4,
  );
});
