import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {
  readDevelopmentCandidate,
} from '../../../../dist/storage/payloads.js';
import { deterministicCandidateIssues } from '../../../../dist/tasks/acceptance.js';
import { readRelatedArtifact } from '../../../../dist/tasks/related.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { workspace as runnerWorkspace } from '../../../../runner/workspace.mjs';
import { validateCall } from '../../../../manager/project-runner-calls.mjs';
import { Docker } from '../../../../manager/docker.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

async function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'prod-hardening-'));
  const store = await openStore(join(dir, 'control.sqlite'), Buffer.alloc(32, 7));
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01')");
  await seed(store, 'INSERT INTO repositories VALUES(?,?,?,?)', '101', 'fixture/repo', '1', 'a');
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,object_number,status,phase,summary,input,created_at,updated_at) VALUES('t1','101','task.request',1,'running','model','s','{}','2026-01-01','2026-01-01')");
  return { dir, store };
}

test('readDevelopmentCandidate preserves read-only compatibility for historical externalized-blob and inline rows', async t => {
  const { store } = await makeStore(t);
  const largeFiles = Array.from({ length: 60 }, (_, i) => ({
    path: `src/file-${i}.ts`,
    mode: '100644',
    sha: String(i).padStart(40, 'a'),
    size: 512,
    base64: Buffer.from(`export const x${i} = ${'v'.repeat(200)};`).toString('base64'),
  }));
  const snapshotFiles = largeFiles.map(({ path, mode, sha }) => ({ path, mode, sha }));
  const filesBlob = await store.trajectories.putBlob(largeFiles, '101');
  const snapshotBlob = await store.trajectories.putBlob(snapshotFiles, '101');
  const externalizedRow = {
    tree_sha: '1'.repeat(40),
    local_sha: '2'.repeat(40),
    base_sha: '3'.repeat(40),
    remote_sha: '4'.repeat(40),
    branch: 'bot/task-t1',
    files: { ...filesBlob, count: largeFiles.length },
    snapshot_files: { ...snapshotBlob, count: snapshotFiles.length },
    skipped_files: [],
  };
  await seed(store, 'INSERT INTO development_candidates VALUES(?,?)', 't1', JSON.stringify(externalizedRow));

  const loaded = await readDevelopmentCandidate(store, 't1', true);
  assert.equal(loaded.files.length, 60);
  assert.equal(loaded.files[0].base64, largeFiles[0].base64);
  assert.equal(loaded.snapshot_files.length, 60);
  assert.equal(loaded.remote_sha, '4'.repeat(40));

  const meta = await readDevelopmentCandidate(store, 't1');
  assert.equal(meta.base_sha, '3'.repeat(40));
  assert.equal(meta.files, undefined, 'meta reader strips externalized blob ref');
  assert.equal(meta.snapshot_files, undefined, 'meta reader strips externalized snapshot_files ref');

  // Legacy inline row remains readable too.
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,object_number,status,phase,summary,input,created_at,updated_at) VALUES('t2','101','task.request',2,'completed','done','s','{}','2026-01-01','2026-01-01')");
  await seed(store, 'INSERT INTO development_candidates VALUES(?,?)', 't2', JSON.stringify({
    tree_sha: '1'.repeat(40),
    local_sha: '2'.repeat(40),
    base_sha: '3'.repeat(40),
    branch: 'bot/task-t2',
    files: largeFiles,
    snapshot_files: snapshotFiles,
    skipped_files: [],
  }));
  assert.equal((await readDevelopmentCandidate(store, 't2', true)).files.length, 60);
});

