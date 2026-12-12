import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { Workspace, VolumeFull } from '../../../../dist/agent/workspace.js';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { Redactor, TaskError, operationId } from '../../../../dist/agent/common.js';
import { HttpError } from '../../../../dist/core/security.js';
import { automaticState, explainFailure, failureCause } from '../../../../dist/agent/failures.js';
import {
  MAX_CHECKPOINT_RESTORE_ATTEMPTS,
  checkpoint,
  classifyRestoreError,
  restoreCheckpoint,
  restoreInheritedArtifact,
} from '../../../../dist/tasks/checkpoint.js';
import { randomWorkspaceId } from '../../../fixtures/helpers.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

async function makeStore(t) {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/project','10','a')");
  return store;
}

async function initGitWorkspace(manager, workspaceId, content = 'base\n') {
  const execute = request => manager.call('POST', '/v1/projects/101/execute', {
    operation_id: randomBytes(24).toString('hex'),
    generation: 1,
    request: { workspace_id: workspaceId, ...request },
  });
  const init = await execute({ type: 'workspace_init' });
  assert.equal(init.ok, true, JSON.stringify(init));
  const cmd = await execute({
    type: 'workspace_command',
    command: `git init -q && printf ${JSON.stringify(content)} > file.txt && git add file.txt && git -c user.name=Test -c user.email=test@example.invalid commit -qm baseline`,
    timeout_ms: 10000,
  });
  assert.equal(cmd.ok, true, JSON.stringify(cmd));
  assert.equal(cmd.result.exit_code, 0, JSON.stringify(cmd));
  return execute;
}

test('runner workspace_restore emits structured permanent and transient error codes over executor wire format', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bot-restore-wire-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manager = new LocalManager('101', root);
  await manager.call('PUT', '/v1/projects/101');

  const source = randomWorkspaceId();
  const target = randomWorkspaceId();
  const execSource = await initGitWorkspace(manager, source, 'base\n');
  const execTarget = await initGitWorkspace(manager, target, 'base\n');

  await execSource({ type: 'workspace_command', command: "printf 'saved' > file.txt", timeout_ms: 10000 });
  const finalized = await execSource({ type: 'workspace_finalize' });
  assert.equal(finalized.ok, true, JSON.stringify(finalized));
  const { local_sha: sha, tree_sha: treeSha } = finalized.result;

  // 1. Malformed snapshot parameters -> permanent invalid_recovery_snapshot
  const badParams = await execTarget({ type: 'workspace_restore', source_workspace_id: 'not-hex', sha, tree_sha: treeSha });
  assert.equal(badParams.ok, false);
  assert.equal(badParams.error, 'invalid_recovery_snapshot');
  assert.equal(badParams.permanent, true);

  // 2. Missing source workspace directory -> permanent invalid_recovery_source
  const missingSource = await execTarget({ type: 'workspace_restore', source_workspace_id: randomWorkspaceId(), sha, tree_sha: treeSha });
  assert.equal(missingSource.ok, false);
  assert.equal(missingSource.error, 'invalid_recovery_source');
  assert.equal(missingSource.permanent, true);

  // 3. Existing non-git source directory -> permanent invalid_recovery_source
  const nonGitId = randomWorkspaceId();
  mkdirSync(join(root, 'tasks', nonGitId, 'repo'), { recursive: true });
  const nonGit = await execTarget({ type: 'workspace_restore', source_workspace_id: nonGitId, sha, tree_sha: treeSha });
  assert.equal(nonGit.ok, false);
  assert.equal(nonGit.error, 'invalid_recovery_source');
  assert.equal(nonGit.permanent, true);

  // 4. Valid git source repo but missing commit SHA -> permanent recovery_commit_missing
  const missingCommit = await execTarget({ type: 'workspace_restore', source_workspace_id: source, sha: 'f'.repeat(40), tree_sha: treeSha });
  assert.equal(missingCommit.ok, false);
  assert.equal(missingCommit.error, 'recovery_commit_missing');
  assert.equal(missingCommit.permanent, true);

  // 5. Commit exists but tree_sha mismatches -> permanent recovery_snapshot_mismatch
  const badTree = await execTarget({ type: 'workspace_restore', source_workspace_id: source, sha, tree_sha: '0'.repeat(40) });
  assert.equal(badTree.ok, false);
  assert.equal(badTree.error, 'recovery_snapshot_mismatch');
  assert.equal(badTree.permanent, true);

  // 6. Fresh git index.lock in target worktree -> transient git_worktree_busy (permanent: false)
  const lockPath = join(root, 'tasks', target, 'repo', '.git', 'index.lock');
  writeFileSync(lockPath, 'lock');
  const busy = await execTarget({ type: 'workspace_restore', source_workspace_id: source, sha, tree_sha: treeSha });
  rmSync(lockPath, { force: true });
  assert.equal(busy.ok, false);
  assert.equal(busy.error, 'git_worktree_busy');
  assert.equal(busy.permanent, false);

  // 7. After lock clears, restore succeeds
  const ok = await execTarget({ type: 'workspace_restore', source_workspace_id: source, sha, tree_sha: treeSha });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.result.restored, true);
});

