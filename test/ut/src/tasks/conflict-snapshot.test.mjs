import test from 'node:test';
import assert from 'node:assert/strict';
import { importConflictCommitsForSnapshot } from '../../../../dist/tasks/conflict-snapshot.js';
import { blobSha, TaskError } from '../../../../dist/agent/common.js';

const base = 'a'.repeat(40), head = 'b'.repeat(40), shared = 'c'.repeat(40), older = 'd'.repeat(40);
const content = Buffer.from('shared content'), sha = blobSha(content);

function fixture() {
  const parent = new Map([[base, shared], [head, shared], [shared, older]]);
  const imports = [], reads = [];
  const workspace = { async call(_id, payload) { imports.push(payload); } };
  const github = {
    path: path => path,
    async request(_method, path) {
      if (path.startsWith('/git/trees/')) {
        return { tree: [{ type: 'blob', mode: '100644', path: 'file.txt', sha }] };
      }
      const id = path.slice('/git/commits/'.length);
      return { tree: { sha: '0' + id.slice(1) }, parents: parent.has(id) ? [{ sha: parent.get(id) }] : [] };
    },
    async snapshotBlob(id) {
      reads.push(id);
      return { encoding: 'base64', content: content.toString('base64') };
    },
  };
  return { github, workspace, imports, reads };
}

test('conflict snapshot stops at the shared boundary and reads repeated blobs once across trees', async () => {
  const { github, workspace, imports, reads } = fixture();
  await importConflictCommitsForSnapshot(github, workspace, base, head);
  assert.deepEqual(reads, [sha]);
  assert.equal(imports.length, 1);
  const { type, commits, conflict_base_sha, pr_head_sha } = imports[0];
  assert.deepEqual([type, conflict_base_sha, pr_head_sha], ['workspace_import_commits', base, head]);
  assert.equal(commits[0].sha, shared);
  assert.equal(commits[0].boundary_lca, true);
  assert.deepEqual(commits[0].parents, [older]);
  assert.deepEqual(commits.slice(1).map(c => c.sha).sort(), [base, head]);
  for (const commit of commits) {
    assert.deepEqual(commit.files, [{ path: 'file.txt', mode: '100644', sha, base64: content.toString('base64') }]);
  }
});

test('conflict snapshot rejects mismatched content before writing to the workspace', async () => {
  const { github, workspace, imports } = fixture();
  github.snapshotBlob = async () => ({ encoding: 'base64', content: Buffer.from('corrupt').toString('base64') });
  await assert.rejects(importConflictCommitsForSnapshot(github, workspace, base, null),
    error => error instanceof TaskError && error.code === 'github_blob_mismatch' && error.state === 'retry_wait');
  assert.deepEqual(imports, []);
});
