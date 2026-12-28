import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { Redactor } from '../../../../dist/agent/common.js';
import { Workspace } from '../../../../dist/agent/workspace.js';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { setGrant } from '../../../../dist/tasks/grants.js';
import { roleApi } from '../../../../dist/roles/api.js';
import { runRequest } from '../../../../dist/tasks/request.js';
import { server as github } from '../../../fixtures/agent-server.mjs';
import '../../../fixtures/scripted-driver.mjs';
import { copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';

const call = (name, args) => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id: 'call_' + randomBytes(6).toString('hex'), type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});
const toolNames = body => (body.tools || []).map(t => t.function.name);
const countTool = (body, name) => toolNames(body).filter(n => n === name).length;
const receipts = body =>
  body.messages
    .filter(m => m.role === 'tool')
    .map(m => {
      const raw = typeof m.content === 'string' ? m.content : m.content.map(c => c.text ?? '').join('');
      try { return JSON.parse(raw); } catch { return { raw }; }
    });
const pass = {
  outcome: 'pass',
  reason: 'Verified report and authorized GitHub write.',
  gaps: [],
  residuals: [],
  core_complete: true,
  required_evidence_complete: true,
  acceptable_risk: true,
};

async function requestFixture(t, respond, { ceiling = 'issue' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bot-file-issues-write-'));
  const store = await openStore(':memory:', randomBytes(32));
  const manager = new LocalManager('101', root);
  let handlerError = null;
  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    try {
      const message = await respond(JSON.parse(raw));
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    } catch (error) {
      handlerError ??= error;
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: String(error?.message || error) } }));
    }
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  github.listen(0, '127.0.0.1');
  await once(github, 'listening');
  t.after(async () => {
    await manager.recover();
    for (const server of [model, github]) {
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    }
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + github.address().port;
  await fetch(url + '/fixture/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ github_token: 'fixture-github-token' }),
  });
  const issuesBefore = (await (await fetch(url + '/fixture/state')).json()).issues.length;
  const labelsBefore = (await (await fetch(url + '/fixture/state')).json()).labels.length;
  await seed(
    store,
    "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','bot_account',NULL,?,'now')",
    store.secrets.seal({ token: 'fixture-github-token' }, 'account:a'),
  );
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/project-101','10','a')");
  await seed(
    store,
    'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)',
    'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'fixture',
    store.secrets.seal({ value: 'fixture-model-key' }, 'model:m'), 'now',
  );
  await seed(store, "INSERT INTO policies(repository_id,model_id,enabled,capability_ceiling) VALUES('101','m',1,?)", ceiling);
  await roleApi(
    store,
    { id: 'owner', role: 'project_admin', repositories: ['101'] },
    'PUT',
    new URL('http://local/api/repositories/101/roles'),
    {
      expected_revision: 0,
      enabled: true,
      controller: { entries: { review: true, development: true, request: true } },
      roles: ['manager', 'dev', 'qa'].map(role_id => ({ role_id, harness_ref: { id: 'scripted' } })),
    },
  );
  const environment = await manager.call('PUT', '/v1/projects/101');

  const runTask = async ({ id = 't', input, contract, writes = null, githubWriteTier = undefined }) => {
    await seed(
      store,
      'INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id,claim_token,head_sha) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      id, '101', 'task.request', 'running', contract.goal,
      JSON.stringify({ ...input, contract }),
      1, environment.generation, randomBytes(24).toString('hex'), 'claim', 'a'.repeat(40),
    );
    await new TaskRecords(store).contract(id, contract);
    if (writes !== null) {
      await setGrant(
        store,
        { id, repository_id: '101' },
        writes,
        'service:trigger',
        'test grant',
        githubWriteTier !== undefined ? { githubWriteTier } : undefined,
      );
    }
    await seed(store, "INSERT INTO task_claims VALUES(?,'101','claim','now')", id);
    const task = copyGet(store, 'SELECT * FROM tasks WHERE id=?', id);
    const redactor = new Redactor();
    const guard = async () => {};
    const workspace = new Workspace(store, manager, task, redactor, guard, () => {});
    await workspace.call('init', { type: 'workspace_init' });
    await workspace.write('seed-write', 'README.md', Buffer.from('fixture'));
    assert.equal(
      (await workspace.call('seed-commit', {
        type: 'workspace_command',
        command: 'git init -q && git add README.md && git -c user.name=Fixture -c user.email=fixture@example.test commit -qm baseline',
        timeout_ms: 10000,
      })).exit_code,
      0,
    );
    await runRequest(store, manager, task, redactor, guard, () => {}, url + '/github');
    assert.ifError(handlerError);
    const state = await (await fetch(url + '/fixture/state')).json();
    return {
      task: copyGet(store, 'SELECT * FROM tasks WHERE id=?', id),
      createdIssues: state.issues.slice(issuesBefore),
      addedLabels: state.labels.slice(labelsBefore),
    };
  };

  return { store, runTask };
}