test('classifyRestoreError separates structured permanent/transient errors and legacy runner detail strings', () => {
  assert.deepEqual(
    classifyRestoreError({ error: 'invalid_recovery_source', permanent: true, detail: 'workspace_restore: invalid_recovery_source' }),
    { permanent: true, code: 'invalid_recovery_source', reason: 'checkpoint_source_missing', detail: 'workspace_restore: invalid_recovery_source' },
  );
  assert.deepEqual(
    classifyRestoreError({ error: 'recovery_commit_missing', permanent: true, detail: 'not our ref' }),
    { permanent: true, code: 'recovery_commit_missing', reason: 'checkpoint_commit_missing', detail: 'not our ref' },
  );
  assert.deepEqual(
    classifyRestoreError({ error: 'recovery_snapshot_mismatch', permanent: true, detail: 'mismatch' }),
    { permanent: true, code: 'recovery_snapshot_mismatch', reason: 'checkpoint_snapshot_mismatch', detail: 'mismatch' },
  );
  assert.deepEqual(
    classifyRestoreError({ error: 'invalid_recovery_snapshot', permanent: true, detail: 'bad args' }),
    { permanent: true, code: 'invalid_recovery_snapshot', reason: 'invalid_recovery_snapshot', detail: 'bad args' },
  );
  // Explicit permanent: false wins even if detail mentions git wording
  assert.equal(classifyRestoreError({ error: 'git_worktree_busy', permanent: false, detail: 'index.lock held' }).permanent, false);
  assert.equal(classifyRestoreError({ error: 'manager_unavailable', detail: 'down' }).permanent, false);
  assert.equal(classifyRestoreError({ error: 'workspace_unavailable', detail: 'no worktree' }).permanent, false);
  assert.equal(classifyRestoreError({ error: 'operation_interrupted', detail: 'restarted' }).permanent, false);

  // Legacy runner compatibility (`error: 'runner_operation_failed'` without `permanent`)
  assert.deepEqual(
    classifyRestoreError({ error: 'runner_operation_failed', detail: 'workspace_restore: invalid_recovery_source' }),
    { permanent: true, code: 'invalid_recovery_source', reason: 'checkpoint_source_missing', detail: 'workspace_restore: invalid_recovery_source' },
  );
  assert.deepEqual(
    classifyRestoreError({ error: 'runner_operation_failed', detail: "workspace_restore: git fetch failed: 128; fatal: '/workspace/tasks/x/repo' does not appear to be a git repository" }),
    { permanent: true, code: 'invalid_recovery_source', reason: 'checkpoint_source_missing', detail: "workspace_restore: git fetch failed: 128; fatal: '/workspace/tasks/x/repo' does not appear to be a git repository" },
  );
  assert.deepEqual(
    classifyRestoreError({ error: 'runner_operation_failed', detail: 'workspace_restore: git fetch failed: 128; fatal: git upload-pack: not our ref deadbeef' }),
    { permanent: true, code: 'recovery_commit_missing', reason: 'checkpoint_commit_missing', detail: 'workspace_restore: git fetch failed: 128; fatal: git upload-pack: not our ref deadbeef' },
  );
  assert.deepEqual(
    classifyRestoreError({ error: 'runner_operation_failed', detail: 'workspace_restore: recovery_snapshot_mismatch' }),
    { permanent: true, code: 'recovery_snapshot_mismatch', reason: 'checkpoint_snapshot_mismatch', detail: 'workspace_restore: recovery_snapshot_mismatch' },
  );
  assert.deepEqual(
    classifyRestoreError({ error: 'runner_operation_failed', detail: 'workspace_restore: invalid_recovery_snapshot' }),
    { permanent: true, code: 'invalid_recovery_snapshot', reason: 'invalid_recovery_snapshot', detail: 'workspace_restore: invalid_recovery_snapshot' },
  );
  assert.equal(
    classifyRestoreError({ error: 'runner_operation_failed', detail: 'workspace_restore: git_worktree_busy: index.lock; retry later' }).permanent,
    false,
  );
  assert.equal(
    classifyRestoreError({ error: 'runner_operation_failed', detail: 'workspace_restore: opaque legacy error' }).permanent,
    false,
  );
});

