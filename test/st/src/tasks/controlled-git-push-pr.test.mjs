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
import { copyGet } from '../../../fixtures/identity-copies.mjs';

test('Plan B1 end-to-end: native git commit without manual config, push_bot_branch real git push (0 POST /git/trees), scoped github_write PR creation with hosted media + auto-registration, QA reuse, and bot PR close state sync', { timeout: 240000 }, async t => {
  const fx = await createRealGitHubFixture(t);
  await fx.store.settings.set('onboarding.public', { origin: 'https://bot.example.test' });

  let qaCalls = 0;
  let localCommittedSha = null;
  let pushResult = null;
  let scopedRefusals = [];
  let openedPrResult = null;

  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const tools = (body.tools ?? []).map(x => x.function.name);
    const msgs = body.messages;
    const toolMsgs = msgs.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return { raw: m.content }; } });
    const names = msgs.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? []).map(c => c.function.name);
    let message;

    if (tools.includes('submit_acceptance')) {
      qaCalls++;
      message = call('submit_acceptance', { pass: true, issues: [] });
    } else if (tools.includes('delegate_role')) {
      const delegated = toolMsgs.find(r => typeof r.result_ref === 'string');
      message = delegated
        ? call('nominate_delivery', { result_ref: delegated.result_ref })
        : call('delegate_role', { role: 'dev', purpose: 'Fix calc.mjs, commit cleanly, push with push_bot_branch, open PR via github_write, and submit_report', refs: [] });
    } else {
      assert.ok(tools.includes('push_bot_branch') && tools.includes('github_write'), 'dev must receive push_bot_branch and scoped github_write under pull_request grant');
      const step = names.length;
      if (step === 0) {
        // Edit calc.mjs, create an untracked screenshot under .tmp/proof.png, and run plain `git commit` (relying on runner auto-configured git author!).
        const b64 = TINY_PNG.toString('base64');
        message = call('run_command', {
          command: `printf 'export const add = (a, b) => a + b;\\n' > calc.mjs && mkdir -p .tmp && node -e "require('fs').writeFileSync('.tmp/proof.png', Buffer.from('${b64}', 'base64'))" && git add calc.mjs && git commit -m "fix: add sums both numbers" && git rev-parse HEAD`,
        });
      } else if (step === 1) {
        const out = String(toolMsgs.at(-1)?.output || '').trim().split('\n').at(-1).trim();
        localCommittedSha = out;
        assert.match(localCommittedSha, /^[a-f0-9]{40}$/, `expected real git commit sha, got: ${JSON.stringify(toolMsgs.at(-1))}`);
        message = call('push_bot_branch', { test_command: 'node --test', summary: 'Fix add() to sum instead of subtract.' });
      } else if (step === 2) {
        pushResult = toolMsgs.at(-1);
        assert.equal(pushResult.ok, true, JSON.stringify(pushResult));
        assert.equal(pushResult.remote_sha, localCommittedSha, 'remote_sha MUST equal exact local git commit SHA');
        assert.equal(pushResult.branch, 'bot/issue-7');
        // Verify scoped github_write refuses forbidden routes under pull_request-only grant:
        message = call('github_write', { method: 'PUT', path: '/pulls/99/merge', body: {}, key: 'try-merge' });
      } else if (step === 3) {
        scopedRefusals.push(toolMsgs.at(-1));
        message = call('github_write', { method: 'POST', path: '/issues', body: { title: 'nope' }, key: 'try-issue' });
      } else if (step === 4) {
        scopedRefusals.push(toolMsgs.at(-1));
        // Open PR autonomously with hosted workspace media + confirmed remote SHA
        message = call('github_write', {
          method: 'POST',
          path: '/pulls',
          body: {
            title: 'fix: sum both operands in add()',
            head: pushResult.branch,
            base: pushResult.base_branch,
            body: `Fixes #7\n\nVerified at commit \`${pushResult.remote_sha}\`.\n\n![Proof](workspace:.tmp/proof.png)`,
          },
          media: ['.tmp/proof.png'],
          key: 'open-pr-7',
        });
      } else if (step === 5) {
        openedPrResult = toolMsgs.at(-1);
        assert.equal(openedPrResult.number, 10, JSON.stringify(openedPrResult));
        assert.equal(openedPrResult.head.sha, localCommittedSha);
        // Update the bot-owned PR body via PATCH /pulls/10 (keeping latest complete state)
        message = call('github_write', {
          method: 'PATCH',
          path: '/pulls/10',
          body: {
            body: `Fixes #7\n\nLatest complete state at \`${pushResult.remote_sha}\` (node --test passed).\n\n![Proof](workspace:.tmp/proof.png)`,
          },
          media: ['.tmp/proof.png'],
          key: 'update-pr-7-body',
        });
      } else {
        message = call('submit_report', {
          summary: `Opened PR #${openedPrResult.number} on ${pushResult.branch} at ${pushResult.remote_sha}.`,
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

  const engine = new TaskEngine(fx.store, fx.computer, fx.apiUrl, fx.gitCache);
  t.after(() => engine.close());

  const commands = new TaskCommands(fx.store);
  const operator = { id: 'op', role: 'project_admin', repositories: ['101'] };
  const id = (await commands.api(operator, 'POST', new URL('http://local/api/tasks'), {
    repository_id: '101',
    request: 'Fix Issue #7',
    target: { type: 'issue', number: 7 },
    writes: ['pull_request'],
    contract: { goal: 'Fix add(2, 3) === 5', scope: ['calc.mjs'], criteria: ['node --test passes'], endpoint: 'reviewable_pull_request' },
  })).id;
  await seed(fx.store, "UPDATE tasks SET status='running',claim_token='claim' WHERE id=?", id);
  await seed(fx.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','claim','now')", id);
  await authorizeKnowledgeTask(fx.store, id);

  await engine.run(id, 'claim');

  const task = copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', id);
  assert.equal(task.status, 'pr_opened', JSON.stringify({ status: task.status, error: task.error_code, detail: task.error_detail }));
  const result = JSON.parse(task.result);
  assert.equal(result.pr_number, 10);
  assert.equal(result.branch, 'bot/issue-7');
  assert.equal(result.sha, localCommittedSha);
  assert.equal(result.local_sha, localCommittedSha);

  // Zero POST /git/trees calls were made — everything went through real git push!
  assert.equal(fx.state.treeCreates, 0, 'real git push must never call POST /git/trees');
  assert.equal(fx.readRef('bot/issue-7'), localCommittedSha, 'remote bare repo ref MUST match local commit SHA');
  // Untracked .tmp/proof.png was NOT committed into the pushed tree AND NOT listed in the settled code candidate artifact
  const pushedFiles = git(fx.bareDir, 'ls-tree', '-r', '--name-only', localCommittedSha).split('\n').filter(Boolean).sort();
  assert.ok(!pushedFiles.includes('.tmp/proof.png'), 'untracked screenshot must not pollute pushed git commit');
  const settledCodeArtifact = (await new TaskRecords(fx.store).get(id)).candidate?.artifacts?.find(a => a.kind === 'code');
  assert.ok(settledCodeArtifact, 'settled candidate must include code artifact');
  assert.deepEqual(
    (settledCodeArtifact.content.files || []).map(f => f.path).sort(),
    pushedFiles,
    'settled code artifact files must exactly match the pushed commit tree without untracked files',
  );
  assert.equal(settledCodeArtifact.content.commit_ancestry_verified, true);

  // QA ran exactly ONCE inside push_bot_branch and was reused on submit_report
  assert.equal(qaCalls, 1, 'push-gate QA verdict should be reused without duplicate QA run');
  // The Bot PR's internal review/QA pass is published as a green launchpad/code-review Check Run on the pushed commit.
  const codeReviewRuns = fx.state.checkRuns.filter(r => r.name === 'launchpad/code-review' && r.head_sha === localCommittedSha);
  assert.equal(codeReviewRuns.length, 1);
  assert.equal(codeReviewRuns[0].status, 'completed');
  assert.equal(codeReviewRuns[0].conclusion, 'success');
  assert.match(codeReviewRuns[0].output.summary, /QA/);

  // Scoped github_write refused non-bot-PR routes cleanly
  assert.equal(scopedRefusals.length, 2);
  assert.equal(scopedRefusals[0].error, 'github_write_scope_forbidden');
  assert.equal(scopedRefusals[1].error, 'github_write_scope_forbidden');

  // PR body has hosted /pr-media/ URL + updated latest complete state
  assert.equal(fx.state.prs.length, 1);
  assert.match(fx.state.prs[0].body, /Latest complete state/);
  assert.match(fx.state.prs[0].body, /https:\/\/bot\.example\.test\/pr-media\//);

  // bot_pull_requests & bot_pr_states were automatically registered and synced by github_write
  const botPr = copyGet(fx.store, "SELECT * FROM bot_pull_requests WHERE repository_id='101' AND number=10");
  assert.ok(botPr, 'github_write POST /pulls must auto-register bot_pull_requests');
  assert.equal(botPr.source_task_id, id);
  assert.equal(botPr.branch, 'bot/issue-7');
  assert.equal(botPr.sha, localCommittedSha);
  const prState = copyGet(fx.store, "SELECT * FROM bot_pr_states WHERE repository_id='101' AND number=10");
  assert.equal(prState?.state, 'open');
  assert.equal(prState?.head_sha, localCommittedSha);

  // Issue progress comment settled with PR #10 link and bot-developed label
  const progressComment = fx.state.comments.find(c => c.issue === 7);
  assert.ok(progressComment && progressComment.body.includes('#10'), 'Issue progress comment must reference PR #10');
  assert.ok(fx.state.labels.some(l => l.number === 7 && l.labels.includes('bot-developed')));

  // Closing bot PR via github_write PATCH /pulls/10 automatically updates bot_pr_states to closed
  const gw = grantedTaskWrite(fx.store, task, new Redactor(), async () => {}, fx.apiUrl);
  const closed = await gw('github_write', { method: 'PATCH', path: '/pulls/10', body: { state: 'closed' }, key: 'close-bot-pr-10' });
  assert.equal(closed.state, 'closed', JSON.stringify(closed));
  assert.equal(copyGet(fx.store, "SELECT state FROM bot_pr_states WHERE repository_id='101' AND number=10")?.state, 'closed');
});

test('push_bot_branch enforces force_with_lease, stale lease, dirty tree, branch ownership, HEAD drift, commit-range secret/dirty/key/conflict scans, and on-demand workflows:write permission', { timeout: 240000 }, async t => {
  const fx = await createRealGitHubFixture(t, {
    app: true,
    installationPermissions: { contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' },
  });
  const redactor = new Redactor();
  const fakeSecret = 'sk_live_SUPERSECRET_CONTROL_PLANE_999999';
  redactor.add(fakeSecret);

  const commands = new TaskCommands(fx.store);
  const operator = { id: 'op', role: 'project_admin', repositories: ['101'] };
  const taskId = (await commands.api(operator, 'POST', new URL('http://local/api/tasks'), {
    repository_id: '101',
    request: 'Test security boundaries',
    target: { type: 'issue', number: 20 },
    writes: ['pull_request'],
    contract: { goal: 'Security boundary checks', scope: ['calc.mjs'], criteria: ['pass'], endpoint: 'reviewable_pull_request' },
  })).id;
  const task = copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  const env = await fx.computer.call('PUT', '/v1/projects/101');
  const workspaceId = randomBytes(24).toString('hex');
  await seed(fx.store, "UPDATE tasks SET status='running',claim_token='claim',generation=?,workspace_id=?,head_sha=? WHERE id=?", env.generation, workspaceId, fx.mainSha, taskId);
  await seed(fx.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','claim','now')", taskId);
  Object.assign(task, copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', taskId));

  const workspace = new Workspace(fx.store, fx.computer, task, redactor, async () => {}, () => {});
  const github = new GitHub(fx.store, copyGet(fx.store, "SELECT * FROM repositories WHERE id='101'"), redactor, async () => {}, fx.apiUrl);
  await github.connect(false, undefined, { contents: 'read' });
  const mirror = await fx.gitCache.open('101', { url: fx.cloneUrl, token: github.token, commits: [fx.mainSha], refs: ['refs/heads/main'] });
  const snap = await workspace.bind(github, fx.mainSha, mirror, [], 'write');
  await github.revokeTokens('test');
  assert.ok(snap, 'workspace bound as git worktree');
  const taskInput = { ...JSON.parse(task.input || '{}'), target: { type: 'issue', number: 20 }, base_branch: 'main', default_branch: 'main', snapshot_sha: fx.mainSha, workspace_base_head_sha: fx.mainSha, snapshot_files: snap.files };
  await seed(fx.store, 'UPDATE tasks SET input=? WHERE id=?', JSON.stringify(taskInput), taskId);
  task.input = JSON.stringify(taskInput);

  const runCmd = cmd => workspace.call('cmd:' + randomBytes(6).toString('hex'), { type: 'workspace_command', command: cmd });
  const push = (args = {}) => pushBranchFromWorkspace({
    store: fx.store, task, input: taskInput, workspace, redactor, guard: async () => {}, log: () => {},
    apiUrl: fx.apiUrl, gitCache: fx.gitCache, budgetRole: 'dev', args, execution: 'exec-1', skipGates: true,
  });

  // 1. Forbidden branch names
  const badMain = await push({ branch: 'main' });
  assert.equal(badMain.error, 'branch_not_owned');
  const badOther = await push({ branch: 'feature/not-bot' });
  assert.equal(badOther.error, 'branch_not_owned');

  // 2. Uncommitted tracked change rejected
  await runCmd("printf 'export const add = (a, b) => a + b;\\n' > calc.mjs");
  const dirtyTracked = await push();
  assert.equal(dirtyTracked.error, 'uncommitted_tracked_changes');

  // 3. Clean commit pushed to bot/issue-20
  await runCmd('git add calc.mjs && git commit -m "fix: add"');
  const c1 = (await runCmd('git rev-parse HEAD')).output.trim();
  const ok1 = await push({ expected_remote_sha: '' });
  assert.equal(ok1.ok, true, JSON.stringify(ok1));
  assert.equal(ok1.remote_sha, c1);
  assert.equal(fx.readRef('bot/issue-20'), c1);

  // 4. Stale expected_remote_sha refused
  const stale = await push({ expected_remote_sha: fx.mainSha });
  assert.equal(stale.error, 'branch_head_changed');

  // 5. Rebase onto advanced main: refused without force_with_lease, succeeds with force_with_lease
  writeFileSync(join(fx.seedDir, 'README.md'), 'upstream advance\n');
  git(fx.seedDir, 'add', 'README.md');
  git(fx.seedDir, 'commit', '-m', 'main advance');
  git(fx.seedDir, 'push', 'origin', 'main');
  const newMainSha = fx.readRef('main');
  // Amend local commit on top of main (non-FF relative to c1)
  await runCmd('git commit --amend -m "fix: add (amended)"');
  const amendedSha = (await runCmd('git rev-parse HEAD')).output.trim();
  assert.notEqual(amendedSha, c1);
  const nonFf = await push();
  assert.equal(nonFf.error, 'non_fast_forward', JSON.stringify(nonFf));
  const okForce = await push({ force_with_lease: true, expected_remote_sha: c1 });
  assert.equal(okForce.ok, true, JSON.stringify(okForce));
  assert.equal(okForce.forced, true);
  assert.equal(fx.readRef('bot/issue-20'), amendedSha);
  void newMainSha;

  // 6. Registered secret committed in commit N and deleted in commit N+1 is STILL blocked by commit-range scan!
  // Construct the secret inside the container via split printf arguments so workspace.call redaction does not scrub the command itself.
  const secretHalfA = fakeSecret.slice(0, 16);
  const secretHalfB = fakeSecret.slice(16);
  await runCmd(`printf 'const k = "%s%s";\\n' '${secretHalfA}' '${secretHalfB}' > leak.mjs && git add leak.mjs && git commit -m "add secret" && git rm -q leak.mjs && git commit -m "remove secret"`);
  const secretRefused = await push();
  assert.equal(secretRefused.error, 'push_preflight_failed', JSON.stringify(secretRefused));
  assert.ok(secretRefused.issues.some(i => i.includes('Registered secret')), JSON.stringify(secretRefused.issues));
  await runCmd(`git reset --hard ${amendedSha}`);

  // 7. Dirty files (.env.local, .env.example.bak, .env.docker.example/secret) refused;
  // multi-segment .env template files allowed when clean, but still blocked on leaked secrets/keys
  await runCmd("printf 'FOO=bar\\n' > .env.local && git add -f .env.local && git commit -m 'dirty env'");
  const dirtyEnv = await push();
  assert.equal(dirtyEnv.error, 'push_preflight_failed');
  assert.ok(dirtyEnv.issues.some(i => i.includes('.env.local')));
  await runCmd(`git reset --hard ${amendedSha}`);

  await runCmd("printf 'FOO=bar\\n' > .env.example.bak && mkdir -p .env.docker.example && printf 'SECRET=1\\n' > .env.docker.example/secret && git add -f .env.example.bak .env.docker.example/secret && git commit -m 'dirty env variants'");
  const dirtyEnvVariants = await push();
  assert.equal(dirtyEnvVariants.error, 'push_preflight_failed');
  assert.ok(dirtyEnvVariants.issues.some(i => i.includes('.env.example.bak')), JSON.stringify(dirtyEnvVariants.issues));
  assert.ok(dirtyEnvVariants.issues.some(i => i.includes('.env.docker.example/secret')), JSON.stringify(dirtyEnvVariants.issues));
  await runCmd(`git reset --hard ${amendedSha}`);

  await runCmd(`printf 'TOKEN=%s%s\\n' '${secretHalfA}' '${secretHalfB}' > .env.docker.example && git add -f .env.docker.example && git commit -m 'secret in env template'`);
  const leakyTemplate = await push();
  assert.equal(leakyTemplate.error, 'push_preflight_failed');
  assert.equal(leakyTemplate.issues.some(i => i.includes('Forbidden or dirty file')), false, JSON.stringify(leakyTemplate.issues));
  assert.ok(leakyTemplate.issues.some(i => i.includes('Registered secret') && i.includes('.env.docker.example')), JSON.stringify(leakyTemplate.issues));
  await runCmd(`git reset --hard ${amendedSha}`);

  await runCmd("printf 'PORT=8080\\n' > .env.docker.example && mkdir -p deploy && printf 'APP_ENV=prod\\n' > deploy/.env.prod.template && git add -f .env.docker.example deploy/.env.prod.template && git commit -m 'chore: add env templates'");
  const allowedTemplates = await push();
  assert.equal(allowedTemplates.ok, true, JSON.stringify(allowedTemplates));
  const afterTemplatesSha = allowedTemplates.remote_sha;

  // 8. Private key block refused in non-test file, allowed in test fixture file
  await runCmd("printf -- '-----BEGIN RSA PRIVATE KEY-----\\nfake\\n-----END RSA PRIVATE KEY-----\\n' > src_key.txt && git add src_key.txt && git commit -m 'key in src'");
  const keyRefused = await push();
  assert.equal(keyRefused.error, 'push_preflight_failed');
  assert.ok(keyRefused.issues.some(i => i.includes('Private key block')));
  await runCmd(`git reset --hard ${afterTemplatesSha}`);

  await runCmd("mkdir -p test && printf -- '-----BEGIN RSA PRIVATE KEY-----\\nfake\\n-----END RSA PRIVATE KEY-----\\n' > test/key.test.mjs && git add test/key.test.mjs && git commit -m 'test fixture key'");
  const fixtureAllowed = await push();
  assert.equal(fixtureAllowed.ok, true, JSON.stringify(fixtureAllowed));
  const afterFixtureSha = fixtureAllowed.remote_sha;

  // 9. Unresolved conflict markers refused
  await runCmd("printf '<<<<<<< HEAD\\na\\n=======\\nb\\n>>>>>>> main\\n' > calc.mjs && git add calc.mjs && git commit -m 'markers'");
  const markersRefused = await push();
  assert.equal(markersRefused.error, 'push_preflight_failed');
  assert.ok(markersRefused.issues.some(i => i.includes('conflict markers')));
  await runCmd(`git reset --hard ${afterFixtureSha}`);

  // 10. Unrelated orphan branch refused as workspace_head_drifted
  await runCmd("git checkout --orphan orphan-branch && git rm -rf -q . && printf 'hi\\n' > orphan.txt && git add orphan.txt && git commit -m 'orphan'");
  const orphanRefused = await push({ force_with_lease: true });
  assert.equal(orphanRefused.error, 'workspace_head_drifted', JSON.stringify(orphanRefused));
  await runCmd(`git checkout --detach ${afterFixtureSha}`);

  // 11. `.github/workflows/` commit: blocked with waiting_permission when App lacks workflows:write, succeeds when granted + revokes short-lived token
  await runCmd("mkdir -p .github/workflows && printf 'name: ci\\non: push\\njobs:\\n  t:\\n    runs-on: ubuntu-latest\\n    steps: []\\n' > .github/workflows/ci.yml && git add .github/workflows/ci.yml && git commit -m 'ci: add workflow'");
  const wfSha = (await runCmd('git rev-parse HEAD')).output.trim();
  const mintedBefore = fx.state.mintedTokens.length;
  await assert.rejects(() => push(), err => err.code === 'github_workflows_permission_missing' && err.state === 'waiting_permission');
  assert.equal(fx.readRef('bot/issue-20'), afterFixtureSha, 'workflow commit must NOT be pushed without workflows:write');

  // Now grant workflows: write on the installation and retry!
  fx.state.installationPermissions.workflows = 'write';
  const wfOk = await push();
  assert.equal(wfOk.ok, true, JSON.stringify(wfOk));
  assert.deepEqual(wfOk.workflow_files, ['.github/workflows/ci.yml']);
  assert.equal(fx.readRef('bot/issue-20'), wfSha);
  const wfMint = fx.state.mintedTokens.slice(mintedBefore).find(m => m.requested.workflows === 'write');
  assert.ok(wfMint, 'must mint on-demand workflows:write token right before pushing workflow commit');
  assert.ok(fx.state.revokedTokens.includes(wfMint.token), 'short-lived push token must be revoked in finally');
});

test('push_bot_branch ignores legacy policies.test_command and blocks push on QA rejection; workspace_verify_merge rejects unmerged edits with base_not_integrated', { timeout: 240000 }, async t => {
  const fx = await createRealGitHubFixture(t);
  let qaOutcome = 'return';

  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const tools = (body.tools ?? []).map(x => x.function.name);
    assert.ok(tools.includes('submit_acceptance'));
    const message = qaOutcome === 'return'
      ? call('submit_acceptance', { pass: false, issues: ['Missing edge case test'] })
      : call('submit_acceptance', { pass: true, issues: [] });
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
  const taskId = (await commands.api(operator, 'POST', new URL('http://local/api/tasks'), {
    repository_id: '101',
    request: 'Gate checks',
    target: { type: 'issue', number: 30 },
    writes: ['pull_request'],
    contract: { goal: 'Fix calc.mjs', scope: ['calc.mjs'], criteria: ['node --test passes'], endpoint: 'reviewable_pull_request' },
  })).id;
  const task = copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  const env = await fx.computer.call('PUT', '/v1/projects/101');
  const workspaceId = randomBytes(24).toString('hex');
  await seed(fx.store, "UPDATE tasks SET status='running',claim_token='claim',generation=?,workspace_id=?,head_sha=? WHERE id=?", env.generation, workspaceId, fx.mainSha, taskId);
  await seed(fx.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','claim','now')", taskId);
  Object.assign(task, copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', taskId));

  const redactor = new Redactor();
  const workspace = new Workspace(fx.store, fx.computer, task, redactor, async () => {}, () => {});
  const github = new GitHub(fx.store, copyGet(fx.store, "SELECT * FROM repositories WHERE id='101'"), redactor, async () => {}, fx.apiUrl);
  await github.connect(true);
  const mirror = await fx.gitCache.open('101', { url: fx.cloneUrl, token: github.token, commits: [fx.mainSha], refs: ['refs/heads/main'] });
  const snap = await workspace.bind(github, fx.mainSha, mirror, [], 'write');
  const taskInput = { ...JSON.parse(task.input || '{}'), target: { type: 'issue', number: 30 }, base_branch: 'main', default_branch: 'main', snapshot_sha: fx.mainSha, workspace_base_head_sha: fx.mainSha, snapshot_files: snap.files };
  await seed(fx.store, 'UPDATE tasks SET input=? WHERE id=?', JSON.stringify(taskInput), taskId);
  task.input = JSON.stringify(taskInput);

  const runCmd = cmd => workspace.call('cmd:' + randomBytes(6).toString('hex'), { type: 'workspace_command', command: cmd });
  const push = () => pushBranchFromWorkspace({
    store: fx.store, task, input: taskInput, workspace, redactor, guard: async () => {}, log: () => {},
    apiUrl: fx.apiUrl, gitCache: fx.gitCache, budgetRole: 'dev', args: {}, execution: 'exec-gate',
  });

  // 1. Legacy policies.test_command='exit 1' is silently ignored; QA rejection still blocks push
  await runCmd("printf 'export const add = (a, b) => a + b;\\n' > calc.mjs && git add calc.mjs && git commit -m 'fix add'");
  const qaFail = await push();
  assert.equal(qaFail.error, 'qa_rejected', JSON.stringify(qaFail));
  assert.equal(fx.readRef('bot/issue-30'), null, 'QA rejection must block push');

  // 2. QA passes -> pushes cleanly even with legacy policies.test_command='exit 1'
  qaOutcome = 'pass';
  const qaOk = await push();
  assert.equal(qaOk.ok, true, JSON.stringify(qaOk));
  assert.equal(fx.readRef('bot/issue-30'), qaOk.remote_sha);

  // 3. Direct workspace_verify_merge regression check: editing a file WITHOUT merging/rebasing base MUST return base_not_integrated
  const wsRoot = join(fx.root, 'verify-merge-ws');
  const gitStore = join(wsRoot, 'git');
  const tasksDir = join(wsRoot, 'tasks');
  const notesDir = join(wsRoot, 'notes');
  const wtDir = join(wsRoot, 'worktrees');
  mkdirSync(tasksDir, { recursive: true });
  mkdirSync(notesDir, { recursive: true });
  mkdirSync(wtDir, { recursive: true });
  const wsId = 'b'.repeat(48);
  const repoDir = join(tasksDir, wsId, 'repo');
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, 'init', '--initial-branch=main');
  writeFileSync(join(repoDir, 'a.txt'), 'base\n');
  git(repoDir, 'add', 'a.txt');
  git(repoDir, 'commit', '-m', 'root');
  const rootCommit = git(repoDir, 'rev-parse', 'HEAD');
  git(repoDir, 'checkout', '-b', 'pr');
  writeFileSync(join(repoDir, 'a.txt'), 'pr change\n');
  git(repoDir, 'add', 'a.txt');
  git(repoDir, 'commit', '-m', 'pr commit');
  const prCommit = git(repoDir, 'rev-parse', 'HEAD');
  const prTree = git(repoDir, 'rev-parse', 'HEAD^{tree}');
  git(repoDir, 'checkout', 'main');
  writeFileSync(join(repoDir, 'b.txt'), 'main advance\n');
  git(repoDir, 'add', 'b.txt');
  git(repoDir, 'commit', '-m', 'main commit');
  const mainCommit = git(repoDir, 'rev-parse', 'HEAD');
  // Switch back to PR head and modify an unrelated file WITHOUT merging or rebasing main!
  git(repoDir, 'checkout', 'pr');
  writeFileSync(join(repoDir, 'a.txt'), 'pr tweak without integrating main\n');

  const verifyRes = await runWorkspace(
    { type: 'workspace_verify_merge', workspace_id: wsId, base_sha: mainCommit, head_sha: prCommit, head_tree_sha: prTree },
    tasksDir, gitStore, notesDir, wtDir,
  );
  assert.equal(verifyRes.ok, false, 'editing a file without integrating base_sha must NOT return ok:true');
  assert.equal(verifyRes.reason, 'base_not_integrated', JSON.stringify(verifyRes));
  assert.equal(verifyRes.git_merged, false);
  assert.equal(verifyRes.rebased, false);
  void rootCommit;
});

test('multi-role team PR delivery unifies onto push_bot_branch + github_write with deleted files, multi-commit history, workflows:write on-demand, premature nomination guards, and zero development_candidates', { timeout: 240000 }, async t => {
  const fx = await createRealGitHubFixture(t, {
    app: true,
    installationPermissions: { contents: 'write', issues: 'write', pull_requests: 'write', workflows: 'write', metadata: 'read' },
  });
  // Seed an extra tracked file so the multi-commit change genuinely deletes a file (the exact pattern that broke bare-repo legacy snapshot publishing).
  writeFileSync(join(fx.seedDir, 'obsolete.txt'), 'remove me\n');
  git(fx.seedDir, 'add', 'obsolete.txt');
  git(fx.seedDir, 'commit', '-m', 'add obsolete file');
  git(fx.seedDir, 'push', 'origin', 'main');
  const baseSha = fx.readRef('main');

  let qaCalls = 0;
  let qaParticipationSummary = null;
  let devDelegations = 0;
  let devHeadSha = null;
  let pushResult = null;
  let rejectedImplicitUnpushed = false;
  let rejectedExplicitUnpushed = false;
  let rejectedNotOpened = false;

  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const tools = (body.tools ?? []).map(x => x.function.name);
    const msgs = body.messages;
    const toolMsgs = msgs.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return { raw: m.content }; } });
    const names = msgs.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? []).map(c => c.function.name);
    let message;

    if (tools.includes('submit_acceptance')) {
      qaCalls++;
      const qaPrompt = JSON.parse(msgs[1].content);
      qaParticipationSummary = qaPrompt.candidate_participation?.summary ?? null;
      message = call('submit_acceptance', { pass: true, issues: [] });
    } else if (tools.includes('delegate_role')) {
      assert.ok(!tools.includes('open_pull_request'), 'legacy open_pull_request must never be offered to Manager');
      const allText = toolMsgs.map(m => JSON.stringify(m)).join('\n');
      if (allText.includes('pull_request_not_pushed') && !rejectedImplicitUnpushed) rejectedImplicitUnpushed = true;
      const devRefs = toolMsgs.filter(r => typeof r.result_ref === 'string' && !r.reused && r.role !== 'reviewer' && r.role !== 'test');
      const delegatedCount = names.filter(n => n === 'delegate_role').length;
      const nomCount = names.filter(n => n === 'nominate_delivery').length;

      if (delegatedCount === 0) {
        message = call('delegate_role', { role: 'dev', purpose: 'Implement multi-commit change (delete obsolete.txt, fix calc.mjs, add workflow) locally without pushing yet.', refs: [] });
      } else if (nomCount === 0) {
        // 1) Try nominating dev's unpushed commits WITHOUT explicit delivery -> must reject with pull_request_not_pushed!
        message = call('nominate_delivery', { result_ref: devRefs[0].result_ref });
      } else if (delegatedCount === 1) {
        message = call('delegate_role', { role: 'reviewer', purpose: 'Independently review dev commits in shared workspace.', refs: [devRefs[0].result_ref] });
      } else if (delegatedCount === 2) {
        message = call('delegate_role', { role: 'test', purpose: 'Independently test dev commits in shared workspace.', refs: [devRefs[0].result_ref] });
      } else if (nomCount === 1) {
        // 2) Try nominating with delivery:"pull_request" BEFORE push_bot_branch -> must reject with pull_request_not_pushed!
        message = call('nominate_delivery', { result_ref: devRefs[0].result_ref, delivery: 'pull_request' });
      } else if (delegatedCount === 3) {
        rejectedExplicitUnpushed = allText.includes('pull_request_not_pushed');
        // 3) Re-delegate same dev instance to push_bot_branch (without opening PR yet)
        message = call('delegate_role', { role: 'dev', purpose: 'Push verified commits via push_bot_branch and return pushed branch details.', refs: [devRefs[0].result_ref] });
      } else if (nomCount === 2) {
        // 4) Try nominating with delivery:"pull_request" AFTER push but BEFORE POST /pulls -> must reject with pull_request_not_opened!
        const latestDev = toolMsgs.filter(r => typeof r.result_ref === 'string').at(-1);
        assert.equal(latestDev.pushed_branch, 'bot/issue-41', 'delegate_role response must surface pushed_branch');
        assert.equal(latestDev.pushed_sha, devHeadSha, 'delegate_role response must surface pushed_sha');
        message = call('nominate_delivery', { result_ref: latestDev.result_ref, delivery: 'pull_request' });
      } else if (!names.includes('github_write')) {
        rejectedNotOpened = allText.includes('pull_request_not_opened');
        // 5) Manager opens PR via github_write POST /pulls
        message = call('github_write', {
          method: 'POST',
          path: '/pulls',
          body: {
            title: 'fix: multi-role PR with deleted file and workflow',
            head: pushResult.branch,
            base: pushResult.base_branch,
            body: `Closes #41\n\nVerified at \`${pushResult.remote_sha}\`.`,
          },
          key: 'open-pr-41',
        });
      } else {
        // 6) Final nomination with delivery:"pull_request" succeeds and settles as pr_opened!
        const latestDev = toolMsgs.filter(r => typeof r.result_ref === 'string').at(-1);
        message = call('nominate_delivery', { result_ref: latestDev.result_ref, delivery: 'pull_request' });
      }
    } else if (tools.includes('submit_role_result')) {
      const isReviewer = String(msgs[0].content || '').includes('PR Review Rules');
      message = call('submit_role_result', {
        summary: isReviewer ? 'Reviewer verified multi-commit diff and file deletion.' : 'Test verified calc.mjs passes.',
        findings: [],
        inspected_scope: ['calc.mjs', 'obsolete.txt', '.github/workflows/extra.yml'],
        unknowns: [],
      });
    } else {
      assert.ok(!tools.includes('open_pull_request'), 'legacy open_pull_request must never be offered to dev');
      assert.ok(tools.includes('push_bot_branch') && tools.includes('github_write'), 'dev receives push_bot_branch + scoped github_write');
      const lastUserIdx = msgs.map(m => m.role).lastIndexOf('user');
      const turnCalls = msgs.slice(lastUserIdx + 1).filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? []).map(c => c.function.name);
      const turnTools = msgs.slice(lastUserIdx + 1).filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return { raw: m.content }; } });
      if (devDelegations === 0 && !turnCalls.length) devDelegations = 1;
      else if (devDelegations === 1 && !turnCalls.length) devDelegations = 2;

      if (devDelegations === 1) {
        if (!turnCalls.includes('run_command')) {
          message = call('run_command', {
            command: [
              'printf "export const add = (a, b) => a + b;\\n" > calc.mjs',
              'git rm obsolete.txt',
              'git add calc.mjs',
              'git commit -m "fix: sum operands and remove obsolete file"',
              'mkdir -p .github/workflows',
              'printf "name: Extra\\non: [push]\\n" > .github/workflows/extra.yml',
              'git add .github/workflows/extra.yml',
              'git commit -m "ci: add extra workflow"',
              'git rev-parse HEAD',
            ].join(' && '),
          });
        } else {
          devHeadSha = String(turnTools.at(-1)?.output || '').trim().split('\n').at(-1).trim();
          assert.match(devHeadSha, /^[a-f0-9]{40}$/);
          message = call('submit_report', {
            summary: 'Prepared two local commits ready for independent review.',
            artifacts: [{ path: 'calc.mjs', description: 'Fixed add()' }],
          });
        }
      } else {
        if (!turnCalls.includes('push_bot_branch')) {
          message = call('push_bot_branch', { test_command: 'node --test', summary: 'Pushed reviewed commits including deletion and workflow.' });
        } else {
          pushResult = turnTools.at(-1);
          assert.equal(pushResult.ok, true, JSON.stringify(pushResult));
          assert.equal(pushResult.remote_sha, devHeadSha);
          assert.deepEqual(pushResult.workflow_files, ['.github/workflows/extra.yml']);
          message = call('submit_report', {
            summary: `Pushed ${pushResult.branch} at ${pushResult.remote_sha}.`,
            artifacts: [{ path: 'calc.mjs', description: 'Pushed commits' }],
          });
        }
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

  const engine = new TaskEngine(fx.store, fx.computer, fx.apiUrl, fx.gitCache);
  t.after(() => engine.close());

  const commands = new TaskCommands(fx.store);
  const operator = { id: 'op', role: 'project_admin', repositories: ['101'] };
  const id = (await commands.api(operator, 'POST', new URL('http://local/api/tasks'), {
    repository_id: '101',
    request: 'Fix Issue #41 with team review, file deletion and workflow addition',
    target: { type: 'issue', number: 41 },
    writes: ['pull_request'],
    contract: { goal: 'Fix add, remove obsolete.txt, add extra workflow', scope: ['calc.mjs', 'obsolete.txt', '.github/workflows/extra.yml'], criteria: ['node --test passes'], endpoint: 'reviewable_pull_request' },
  })).id;
  await seed(fx.store, "UPDATE tasks SET status='running',claim_token='claim' WHERE id=?", id);
  await seed(fx.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','claim','now')", id);
  await authorizeKnowledgeTask(fx.store, id);

  await engine.run(id, 'claim');

  const task = copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', id);
  assert.equal(task.status, 'pr_opened', JSON.stringify({ status: task.status, error: task.error_code, detail: task.error_detail }));
  assert.equal(rejectedImplicitUnpushed, true, 'must reject nominating unpushed dev commits when delivery is omitted');
  assert.equal(rejectedExplicitUnpushed, true, 'must reject nominating delivery:"pull_request" before push_bot_branch');
  assert.equal(rejectedNotOpened, true, 'must reject nominating delivery:"pull_request" before PR is opened via github_write');
  assert.equal(qaCalls, 1, 'independent QA must run once inside push_bot_branch and be reused on nomination');
  assert.equal(qaParticipationSummary, 'dev, then reviewer and test on this candidate', 'QA must see independent reviewer + test participation');
  assert.equal(fx.state.treeCreates, 0, 'zero REST POST /git/trees calls');
  assert.equal(copyGet(fx.store, 'SELECT count(*) n FROM development_candidates WHERE task_id=?', id).n, 0, 'zero legacy development_candidates rows written');
  assert.ok(fx.state.mintedTokens.some(tok => tok.requested?.workflows === 'write'), 'must mint on-demand workflows: write token');
  assert.ok(fx.state.revokedTokens.length >= 1, 'on-demand workflow token must be revoked after push');

  // Verify pushed remote branch really has 2 commits ahead of baseSha, deleted obsolete.txt, and added .github/workflows/extra.yml!
  assert.equal(fx.readRef('bot/issue-41'), devHeadSha);
  assert.equal(Number(git(fx.bareDir, 'rev-list', '--count', `${baseSha}..${devHeadSha}`)), 2, 'both local commits preserved on remote');
  const remoteFiles = git(fx.bareDir, 'ls-tree', '-r', '--name-only', devHeadSha).split('\n').filter(Boolean);
  assert.ok(!remoteFiles.includes('obsolete.txt'), 'deleted file must be absent from pushed remote tree');
  assert.ok(remoteFiles.includes('.github/workflows/extra.yml'), 'added workflow file must be present in pushed remote tree');
  assert.equal(fx.state.prs.length, 1);
  assert.equal(fx.state.prs[0].head.sha, devHeadSha);
});

test('multi-role team allows Manager to push dev commits directly via push_bot_branch + github_write and nominate dev result as pull_request', { timeout: 240000 }, async t => {
  const fx = await createRealGitHubFixture(t);
  let qaCalls = 0;
  let qaParticipationSummary = null;
  let localSha = null;
  let pushRes = null;

  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const tools = (body.tools ?? []).map(x => x.function.name);
    const msgs = body.messages;
    const toolMsgs = msgs.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return { raw: m.content }; } });
    const names = msgs.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? []).map(c => c.function.name);
    let message;

    if (tools.includes('submit_acceptance')) {
      qaCalls++;
      qaParticipationSummary = JSON.parse(msgs[1].content).candidate_participation?.summary ?? null;
      message = call('submit_acceptance', { pass: true, issues: [] });
    } else if (tools.includes('delegate_role')) {
      const delegatedCount = names.filter(n => n === 'delegate_role').length;
      const devRef = toolMsgs.find(r => typeof r.result_ref === 'string')?.result_ref;
      if (delegatedCount === 0) {
        message = call('delegate_role', { role: 'dev', purpose: 'Commit fix locally in shared workspace.', refs: [] });
      } else if (delegatedCount === 1) {
        message = call('delegate_role', { role: 'reviewer', purpose: 'Review dev commit.', refs: [devRef] });
      } else if (!names.includes('push_bot_branch')) {
        message = call('push_bot_branch', { test_command: 'node --test', summary: 'Push reviewed dev commit directly from Manager.' });
      } else if (!names.includes('github_write')) {
        pushRes = toolMsgs.at(-1);
        assert.equal(pushRes.ok, true, JSON.stringify(pushRes));
        message = call('github_write', {
          method: 'POST',
          path: '/pulls',
          body: { title: 'fix: manager-pushed PR', head: pushRes.branch, base: pushRes.base_branch, body: `Closes #42\n\nCommit: \`${pushRes.remote_sha}\`` },
          key: 'open-pr-42',
        });
      } else {
        message = call('nominate_delivery', { result_ref: devRef, delivery: 'pull_request' });
      }
    } else if (tools.includes('submit_role_result')) {
      message = call('submit_role_result', { summary: 'Reviewed fix.', findings: [], inspected_scope: ['calc.mjs'], unknowns: [] });
    } else {
      if (!names.includes('run_command')) {
        message = call('run_command', { command: 'printf "export const add = (a, b) => a + b;\\n" > calc.mjs && git add calc.mjs && git commit -m "fix: add" && git rev-parse HEAD' });
      } else {
        localSha = String(toolMsgs.at(-1)?.output || '').trim().split('\n').at(-1).trim();
        message = call('submit_report', { summary: 'Committed fix locally.', artifacts: [{ path: 'calc.mjs', description: 'Fixed add()' }] });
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

  const engine = new TaskEngine(fx.store, fx.computer, fx.apiUrl, fx.gitCache);
  t.after(() => engine.close());

  const commands = new TaskCommands(fx.store);
  const operator = { id: 'op', role: 'project_admin', repositories: ['101'] };
  const id = (await commands.api(operator, 'POST', new URL('http://local/api/tasks'), {
    repository_id: '101',
    request: 'Fix Issue #42',
    target: { type: 'issue', number: 42 },
    writes: ['pull_request'],
    contract: { goal: 'Fix add', scope: ['calc.mjs'], criteria: ['node --test passes'], endpoint: 'reviewable_pull_request' },
  })).id;
  await seed(fx.store, "UPDATE tasks SET status='running',claim_token='claim' WHERE id=?", id);
  await seed(fx.store, "INSERT OR REPLACE INTO task_claims VALUES(?,'101','claim','now')", id);
  await authorizeKnowledgeTask(fx.store, id);

  await engine.run(id, 'claim');

  const task = copyGet(fx.store, 'SELECT * FROM tasks WHERE id=?', id);
  assert.equal(task.status, 'pr_opened', JSON.stringify({ status: task.status, error: task.error_code, detail: task.error_detail }));
  assert.equal(qaCalls, 1);
  assert.equal(qaParticipationSummary, 'dev, then reviewer on this candidate');
  assert.equal(fx.readRef('bot/issue-42'), localSha);
  assert.equal(fx.state.treeCreates, 0);
  assert.equal(copyGet(fx.store, 'SELECT count(*) n FROM development_candidates WHERE task_id=?', id).n, 0);
  assert.equal(fx.state.prs.length, 1);
  assert.equal(fx.state.prs[0].head.sha, localSha);
});