test('event_trigger with file_issues=true and writes=[github] flat-routes to dev with exactly one github_write and files Issues cleanly (#471)', { timeout: 90000 }, async t => {
  const devToolCounts = [];
  const f = await requestFixture(t, body => {
    const names = toolNames(body);
    if (names.includes('submit_acceptance')) return call('submit_acceptance', pass);
    assert.ok(!names.includes('delegate_role'), 'event_trigger report must flat-route to dev without a manager turn');
    devToolCounts.push(countTool(body, 'github_write'));
    const created = receipts(body).find(r => r?.number && r?.html_url);
    if (!created) {
      return call('github_write', {
        method: 'POST',
        path: '/issues',
        key: 'trigger-issue-1',
        body: { title: 'Nightly CI failure', body: 'Detected recurring workflow failure.' },
      });
    }
    return call('submit_report', { summary: `Filed issue #${created.number}`, artifacts: [], evidence: [], unknowns: [] });
  });

  const { task, createdIssues } = await f.runTask({
    input: {
      generic: true,
      request: 'Inspect CI failure and file an issue.',
      event_trigger_id: 'etr_1',
      file_issues: true,
    },
    contract: {
      goal: 'Inspect CI failure and file an issue.',
      scope: ['CI failure'],
      criteria: ['File an issue if failure is confirmed and submit a report.'],
      endpoint: 'report',
      source: { type: 'event_trigger', trigger_id: 'etr_1', trigger_name: 'CI watch', event: 'workflow_run', file_issues: true },
      completeness: 'explicit',
    },
    writes: ['github'],
    githubWriteTier: 'issue',
  });

  assert.equal(task.status, 'completed', `${task.status} ${task.error_code}`);
  assert.equal(task.error_code, null);
  assert.ok(devToolCounts.length >= 2 && devToolCounts.every(n => n === 1), `expected exactly one github_write per turn, got ${JSON.stringify(devToolCounts)}`);
  const entry = JSON.parse(copyGet(f.store, "SELECT data FROM task_history WHERE task_id='t' AND type='controller_entry' ORDER BY id DESC LIMIT 1").data);
  assert.equal(entry.execution_mode, 'flat_single_role');
  assert.equal(entry.flat_role, 'dev');
  const runRoles = copyAll(f.store, "SELECT role FROM task_runs WHERE task_id='t' ORDER BY rowid").map(r => r.role);
  assert.ok(runRoles.includes('dev') && !runRoles.includes('manager'), `expected flat dev without manager, got ${runRoles.join(',')}`);
  assert.equal(createdIssues.length, 1);
  assert.equal(createdIssues[0].title, 'Nightly CI failure');
});