test('restoreCheckpoint immediately clears permanently missing recovery and matching pending integration without entering waiting_environment', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bot-checkpoint-perm-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = await makeStore(t);
  const manager = new LocalManager('101', root);
  await manager.call('PUT', '/v1/projects/101');

  const sourceWs = randomWorkspaceId();
  const nextWs = randomWorkspaceId();
  const baseSha = 'a'.repeat(40);
  const baseTree = 'b'.repeat(40);

  await initGitWorkspace(manager, sourceWs, 'original\n');
  await initGitWorkspace(manager, nextWs, 'original\n');

  const initialInput = {
    snapshot_sha: baseSha,
    source_tree: baseTree,
    integration: { id: 'int-1', state: 'applied', target_base: baseSha },
  };
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,workspace_id,generation,head_sha,claim_token) VALUES('t1','101','task.request','running','model','s',?,?,1,?,'claim-1')",
    JSON.stringify(initialInput), sourceWs, baseSha,
  );
  await seed(store, "INSERT INTO task_claims VALUES('t1','101','claim-1','now')");
  await seed(store, "INSERT INTO task_merge_requests VALUES('t1',?,'merge','{}',1,'integrating',0,NULL,'now')",
    'c'.repeat(40),
  );

  const logs = [];
  const sourceTask = copyGet(store, "SELECT * FROM tasks WHERE id='t1'");
  const sourceSpace = new Workspace(store, manager, sourceTask, new Redactor(), async () => {}, entry => logs.push(entry));
  await sourceSpace.write('edit', 'file.txt', Buffer.from('unpublished progress\n'));
  const saved = await checkpoint(store, sourceTask, sourceSpace);
  assert.ok(saved?.sha);

  // Confirm checkpoint() updated integration to pending pointing at sourceWs
  const afterCkpt = JSON.parse(copyGet(store, "SELECT input FROM tasks WHERE id='t1'").input);
  assert.equal(afterCkpt.recovery.source_workspace_id, sourceWs);
  assert.equal(afterCkpt.integration.state, 'pending');
  assert.equal(afterCkpt.integration.source_workspace_id, sourceWs);

  // Physically remove the source workspace directory (simulating cleanup / container reset)
  rmSync(join(root, 'tasks', sourceWs), { recursive: true, force: true });

  // Switch task to fresh workspace nextWs and invoke restoreCheckpoint
  await seed(store, "UPDATE tasks SET workspace_id=?,attempt=attempt+1 WHERE id='t1'", nextWs);
  const targetTask = copyGet(store, "SELECT * FROM tasks WHERE id='t1'");
  const targetSpace = new Workspace(store, manager, targetTask, new Redactor(), async () => {}, entry => logs.push(entry));

  const res = await restoreCheckpoint(store, targetTask, targetSpace, baseSha);
  assert.deepEqual(res, {
    restored: false,
    cleared: true,
    clearedIntegration: true,
    reason: 'checkpoint_source_missing',
  });

  // Both input.recovery and matching pending input.integration are cleared; merge request is blocked
  const afterFallback = JSON.parse(copyGet(store, "SELECT input FROM tasks WHERE id='t1'").input);
  assert.equal(afterFallback.recovery, undefined);
  assert.equal(afterFallback.integration, undefined);
  assert.equal(copyGet(store, "SELECT state FROM task_merge_requests WHERE task_id='t1'").state, 'blocked');
  assert.equal(copyGet(store, "SELECT error FROM task_merge_requests WHERE task_id='t1'").error, 'integration_source_missing');

  // History records checkpoint_not_restored with original checkpoint metadata and is visible in read_task_history
  const notRestored = copyGet(store, "SELECT data FROM task_history WHERE task_id='t1' AND type='checkpoint_not_restored' ORDER BY id DESC LIMIT 1");
  assert.ok(notRestored);
  const data = JSON.parse(notRestored.data);
  assert.equal(data.reason, 'checkpoint_source_missing');
  assert.equal(data.permanent, true);
  assert.equal(data.cleared_integration, true);
  assert.equal(data.checkpoint.source_workspace_id, sourceWs);
  assert.equal(data.checkpoint.sha, saved.sha);

  const historyPage = await new TaskRecords(store).tool('t1', 'read_task_history', { offset: 0, limit: 20 });
  assert.ok(historyPage.observations.some(o => o.type === 'checkpoint_not_restored'));

  // Task log clearly states fallback to clean head_sha
  const fallbackLog = logs.find(l => l.type === 'checkpoint_fallback');
  assert.ok(fallbackLog);
  assert.equal(fallbackLog.reason, 'checkpoint_source_missing');
  assert.match(fallbackLog.detail, /干净的基准提交/);

  // Target workspace stays clean at baseline
  const file = await targetSpace.call('read-after-fallback', { type: 'workspace_read', path: 'file.txt' });
  assert.equal(file.content, 'original\n');
});

