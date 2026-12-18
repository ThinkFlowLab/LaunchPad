import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskError } from '../../../../dist/agent/common.js';
import {
  liveWorkflowState,
  readWorkflowFilesFromTrustedCommit,
  readWorkflowStates,
} from '../../../../dist/actions/schedule-guard-workflows.js';

const path = suffix => '/repos/example/project' + suffix;

test('a missing cached blob discards the partial result and reads the same commit from GitHub', async () => {
  const commit = 'a'.repeat(40);
  const sha = 'b'.repeat(40);
  const first = '.github/workflows/a.yml';
  const second = '.github/workflows/b.yml';
  const cached = [];
  const firstSha = 'c'.repeat(40);
  const cache = {
    async listing(repo, ref) {
      cached.push([repo, ref]);
      return { tree: [
        { path: first, mode: '100644', type: 'blob', sha: firstSha },
        { path: second, mode: '100644', type: 'blob', sha },
      ] };
    },
    async blob(repo, key) {
      cached.push([repo, key]);
      return key === firstSha ? Buffer.from('partial') : null;
    },
  };
  const github = {
    path,
    async request(method, url) {
      assert.equal(method, 'GET');
      assert.equal(url, path('/contents/.github/workflows?ref=' + commit));
      return [{ type: 'file', path: first, content: 'inline' }, { type: 'file', path: second, sha }];
    },
    async snapshotBlob(id) {
      assert.equal(id, sha);
      return { encoding: 'base64', content: Buffer.from('blob').toString('base64') };
    },
  };
  assert.deepEqual(await readWorkflowFilesFromTrustedCommit(github, '101', commit, cache), [
    { path: first, content: 'inline' }, { path: second, content: 'blob' },
  ]);
  assert.deepEqual(cached, [['101', commit], ['101', firstSha], ['101', sha]]);
});

test('a full page can close a listing even when some entries lack a usable state', async () => {
  const workflows = Array.from({ length: 100 }, () => ({}));
  workflows[0] = { path: '.github/workflows/Nightly.YML', state: 'active', updated_at: '2026-01-01T02:00:00+02:00' };
  let calls = 0;
  const listing = await readWorkflowStates({
    path,
    async request() {
      calls++;
      return { workflows, total_count: 100 };
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(listing, {
    complete: true,
    states: new Map([['.github/workflows/nightly.yml', { state: 'active', updated_at: '2026-01-01T00:00:00.000Z' }]]),
  });
});

test('a failed second page discards the first page but rate limiting reaches the scheduler', async () => {
  for (const code of ['github_http_503', 'github_rate_limited']) {
    const error = new TaskError(code);
    const github = {
      path,
      async request(_, url) {
        if (url.endsWith('page=1')) return { workflows: Array(100).fill({ path: 'ci.yml', state: 'active' }) };
        assert.equal(url, path('/actions/workflows?per_page=100&page=2'));
        throw error;
      },
    };
    if (code === 'github_rate_limited') await assert.rejects(readWorkflowStates(github), err => err === error);
    else assert.equal(await readWorkflowStates(github), null);
  }
});

test('a missing workflow and a workflow without a state give distinct dispatch checks', async () => {
  for (const [response, expected] of [[null, undefined], [{}, null]]) {
    const github = {
      path,
      async request(_, url) {
        assert.equal(url, path('/actions/workflows/build%20%231.yml'));
        return response;
      },
    };
    assert.equal(await liveWorkflowState(github, 'build #1.yml'), expected);
  }
});