test('generic schedule with file_issues=true delegates to dev with exactly one github_write, allows Issue creation even for read-only dev, and still blocks non-Issue writes (#471)', { timeout: 90000 }, async t => {
  const seenCounts = { manager: [], dev: [] };
  let labelRefusal = null;
  const f = await requestFixture(t, body => {
    const names = toolNames(body);
    if (names.includes('submit_acceptance')) return call('submit_acceptance', pass);
    if (names.includes('delegate_role')) {
      seenCounts.manager.push(countTool(body, 'github_write'));
      const ref = receipts(body).find(r => typeof r?.result_ref === 'string')?.result_ref;
      if (!ref) return call('delegate_role', { role: 'dev', purpose: 'Check nightly status and file an Issue if needed.', refs: [] });
      return call('nominate_delivery', { result_ref: ref });
    }
    seenCounts.dev.push(countTool(body, 'github_write'));
    const allReceipts = receipts(body);
    const refused = allReceipts.find(r => r?.error === 'github_write_tier_insufficient');
    if (refused) labelRefusal = refused;
    const created = allReceipts.find(r => r?.number && r?.html_url);
    if (!refused) {
      // Non-Issue write must still be refused when github_write_tier is unset and dev lacks role-level GitHub write.
      return call('github_write', {
        method: 'POST',
        path: '/issues/1/labels',
        key: 'schedule-label-blocked',
        body: { labels: ['triage'] },
      });
    }
    if (!created) {
      return call('github_write', {
        method: 'POST',
        path: '/issues',
        key: 'schedule-issue-1',
        body: { title: 'Scheduled audit issue', body: 'Opened by delegated dev under file_issues=true.' },
      });
    }
    return call('submit_report', { summary: `Filed issue #${created.number}`, artifacts: [], evidence: [], unknowns: [] });
  });

  const { task, createdIssues, addedLabels } = await f.runTask({
    input: {
      generic: true,
      request: 'Run nightly patrol and file Issues for regressions.',
      file_issues: true,
    },
    contract: {
      goal: 'Run nightly patrol and file Issues for regressions.',
      scope: ['Nightly patrol'],
      criteria: ['File an Issue when regression is detected and report findings.'],
      endpoint: 'report',
      source: { type: 'schedule', event_id: 'ev-sched-1', file_issues: true },
      completeness: 'explicit',
    },
    writes: ['github'],
  });

  assert.equal(task.status, 'completed', `${task.status} ${task.error_code}`);
  assert.ok(seenCounts.manager.length >= 1 && seenCounts.manager.every(n => n === 1), `manager counts=${JSON.stringify(seenCounts.manager)}`);
  assert.ok(seenCounts.dev.length >= 3 && seenCounts.dev.every(n => n === 1), `dev counts=${JSON.stringify(seenCounts.dev)}`);
  assert.ok(labelRefusal, 'non-Issue write (labels) must still be refused for read-only dev when github_write_tier is unset');
  assert.equal(addedLabels.length, 0);
  assert.equal(createdIssues.length, 1);
  assert.equal(createdIssues[0].title, 'Scheduled audit issue');
});

test('generic event_trigger with file_issues=true and writes=[] does not offer github_write (#471)', { timeout: 90000 }, async t => {
  const flatDevCounts = [];
  const f1 = await requestFixture(t, body => {
    const names = toolNames(body);
    if (names.includes('submit_acceptance')) return call('submit_acceptance', pass);
    flatDevCounts.push(countTool(body, 'github_write'));
    return call('submit_report', { summary: 'Reported without github write grant.', artifacts: [], evidence: [], unknowns: [] });
  });
  const r1 = await f1.runTask({
    input: {
      generic: true,
      request: 'Check event with file_issues=true but no github grant.',
      event_trigger_id: 'etr_no_grant',
      file_issues: true,
    },
    contract: {
      goal: 'Check event with file_issues=true but no github grant.',
      scope: ['Event check'],
      criteria: ['Deliver report'],
      endpoint: 'report',
      source: { type: 'event_trigger', trigger_id: 'etr_no_grant', file_issues: true },
      completeness: 'explicit',
    },
    writes: [],
    githubWriteTier: 'none',
  });
  assert.equal(r1.task.status, 'completed', `${r1.task.status} ${r1.task.error_code}`);
  assert.deepEqual(flatDevCounts, [0], 'file_issues=true must not bypass missing task_write_grants');
});