test('restoreCheckpoint preserves unrelated pending integration pointing to a different workspace', async t => {
  const store = await makeStore(t);
  const sourceWs = randomWorkspaceId();
  const otherWs = randomWorkspaceId();
  const nextWs = randomWorkspaceId();
  const baseSha = '1'.repeat(40);
  const ckptSha = '2'.repeat(40);
  const ckptTree = '3'.repeat(40);

  const recovery = { source_workspace_id: sourceWs, base_sha: baseSha, revision: 1, sha: ckptSha, tree_sha: ckptTree };
  const unrelatedIntegration = { id: 'int-other', state: 'pending', source_workspace_id: otherWs, sha: '4'.repeat(40), tree_sha: '5'.repeat(40), base_tree: '6'.repeat(40) };
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,workspace_id,generation,head_sha,claim_token) VALUES('t2','101','task.request','running','prepare','s',?,?,1,?,'claim-2')",
    JSON.stringify({ recovery, integration: unrelatedIntegration }), nextWs, baseSha,
  );
  await seed(store, "INSERT INTO task_claims VALUES('t2','101','claim-2','now')");
  await new TaskRecords(store).history('t2', 'artifact_checkpoint', recovery);

  const fakeManager = {
    async call() {
      return { ok: false, error: 'invalid_recovery_source', permanent: true, detail: 'workspace_restore: invalid_recovery_source' };
    },
  };
  const task = copyGet(store, "SELECT * FROM tasks WHERE id='t2'");
  const space = new Workspace(store, fakeManager, task, new Redactor(), async () => {}, () => {});

  const res = await restoreCheckpoint(store, task, space, baseSha);
  assert.equal(res.cleared, true);
  assert.equal(res.clearedIntegration, false);
  const updated = JSON.parse(copyGet(store, "SELECT input FROM tasks WHERE id='t2'").input);
  assert.equal(updated.recovery, undefined);
  assert.deepEqual(updated.integration, unrelatedIntegration);
});

