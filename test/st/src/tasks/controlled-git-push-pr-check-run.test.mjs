import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { Workspace } from '../../../../dist/agent/workspace.js';
import { GitHub } from '../../../../dist/github/client.js';
import { pushBranchFromWorkspace } from '../../../../dist/tasks/git-push.js';
import { grantedTaskWrite } from '../../../../dist/tasks/github-write.js';
import { readBotBranchQaPass } from '../../../../dist/review/repo.js';
import { queueWebhook } from '../../../../dist/review/queue.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { createRealGitHubFixture } from '../../../fixtures/controlled-git-push-pr-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

test('Bot PR launchpad/code-review Check Run timing: defers until PR opened or undrafted, enforces QA gate, isolates least-privilege token, handles stale runs & errors (#425)', { timeout: 240000 }, async t => {
  const fx = await createRealGitHubFixture(t, {
    app: true,
    installationPermissions: { contents: 'write', issues: 'write', pull_requests: 'write', checks: 'write', metadata: 'read' },
  });
  const commands = new TaskCommands(fx.store);
  const operator = { id: 'op', role: 'project_admin', repositories: ['101'] };
  const env = await fx.computer.call('PUT', '/v1/projects/101');
  const redactor = new Redactor();

  const createWorkspaceTask = async (issueNum, request) => {
    const taskId = (await commands.api(operator, 'POST', new URL('http://local/api/tasks'), {
      repository_id: '101',
      request,
      target: { type: 'issue', number: issueNum },
      writes: ['pull_request'],
      contract: { goal: request, scope: ['calc.mjs'], criteria: ['pass'], endpoint: 'reviewable_pull_request' },
    })).id;
    const wsId = randomBytes(24).toString('hex');
    await seed(fx.store, "UPDATE tasks SET status='running',claim_token='claim',generation=?,workspace_id=?,head_sha=? WHERE id=?", env.generation, wsId, fx.mainSha, taskId);
    await seed(fx.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','claim','now')", taskId);
    const task = copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', taskId);
    const workspace = new Workspace(fx.store, fx.computer, task, redactor, async () => {}, () => {});
    const github = new GitHub(fx.store, copyGet(fx.store, "SELECT * FROM repositories WHERE id='101'"), redactor, async () => {}, fx.apiUrl);
    await github.connect(false, undefined, { contents: 'read' });
    const mirror = await fx.gitCache.open('101', { url: fx.cloneUrl, token: github.token, commits: [fx.mainSha], refs: ['refs/heads/main'] });
    const snap = await workspace.bind(github, fx.mainSha, mirror, [], 'write');
    await github.revokeTokens('test-setup');
    const taskInput = {
      ...JSON.parse(task.input || '{}'),
      target: { type: 'issue', number: issueNum },
      base_branch: 'main',
      default_branch: 'main',
      snapshot_sha: fx.mainSha,
      workspace_base_head_sha: fx.mainSha,
      snapshot_files: snap.files,
    };
    await seed(fx.store, 'UPDATE tasks SET input=? WHERE id=?', JSON.stringify(taskInput), taskId);
    task.input = JSON.stringify(taskInput);
    const runCmd = cmd => workspace.call('cmd:' + randomBytes(6).toString('hex'), { type: 'workspace_command', command: cmd });
    return { taskId, task, taskInput, workspace, runCmd };
  };

  const passQa = async () => ({
    outcome: 'pass',
    reason: 'QA passed',
    gaps: [],
    residuals: [],
    core_complete: true,
    required_evidence_complete: true,
    acceptable_risk: true,
  });

  // --- Scenario 1: New non-draft Bot PR ---
  // push_bot_branch defers Check Run & persists QA pass; POST /pulls publishes green Check Run after PR exists with least-privilege token.
  const s1 = await createWorkspaceTask(425, 'New non-draft bot PR');
  await s1.runCmd("printf 'export const add = (a, b) => a + b; // s1\\n' > calc.mjs && git add calc.mjs && git commit -m 'fix: s1'");
  const s1Logs = [];
  const mintBeforePush1 = fx.state.mintedTokens.length;
  const p1 = await pushBranchFromWorkspace({
    store: fx.store, task: s1.task, input: s1.taskInput, workspace: s1.workspace, redactor, guard: async () => {},
    log: entry => s1Logs.push(entry), apiUrl: fx.apiUrl, gitCache: fx.gitCache, evaluate: passQa,
    budgetRole: 'dev', args: {}, execution: 'e-s1-1',
  });
  assert.equal(p1.ok, true, JSON.stringify(p1));
  assert.equal(fx.state.checkRuns.filter(r => r.head_sha === p1.remote_sha).length, 0, 'no Check Run before PR exists');
  assert.ok(s1Logs.some(l => l.type === 'review_check_run_deferred' && l.reason === 'pr_not_opened'), JSON.stringify(s1Logs));
  assert.ok(!fx.state.mintedTokens.slice(mintBeforePush1).some(m => m.requested?.checks === 'write'), 'must not mint checks:write when deferring');
  const savedQa1 = await readBotBranchQaPass(fx.store, '101', 'bot/issue-425', p1.remote_sha);
  assert.equal(savedQa1?.qa_outcome, 'pass');
  assert.equal(savedQa1?.task_id, s1.taskId);

  const mintBeforePr1 = fx.state.mintedTokens.length;
  const gw1 = grantedTaskWrite(fx.store, s1.task, redactor, async () => {}, fx.apiUrl);
  const pr1Res = await gw1('github_write', {
    method: 'POST',
    path: '/pulls',
    body: { title: 'fix: issue 425', head: 'bot/issue-425', base: 'main', body: 'Fixes #425' },
    key: 'open-pr-425',
  });
  assert.equal(pr1Res.number, 10, JSON.stringify(pr1Res));
  const pr1Obj = fx.state.prs.find(p => p.number === 10);
  const pr1Runs = fx.state.checkRuns.filter(r => r.head_sha === p1.remote_sha && r.name === 'launchpad/code-review');
  assert.equal(pr1Runs.length, 1, 'POST /pulls must immediately publish green Check Run');
  assert.equal(pr1Runs[0].conclusion, 'success');
  assert.ok(Date.parse(pr1Runs[0].completed_at) >= Date.parse(pr1Obj.created_at), 'completed_at must be >= pr.created_at');
  assert.ok(pr1Runs[0].pull_requests.some(p => p.number === 10), 'Check Run must link newly created PR #10');

  // Verify token scope isolation: POST /pulls token NEVER requested checks, Check Run used separate { checks: 'write', metadata: 'read' } and revoked it!
  const pr1Tokens = fx.state.mintedTokens.slice(mintBeforePr1);
  const prWriteToken = pr1Tokens.find(m => m.requested?.pull_requests === 'write');
  const checkToken = pr1Tokens.find(m => m.requested?.checks === 'write');
  assert.ok(prWriteToken, 'POST /pulls minted pull_requests:write token');
  assert.equal(prWriteToken.requested.checks, undefined, 'github_write POST /pulls token must NOT expand to checks:write');
  assert.ok(checkToken, 'separate checks:write token minted for Check Run');
  assert.deepEqual(checkToken.requested, { checks: 'write', metadata: 'read' }, 'Check Run token must be minimal { checks: write, metadata: read }');
  assert.ok(fx.state.revokedTokens.includes(checkToken.token), 'Check Run token must be revoked after publishing');

  // --- Scenario 2: Existing open non-draft Bot PR receives a new commit via push_bot_branch ---
  await s1.runCmd("printf 'export const add = (a, b) => a + b; // s1-v2\\n' > calc.mjs && git add calc.mjs && git commit -m 'fix: s1 v2'");
  const s2Logs = [];
  const p2 = await pushBranchFromWorkspace({
    store: fx.store, task: s1.task, input: { ...s1.taskInput, bot_pr: pr1Obj }, workspace: s1.workspace, redactor, guard: async () => {},
    log: entry => s2Logs.push(entry), apiUrl: fx.apiUrl, gitCache: fx.gitCache, evaluate: passQa,
    budgetRole: 'dev', args: {}, execution: 'e-s1-2',
  });
  assert.equal(p2.ok, true, JSON.stringify(p2));
  assert.equal(p2.existing_pr_number, 10);
  const p2Runs = fx.state.checkRuns.filter(r => r.head_sha === p2.remote_sha && r.name === 'launchpad/code-review');
  assert.equal(p2Runs.length, 1, 'push_bot_branch on existing open non-draft PR must immediately publish green Check Run');
  assert.equal(p2Runs[0].conclusion, 'success');
  assert.ok(Date.parse(p2Runs[0].completed_at) >= Date.parse(pr1Obj.created_at));
  assert.ok(p2Runs[0].pull_requests.some(p => p.number === 10));
  assert.ok(s2Logs.some(l => l.type === 'review_check_run' && l.trigger === 'push_bot_branch' && l.pr_number === 10));

  // --- Scenario 3: Draft Bot PR created, revised while draft, then converted to ready via PATCH /pulls/{n} { draft: false } ---
  const s3 = await createWorkspaceTask(426, 'Draft bot PR lifecycle');
  await s3.runCmd("printf 'export const add = (a, b) => a + b; // draft1\\n' > calc.mjs && git add calc.mjs && git commit -m 'wip: draft 1'");
  const p3a = await pushBranchFromWorkspace({
    store: fx.store, task: s3.task, input: s3.taskInput, workspace: s3.workspace, redactor, guard: async () => {},
    log: () => {}, apiUrl: fx.apiUrl, gitCache: fx.gitCache, evaluate: passQa,
    budgetRole: 'dev', args: {}, execution: 'e-s3-1',
  });
  assert.equal(p3a.ok, true);
  assert.equal(fx.state.checkRuns.filter(r => r.head_sha === p3a.remote_sha).length, 0);

  const gw3 = grantedTaskWrite(fx.store, s3.task, redactor, async () => {}, fx.apiUrl);
  const draftPrRes = await gw3('github_write', {
    method: 'POST',
    path: '/pulls',
    body: { title: 'wip: issue 426', head: 'bot/issue-426', base: 'main', body: 'Refs #426', draft: true },
    key: 'open-draft-pr-426',
  });
  assert.equal(draftPrRes.number, 11);
  assert.equal(draftPrRes.draft, true);
  assert.equal(fx.state.checkRuns.filter(r => r.head_sha === p3a.remote_sha).length, 0, 'draft PR creation must NOT publish Check Run');

  // Pushing a second commit while PR #11 is STILL draft must also defer Check Run
  await s3.runCmd("printf 'export const add = (a, b) => a + b; // draft2\\n' > calc.mjs && git add calc.mjs && git commit -m 'wip: draft 2'");
  const s3DraftLogs = [];
  const p3b = await pushBranchFromWorkspace({
    store: fx.store, task: s3.task, input: { ...s3.taskInput, bot_pr: fx.state.prs.find(p => p.number === 11) }, workspace: s3.workspace, redactor, guard: async () => {},
    log: entry => s3DraftLogs.push(entry), apiUrl: fx.apiUrl, gitCache: fx.gitCache, evaluate: passQa,
    budgetRole: 'dev', args: {}, execution: 'e-s3-2',
  });
  assert.equal(p3b.ok, true);
  assert.equal(fx.state.checkRuns.filter(r => r.head_sha === p3b.remote_sha).length, 0, 'push_bot_branch on draft PR must defer Check Run');
  assert.ok(s3DraftLogs.some(l => l.type === 'review_check_run_deferred' && l.reason === 'draft_pr' && l.pr_number === 11));

  // Un-drafting PR #11 via PATCH /pulls/11 { draft: false, title } strips draft from REST PATCH,
  // executes GitHub's GraphQL markPullRequestReadyForReview mutation, and immediately publishes green Check Run.
  const readyRes = await gw3('github_write', {
    method: 'PATCH',
    path: '/pulls/11',
    body: { draft: false, title: 'fix: issue 426' },
    key: 'ready-pr-426',
  });
  assert.equal(readyRes.draft, false, JSON.stringify(readyRes));
  assert.equal(readyRes.title, 'fix: issue 426');
  assert.ok(
    fx.state.graphqlMutations.some(m => m.mutation === 'markPullRequestReadyForReview' && m.number === 11),
    `must toggle draft via GraphQL markPullRequestReadyForReview: ${JSON.stringify(fx.state.graphqlMutations)}`,
  );
  const draftPrObj = fx.state.prs.find(p => p.number === 11);
  const p3bRuns = fx.state.checkRuns.filter(r => r.head_sha === p3b.remote_sha && r.name === 'launchpad/code-review');
  assert.equal(p3bRuns.length, 1, 'PATCH /pulls/{n} draft:false must publish green Check Run');
  assert.equal(p3bRuns[0].conclusion, 'success');
  assert.ok(Date.parse(p3bRuns[0].completed_at) >= Date.parse(draftPrObj.created_at));
  assert.ok(p3bRuns[0].pull_requests.some(p => p.number === 11));

  // Converting PR #11 back to draft via draft-only PATCH /pulls/11 { draft: true } uses convertPullRequestToDraft
  // without sending REST PATCH, and non-boolean draft is refused before reaching GitHub.
  const badDraftRes = await gw3('github_write', {
    method: 'PATCH',
    path: '/pulls/11',
    body: { draft: 'false' },
    key: 'bad-draft-pr-426',
  });
  assert.equal(badDraftRes.error, 'invalid_arguments');
  const backToDraftRes = await gw3('github_write', {
    method: 'PATCH',
    path: '/pulls/11',
    body: { draft: true },
    key: 'back-to-draft-426',
  });
  assert.equal(backToDraftRes.draft, true, JSON.stringify(backToDraftRes));
  assert.ok(
    fx.state.graphqlMutations.some(m => m.mutation === 'convertPullRequestToDraft' && m.number === 11),
    `must convert to draft via GraphQL convertPullRequestToDraft: ${JSON.stringify(fx.state.graphqlMutations)}`,
  );

  // --- Scenario 4: Draft Bot PR marked ready via GitHub UI (pull_request.ready_for_review webhook) ---
  const s4 = await createWorkspaceTask(427, 'Draft bot PR via webhook ready_for_review');
  await s4.runCmd("printf 'export const add = (a, b) => a + b; // draft-wh\\n' > calc.mjs && git add calc.mjs && git commit -m 'wip: draft wh'");
  const p4 = await pushBranchFromWorkspace({
    store: fx.store, task: s4.task, input: s4.taskInput, workspace: s4.workspace, redactor, guard: async () => {},
    log: () => {}, apiUrl: fx.apiUrl, gitCache: fx.gitCache, evaluate: passQa,
    budgetRole: 'dev', args: {}, execution: 'e-s4-1',
  });
  const gw4 = grantedTaskWrite(fx.store, s4.task, redactor, async () => {}, fx.apiUrl);
  const draft4 = await gw4('github_write', {
    method: 'POST',
    path: '/pulls',
    body: { title: 'wip: issue 427', head: 'bot/issue-427', base: 'main', body: 'Refs #427', draft: true },
    key: 'open-draft-pr-427',
  });
  assert.equal(draft4.number, 12);
  assert.equal(fx.state.checkRuns.filter(r => r.head_sha === p4.remote_sha).length, 0);
  const pr4Obj = fx.state.prs.find(p => p.number === 12);
  pr4Obj.draft = false;
  pr4Obj.updated_at = new Date().toISOString();
  await queueWebhook(fx.store, '101', 'pull_request', {
    action: 'ready_for_review',
    number: 12,
    pull_request: pr4Obj,
    sender: { id: 1001, login: 'maintainer' },
  }, 'deliv-ready-427', undefined, { githubUrl: fx.apiUrl });
  const p4Runs = fx.state.checkRuns.filter(r => r.head_sha === p4.remote_sha && r.name === 'launchpad/code-review');
  assert.equal(p4Runs.length, 1, 'pull_request.ready_for_review webhook must publish green Check Run for verified Bot PR');
  assert.equal(p4Runs[0].conclusion, 'success');
  assert.ok(Date.parse(p4Runs[0].completed_at) >= Date.parse(pr4Obj.created_at));

  // --- Scenario 5: Unverified commit (QA rejected / skipGates / SHA mismatch) must NEVER publish green Check Run ---
  const s5 = await createWorkspaceTask(428, 'Unverified commit without QA');
  await s5.runCmd("printf 'export const add = (a, b) => a + b; // qa-pass-old\\n' > calc.mjs && git add calc.mjs && git commit -m 'qa pass old'");
  const p5a = await pushBranchFromWorkspace({
    store: fx.store, task: s5.task, input: s5.taskInput, workspace: s5.workspace, redactor, guard: async () => {},
    log: () => {}, apiUrl: fx.apiUrl, gitCache: fx.gitCache, evaluate: passQa,
    budgetRole: 'dev', args: {}, execution: 'e-s5-0',
  });
  assert.equal(p5a.ok, true);
  assert.equal((await readBotBranchQaPass(fx.store, '101', 'bot/issue-428', p5a.remote_sha))?.qa_outcome, 'pass');

  // A newer commit rejected by QA is blocked and does not record a QA pass
  await s5.runCmd("printf 'export const add = (a, b) => a + b; // no-qa\\n' > calc.mjs && git add calc.mjs && git commit -m 'no qa'");
  const p5Rejected = await pushBranchFromWorkspace({
    store: fx.store, task: s5.task, input: s5.taskInput, workspace: s5.workspace, redactor, guard: async () => {},
    log: () => {}, apiUrl: fx.apiUrl, gitCache: fx.gitCache,
    evaluate: async () => ({ outcome: 'return', reason: 'missing tests', gaps: ['add tests'], residuals: [], core_complete: false, required_evidence_complete: false, acceptable_risk: false }),
    budgetRole: 'dev', args: {}, execution: 'e-s5-rej',
  });
  assert.equal(p5Rejected.error, 'qa_rejected');

  // Even if the newer unverified commit reaches the remote branch without QA (skipGates: true),
  // its SHA differs from earlier QA-passed p5a.remote_sha, so neither POST /pulls nor PATCH draft:false may publish a green Check Run!
  const p5 = await pushBranchFromWorkspace({
    store: fx.store, task: s5.task, input: s5.taskInput, workspace: s5.workspace, redactor, guard: async () => {},
    log: () => {}, apiUrl: fx.apiUrl, gitCache: fx.gitCache,
    budgetRole: 'dev', args: {}, execution: 'e-s5-1', skipGates: true,
  });
  assert.equal(p5.ok, true);
  assert.notEqual(p5.remote_sha, p5a.remote_sha);
  assert.equal(await readBotBranchQaPass(fx.store, '101', 'bot/issue-428', p5.remote_sha), undefined);
  const gw5 = grantedTaskWrite(fx.store, s5.task, redactor, async () => {}, fx.apiUrl);
  const pr5 = await gw5('github_write', {
    method: 'POST',
    path: '/pulls',
    body: { title: 'no qa pr', head: 'bot/issue-428', base: 'main', body: 'Refs #428', draft: true },
    key: 'open-pr-428',
  });
  assert.equal(pr5.number, 13);
  await gw5('github_write', {
    method: 'PATCH',
    path: '/pulls/13',
    body: { draft: false },
    key: 'ready-pr-428',
  });
  assert.equal(fx.state.checkRuns.filter(r => r.head_sha === p5.remote_sha).length, 0, 'unverified/mismatched SHA must NEVER get green Check Run');

  // --- Scenario 6: Stale pre-PR Check Run exists -> POST /pulls creates a NEW Check Run with completed_at >= pr.created_at ---
  const s6 = await createWorkspaceTask(429, 'Stale pre-PR check run recovery');
  await s6.runCmd("printf 'export const add = (a, b) => a + b; // stale\\n' > calc.mjs && git add calc.mjs && git commit -m 'fix: stale'");
  const p6 = await pushBranchFromWorkspace({
    store: fx.store, task: s6.task, input: s6.taskInput, workspace: s6.workspace, redactor, guard: async () => {},
    log: () => {}, apiUrl: fx.apiUrl, gitCache: fx.gitCache, evaluate: passQa,
    budgetRole: 'dev', args: {}, execution: 'e-s6-1',
  });
  const staleIso = new Date(Date.now() - 120_000).toISOString();
  fx.state.checkRuns.push({
    id: fx.state.nextCheckRun++,
    name: 'launchpad/code-review',
    head_sha: p6.remote_sha,
    external_id: `launchpad/code-review:${p6.remote_sha}`,
    status: 'completed',
    conclusion: 'success',
    started_at: staleIso,
    completed_at: staleIso,
    pull_requests: [],
    output: { title: 'legacy pre-PR', summary: 'legacy' },
  });
  const gw6 = grantedTaskWrite(fx.store, s6.task, redactor, async () => {}, fx.apiUrl);
  const pr6 = await gw6('github_write', {
    method: 'POST',
    path: '/pulls',
    body: { title: 'fix: issue 429', head: 'bot/issue-429', base: 'main', body: 'Fixes #429' },
    key: 'open-pr-429',
  });
  assert.equal(pr6.number, 14);
  const pr6Obj = fx.state.prs.find(p => p.number === 14);
  const p6Runs = fx.state.checkRuns.filter(r => r.head_sha === p6.remote_sha && r.name === 'launchpad/code-review');
  assert.equal(p6Runs.length, 2, 'must create a brand-new Check Run instead of reusing stale pre-PR Check Run');
  const latestP6Run = p6Runs[1];
  assert.ok(Date.parse(latestP6Run.completed_at) >= Date.parse(pr6Obj.created_at), 'new Check Run completed_at must be >= pr.created_at');
  assert.ok(latestP6Run.pull_requests.some(p => p.number === 14), 'new Check Run must associate PR #14');

  // --- Scenario 7: Check Run API failure (500) must NOT break succeeded POST /pulls ---
  const s7 = await createWorkspaceTask(430, 'Check run failure isolation');
  await s7.runCmd("printf 'export const add = (a, b) => a + b; // err\\n' > calc.mjs && git add calc.mjs && git commit -m 'fix: err'");
  const p7 = await pushBranchFromWorkspace({
    store: fx.store, task: s7.task, input: s7.taskInput, workspace: s7.workspace, redactor, guard: async () => {},
    log: () => {}, apiUrl: fx.apiUrl, gitCache: fx.gitCache, evaluate: passQa,
    budgetRole: 'dev', args: {}, execution: 'e-s7-1',
  });
  assert.equal(p7.ok, true);
  fx.state.checkRunPostStatus = 500;
  try {
    const gw7 = grantedTaskWrite(fx.store, s7.task, redactor, async () => {}, fx.apiUrl);
    const pr7 = await gw7('github_write', {
      method: 'POST',
      path: '/pulls',
      body: { title: 'fix: issue 430', head: 'bot/issue-430', base: 'main', body: 'Fixes #430' },
      key: 'open-pr-430',
    });
    assert.equal(pr7.error, undefined, 'Check Run HTTP 500 must NEVER fail POST /pulls');
    assert.equal(pr7.number, 15);
  } finally {
    fx.state.checkRunPostStatus = null;
  }
  const errLogs = await fx.store.pg.sql`SELECT content FROM task_logs WHERE task_id=${s7.taskId}`;
  assert.ok(errLogs.some(row => String(row.content).includes('review_check_run_failed')), 'Check Run failure must be logged to task_logs');

  // --- Scenario 8: Missing checks:write permission skips cleanly without error or wasted token ---
  delete fx.state.installationPermissions.checks;
  const s8 = await createWorkspaceTask(431, 'Missing checks:write permission');
  await s8.runCmd("printf 'export const add = (a, b) => a + b; // nochecks\\n' > calc.mjs && git add calc.mjs && git commit -m 'fix: nochecks'");
  const p8 = await pushBranchFromWorkspace({
    store: fx.store, task: s8.task, input: s8.taskInput, workspace: s8.workspace, redactor, guard: async () => {},
    log: () => {}, apiUrl: fx.apiUrl, gitCache: fx.gitCache, evaluate: passQa,
    budgetRole: 'dev', args: {}, execution: 'e-s8-1',
  });
  assert.equal(p8.ok, true);
  const mintBeforeS8Pr = fx.state.mintedTokens.length;
  const gw8 = grantedTaskWrite(fx.store, s8.task, redactor, async () => {}, fx.apiUrl);
  const pr8 = await gw8('github_write', {
    method: 'POST',
    path: '/pulls',
    body: { title: 'fix: issue 431', head: 'bot/issue-431', base: 'main', body: 'Fixes #431' },
    key: 'open-pr-431',
  });
  assert.equal(pr8.error, undefined);
  assert.equal(pr8.number, 16);
  assert.equal(fx.state.checkRuns.filter(r => r.head_sha === p8.remote_sha).length, 0);
  const s8Tokens = fx.state.mintedTokens.slice(mintBeforeS8Pr);
  assert.ok(!s8Tokens.some(m => m.requested?.checks), 'must not mint checks token when installation lacks checks:write');
});
