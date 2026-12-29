import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { Workspace } from '../../../../dist/agent/workspace.js';
import { GitHub } from '../../../../dist/github/client.js';
import { Publisher } from '../../../../dist/github/publisher.js';
import { pushBranchFromWorkspace } from '../../../../dist/tasks/git-push.js';
import { scanBlobStreaming } from '../../../../dist/github/git-push.js';
import { grantedTaskWrite } from '../../../../dist/tasks/github-write.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { traceEvent } from '../../../../dist/tasks/trace.js';
import { matchWebhookSubscriptions } from '../../../../dist/tasks/event-subscriptions.js';
import { continueDevelopmentTask } from '../../../../dist/review/continuation.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { git } from '../../../fixtures/git-server.mjs';
import { authorizeKnowledgeTask } from '../../../fixtures/knowledge-fixture.mjs';
import { workspace as runWorkspace } from '../../../../runner/workspace.mjs';
import { call, TINY_PNG, createRealGitHubFixture } from '../../../fixtures/controlled-git-push-pr-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';

test('Review hardening: fail-closed ancestry, stale closed PR never settled/reopened, post-push edits blocked, short-secret >=8 filter, and streaming cross-chunk scan', { timeout: 240000 }, async t => {
  const fx = await createRealGitHubFixture(t);
  // Seed a prior closed PR #10 from task-old on deterministic branch bot/issue-40
  const closedPr = {
    id: 2010,
    number: 10,
    state: 'closed',
    draft: false,
    title: 'Closed by human',
    body: 'old closed PR',
    html_url: 'https://github.invalid/fixture/repo/pull/10',
    head: { ref: 'bot/issue-40', sha: fx.mainSha, repo: { id: 101 } },
    base: { ref: 'main', sha: fx.mainSha },
    user: { id: 999, login: 'fixture-bot' },
    mergeable: false,
    mergeable_state: 'dirty',
  };
  fx.state.prs.push(closedPr);
  fx.state.nextPr = 11;
  await seed(fx.store, "INSERT INTO bot_branches(repository_id,branch,task_id) VALUES('101','bot/issue-40','task-old')");
  await seed(fx.store, "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',10,'2010','999','101','bot/issue-40',?,'task-old',0)", fx.mainSha);
  await seed(fx.store, "INSERT INTO bot_pr_states(repository_id,number,state,draft,base_ref,base_sha,head_sha,mergeable,mergeable_state,title,html_url,updated_at) VALUES('101',10,'closed',0,'main',?,?,0,'dirty','Closed by human','https://github.invalid/fixture/repo/pull/10','now')", fx.mainSha, fx.mainSha);

  // 1. Drive real runRequest (TaskEngine): reclaim bot/issue-40, push, make a post-push tracked edit -> submit_report MUST refuse unpushed_workspace_changes,
  //    then revert tracked edit and call submit_report WITHOUT POST /pulls -> MUST NOT settle as pr_opened pointing to closed PR #10!
  let devTurn = 0;
  let sawUnpushedError = false;
  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    const tools = (body.tools ?? []).map(x => x.function.name);
    const msgs = body.messages ?? [];
    const toolMsgs = msgs.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return { raw: m.content }; } });
    let message;
    if (tools.includes('submit_acceptance')) {
      message = call('submit_acceptance', { pass: true, issues: [] });
    } else if (tools.includes('delegate_role')) {
      const delegated = toolMsgs.find(r => typeof r.result_ref === 'string');
      message = delegated
        ? call('nominate_delivery', { result_ref: delegated.result_ref })
        : call('delegate_role', { role: 'dev', purpose: 'Fix calc.mjs on reclaimed bot/issue-40', refs: [] });
    } else {
      devTurn++;
      if (msgs.some(m => m.role === 'tool' && String(m.content || '').includes('unpushed_workspace_changes'))) {
        sawUnpushedError = true;
      }
      if (devTurn === 1) {
        message = call('run_command', {
          command: "printf 'export const add = (a, b) => a + b;\\n' > calc.mjs && git add calc.mjs && git commit -m 'fix: issue 40'",
        });
      } else if (devTurn === 2) {
        message = call('push_bot_branch', { summary: 'Fix add for issue 40' });
      } else if (devTurn === 3) {
        // Post-push tracked edit (uncommitted) that MUST NOT be silently dropped on submit_report
        message = call('run_command', {
          command: "printf 'export const add = (a, b) => a + b + 0;\\n' > calc.mjs",
        });
      } else if (devTurn === 4) {
        message = call('submit_report', {
          summary: 'Attempt submit with unpushed tracked edits',
          artifacts: [],
        });
      } else if (devTurn === 5) {
        // Revert unintended post-push tracked edit
        message = call('run_command', { command: 'git checkout -- calc.mjs' });
      } else {
        // Finish with submit_report WITHOUT opening a new PR (only closed PR #10 exists on bot/issue-40)
        message = call('submit_report', {
          summary: 'Pushed branch without opening a new PR after closed PR #10',
          artifacts: [],
        });
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 5, completion_tokens: 3 } }));
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => new Promise(r => { model.close(r); model.closeAllConnections(); }));

  await seed(fx.store,
    'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)',
    'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'fixture',
    fx.store.secrets.seal({ value: 'model-key' }, 'model:m'), 'now',
  );
  await seed(fx.store, "UPDATE policies SET model_id='m' WHERE repository_id='101'");

  const engine = new TaskEngine(fx.store, fx.computer, fx.apiUrl, fx.gitCache);
  t.after(() => engine.close());
  const commands = new TaskCommands(fx.store);
  const operator = { id: 'op', role: 'project_admin', repositories: ['101'] };
  const taskId = (await commands.api(operator, 'POST', new URL('http://local/api/tasks'), {
    repository_id: '101',
    request: 'Fix Issue #40',
    target: { type: 'issue', number: 40 },
    writes: ['pull_request'],
    contract: { goal: 'Fix add(2, 3) === 5', scope: ['calc.mjs'], criteria: ['node --test passes'], endpoint: 'reviewable_pull_request' },
  })).id;
  await seed(fx.store, "UPDATE tasks SET status='running',claim_token='claim' WHERE id=?", taskId);
  await seed(fx.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','claim','now')", taskId);
  await authorizeKnowledgeTask(fx.store, taskId);

  await engine.run(taskId, 'claim');

  const settled = copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  assert.equal(sawUnpushedError, true, 'submit_report after post-push tracked edits must be rejected with unpushed_workspace_changes');
  assert.notEqual(settled.status, 'pr_opened', 'reclaimed branch with only a closed PR must NEVER settle as pr_opened');
  assert.equal(settled.status, 'completed', JSON.stringify({ status: settled.status, error: settled.error_code }));
  const settledRes = JSON.parse(settled.result || '{}');
  assert.equal(settledRes.delivery, 'report');
  assert.equal(settledRes.pr_number, undefined);
  const skipEvents = copyAll(fx.store, "SELECT data FROM task_history WHERE task_id=? AND type='pr_settlement_skipped' ORDER BY id", taskId).map(r => JSON.parse(r.data));
  assert.equal(skipEvents.length, 1, 'declined PR settlement must explicitly record pr_settlement_skipped');
  assert.equal(skipEvents[0].reason, 'pr_not_found');
  assert.equal(skipEvents[0].branch, 'bot/issue-40');

  // 2. Direct pushBranchFromWorkspace checks:
  //    (a) Stale input.bot_pr snapshot MUST NOT overwrite live closed bot_pr_states
  //    (b) already_up_to_date MUST report commit_ancestry_verified: false
  //    (c) Short <8-char secret in redactor MUST NOT falsely block code pushes
  //    (d) Orphan history with no resolvable baseline commit MUST fail closed (baseline_ancestry_unverifiable)
  const task2Id = (await commands.api(operator, 'POST', new URL('http://local/api/tasks'), {
    repository_id: '101',
    request: 'Direct hardening checks',
    target: { type: 'issue', number: 40 },
    writes: ['pull_request'],
    contract: { goal: 'Verify push hardening', scope: ['calc.mjs'], criteria: ['node --test passes'], endpoint: 'reviewable_pull_request' },
  })).id;
  const env = await fx.computer.call('PUT', '/v1/projects/101');
  const wsId = randomBytes(24).toString('hex');
  await seed(fx.store, "UPDATE tasks SET status='running',claim_token='claim2',generation=?,workspace_id=?,head_sha=? WHERE id=?", env.generation, wsId, fx.mainSha, task2Id);
  await seed(fx.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','claim2','now')", task2Id);
  const task2 = copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', task2Id);

  const redactor = new Redactor();
  const workspace = new Workspace(fx.store, fx.computer, task2, redactor, async () => {}, () => {});
  const github = new GitHub(fx.store, copyGet(fx.store, "SELECT * FROM repositories WHERE id='101'"), redactor, async () => {}, fx.apiUrl);
  await github.connect(true);
  const mirror = await fx.gitCache.open('101', { url: fx.cloneUrl, token: github.token, commits: [fx.mainSha], refs: ['refs/heads/main'] });
  const snap = await workspace.bind(github, fx.mainSha, mirror, [], 'write');
  const staleTaskInput = {
    ...JSON.parse(task2.input || '{}'),
    target: { type: 'issue', number: 40 },
    base_branch: 'main',
    default_branch: 'main',
    snapshot_sha: fx.mainSha,
    workspace_base_head_sha: fx.mainSha,
    snapshot_files: snap.files,
    // Stale open snapshot taken before human closed PR #10
    bot_pr: { number: 10, state: 'open', draft: false, title: 'Stale open title', html_url: 'https://github.invalid/fixture/repo/pull/10', head: { ref: 'bot/issue-40', sha: fx.mainSha }, base: { ref: 'main', sha: fx.mainSha }, mergeable: true, mergeable_state: 'clean' },
  };
  await seed(fx.store, 'UPDATE tasks SET input=? WHERE id=?', JSON.stringify(staleTaskInput), task2Id);
  task2.input = JSON.stringify(staleTaskInput);

  const runCmd = cmd => workspace.call('cmd:' + randomBytes(6).toString('hex'), { type: 'workspace_command', command: cmd });
  const commitOut = await runCmd("printf 'export const add = (a, b) => a + b; // bar42\\n' > calc.mjs && git add calc.mjs && git commit -m 'fix: second commit'");
  assert.equal(commitOut.exit_code, 0, JSON.stringify(commitOut));
  // Register a short (< 8 char) value that actually appears in calc.mjs; must NOT falsely block push.
  redactor.addExact('bar42');

  const push2 = await pushBranchFromWorkspace({
    store: fx.store, task: task2, input: staleTaskInput, workspace, redactor, guard: async () => {}, log: () => {},
    apiUrl: fx.apiUrl, gitCache: fx.gitCache, budgetRole: 'dev', args: { force_with_lease: true }, execution: 'exec-stale', skipGates: true,
  });
  assert.equal(push2.ok, true, JSON.stringify(push2));
  assert.equal(push2.commit_ancestry_verified, true);
  assert.equal(push2.existing_pr_number, null, 'live closed PR #10 must not be reported as active existing_pr_number');
  assert.equal(push2.closed_pr_number, 10);
  const stateAfterPush = copyGet(fx.store, "SELECT state,title FROM bot_pr_states WHERE repository_id='101' AND number=10");
  assert.equal(stateAfterPush?.state, 'closed', 'stale input.bot_pr must NEVER revert live closed bot_pr_states back to open');
  assert.equal(stateAfterPush?.title, 'Closed by human');

  // Repeating push on same HEAD hits already_up_to_date AND proves baseline ancestry in the control-plane mirror!
  const upToDate = await pushBranchFromWorkspace({
    store: fx.store, task: task2, input: staleTaskInput, workspace, redactor, guard: async () => {}, log: () => {},
    apiUrl: fx.apiUrl, gitCache: fx.gitCache, budgetRole: 'dev', args: {}, execution: 'exec-stale-2', skipGates: true,
  });
  assert.equal(upToDate.ok, true, JSON.stringify(upToDate));
  assert.equal(upToDate.already_up_to_date, true);
  assert.equal(upToDate.commit_ancestry_verified, true, 'already_up_to_date must verify baseline ancestry in the control-plane mirror');
  assert.ok(Array.isArray(upToDate._pushed_files) && upToDate._pushed_files.some(f => f.path === 'calc.mjs'));

  // Without gitCache (ancestry unprovable), already_up_to_date fails closed with baseline_ancestry_unverifiable
  const upToDateNoCache = await pushBranchFromWorkspace({
    store: fx.store, task: task2, input: staleTaskInput, workspace, redactor, guard: async () => {}, log: () => {},
    apiUrl: fx.apiUrl, gitCache: undefined, budgetRole: 'dev', args: {}, execution: 'exec-stale-nocache', skipGates: true,
  });
  assert.equal(upToDateNoCache.error, 'baseline_ancestry_unverifiable', JSON.stringify(upToDateNoCache));

  // Fail-closed baseline ancestry: orphan commit with NO gitCache (baseline unresolvable in staging repo) MUST be refused!
  await runCmd("git checkout --orphan orphan-branch && printf 'export const add = (a, b) => a + b;\\n' > calc.mjs && git add calc.mjs && git commit -m 'orphan commit'");
  const orphanInput = { ...staleTaskInput, bot_pr: undefined };
  const orphanPush = await pushBranchFromWorkspace({
    store: fx.store, task: task2, input: orphanInput, workspace, redactor, guard: async () => {}, log: () => {},
    apiUrl: fx.apiUrl, gitCache: undefined, budgetRole: 'dev', args: { branch: 'bot/orphan-test' }, execution: 'exec-orphan', skipGates: true,
  });
  assert.equal(orphanPush.error, 'baseline_ancestry_unverifiable', JSON.stringify(orphanPush));
  assert.equal(fx.readRef('bot/orphan-test'), null, 'orphan commit with unverifiable baseline must never be pushed');

  // 3. Streaming blob scan detects a registered secret straddling the 64 KiB pipe chunk boundary without loading full file as text
  const boundarySecret = 'boundary-secret-token-9876543210';
  const bigBuf = Buffer.concat([Buffer.alloc(65530, 0x61), Buffer.from(boundarySecret), Buffer.alloc(70000, 0x62)]);
  const bigFile = join(fx.root, 'big-blob.bin');
  writeFileSync(bigFile, bigBuf);
  const writtenBigSha = git(fx.bareDir, 'hash-object', '-w', bigFile);
  const streamRes = await scanBlobStreaming(fx.bareDir, writtenBigSha, bigBuf.length, {
    needles: [Buffer.from(boundarySecret)],
    maxTextBytes: 1024, // force streaming-only path (smaller than bigBuf.length)
    checkPrivateKey: true,
    checkConflictMarkers: true,
  });
  assert.equal(streamRes.secretHit, true, 'streaming blob scan must detect secret straddling chunk boundaries');
});