test('restoreCheckpoint retries transient failures with fresh keys, succeeds on recovery, and converges at cap', async t => {
  const store = await makeStore(t);
  const sourceWs = randomWorkspaceId();
  const nextWs = randomWorkspaceId();
  const baseSha = 'a'.repeat(40);
  const ckptSha = 'b'.repeat(40);
  const ckptTree = 'c'.repeat(40);
  const recovery = { source_workspace_id: sourceWs, base_sha: baseSha, revision: 1, sha: ckptSha, tree_sha: ckptTree };

  // Subtest A: transient failure twice (manager_unavailable HttpError, then git_worktree_busy), succeeds on 3rd try
  {
    await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,workspace_id,generation,head_sha,claim_token) VALUES('ta','101','task.request','running','prepare','s',?,?,1,?,'claim-a')",
      JSON.stringify({ recovery }), nextWs, baseSha,
    );
    await seed(store, "INSERT INTO task_claims VALUES('ta','101','claim-a','now')");
    await new TaskRecords(store).history('ta', 'artifact_checkpoint', recovery);

    let callCount = 0;
    const managerA = {
      async call() {
        callCount++;
        if (callCount === 1) throw new HttpError(503, 'manager_unavailable');
        if (callCount === 2) return { ok: false, error: 'git_worktree_busy', permanent: false, detail: 'workspace_restore: git_worktree_busy: index.lock' };
        return { ok: true, result: { restored: true, tree_sha: ckptTree } };
      },
    };
    const task = copyGet(store, "SELECT * FROM tasks WHERE id='ta'");
    const space = new Workspace(store, managerA, task, new Redactor(), async () => {}, () => {});

    await assert.rejects(
      restoreCheckpoint(store, task, space, baseSha),
      err => err instanceof TaskError && err.code === 'checkpoint_unavailable' && err.state === 'waiting_environment',
    );
    await assert.rejects(
      restoreCheckpoint(store, task, space, baseSha),
      err => err instanceof TaskError && err.code === 'checkpoint_unavailable' && err.state === 'waiting_environment',
    );
    const ok = await restoreCheckpoint(store, task, space, baseSha);
    assert.deepEqual(ok, { restored: true });
    assert.equal(callCount, 3, 'each retry must use a fresh operation key rather than replaying cached task_tools failure');

    // A subsequent call in the same workspace is an idempotent no-op
    const again = await restoreCheckpoint(store, task, space, baseSha);
    assert.deepEqual(again, { restored: true, alreadyRestored: true });
    assert.equal(callCount, 3);
    assert.equal(copyGet(store, "SELECT count(*) n FROM task_history WHERE task_id='ta' AND type='checkpoint_restored'").n, 1);
  }

  // Subtest B: persistent transient/legacy-opaque failure converges after MAX_CHECKPOINT_RESTORE_ATTEMPTS
  {
    await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,workspace_id,generation,head_sha,claim_token) VALUES('tb','101','task.request','running','prepare','s',?,?,1,?,'claim-b')",
      JSON.stringify({ recovery }), nextWs, baseSha,
    );
    await seed(store, "INSERT INTO task_claims VALUES('tb','101','claim-b','now')");
    await new TaskRecords(store).history('tb', 'artifact_checkpoint', recovery);

    let callCount = 0;
    const managerB = {
      async call() {
        callCount++;
        return { ok: false, error: 'runner_operation_failed', detail: 'workspace_restore: legacy opaque failure' };
      },
    };
    const logs = [];
    const task = copyGet(store, "SELECT * FROM tasks WHERE id='tb'");
    const space = new Workspace(store, managerB, task, new Redactor(), async () => {}, entry => logs.push(entry));

    for (let i = 1; i < MAX_CHECKPOINT_RESTORE_ATTEMPTS; i++) {
      await assert.rejects(
        restoreCheckpoint(store, task, space, baseSha),
        err => err instanceof TaskError && err.code === 'checkpoint_unavailable' && err.state === 'waiting_environment',
      );
    }
    const converged = await restoreCheckpoint(store, task, space, baseSha);
    assert.deepEqual(converged, {
      restored: false,
      cleared: true,
      clearedIntegration: false,
      reason: 'checkpoint_restore_exhausted',
    });
    assert.equal(callCount, MAX_CHECKPOINT_RESTORE_ATTEMPTS);
    assert.equal(JSON.parse(copyGet(store, "SELECT input FROM tasks WHERE id='tb'").input).recovery, undefined);
    const history = copyGet(store, "SELECT data FROM task_history WHERE task_id='tb' AND type='checkpoint_not_restored'");
    assert.equal(JSON.parse(history.data).reason, 'checkpoint_restore_exhausted');
    assert.equal(JSON.parse(history.data).failures, MAX_CHECKPOINT_RESTORE_ATTEMPTS);
    assert.ok(logs.some(l => l.type === 'checkpoint_fallback' && l.reason === 'checkpoint_restore_exhausted'));
  }
});