test('generic event_trigger with file_issues=true offers exactly one github_write to delegated dev after grant_writes adds github (#471)', { timeout: 90000 }, async t => {
  // After Manager grants github write dynamically, delegated dev receives exactly one github_write (never two).
  const delegatedDevCounts = [];
  const f2 = await requestFixture(t, body => {
    const names = toolNames(body);
    if (names.includes('submit_acceptance')) return call('submit_acceptance', pass);
    if (names.includes('delegate_role')) {
      const prompt = JSON.parse(body.messages[1].content);
      const allReceipts = receipts(body);
      const granted = allReceipts.find(r => Array.isArray(r?.writes) && r.writes.includes('github'));
      const ref = allReceipts.find(r => typeof r?.result_ref === 'string')?.result_ref;
      if (!granted) {
        return call('grant_writes', { task_id: prompt.task_id, writes: ['github'], reason: 'Allow filing confirmed regression Issue.' });
      }
      if (!ref) return call('delegate_role', { role: 'dev', purpose: 'File the regression Issue now.', refs: [] });
      return call('nominate_delivery', { result_ref: ref });
    }
    delegatedDevCounts.push(countTool(body, 'github_write'));
    const created = receipts(body).find(r => r?.number && r?.html_url);
    if (!created) {
      return call('github_write', {
        method: 'POST',
        path: '/issues',
        key: 'granted-issue-1',
        body: { title: 'Dynamically granted issue', body: 'Opened after grant_writes([github]).' },
      });
    }
    return call('submit_report', { summary: `Filed issue #${created.number}`, artifacts: [], evidence: [], unknowns: [] });
  });
  const r2 = await f2.runTask({
    input: {
      generic: true,
      request: 'Evaluate event and dynamically grant github write if needed.',
      event_trigger_id: 'etr_dynamic',
      flat_routing: false,
      file_issues: true,
    },
    contract: {
      goal: 'Evaluate event and dynamically grant github write if needed.',
      scope: ['Dynamic grant'],
      criteria: ['Deliver report'],
      endpoint: 'report',
      source: { type: 'event_trigger', trigger_id: 'etr_dynamic', file_issues: true },
      completeness: 'explicit',
    },
    writes: [],
  });
  assert.equal(r2.task.status, 'completed', `${r2.task.status} ${r2.task.error_code}`);
  assert.ok(delegatedDevCounts.length >= 2 && delegatedDevCounts.every(n => n === 1), `expected exactly one github_write after grant_writes, got ${JSON.stringify(delegatedDevCounts)}`);
  assert.equal(r2.createdIssues.length, 1);
  assert.equal(r2.createdIssues[0].title, 'Dynamically granted issue');
});

test('generic event_trigger with file_issues=false offers one github_write for non-Issue writes while refusing Issue creation (#471)', { timeout: 90000 }, async t => {
  const devToolCounts = [];
  let issueRefusal = null;
  const f = await requestFixture(t, body => {
    const names = toolNames(body);
    if (names.includes('submit_acceptance')) return call('submit_acceptance', pass);
    devToolCounts.push(countTool(body, 'github_write'));
    const allReceipts = receipts(body);
    const refused = allReceipts.find(r => r?.error === 'github_write_tier_insufficient');
    if (refused) issueRefusal = refused;
    const labeled = allReceipts.find(r => Array.isArray(r) || r?.status === 200);
    if (!refused) {
      return call('github_write', {
        method: 'POST',
        path: '/issues',
        key: 'denied-issue-1',
        body: { title: 'Should be blocked', body: 'file_issues=false denies Issue creation.' },
      });
    }
    if (!labeled) {
      return call('github_write', {
        method: 'POST',
        path: '/issues/1/labels',
        key: 'allowed-label-1',
        body: { labels: ['needs-triage'] },
      });
    }
    return call('submit_report', { summary: 'Labeled existing issue while respecting file_issues=false.', artifacts: [], evidence: [], unknowns: [] });
  });

  const { task, createdIssues, addedLabels } = await f.runTask({
    input: {
      generic: true,
      request: 'Triage CI event without filing new Issues.',
      event_trigger_id: 'etr_deny_issues',
      file_issues: false,
    },
    contract: {
      goal: 'Triage CI event without filing new Issues.',
      scope: ['CI triage'],
      criteria: ['Do not create Issues; report findings.'],
      endpoint: 'report',
      source: { type: 'event_trigger', trigger_id: 'etr_deny_issues', file_issues: false },
      completeness: 'explicit',
    },
    writes: ['github'],
    githubWriteTier: 'issue',
  });

  assert.equal(task.status, 'completed', `${task.status} ${task.error_code}`);
  assert.ok(devToolCounts.length >= 3 && devToolCounts.every(n => n === 1));
  assert.ok(issueRefusal, 'POST /issues must be refused when file_issues=false');
  assert.equal(createdIssues.length, 0);
  assert.equal(addedLabels.length, 1);
});

