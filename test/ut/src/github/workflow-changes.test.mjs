import test from 'node:test';
import assert from 'node:assert/strict';
import { automaticState, explainFailure, failureCause } from '../../../../dist/agent/failures.js';
import {
  changedWorkflowPaths,
  isWorkflowPath,
} from '../../../../dist/github/workflow-changes.js';

const shaOf = ch => ch.repeat(40);

test('isWorkflowPath and changedWorkflowPaths detect additions, modifications, deletions and ignore unchanged workflows', () => {
  for (const path of ['.github/workflows/ci.yml', '.github/workflows/sub/test.yaml', '.GitHub/Workflows/Release.yml', '.github/workflows']) {
    assert.equal(isWorkflowPath(path), true, path);
  }
  for (const path of ['.github/CODEOWNERS', '.github/workflows-extra/ci.yml', 'src/.github/workflows/ci.yml', 'README.md', null, 123]) {
    assert.equal(isWorkflowPath(path), false, String(path));
  }

  const unchanged = { path: '.github/workflows/ci.yml', mode: '100644', sha: shaOf('1') };
  const code = { path: 'src/index.ts', mode: '100644', sha: shaOf('2') };
  assert.deepEqual(changedWorkflowPaths([unchanged, { ...code, sha: shaOf('3') }], [unchanged, code]), []);
  assert.deepEqual(
    changedWorkflowPaths([unchanged, { path: '.github/workflows/new.yml', mode: '100644', sha: shaOf('4') }], [unchanged]),
    ['.github/workflows/new.yml'],
  );
  assert.deepEqual(
    changedWorkflowPaths([{ ...unchanged, sha: shaOf('5') }], [unchanged]),
    ['.github/workflows/ci.yml'],
  );
  assert.deepEqual(
    changedWorkflowPaths([{ ...unchanged, mode: '100755' }], [unchanged]),
    ['.github/workflows/ci.yml'],
  );
  assert.deepEqual(
    changedWorkflowPaths([code], [unchanged, code]),
    ['.github/workflows/ci.yml'],
  );
  assert.deepEqual(
    changedWorkflowPaths(
      [{ path: '.github/workflows/b.yml', mode: '100644', sha: shaOf('6') }],
      [{ path: '.github/workflows/a.yml', mode: '100644', sha: shaOf('7') }],
    ),
    ['.github/workflows/a.yml', '.github/workflows/b.yml'],
  );
});

test('failures.ts classifies github_workflows_permission_missing and legacy workflow_changes_not_confirmed with actionable guidance', () => {
  for (const code of ['workflow_changes_not_confirmed', 'github_workflows_permission_missing']) {
    assert.equal(failureCause(code, 'waiting_permission'), 'github_access');
    assert.equal(automaticState(code, 'waiting_permission'), 'waiting_permission');
    const explained = explainFailure(code, 'waiting_permission');
    assert.equal(explained.cause, 'github_access');
    assert.equal(explained.automatic, false);
    assert.equal(explained.attempt_retry, false);
  }
  assert.match(explainFailure('workflow_changes_not_confirmed', 'waiting_permission').action, /已移除该限制/);
  assert.match(explainFailure('workflow_changes_not_confirmed', 'waiting_permission').action, /点「重试」即可继续/);
  assert.match(explainFailure('github_workflows_permission_missing', 'waiting_permission').action, /Workflows: Read and write/);
  assert.match(explainFailure('github_workflows_permission_missing', 'waiting_permission').action, /Review request.*Accept new permissions/);
  const eventAction = explainFailure('actions_workflow_run_subscription_missing', 'waiting_permission').action;
  assert.match(eventAction, /保存后即生效，不必再接受新权限/);
  assert.doesNotMatch(eventAction, /Review request|Accept new permissions/);
  assert.match(explainFailure('actions_permission_missing', 'waiting_permission').action, /Review request.*Accept new permissions/);
});