test('restoreCheckpoint unblocks pre-upgrade cached legacy task_tools failures immediately and leaves disk_full intact', async t => {
  const store = await makeStore(t);
  const sourceWs = randomWorkspaceId();
  const nextWs = randomWorkspaceId();
  const baseSha = '1'.repeat(40);
  const ckptSha = '2'.repeat(40);
  const ckptTree = '3'.repeat(40);
  const recovery = { source_workspace_id: sourceWs, base_sha: baseSha, revision: 1, sha: ckptSha, tree_sha: ckptTree };

  // Pre-upgrade task with cached legacy runner_operation_failed row in task_tools
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,workspace_id,generation,head_sha,attempt,claim_token) VALUES('tlegacy','101','task.request','waiting_environment','prepare','s',?,?,1,?,4,'claim-l')",
    JSON.stringify({ recovery }), nextWs, baseSha,
  );
  await seed(store, "INSERT INTO task_claims VALUES('tlegacy','101','claim-l','now')");
  await new TaskRecords(store).history('tlegacy', 'artifact_checkpoint', recovery);
  const cachedOpId = operationId(`tlegacy:4:restore:${ckptSha}`);
  const cachedReq = { operation_id: cachedOpId, generation: 1, request: { type: 'workspace_restore', source_workspace_id: sourceWs, sha: ckptSha, tree_sha: ckptTree, workspace_id: nextWs } };
  await seed(store, "INSERT INTO task_tools(id,task_id,request,result,state) VALUES(?,?,?,?,'completed')",
    cachedOpId,
    'tlegacy',
    JSON.stringify(cachedReq),
    JSON.stringify({ error: 'runner_operation_failed', detail: 'workspace_restore: invalid_recovery_source' }),
  );

  let managerCalled = false;
  const neverCalledManager = { async call() { managerCalled = true; throw new Error('should replay cached row'); } };
  const task = copyGet(store, "SELECT * FROM tasks WHERE id='tlegacy'");
  const space = new Workspace(store, neverCalledManager, task, new Redactor(), async () => {}, () => {});

  const res = await restoreCheckpoint(store, task, space, baseSha);
  assert.equal(managerCalled, false);
  assert.equal(res.cleared, true);
  assert.equal(res.reason, 'checkpoint_source_missing');
  assert.equal(JSON.parse(copyGet(store, "SELECT input FROM tasks WHERE id='tlegacy'").input).recovery, undefined);

  // disk_full must propagate as VolumeFull without clearing input.recovery
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,workspace_id,generation,head_sha,claim_token) VALUES('tdisk','101','task.request','running','prepare','s',?,?,1,?,'claim-d')",
    JSON.stringify({ recovery }), nextWs, baseSha,
  );
  await seed(store, "INSERT INTO task_claims VALUES('tdisk','101','claim-d','now')");
  await new TaskRecords(store).history('tdisk', 'artifact_checkpoint', recovery);
  const fullManager = { async call() { return { ok: false, error: 'disk_full', detail: 'no space left' }; } };
  const diskTask = copyGet(store, "SELECT * FROM tasks WHERE id='tdisk'");
  const diskSpace = new Workspace(store, fullManager, diskTask, new Redactor(), async () => {}, () => {});
  await assert.rejects(
    restoreCheckpoint(store, diskTask, diskSpace, baseSha),
    err => err instanceof VolumeFull && err.code === 'disk_full' && err.state === 'waiting_environment',
  );
  assert.deepEqual(JSON.parse(copyGet(store, "SELECT input FROM tasks WHERE id='tdisk'").input).recovery, recovery);
});