test('non-generic legacy scheduled check with file_issues=true keeps one githubWriteTool for Manager and stays valid when delegating to dev (#471)', { timeout: 90000 }, async t => {
  const allowCounts = { manager: [], dev: [] };
  const fAllow = await requestFixture(t, body => {
    const names = toolNames(body);
    if (names.includes('submit_acceptance')) return call('submit_acceptance', pass);
    if (names.includes('delegate_role')) {
      allowCounts.manager.push(countTool(body, 'github_write'));
      const allReceipts = receipts(body);
      const created = allReceipts.find(r => r?.number && r?.html_url);
      const ref = allReceipts.find(r => typeof r?.result_ref === 'string')?.result_ref;
      if (!created) {
        return call('github_write', {
          method: 'POST',
          path: '/issues',
          key: 'legacy-sched-issue-1',
          body: { title: 'Legacy scheduled issue', body: 'Filed by Manager on legacy scheduled check.' },
        });
      }
      if (!ref) return call('delegate_role', { role: 'dev', purpose: 'Summarize the check result.', refs: [] });
      return call('nominate_delivery', { result_ref: ref });
    }
    allowCounts.dev.push(countTool(body, 'github_write'));
    return call('submit_delivery', { summary: 'Legacy scheduled check finished.', artifacts: [], evidence: [], unknowns: [] });
  });
  const resAllow = await fAllow.runTask({
    input: {
      request: 'Legacy scheduled check with file_issues=true.',
      file_issues: true,
    },
    contract: {
      goal: 'Legacy scheduled check with file_issues=true.',
      scope: ['Legacy check'],
      criteria: ['File Issue when needed and submit report.'],
      endpoint: 'report',
      source: { type: 'schedule', event_id: 'ev-legacy-allow', file_issues: true },
      completeness: 'explicit',
    },
    writes: null,
  });
  assert.equal(resAllow.task.status, 'completed', `${resAllow.task.status} ${resAllow.task.error_code}`);
  assert.ok(allowCounts.manager.length >= 2 && allowCounts.manager.every(n => n === 1));
  assert.deepEqual(allowCounts.dev, [0]);
  assert.equal(resAllow.createdIssues.length, 1);
  assert.equal(resAllow.createdIssues[0].title, 'Legacy scheduled issue');
});

test('non-generic legacy scheduled check with file_issues=false omits githubWriteTool (#471)', { timeout: 90000 }, async t => {
  const denyCounts = [];
  const fDeny = await requestFixture(t, body => {
    const names = toolNames(body);
    if (names.includes('submit_acceptance')) return call('submit_acceptance', pass);
    denyCounts.push(countTool(body, 'github_write'));
    return call('submit_delivery', { summary: 'Legacy scheduled check finished without github_write.', artifacts: [], evidence: [], unknowns: [] });
  });
  const resDeny = await fDeny.runTask({
    input: {
      request: 'Legacy scheduled check with file_issues=false.',
      file_issues: false,
    },
    contract: {
      goal: 'Legacy scheduled check with file_issues=false.',
      scope: ['Legacy check'],
      criteria: ['Do not file Issues; submit report.'],
      endpoint: 'report',
      source: { type: 'schedule', event_id: 'ev-legacy-deny', file_issues: false },
      completeness: 'explicit',
    },
    writes: null,
  });
  assert.equal(resDeny.task.status, 'completed', `${resDeny.task.status} ${resDeny.task.error_code}`);
  assert.deepEqual(denyCounts, [0]);
});