test('workspace_read honors max_bytes and skip_binary on disk and git commits, and spills/truncates >1MiB reads', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-read-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wsId = 'a'.repeat(48), tasksRoot = join(dir, 'tasks'), storeRoot = join(dir, 'store'), repo = join(tasksRoot, wsId, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'small.txt'), 'hello world\n');
  writeFileSync(join(repo, 'binary.dat'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02]));
  const bigText = 'line-of-text\n'.repeat(120_000); // ~1.56 MiB
  writeFileSync(join(repo, 'large.log'), bigText);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'bot@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'bot'], { cwd: repo });
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

  // Disk reads with max_bytes and skip_binary
  const skipBigDisk = await runnerWorkspace({ type: 'workspace_read', workspace_id: wsId, path: 'large.log', max_bytes: 262144, skip_binary: true }, tasksRoot, storeRoot);
  assert.deepEqual(skipBigDisk, { skipped: true, reason: 'file_too_large', size: Buffer.byteLength(bigText) });

  const skipBinDisk = await runnerWorkspace({ type: 'workspace_read', workspace_id: wsId, path: 'binary.dat', max_bytes: 262144, skip_binary: true }, tasksRoot, storeRoot);
  assert.deepEqual(skipBinDisk, { skipped: true, reason: 'binary_file', size: 7 });

  // Git sha reads with max_bytes and skip_binary
  const skipBigGit = await runnerWorkspace({ type: 'workspace_read', workspace_id: wsId, path: 'large.log', sha, max_bytes: 262144, skip_binary: true }, tasksRoot, storeRoot);
  assert.deepEqual(skipBigGit, { skipped: true, reason: 'file_too_large', size: Buffer.byteLength(bigText), version: sha });

  const skipBinGit = await runnerWorkspace({ type: 'workspace_read', workspace_id: wsId, path: 'binary.dat', sha, max_bytes: 262144, skip_binary: true }, tasksRoot, storeRoot);
  assert.deepEqual(skipBinGit, { skipped: true, reason: 'binary_file', size: 7, version: sha });

  // Unbounded >1 MiB read returns bounded preview + readable path instead of multi-MB inline string
  const truncatedDisk = await runnerWorkspace({ type: 'workspace_read', workspace_id: wsId, path: 'large.log' }, tasksRoot, storeRoot);
  assert.equal(truncatedDisk.truncated, true);
  assert.equal(truncatedDisk.size, Buffer.byteLength(bigText));
  assert.ok(truncatedDisk.content.length < 200_000 && truncatedDisk.path.endsWith('/large.log'));

  const truncatedGit = await runnerWorkspace({ type: 'workspace_read', workspace_id: wsId, path: 'large.log', sha }, tasksRoot, storeRoot);
  assert.equal(truncatedGit.truncated, true);
  assert.ok(truncatedGit.log_path && readFileSync(truncatedGit.log_path, 'utf8') === bigText, 'full git content spilled to log_path');

  // validateCall accepts max_bytes/skip_binary only on workspace_read
  assert.doesNotThrow(() => validateCall({ type: 'workspace_read', workspace_id: wsId, path: 'a.txt', max_bytes: 262144, skip_binary: true }));
  assert.throws(() => validateCall({ type: 'workspace_read', workspace_id: wsId, path: 'a.txt', max_bytes: 0 }), /invalid_runner_request/);
  assert.throws(() => validateCall({ type: 'workspace_command', workspace_id: wsId, command: 'ls', max_bytes: 100 }), /invalid_runner_request/);
});

test('manager Docker.request retains 4 MiB default cap while allowing explicit finite per-call overrides', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'docker-sock-'));
  const sock = relative(process.cwd(), join(dir, 'docker.sock'));
  const payload = Buffer.alloc(5 * 1024 * 1024, 0x61); // 5 MiB > default 4 MiB cap
  const server = http.createServer((_req, res) => { res.writeHead(200); res.end(payload); });
  await new Promise(resolve => server.listen(sock, resolve));
  t.after(() => new Promise(resolve => server.close(() => { rmSync(dir, { recursive: true, force: true }); resolve(); })));

  const docker = new Docker(sock);
  await assert.rejects(docker.request('GET', '/large', undefined, true, 15000), /docker_response_too_large/, 'default 4 MiB cap still protects Docker API calls');
  await assert.rejects(docker.request('GET', '/large', undefined, true, 15000, 0), /docker_response_too_large/, 'passing 0 cannot disable response cap');
  const raw = await docker.request('GET', '/large', undefined, true, 15000, 8 * 1024 * 1024);
  assert.equal(raw.length, payload.length, 'explicit finite higher cap allows 5 MiB response');
});