test('restoreInheritedArtifact converges permanently missing or exhausted parent artifacts to failed without auto-retry', async t => {
  const store = await makeStore(t);
  const parentWs = randomWorkspaceId();
  const childWs = randomWorkspaceId();
  const sha = 'a'.repeat(40);
  const treeSha = 'b'.repeat(40);

  // Verify failure classification: task_changed, NOT self-healing -> stays failed (never loops in retry_wait)
  assert.equal(failureCause('inherited_artifact_unavailable', 'failed'), 'task_changed');
  assert.equal(automaticState('inherited_artifact_unavailable', 'failed'), 'failed');
  const explained = explainFailure('inherited_artifact_unavailable', 'failed');
  assert.equal(explained.cause, 'task_changed');
  assert.equal(explained.automatic, false);
  assert.match(explained.action, /来源父任务的本地未推送成果/);

  // Permanent missing -> immediate convergence to failed (inherited_artifact_unavailable)
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,workspace_id,generation,head_sha,claim_token) VALUES('child-perm','101','task.request','running','prepare','s','{}',?,1,?,'claim-cp')",
    childWs, sha,
  );
  await seed(store, "INSERT INTO task_claims VALUES('child-perm','101','claim-cp','now')");
  const logs = [];
  const permManager = { async call() { return { ok: false, error: 'invalid_recovery_source', permanent: true, detail: 'workspace_restore: invalid_recovery_source' }; } };
  const permTask = copyGet(store, "SELECT * FROM tasks WHERE id='child-perm'");
  const permSpace = new Workspace(store, permManager, permTask, new Redactor(), async () => {}, entry => logs.push(entry));

  await assert.rejects(
    restoreInheritedArtifact(store, permTask, permSpace, { parentTaskId: 'parent-1', candidateId: 'cand-1', sourceWorkspaceId: parentWs, sha, treeSha }),
    err => err instanceof TaskError && err.code === 'inherited_artifact_unavailable' && err.state === 'failed',
  );
  const notRestored = copyGet(store, "SELECT data FROM task_history WHERE task_id='child-perm' AND type='inherited_artifact_not_restored'");
  assert.ok(notRestored);
  assert.equal(JSON.parse(notRestored.data).reason, 'checkpoint_source_missing');
  assert.ok(logs.some(l => l.type === 'inherited_artifact_unavailable'));

  // Transient error -> bounded waiting_environment retries, then converges to failed on 3rd attempt
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,workspace_id,generation,head_sha,claim_token) VALUES('child-trans','101','task.request','running','prepare','s','{}',?,1,?,'claim-ct')",
    childWs, sha,
  );
  await seed(store, "INSERT INTO task_claims VALUES('child-trans','101','claim-ct','now')");
  let transientCalls = 0;
  const transManager = {
    async call() {
      transientCalls++;
      if (transientCalls <= MAX_CHECKPOINT_RESTORE_ATTEMPTS) throw new HttpError(503, 'manager_unavailable');
      return { ok: true, result: { restored: true, tree_sha: treeSha } };
    },
  };
  const transTask = copyGet(store, "SELECT * FROM tasks WHERE id='child-trans'");
  const transSpace = new Workspace(store, transManager, transTask, new Redactor(), async () => {}, () => {});

  for (let i = 1; i < MAX_CHECKPOINT_RESTORE_ATTEMPTS; i++) {
    await assert.rejects(
      restoreInheritedArtifact(store, transTask, transSpace, { parentTaskId: 'parent-1', candidateId: 'cand-2', sourceWorkspaceId: parentWs, sha, treeSha }),
      err => err instanceof TaskError && err.code === 'checkpoint_unavailable' && err.state === 'waiting_environment',
    );
  }
  await assert.rejects(
    restoreInheritedArtifact(store, transTask, transSpace, { parentTaskId: 'parent-1', candidateId: 'cand-2', sourceWorkspaceId: parentWs, sha, treeSha }),
    err => err instanceof TaskError && err.code === 'inherited_artifact_unavailable' && err.state === 'failed',
  );
  assert.equal(transientCalls, MAX_CHECKPOINT_RESTORE_ATTEMPTS);

  // If a human later clicks manual retry (same attempt) after outage heals, monotonic attempt counter avoids cached failures and succeeds
  const recovered = await restoreInheritedArtifact(store, transTask, transSpace, { parentTaskId: 'parent-1', candidateId: 'cand-2', sourceWorkspaceId: parentWs, sha, treeSha });
  assert.deepEqual(recovered, { restored: true });
  assert.equal(transientCalls, MAX_CHECKPOINT_RESTORE_ATTEMPTS + 1);
  const idempotent = await restoreInheritedArtifact(store, transTask, transSpace, { parentTaskId: 'parent-1', candidateId: 'cand-2', sourceWorkspaceId: parentWs, sha, treeSha });
  assert.deepEqual(idempotent, { restored: true, alreadyRestored: true });
  assert.equal(transientCalls, MAX_CHECKPOINT_RESTORE_ATTEMPTS + 1);
});