test('Resumed runRequest hitting already_up_to_date with untracked workspace media settles pr_opened without HEAD drift or workspace_changed', { timeout: 240000 }, async t => {
  const fx = await createRealGitHubFixture(t);
  await fx.store.settings.set('onboarding.public', { origin: 'https://bot.example.test' });

  let executionPhase = 1;
  let exec1DevStep = 0;
  let exec2DevStep = 0;
  let committedSha = null;
  let exec2PushResult = null;
  let qaRuns = 0;

  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    const tools = (body.tools ?? []).map(x => x.function.name);
    const msgs = body.messages ?? [];
    const toolMsgs = msgs.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return { raw: m.content }; } });
    let message;

    if (tools.includes('submit_acceptance')) {
      qaRuns++;
      message = call('submit_acceptance', { pass: true, issues: [] });
    } else if (tools.includes('delegate_role')) {
      const delegated = toolMsgs.find(r => typeof r.result_ref === 'string');
      message = delegated
        ? call('nominate_delivery', { result_ref: delegated.result_ref })
        : call('delegate_role', { role: 'dev', purpose: 'Commit, push, open PR, and settle', refs: [] });
    } else if (executionPhase === 1) {
      exec1DevStep++;
      if (exec1DevStep === 1) {
        const b64 = TINY_PNG.toString('base64');
        message = call('run_command', {
          command: `printf 'export const add = (a, b) => a + b;\\n' > calc.mjs && mkdir -p .tmp && node -e "require('fs').writeFileSync('.tmp/proof.png', Buffer.from('${b64}', 'base64'))" && git add calc.mjs && git commit -m "fix: resume test" && git rev-parse HEAD`,
        });
      } else if (exec1DevStep === 2) {
        committedSha = String(toolMsgs.at(-1)?.output || '').trim().split('\n').at(-1).trim();
        message = call('push_bot_branch', { summary: 'Fix add for issue 50' });
      } else if (exec1DevStep === 3) {
        message = call('github_write', {
          method: 'POST',
          path: '/pulls',
          body: {
            title: 'fix: issue 50',
            head: 'bot/issue-50',
            base: 'main',
            body: `Fixes #50 at \`${committedSha}\`\n\n![Proof](workspace:.tmp/proof.png)`,
          },
          media: ['.tmp/proof.png'],
          key: 'open-pr-50',
        });
      } else {
        // Simulate immediate unretried interruption BEFORE submit_report completes (401 avoids 503 retry backoff)
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'simulated worker crash before submit_report' } }));
        return;
      }
    } else {
      exec2DevStep++;
      if (exec2DevStep === 1) {
        // Fresh execution with empty pushSession re-calls push_bot_branch on already-pushed HEAD while .tmp/proof.png stays untracked!
        message = call('push_bot_branch', { summary: 'Re-verify already pushed commit for issue 50' });
      } else {
        exec2PushResult = toolMsgs.at(-1);
        message = call('submit_report', {
          summary: `Verified PR #10 on bot/issue-50 at ${committedSha}.`,
          artifacts: [{ path: 'calc.mjs', description: 'Fixed add()' }],
        });
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 5, completion_tokens: 3 } }));
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => new Promise(r => { model.close(r); model.closeAllConnections(); }));

  await seed(fx.store,
    'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)',
    'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'fixture',
    fx.store.secrets.seal({ value: 'model-key' }, 'model:m'), 'now',
  );
  await seed(fx.store, "UPDATE policies SET model_id='m' WHERE repository_id='101'");

  const commands = new TaskCommands(fx.store);
  const operator = { id: 'op', role: 'project_admin', repositories: ['101'] };
  const id = (await commands.api(operator, 'POST', new URL('http://local/api/tasks'), {
    repository_id: '101',
    request: 'Fix Issue #50',
    target: { type: 'issue', number: 50 },
    writes: ['pull_request'],
    contract: { goal: 'Fix add(2, 3) === 5', scope: ['calc.mjs'], criteria: ['node --test passes'], endpoint: 'reviewable_pull_request' },
  })).id;
  await seed(fx.store, "UPDATE tasks SET status='running',claim_token='claim-1' WHERE id=?", id);
  await seed(fx.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','claim-1','now')", id);
  await authorizeKnowledgeTask(fx.store, id);

  // Execution 1: commits, pushes, opens PR #10, then interrupts before submit_report
  const engine1 = new TaskEngine(fx.store, fx.computer, fx.apiUrl, fx.gitCache);
  t.after(() => engine1.close());
  await engine1.run(id, 'claim-1');
  const afterExec1 = copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', id);
  assert.notEqual(afterExec1.status, 'pr_opened', 'execution 1 interrupted before submit_report');
  assert.equal(fx.readRef('bot/issue-50'), committedSha);
  assert.equal(fx.state.prs.length, 1);

  // Execution 2: brand-new TaskEngine & runRequest (fresh empty pushSession) resumes the task
  executionPhase = 2;
  await seed(fx.store, "UPDATE tasks SET status='running',phase='model',claim_token='claim-2',error_code=NULL WHERE id=?", id);
  await seed(fx.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','claim-2','now')", id);
  const engine2 = new TaskEngine(fx.store, fx.computer, fx.apiUrl, fx.gitCache);
  t.after(() => engine2.close());
  await engine2.run(id, 'claim-2');

  assert.ok(exec2PushResult, 'execution 2 must have received push_bot_branch result');
  assert.equal(exec2PushResult.ok, true, JSON.stringify(exec2PushResult));
  assert.equal(exec2PushResult.already_up_to_date, true);
  assert.equal(exec2PushResult.commit_ancestry_verified, true, 'already_up_to_date on resumed execution must prove baseline ancestry');
  assert.equal(exec2PushResult.existing_pr_number, 10);

  const finalTask = copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', id);
  assert.equal(finalTask.status, 'pr_opened', JSON.stringify({ status: finalTask.status, error: finalTask.error_code, detail: finalTask.error_detail }));
  const finalResult = JSON.parse(finalTask.result || '{}');
  assert.equal(finalResult.delivery, 'pull_request');
  assert.equal(finalResult.pr_number, 10);
  assert.equal(finalResult.sha, committedSha);
  assert.equal(qaRuns, 1, `resumed execution must reuse durable push-gate QA receipt from branch_pushed history (qaRuns=${qaRuns})`);
  const allHistory = [];
  for (let offset = 0; offset !== null;) {
    const page = await new TaskRecords(fx.store).tool(id, 'read_task_history', { offset, limit: 20 });
    allHistory.push(...page.observations);
    offset = page.next_offset;
  }
  assert.ok(allHistory.some(o => o.type === 'branch_pushed'), 'read_task_history must expose branch_pushed');
  assert.ok(allHistory.some(o => o.type === 'pr_written' && o.data.number === 10), 'read_task_history must expose pr_written');
});