test('readRelatedArtifact marks truncated >1 MiB workspace_read results as incomplete instead of complete: true', async t => {
  const { store } = await makeStore(t);
  const records = new TaskRecords(store);
  const rootId = 'r'.repeat(48), childId = 'c'.repeat(48), wsId = 'w'.repeat(48);
  const bigSha = '9'.repeat(40);
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,object_number,status,phase,summary,input,workspace_id,generation,created_at,updated_at) VALUES(?,'101','task.request',1,'running','model','root','{}',?,1,'2026-01-01','2026-01-01')", rootId, 'a'.repeat(48));
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,object_number,status,phase,summary,input,workspace_id,generation,created_at,updated_at) VALUES(?,'101','task.request',2,'running','model','child','{}',?,1,'2026-01-01','2026-01-01')", childId, wsId);
  await seed(store, "INSERT INTO task_children VALUES(?,?,'2026-01-01')", rootId, childId);
  await records.contract(rootId, { goal: 'root', scope: ['s'], criteria: ['c'], endpoint: 'artifact', completeness: 'explicit' });
  await records.contract(childId, { goal: 'child', scope: ['s'], criteria: ['c'], endpoint: 'artifact', completeness: 'explicit' });
  const cand = await records.submit(childId, [{ kind: 'code', reference: 'task:' + childId, version: '1'.repeat(40), content: { local_sha: '2'.repeat(40), files: [{ path: 'big.log', sha: bigSha }] } }], [], { summary: 'done' });
  await records.decide(childId, cand.id, cand.revision, { outcome: 'pass', reason: 'ok', gaps: [], criteria_results: [] }, 'completed', true);

  const task = copyGet(store, 'SELECT * FROM tasks WHERE id=?', rootId);
  const fakeManager = {
    async call(_m, _p, body) {
      if (body?.request?.type === 'workspace_read') {
        return { ok: true, result: { content: 'head\n[omitted]\ntail', truncated: true, size: 2_000_000, log_path: '/workspace/tasks/' + wsId + '/logs/read.out', version: '2'.repeat(40) } };
      }
      return { ok: true, result: {} };
    },
  };
  const fakeWorkspace = { manager: fakeManager, redactor: new Redactor([]), guard: async () => {}, log: () => {} };
  const page = await readRelatedArtifact(store, task, fakeWorkspace, { task_id: childId, candidate_id: cand.id, path: 'big.log', offset: 0, length: 8000 });
  assert.equal(page.truncated, true);
  assert.equal(page.complete, false, 'truncated preview must never report complete: true');
  assert.equal(page.total_bytes, 2_000_000);
  assert.equal(page.log_path, '/workspace/tasks/' + wsId + '/logs/read.out');
});

test('acceptance preflight skips binary and oversized files without calling workspace_read, and bounds text reads', async t => {
  const { store } = await makeStore(t);
  const calls = [];
  const workspace = {
    async call(_key, req) {
      calls.push(req);
      if (req.path === 'src/conflict.ts') return { content: '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> main\n' };
      return { skipped: true, reason: 'file_too_large', size: 500_000 };
    },
  };
  const candidate = {
    claims: {},
    artifacts: [{
      kind: 'code',
      content: {
        local_sha: 'a'.repeat(40),
        snapshot_files: [],
        files: [
          { path: 'assets/playwright-mcp-0.0.78.zip', sha: '1'.repeat(40) },
          { path: 'assets/bee-flying.webp', sha: '2'.repeat(40) },
          { path: 'assets/big.txt', sha: '3'.repeat(40), size: 300_000 },
          { path: 'assets/unknown-big.txt', sha: '4'.repeat(40) },
          { path: 'src/conflict.ts', sha: '5'.repeat(40) },
        ],
      },
    }],
  };
  const issues = await deterministicCandidateIssues(store, { id: 't1' }, workspace, candidate, new Redactor([]));
  assert.deepEqual(calls.map(c => c.path), ['assets/unknown-big.txt', 'src/conflict.ts'], 'binary and >256KiB files never call workspace_read');
  assert.ok(calls.every(c => c.max_bytes === 262144 && c.skip_binary === true), 'preflight bounds workspace_read calls');
  assert.ok(issues.some(i => i.includes('src/conflict.ts')), 'still detects conflict markers in text files');
});