test('#1543 end-to-end: push_bot_branch -> POST /pulls -> subscribe_event (waiting_event) -> webhook wakeup -> resumed submit_report settles pr_opened, reuses QA, preserves unpushed_workspace_changes guard, and updates Issue progress without bot-needs-human', { timeout: 240000 }, async t => {
  const fx = await createRealGitHubFixture(t);

  let phase = 1;
  let run1DevStep = 0;
  let run2DevStep = 0;
  let committedSha = null;
  let qaRuns = 0;
  let sawUnpushedAfterResume = false;
  let managerFactsOnResume = null;
  let devFactsOnResume = null;
  let milestoneReported = false;

  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    const tools = (body.tools ?? []).map(x => x.function.name);
    const msgs = body.messages ?? [];
    const toolMsgs = msgs.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return { raw: m.content }; } });
    const latestUser = msgs.filter(m => m.role === 'user').at(-1)?.content || '';
    const parsedPrompt = (() => { try { return JSON.parse(latestUser); } catch { return {}; } })();
    let message;

    if (tools.includes('submit_acceptance')) {
      qaRuns++;
      message = call('submit_acceptance', { pass: true, issues: [] });
    } else if (tools.includes('delegate_role')) {
      if (phase === 2 && !managerFactsOnResume) {
        managerFactsOnResume = parsedPrompt.current_state?.facts ?? null;
      }
      const delegated = toolMsgs.find(r => typeof r.result_ref === 'string');
      message = delegated
        ? (milestoneReported
          ? call('nominate_delivery', { result_ref: delegated.result_ref })
          : (() => { milestoneReported = true; return call('report_development_milestone', { milestone: 'completed', delivery_status: 'complete', changes: ['Fixed add() for issue #60'], tests: ['node --test passed'] }); })())
        : call('delegate_role', { role: 'dev', purpose: phase === 1 ? 'Implement fix, push, open PR, wait for CI' : 'CI passed; verify and finish', refs: [] });
    } else if (phase === 1) {
      run1DevStep++;
      if (run1DevStep === 1) {
        message = call('run_command', {
          command: "printf 'export const add = (a, b) => a + b;\\n' > calc.mjs && git add calc.mjs && git commit -m 'fix: issue 60' && git rev-parse HEAD",
        });
      } else if (run1DevStep === 2) {
        committedSha = String(toolMsgs.at(-1)?.output || '').trim().split('\n').at(-1).trim();
        message = call('push_bot_branch', { test_command: 'node --test', summary: 'Fix add() for issue #60.' });
      } else if (run1DevStep === 3) {
        message = call('github_write', {
          method: 'POST',
          path: '/pulls',
          body: {
            title: 'fix: sum operands in add()',
            head: 'bot/issue-60',
            base: 'main',
            body: `Fixes #60 at \`${committedSha}\`.`,
          },
          key: 'open-pr-60',
        });
      } else {
        // Suspend task via subscribe_event to wait for CI (mirrors sciencediscovery#1827)
        message = call('subscribe_event', {
          events: ['workflow_run'],
          branch: 'bot/issue-60',
          head_sha: committedSha,
          note: 'Wait for CI workflow_run on PR #10 before concluding.',
          timeout_seconds: 600,
        });
      }
    } else {
      if (!devFactsOnResume) {
        devFactsOnResume = parsedPrompt.task_facts ?? null;
      }
      if (msgs.some(m => m.role === 'tool' && String(m.content || '').includes('unpushed_workspace_changes'))) {
        sawUnpushedAfterResume = true;
      }
      run2DevStep++;
      if (run2DevStep === 1) {
        // Make a tracked edit after resume to prove durable branch_pushed STILL enforces unpushed_workspace_changes guard!
        message = call('run_command', { command: "printf 'export const add = (a, b) => a + b + 0;\\n' > calc.mjs" });
      } else if (run2DevStep === 2) {
        message = call('submit_report', {
          summary: 'Attempt report with unpushed post-resume edit',
          artifacts: [{ path: 'calc.mjs', description: 'calc' }],
        });
      } else if (run2DevStep === 3) {
        // Discard unintended edit and settle directly via submit_report WITHOUT re-calling push_bot_branch or POST /pulls!
        message = call('run_command', { command: 'git checkout -- calc.mjs' });
      } else {
        message = call('submit_report', {
          summary: `CI passed on PR #10 (bot/issue-60 @ ${committedSha}).`,
          artifacts: [{ path: 'calc.mjs', description: 'Fixed add()' }],
        });
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => new Promise(r => { model.close(r); model.closeAllConnections(); }));

  await seed(fx.store,
    'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)',
    'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'fixture',
    fx.store.secrets.seal({ value: 'model-key' }, 'model:m'), 'now',
  );
  await seed(fx.store, "UPDATE policies SET model_id='m' WHERE repository_id='101'");

  const commands = new TaskCommands(fx.store);
  const operator = { id: 'op', role: 'project_admin', repositories: ['101'] };
  const taskId = (await commands.api(operator, 'POST', new URL('http://local/api/tasks'), {
    repository_id: '101',
    request: 'Fix Issue #60',
    target: { type: 'issue', number: 60 },
    writes: ['pull_request'],
    contract: { goal: 'Fix add(2, 3) === 5', scope: ['calc.mjs'], criteria: ['node --test passes'], endpoint: 'reviewable_pull_request' },
  })).id;
  await seed(fx.store, "UPDATE tasks SET status='running',claim_token='claim-r1' WHERE id=?", taskId);
  await seed(fx.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','claim-r1','now')", taskId);
  await authorizeKnowledgeTask(fx.store, taskId);

  // Execution 1: commits, pushes, opens PR #10, and parks in waiting_event
  const engine1 = new TaskEngine(fx.store, fx.computer, fx.apiUrl, fx.gitCache);
  t.after(() => engine1.close());
  await engine1.run(taskId, 'claim-r1');

  const waiting = copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  assert.equal(waiting.status, 'waiting_event', JSON.stringify({ status: waiting.status, error: waiting.error_code }));
  assert.equal(fx.state.prs.length, 1);
  assert.equal(fx.state.prs[0].number, 10);
  // During waiting_event, Issue #60 stays in development (bot-developing on, NO bot-needs-human)
  assert.ok(fx.state.labels.some(l => l.number === 60 && l.labels.includes('bot-developing')));
  assert.ok(!fx.state.labels.some(l => l.number === 60 && l.labels.includes('bot-needs-human')));

  // Webhook arrives: workflow_run.completed success wakes the task and writes event_woken to task_history
  const wakeRes = await matchWebhookSubscriptions(
    fx.store,
    '101',
    'workflow_run',
    {
      action: 'completed',
      workflow_run: {
        id: 88001,
        name: 'CI',
        path: '.github/workflows/ci.yml',
        status: 'completed',
        conclusion: 'success',
        head_branch: 'bot/issue-60',
        head_sha: committedSha,
      },
    },
    'deliv-ci-60',
  );
  assert.deepEqual(wakeRes.tasksWoken, [taskId]);
  assert.equal(copyGet(fx.store, 'SELECT status FROM tasks WHERE id=?', taskId)?.status, 'queued');

  // Execution 2: brand-new TaskEngine & runRequest (zero shared in-memory pushSession!)
  phase = 2;
  await seed(fx.store, "UPDATE tasks SET status='running',claim_token='claim-r2' WHERE id=?", taskId);
  await seed(fx.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','claim-r2','now')", taskId);
  const engine2 = new TaskEngine(fx.store, fx.computer, fx.apiUrl, fx.gitCache);
  t.after(() => engine2.close());
  await engine2.run(taskId, 'claim-r2');

  // Both Manager and Dev transparently received durable step history on resume!
  for (const [label, facts] of [['Manager', managerFactsOnResume], ['Dev', devFactsOnResume]]) {
    assert.ok(facts, `${label} must receive task facts on resumed run`);
    assert.equal(facts.last_push?.branch, 'bot/issue-60', `${label} must see last_push`);
    assert.equal(facts.last_push?.remote_sha, committedSha);
    assert.equal(facts.last_push?.qa_passed, true);
    assert.equal(facts.written_pr?.number, 10, `${label} must see written_pr`);
    const stepTypes = (facts.recent_steps || []).map(s => s.type);
    for (const expected of ['branch_pushed', 'pr_written', 'event_subscribed', 'event_woken']) {
      assert.ok(stepTypes.includes(expected), `${label} recent_steps must contain ${expected}, got ${JSON.stringify(stepTypes)}`);
    }
  }

  assert.equal(sawUnpushedAfterResume, true, 'resumed run must enforce unpushed_workspace_changes from durable branch_pushed');
  assert.equal(qaRuns, 1, 'resumed settlement must reuse push-gate QA verdict without duplicate QA run');

  const settled = copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  assert.equal(settled.status, 'pr_opened', JSON.stringify({ status: settled.status, error: settled.error_code }));
  const settledRes = JSON.parse(settled.result || '{}');
  assert.equal(settledRes.delivery, 'pull_request');
  assert.equal(settledRes.pr_number, 10);
  assert.equal(settledRes.pr_url, 'https://github.invalid/fixture/repo/pull/10');
  assert.equal(settledRes.branch, 'bot/issue-60');
  assert.equal(settledRes.sha, committedSha);

  // Issue #60 progress comment & labels accurately reflect opened PR #10 (NOT "Ended (no pull request)" / bot-needs-human!)
  const progressComment = fx.state.comments.find(c => c.issue === 60);
  assert.ok(progressComment, 'Issue #60 progress comment must exist');
  assert.match(progressComment.body, /Pull request #10 opened/);
  assert.doesNotMatch(progressComment.body, /Ended \(no pull request\)|已结束（未开出 PR）/);
  assert.ok(fx.state.labels.some(l => l.number === 60 && l.labels.includes('bot-developed')), 'must add bot-developed');
  assert.ok(fx.state.removedLabels.some(l => l.number === 60 && l.label === 'bot-developing'), 'must remove bot-developing');
  assert.ok(!fx.state.labels.some(l => l.number === 60 && l.labels.includes('bot-needs-human')), 'must NOT add bot-needs-human');

  // read_task_history exposes the full durable step trail across pages including delivery
  const allObs = [];
  for (let offset = 0; offset !== null;) {
    const page = await new TaskRecords(fx.store).tool(taskId, 'read_task_history', { offset, limit: 20 });
    allObs.push(...page.observations);
    offset = page.next_offset;
  }
  const histTypes = allObs.map(o => o.type);
  for (const expected of ['branch_pushed', 'pr_written', 'event_subscribed', 'event_woken', 'delivery']) {
    assert.ok(histTypes.includes(expected), `read_task_history must expose ${expected}, got ${JSON.stringify(histTypes)}`);
  }
});

test('#1543 edge cases: closed PR records pr_settlement_skipped(pr_closed), legacy Round 1 task without branch_pushed still settles pr_opened via bot_pull_requests, and Round 2+ no-push reply settles cleanly without false pr_settlement_skipped', { timeout: 240000 }, async t => {
  const fx = await createRealGitHubFixture(t);

  let scenario = 'closed-pr-run1';
  let step = 0;
  let committedSha = null;
  let qaRuns = 0;
  let round2MilestoneOffered = false;

  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    const tools = (body.tools ?? []).map(x => x.function.name);
    const msgs = body.messages ?? [];
    const toolMsgs = msgs.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return { raw: m.content }; } });
    let message;
    if (scenario === 'round2-no-push') round2MilestoneOffered ||= tools.includes('report_development_milestone');

    if (tools.includes('submit_acceptance')) {
      qaRuns++;
      message = call('submit_acceptance', { pass: true, issues: [] });
    } else if (tools.includes('delegate_role')) {
      const delegated = toolMsgs.find(r => typeof r.result_ref === 'string');
      message = delegated
        ? call('nominate_delivery', { result_ref: delegated.result_ref })
        : call('delegate_role', { role: 'dev', purpose: `Execute ${scenario}`, refs: [] });
    } else if (scenario === 'closed-pr-run1') {
      step++;
      if (step === 1) {
        message = call('run_command', {
          command: "printf 'export const add = (a, b) => a + b;\\n' > calc.mjs && git add calc.mjs && git commit -m 'fix: issue 61' && git rev-parse HEAD",
        });
      } else if (step === 2) {
        committedSha = String(toolMsgs.at(-1)?.output || '').trim().split('\n').at(-1).trim();
        message = call('push_bot_branch', { summary: 'Fix issue 61' });
      } else if (step === 3) {
        message = call('github_write', {
          method: 'POST',
          path: '/pulls',
          body: { title: 'fix: issue 61', head: 'bot/issue-61', base: 'main', body: `Fixes #61 at ${committedSha}` },
          key: 'open-pr-61',
        });
      } else {
        message = call('subscribe_event', { events: ['workflow_run'], branch: 'bot/issue-61', timeout_seconds: 600 });
      }
    } else if (scenario === 'closed-pr-run2') {
      message = call('submit_report', { summary: 'PR was closed externally before settlement.', artifacts: [] });
    } else if (scenario === 'legacy-run1') {
      step++;
      if (step === 1) {
        message = call('run_command', {
          command: "printf 'export const add = (a, b) => a + b;\\n' > calc.mjs && git add calc.mjs && git commit -m 'fix: issue 62' && git rev-parse HEAD",
        });
      } else if (step === 2) {
        committedSha = String(toolMsgs.at(-1)?.output || '').trim().split('\n').at(-1).trim();
        message = call('push_bot_branch', { summary: 'Fix issue 62' });
      } else if (step === 3) {
        message = call('github_write', {
          method: 'POST',
          path: '/pulls',
          body: { title: 'fix: issue 62', head: 'bot/issue-62', base: 'main', body: `Fixes #62 at ${committedSha}` },
          key: 'open-pr-62',
        });
      } else {
        message = call('subscribe_event', { events: ['workflow_run'], branch: 'bot/issue-62', timeout_seconds: 600 });
      }
    } else if (scenario === 'legacy-run2') {
      message = call('submit_report', { summary: 'Legacy task resumed after upgrade without branch_pushed row.', artifacts: [{ path: 'calc.mjs', description: 'Fixed add()' }] });
    } else if (scenario === 'round2-no-push') {
      message = call('submit_report', { summary: 'Answered reviewer question on PR #11 with no code changes needed.', artifacts: [] });
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => new Promise(r => { model.close(r); model.closeAllConnections(); }));

  await seed(fx.store,
    'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)',
    'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'fixture',
    fx.store.secrets.seal({ value: 'model-key' }, 'model:m'), 'now',
  );
  await seed(fx.store, "UPDATE policies SET model_id='m' WHERE repository_id='101'");

  const commands = new TaskCommands(fx.store);
  const operator = { id: 'op', role: 'project_admin', repositories: ['101'] };

  // --- Sub-case A: PR closed while task was suspended -> explicit pr_settlement_skipped(pr_closed) ---
  const tClosed = (await commands.api(operator, 'POST', new URL('http://local/api/tasks'), {
    repository_id: '101',
    request: 'Fix Issue #61',
    target: { type: 'issue', number: 61 },
    writes: ['pull_request'],
    contract: { goal: 'Fix add()', scope: ['calc.mjs'], criteria: ['pass'], endpoint: 'reviewable_pull_request' },
  })).id;
  await seed(fx.store, "UPDATE tasks SET status='running',claim_token='c61-1' WHERE id=?", tClosed);
  await seed(fx.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','c61-1','now')", tClosed);
  await authorizeKnowledgeTask(fx.store, tClosed);
  const e1 = new TaskEngine(fx.store, fx.computer, fx.apiUrl, fx.gitCache);
  t.after(() => e1.close());
  await e1.run(tClosed, 'c61-1');
  assert.equal(copyGet(fx.store, 'SELECT status FROM tasks WHERE id=?', tClosed)?.status, 'waiting_event');

  // Resume through the actual subscription transition. Changing status alone leaves a live
  // listener, which must defer delivery even if another trigger starts the task (#196).
  const wakeOnCI = async (id, issue) => {
    const wake = await matchWebhookSubscriptions(fx.store, '101', 'workflow_run', {
      action: 'completed',
      workflow_run: { id: 88000 + issue, name: 'CI', status: 'completed', conclusion: 'success',
        head_branch: `bot/issue-${issue}`, head_sha: committedSha },
    }, `deliv-ci-${issue}`);
    assert.deepEqual(wake.tasksWoken, [id]);
    assert.equal(copyGet(fx.store, 'SELECT status FROM tasks WHERE id=?', id)?.status, 'queued');
  };

  // Human closes PR #10 on GitHub before wakeup
  fx.state.prs.find(p => p.number === 10).state = 'closed';
  scenario = 'closed-pr-run2';
  await wakeOnCI(tClosed, 61);
  await seed(fx.store, "UPDATE tasks SET status='running',claim_token='c61-2' WHERE id=?", tClosed);
  await seed(fx.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','c61-2','now')", tClosed);
  const e2 = new TaskEngine(fx.store, fx.computer, fx.apiUrl, fx.gitCache);
  t.after(() => e2.close());
  await e2.run(tClosed, 'c61-2');

  const closedTask = copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', tClosed);
  assert.equal(closedTask.status, 'completed');
  const closedSkips = copyAll(fx.store, "SELECT data FROM task_history WHERE task_id=? AND type='pr_settlement_skipped'", tClosed).map(r => JSON.parse(r.data));
  assert.equal(closedSkips.length, 1);
  assert.equal(closedSkips[0].reason, 'pr_closed');
  assert.equal(closedSkips[0].pr_number, 10);

  // --- Sub-case B: Legacy Round 1 task upgraded mid-wait (no branch_pushed / pr_written rows, only bot_pull_requests + branch_confirmed) ---
  scenario = 'legacy-run1';
  step = 0;
  committedSha = null;
  const tLegacy = (await commands.api(operator, 'POST', new URL('http://local/api/tasks'), {
    repository_id: '101',
    request: 'Fix Issue #62',
    target: { type: 'issue', number: 62 },
    writes: ['pull_request'],
    contract: { goal: 'Fix add()', scope: ['calc.mjs'], criteria: ['pass'], endpoint: 'reviewable_pull_request' },
  })).id;
  await seed(fx.store, "UPDATE tasks SET status='running',claim_token='c62-1' WHERE id=?", tLegacy);
  await seed(fx.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','c62-1','now')", tLegacy);
  await authorizeKnowledgeTask(fx.store, tLegacy);
  const e3 = new TaskEngine(fx.store, fx.computer, fx.apiUrl, fx.gitCache);
  t.after(() => e3.close());
  await e3.run(tLegacy, 'c62-1');
  assert.equal(copyGet(fx.store, 'SELECT status FROM tasks WHERE id=?', tLegacy)?.status, 'waiting_event');

  // Delete branch_pushed & pr_written to simulate a legacy task pushed BEFORE #1543!
  await seed(fx.store, "DELETE FROM task_history WHERE task_id=? AND type IN ('branch_pushed','pr_written')", tLegacy);
  const qaBeforeLegacyResume = qaRuns;
  scenario = 'legacy-run2';
  await wakeOnCI(tLegacy, 62);
  await seed(fx.store, "UPDATE tasks SET status='running',claim_token='c62-2' WHERE id=?", tLegacy);
  await seed(fx.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','c62-2','now')", tLegacy);
  const e4 = new TaskEngine(fx.store, fx.computer, fx.apiUrl, fx.gitCache);
  t.after(() => e4.close());
  await e4.run(tLegacy, 'c62-2');

  const legacySettled = copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', tLegacy);
  assert.equal(legacySettled.status, 'pr_opened', JSON.stringify({ status: legacySettled.status, error: legacySettled.error_code }));
  const legacyRes = JSON.parse(legacySettled.result || '{}');
  assert.equal(legacyRes.pr_number, 11);
  assert.equal(legacyRes.branch, 'bot/issue-62');
  assert.equal(legacyRes.sha, committedSha);
  assert.equal(qaRuns, qaBeforeLegacyResume + 1, 'legacy resumed task without branch_pushed QA receipt must run fresh QA before settling');

  // --- Sub-case C: Round 2+ continuous bot PR task with NO new push -> settles cleanly as completed, NO false pr_settlement_skipped ---
  // Re-insert a Round 1 branch_pushed row before continuing to prove round_started_history_id isolates Round 2 from Round 1!
  await traceEvent(fx.store, tLegacy, 'branch_pushed', {
    branch: 'bot/issue-62',
    head_sha: committedSha,
    remote_sha: committedSha,
    tree_sha: 'a'.repeat(40),
    base_branch: 'main',
    base_sha: fx.mainSha,
    commits_pushed: 1,
    forced: false,
    workflow_files: [],
    test_command: null,
    validation: null,
    existing_pr_number: 11,
    existing_pr_url: 'https://github.invalid/fixture/repo/pull/11',
    commit_ancestry_verified: true,
    qa_verdict: null,
    qa_candidate_id: null,
    qa_policy_hash: null,
    round: 1,
  });
  await seed(fx.store, 'DELETE FROM task_claims WHERE task_id=?', tLegacy);
  assert.equal(await continueDevelopmentTask(fx.store, tLegacy, undefined, { trigger: { event: 'issue_comment', reason: 'question' } }, 'Answer reviewer question'), true);

  scenario = 'round2-no-push';
  await seed(fx.store, "UPDATE tasks SET status='running',claim_token='c62-r2' WHERE id=?", tLegacy);
  await seed(fx.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','c62-r2','now')", tLegacy);
  const e5 = new TaskEngine(fx.store, fx.computer, fx.apiUrl, fx.gitCache);
  t.after(() => e5.close());
  await e5.run(tLegacy, 'c62-r2');

  const round2Done = copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', tLegacy);
  assert.equal(round2Done.status, 'completed', JSON.stringify({ status: round2Done.status, error: round2Done.error_code }));
  assert.equal(JSON.parse(round2Done.result || '{}').delivery, 'report');
  assert.equal(round2MilestoneOffered, true, 'round > 1 Issue development must still be offered report_development_milestone');
  const round2Floor = JSON.parse(round2Done.input || '{}').round_started_history_id;
  const round2Skips = copyAll(fx.store, "SELECT id FROM task_history WHERE task_id=? AND id>? AND type='pr_settlement_skipped'", tLegacy, round2Floor);
  assert.equal(round2Skips.length, 0, 'Round 2+ no-push reply round must NOT emit false pr_settlement_skipped');
});
