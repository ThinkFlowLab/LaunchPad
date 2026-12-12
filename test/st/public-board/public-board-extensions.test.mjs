import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicBoardFixture } from '../../fixtures/public-board-fixtures.mjs';
import { account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { createModelGatewayHub } from '../../../dist/harness/model-gateway.js';
import { storeGithubPacer } from '../../../dist/github/pacer.js';
import { configuredRedactor, configuredRedactorFingerprint } from '../../../dist/core/redaction.js';
import { sshAccess } from '../../../dist/projects/ssh-access.js';
import { createProjectSecretEnvironment } from '../../../dist/projects/secrets.js';
import { RunnerClient } from '../../../manager/runner-client.mjs';
import { validateCall } from '../../../manager/project-runner-calls.mjs';
import { openStore, seed } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';

const botSecretBin = fileURLToPath(new URL('../../../runner/bot-secret.mjs', import.meta.url));
const daemonModulePath = fileURLToPath(new URL('../../../runner/daemon.mjs', import.meta.url));

/**
 * Starts a real child-process `runner/daemon.mjs` (in `BOT_LOCAL_EXECUTION=true` with isolated temp workspace)
 * wired to a real `createModelGatewayHub` (serving `secretAccess` & `sshAccess`) and exposes a `Manager`-compatible
 * `call()` interface over `POST /v1/projects/:id/execute`.
 */
async function realRunnerManagerFixture(t, repositoryId) {
  const root = mkdtempSync(join(tmpdir(), 'board-ext-runner-'));
  const sockDir = mkdtempSync('/tmp/bext-');
  const runnerSock = join(sockDir, 'runner.sock');
  const secretSock = join(sockDir, 'secret-agent.sock');
  const daemonToken = 'a'.repeat(64);

  const gw = createModelGatewayHub();
  const gwServer = http.createServer((req, res) => gw.handleIncoming(req, res));
  gwServer.on('upgrade', (req, socket, head) => gw.handleUpgrade(req, socket, head));
  gwServer.listen(0, '127.0.0.1');
  await once(gwServer, 'listening');
  const gwPort = gwServer.address().port;

  const bootScript = `
    import { startRunnerDaemon } from ${JSON.stringify(daemonModulePath)};
    const d = await startRunnerDaemon({
      socketPath: process.env.TEST_RUNNER_SOCK,
      token: process.env.TEST_DAEMON_TOKEN,
      ssh: false,
      secrets: {
        socketPath: process.env.TEST_SECRET_SOCK,
        upstream: { url: process.env.TEST_UPSTREAM_URL },
      },
    });
    process.stdout.write('READY\\n');
    const stop = async () => { await d.close(); process.exit(0); };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
  `;
  const daemonProc = spawn(process.execPath, ['--input-type=module', '-e', bootScript], {
    env: {
      PATH: process.env.PATH,
      BOT_LOCAL_EXECUTION: 'true',
      BOT_LOCAL_WORKSPACE: root,
      TEST_RUNNER_SOCK: runnerSock,
      TEST_SECRET_SOCK: secretSock,
      TEST_DAEMON_TOKEN: daemonToken,
      TEST_UPSTREAM_URL: `http://127.0.0.1:${gwPort}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let daemonErr = '';
  daemonProc.stderr.on('data', chunk => { daemonErr += chunk.toString('utf8'); });
  await new Promise((resolveReady, rejectReady) => {
    let out = '';
    const onData = chunk => {
      out += chunk.toString('utf8');
      if (out.includes('READY')) {
        daemonProc.stdout.off('data', onData);
        resolveReady();
      }
    };
    daemonProc.stdout.on('data', onData);
    daemonProc.once('exit', code => rejectReady(new Error(`daemon exited early (${code}): ${daemonErr}`)));
    daemonProc.once('error', rejectReady);
  });

  t.after(async () => {
    if (daemonProc.exitCode === null) {
      daemonProc.kill('SIGTERM');
      await Promise.race([once(daemonProc, 'exit'), new Promise(r => setTimeout(r, 3000))]);
      if (daemonProc.exitCode === null) daemonProc.kill('SIGKILL');
    }
    await new Promise(resolve => { gwServer.close(resolve); gwServer.closeAllConnections?.(); });
    rmSync(sockDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  const client = new RunnerClient({ socketPath: runnerSock, token: daemonToken });
  const recordedCommands = [];
  const control = {
    computerState: 'ready',
    onWorkspaceCommand: null,
  };
  const manager = {
    async call(method, path, input) {
      if (method === 'GET' && path === `/v1/projects/${repositoryId}`) {
        return { repository_id: repositoryId, state: control.computerState, generation: 1, revision: 1 };
      }
      if (method === 'POST' && path === `/v1/projects/${repositoryId}/execute`) {
        validateCall(input.request);
        if (input?.request?.type === 'workspace_command') {
          recordedCommands.push({
            command: input.request.command,
            hasSecrets: Boolean(input.secrets),
            hasSsh: Boolean(input.ssh),
          });
          if (typeof control.onWorkspaceCommand === 'function') {
            await control.onWorkspaceCommand(input);
          }
        }
        const rawReq = {
          ...input.request,
          operation_id: input.operation_id,
          ...(input.ssh ? { ssh: input.ssh } : {}),
          ...(input.secrets ? { secrets: input.secrets } : {}),
        };
        return await client.execute(rawReq, { timeoutMs: (rawReq.timeout_ms || 30_000) + 30_000 });
      }
      throw new Error(`unexpected manager call ${method} ${path}`);
    },
  };
  return { root, manager, recordedCommands, control };
}

async function stubBuiltInCollector(input) {
  mkdirSync(join(input.directory, 'board/data'), { recursive: true });
  mkdirSync(join(input.directory, 'public/data', String(input.repository.full_name)), { recursive: true });
  writeFileSync(
    join(input.directory, 'board/data/snapshot.json'),
    JSON.stringify({ repository: { name: input.repository.full_name }, generated_at: '2026-12-03T12:00:00Z' }),
  );
  writeFileSync(
    join(input.directory, 'board/data/manifest.json'),
    JSON.stringify({ schema: 'launchpad.board-manifest/v1', repository: input.repository.full_name, extensions: [] }),
  );
  writeFileSync(join(input.directory, 'summary.json'), JSON.stringify({ repo: input.repository.full_name }));
  writeFileSync(join(input.directory, 'config.json'), JSON.stringify({ bots: [], longOpenIssueDays: 30, internalContributors: {} }));
}

function makeBoardHostFetcher(webhookUrl, boardHost) {
  const target = new URL(webhookUrl);
  return (path, extraHeaders = {}) => new Promise((resolveReq, rejectReq) => {
    const req = http.request({
      host: target.hostname,
      port: target.port,
      path,
      method: 'GET',
      headers: { Host: boardHost, ...extraHeaders },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolveReq({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', rejectReq);
    req.end();
  });
}

function setGitFiles(state, files) {
  const commitSha = '1'.repeat(40);
  const treeSha = '2'.repeat(40);
  const tree = [];
  const blobs = {};
  for (const [path, content] of Object.entries(files)) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const sha = createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
    tree.push({ path, mode: '100644', type: 'blob', sha });
    blobs[sha] = buf;
  }
  state.git = { commitSha, treeSha, tree, blobs };
}

test('board scripts + custom static-site tabs full lifecycle: default-branch cwd, ro scripts dir, cache, narrow secrets, ephemeral GitHub token, dry_run, publish, fail-closed blocks, push paths webhook, RBAC, and delete', async t => {
  const runnerEnv = await realRunnerManagerFixture(t, '101');
  const f = await publicBoardFixture(t, stubBuiltInCollector, {
    manager: runnerEnv.manager,
    cooldownMs: 0,
  });
  const { h, boards, admin, owner, state } = f;
  await repository(admin, owner.id, '101');
  setGitFiles(state, { 'README.md': 'repo-default-branch-marker\n' });

  // Seed initial built-in snapshot.
  await f.hook('seed-builtin');
  await boards.drain();

  const obsSecretVal = 'obs_secret_key_alpha_991122';
  const prodSecretVal = 'prod_deploy_secret_forbidden_887766';
  await createProjectSecretEnvironment(h.store, '101', {
    name: 'board-obs',
    variables: [
      { name: 'OBS_BUCKET', is_secret: false, value: 'dm-e2e-reports' },
      { name: 'OBS_SK', is_secret: true, value: obsSecretVal },
    ],
  }, 'admin');
  await createProjectSecretEnvironment(h.store, '101', {
    name: 'prod-deploy',
    variables: [{ name: 'DEPLOY_KEY', is_secret: true, value: prodSecretVal }],
  }, 'admin');

  // 1. Enabling a custom static-site tab without an independent board origin returns 409 board_origin_required.
  await h.store.settings.remove('public_board.origin');
  const noOrigin = await admin('/api/repositories/101/board/extensions', 'POST', {
    slug: 'e2e',
    title: 'E2E 报告',
    enabled: true,
    command: 'node "$BOARD_SCRIPTS_DIR/build.mjs"',
  });
  assert.equal(noOrigin.status, 409);
  assert.equal(noOrigin.value.error, 'board_origin_required');

  // Configure independent public-board origin.
  const boardHost = 'boards.lifecycle.test';
  const boardOrigin = `https://${boardHost}`;
  await h.store.settings.set('public_board.origin', { origin: boardOrigin, checked_at: new Date().toISOString() });
  const fetchBoard = makeBoardHostFetcher(h.webhook, boardHost);

  // 2. Save independent board scripts via REST API; verify write-time secret blocking.
  const leakScript = await admin('/api/repositories/101/board/scripts', 'PUT', {
    path: 'bad.mjs',
    content: `const secret = ${JSON.stringify(obsSecretVal)};\n`,
  });
  assert.equal(leakScript.status, 400);
  assert.equal(leakScript.value.error, 'board_script_secret_blocked');

  // 2b. Upload a project board data file ($BOARD_DATA_DIR) and verify read-only & non-executable injection.
  const dataSave = await admin('/api/repositories/101/board/data', 'PUT', {
    path: 'e2e/seeded.json',
    content: JSON.stringify({ seeded: 'board-data-ok' }),
  });
  assert.equal(dataSave.status, 200);

  // Script verifies:
  // - cwd === $BOARD_REPO_DIR containing README.md from trusted default branch
  // - $BOARD_SCRIPTS_DIR is read-only & executable bit preserved on helper.sh
  // - $BOARD_DATA_DIR is read-only & non-executable containing e2e/seeded.json
  // - $BOARD_BASE_PATH === '/boards/octo/hello/apps/e2e/'
  // - $BOARD_CACHE_DIR persists across runs
  // - narrow bot-secret sees only 'board-obs' (rejects 'prod-deploy' & writes)
  // - ephemeral GITHUB_TOKEN works in-memory against BOT_GITHUB_API_URL
  // - $BOARD_PREV_DIR is read-only; $BOARD_STATE_DIR persists incrementing counter on publish only
  const buildScript = `
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const readme = readFileSync(join(process.cwd(), 'README.md'), 'utf8').trim();
if (readme !== 'repo-default-branch-marker') throw new Error('unexpected cwd README: ' + readme);
if (process.env.BOARD_BASE_PATH !== '/boards/octo/hello/apps/e2e/') {
  throw new Error('unexpected BOARD_BASE_PATH: ' + process.env.BOARD_BASE_PATH);
}

// Verify $BOARD_SCRIPTS_DIR is read-only and executable script works.
let wroteScripts = false;
try { writeFileSync(join(process.env.BOARD_SCRIPTS_DIR, 'mutate.txt'), 'nope'); wroteScripts = true; } catch {}
if (wroteScripts) throw new Error('BOARD_SCRIPTS_DIR was writable!');
const helperOut = execFileSync(join(process.env.BOARD_SCRIPTS_DIR, 'helper.sh'), [], { encoding: 'utf8' }).trim();
if (helperOut !== 'helper-exec-ok') throw new Error('helper.sh failed: ' + helperOut);

// Verify $BOARD_DATA_DIR is read-only, non-executable, and contains uploaded board data.
const dataPath = join(process.env.BOARD_DATA_DIR, 'e2e', 'seeded.json');
const seededData = JSON.parse(readFileSync(dataPath, 'utf8'));
if (seededData.seeded !== 'board-data-ok') throw new Error('unexpected BOARD_DATA_DIR payload');
if ((statSync(dataPath).mode & 0o111) !== 0) throw new Error('BOARD_DATA_DIR file must not be executable!');
let wroteData = false;
try { writeFileSync(join(process.env.BOARD_DATA_DIR, 'mutate.txt'), 'nope'); wroteData = true; } catch {}
if (wroteData) throw new Error('BOARD_DATA_DIR was writable!');

// Verify persistent $BOARD_CACHE_DIR across runs.
const cacheMarker = join(process.env.BOARD_CACHE_DIR, 'hits.txt');
const cacheHits = existsSync(cacheMarker) ? Number(readFileSync(cacheMarker, 'utf8').trim()) + 1 : 1;
writeFileSync(cacheMarker, String(cacheHits));

// Verify narrow single-env read-only secrets.
const cli = ${JSON.stringify(botSecretBin)};
function runCli(args) {
  try {
    return { ok: true, stdout: execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' };
  } catch (err) {
    return { ok: false, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') };
  }
}
const envNames = JSON.parse(runCli(['list', '--json']).stdout).environments.map(e => e.name);
if (JSON.stringify(envNames) !== JSON.stringify(['board-obs'])) throw new Error('unexpected envs: ' + JSON.stringify(envNames));
const bucket = runCli(['get', 'board-obs', 'OBS_BUCKET']);
if (!bucket.ok || bucket.stdout !== 'dm-e2e-reports') throw new Error('OBS_BUCKET read failed');
if (runCli(['get', 'prod-deploy', 'DEPLOY_KEY']).ok) throw new Error('cross-env secret was NOT blocked');
if (runCli(['add', 'board-obs', 'HACK', '--plain', '--value', '1']).ok) throw new Error('secret write was NOT blocked');

// Verify unified paced GitHub proxy (real installation token never enters container; both BOT_GITHUB_API_URL & GITHUB_API_URL point to local bridge).
if (!process.env.GITHUB_API_URL || process.env.GITHUB_API_URL !== process.env.BOT_GITHUB_API_URL) {
  throw new Error('GITHUB_API_URL must match BOT_GITHUB_API_URL: ' + process.env.GITHUB_API_URL);
}
if (!/^http:\\/\\/127\\.0\\.0\\.1:\\d+$/.test(process.env.GITHUB_API_URL)) {
  throw new Error('GITHUB_API_URL must point to local unified proxy bridge: ' + process.env.GITHUB_API_URL);
}
if (String(process.env.GITHUB_TOKEN || '').includes('ghs_fixture_read')) {
  throw new Error('Real GitHub installation token must never enter container!');
}
const ghRes = await fetch(process.env.GITHUB_API_URL + '/repos/octo/hello', {
  headers: { Authorization: 'Bearer ' + process.env.GITHUB_TOKEN },
});
if (!ghRes.ok) throw new Error('GitHub API failed: ' + ghRes.status);
const ghMeta = await ghRes.json();
// Write attempts and cross-repo reads must be blocked fail-closed by the unified gateway.
const writeBlocked = await fetch(process.env.GITHUB_API_URL + '/repos/octo/hello/issues', {
  method: 'POST',
  headers: { Authorization: 'Bearer ' + process.env.GITHUB_TOKEN, 'Content-Type': 'application/json' },
  body: JSON.stringify({ title: 'nope' }),
});
if (writeBlocked.status !== 403) throw new Error('Expected 403 for write through read-only proxy, got ' + writeBlocked.status);
const crossRepoBlocked = await fetch(process.env.GITHUB_API_URL + '/repos/other/repo', {
  headers: { Authorization: 'Bearer ' + process.env.GITHUB_TOKEN },
});
if (crossRepoBlocked.status !== 403) throw new Error('Expected 403 for cross-repo read, got ' + crossRepoBlocked.status);

// Check $BOARD_PREV_DIR read-only and $BOARD_STATE_DIR counter.
const stateFile = join(process.env.BOARD_STATE_DIR, 'counter.json');
const prevCount = existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, 'utf8')).count || 0) : 0;
let prevSeen = false;
const prevIndex = join(process.env.BOARD_PREV_DIR, 'index.html');
if (existsSync(prevIndex)) {
  prevSeen = true;
  let wrotePrev = false;
  try { writeFileSync(prevIndex, 'mutated'); wrotePrev = true; } catch {}
  if (wrotePrev) throw new Error('BOARD_PREV_DIR was writable!');
}
const nextCount = prevCount + 1;
writeFileSync(stateFile, JSON.stringify({ count: nextCount }));

const summary = {
  repo: ghMeta.full_name,
  count: nextCount,
  bucket: bucket.stdout,
  prev: prevSeen,
  cache_hits: cacheHits,
  trigger: JSON.parse(process.env.BOARD_TRIGGER_JSON || '{}'),
};
writeFileSync(join(process.env.BOARD_OUT_DIR, 'data.json'), JSON.stringify(summary, null, 2));
writeFileSync(
  join(process.env.BOARD_OUT_DIR, 'index.html'),
  '<!doctype html><html><body><h1>E2E #' + nextCount + '</h1><p id="meta">bucket=' + bucket.stdout + ' prev=' + prevSeen + ' cache=' + cacheHits + '</p></body></html>',
);
console.log('built static site #' + nextCount);
`;

  assert.equal((await admin('/api/repositories/101/board/scripts', 'PUT', {
    path: 'helper.sh',
    content: '#!/bin/sh\necho helper-exec-ok\n',
    executable: true,
  })).status, 200);
  assert.equal((await admin('/api/repositories/101/board/scripts', 'PUT', {
    path: 'build.mjs',
    content: buildScript,
  })).status, 200);

  // Command with secret plaintext rejected at write time.
  const leakedCmd = await admin('/api/repositories/101/board/extensions', 'POST', {
    slug: 'leaky',
    title: 'Leaky',
    command: `echo ${obsSecretVal}`,
  });
  assert.equal(leakedCmd.status, 400);
  assert.equal(leakedCmd.value.error, 'board_extension_secret_in_source');

  // 3. Create custom static-site tab via HTTP API.
  const created = await admin('/api/repositories/101/board/extensions', 'POST', {
    slug: 'e2e',
    title: 'UI E2E 回归',
    sort_order: 10,
    enabled: true,
    command: 'node "$BOARD_SCRIPTS_DIR/build.mjs"',
    routing_mode: 'static',
    triggers: {
      webhooks: [{ event: 'push', branch: 'main', paths: ['reports/**'] }],
      schedule: null,
      cooldown_ms: 0,
    },
    runtime: {
      timeout_seconds: 60,
      secret_environment: 'board-obs',
      ssh_target_aliases: [],
      github_read: true,
      max_output_bytes: 50 * 1024 * 1024,
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  assert.equal(created.value.extension.revision, 1);

  // 4. Dry-run executes real build, returns file preview, revokes GitHub token, does NOT publish or mutate $BOARD_STATE_DIR.
  const tokensBefore = state.tokens;
  const revokedBefore = state.revoked;
  const dryRun = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', { mode: 'dry_run' });
  assert.equal(dryRun.status, 201, JSON.stringify(dryRun.value));
  assert.equal(dryRun.value.run.status, 'succeeded', JSON.stringify(dryRun.value.run));
  assert.equal(dryRun.value.run.preview.has_index_html, true);
  assert.equal(dryRun.value.run.preview.total_files, 2);
  assert.ok(state.tokens > tokensBefore);
  assert.ok(state.revoked > revokedBefore);
  assert.ok(storeGithubPacer(h.store).snapshot('installation:1').reads_last_minute >= 1, 'extension github_read must enter unified quota pool');
  assert.ok(runnerEnv.recordedCommands.every(c => !c.command.includes('ghs_fixture_read')));
  assert.equal((await fetchBoard('/boards/octo/hello/apps/e2e/index.html')).status, 404);

  // 5. First publish: state counter starts at #1 (proving dry_run did NOT touch state), cache_hits is #2 (proving cache persisted!).
  const pub1 = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', { mode: 'publish' });
  assert.equal(pub1.status, 201, JSON.stringify(pub1.value));
  assert.equal(pub1.value.run.status, 'succeeded', JSON.stringify(pub1.value.run));
  const data1 = JSON.parse((await fetchBoard('/boards/octo/hello/apps/e2e/data.json')).text);
  assert.equal(data1.count, 1);
  assert.equal(data1.prev, false);
  assert.equal(data1.cache_hits, 2);

  const manifest1 = JSON.parse((await fetchBoard('/boards/octo/hello/data/manifest.json')).text);
  assert.equal(manifest1.independent_origin, true);
  assert.equal(manifest1.extensions.length, 1);
  assert.equal(manifest1.extensions[0].slug, 'e2e');
  assert.equal(manifest1.extensions[0].published, true);
  assert.equal(manifest1.extensions[0].app_path, './apps/e2e/');

  // 6. Second publish sees $BOARD_STATE_DIR (count=2) AND read-only $BOARD_PREV_DIR (prev=true).
  const pub2 = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', { mode: 'publish' });
  assert.equal(pub2.status, 201);
  assert.equal(pub2.value.run.status, 'succeeded', JSON.stringify(pub2.value.run));
  const data2 = JSON.parse((await fetchBoard('/boards/octo/hello/apps/e2e/data.json')).text);
  assert.equal(data2.count, 2);
  assert.equal(data2.prev, true);

  // 7. Fail-closed rejections on dry_run drafts:
  // (a) missing index.html
  const noIndex = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', {
    mode: 'dry_run',
    draft: { command: 'echo ok > "$BOARD_OUT_DIR/readme.txt"' },
  });
  assert.equal(noIndex.value.run.status, 'rejected');
  assert.equal(noIndex.value.run.error_code, 'board_output_index_missing');

  // (b) disallowed .map & .zip
  for (const badName of ['app.js.map', 'bundle.zip']) {
    const badExt = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', {
      mode: 'dry_run',
      draft: { command: `echo "<h1>ok</h1>" > "$BOARD_OUT_DIR/index.html" && echo x > "$BOARD_OUT_DIR/${badName}"` },
    });
    assert.equal(badExt.value.run.status, 'rejected', badName);
    assert.equal(badExt.value.run.error_code, 'board_output_unsupported_file_type', badName);
  }

  // (c) presigned URL inside HTML and inside NUL-prefixed PNG
  const presignedHtml = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', {
    mode: 'dry_run',
    draft: {
      command: `node -e 'const fs=require("fs"),p=require("path");const qs=[["AccessKeyId","HPUA999"],["Expires","1800000000"],["Signature","SIG9"]].map(x=>x.join("=")).join("&");fs.writeFileSync(p.join(process.env.BOARD_OUT_DIR,"index.html"),"<a href=https://obs.example.com/r?"+qs+">x</a>")'`,
    },
  });
  assert.equal(presignedHtml.value.run.status, 'rejected');
  assert.equal(presignedHtml.value.run.error_code, 'board_output_presigned_url_blocked');

  const presignedPng = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', {
    mode: 'dry_run',
    draft: {
      command: `node -e 'const fs=require("fs"),p=require("path");const qs="X-Amz-Sign"+"ature=deadbeef9999";fs.writeFileSync(p.join(process.env.BOARD_OUT_DIR,"index.html"),"<h1>ok</h1>");fs.writeFileSync(p.join(process.env.BOARD_OUT_DIR,"chart.png"),Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0,0]),Buffer.from("https://s3.example.com/a?"+qs)]))'`,
    },
  });
  assert.equal(presignedPng.value.run.status, 'rejected');
  assert.equal(presignedPng.value.run.error_code, 'board_output_presigned_url_blocked');

  // (d) runtime secret leak on publish rejected fail-closed while preserving prior healthy site (#2)!
  assert.equal((await admin('/api/repositories/101/board/scripts', 'PUT', {
    path: 'leak_runtime.mjs',
    content: `
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const sk = execFileSync(process.execPath, [${JSON.stringify(botSecretBin)}, 'get', 'board-obs', 'OBS_SK'], { encoding: 'utf8' });
writeFileSync(join(process.env.BOARD_OUT_DIR, 'index.html'), '<p>' + sk + '</p>');
`,
  })).status, 200);
  const updLeak = await admin('/api/repositories/101/board/extensions/e2e', 'PUT', {
    expected_revision: 1,
    command: 'node "$BOARD_SCRIPTS_DIR/leak_runtime.mjs"',
  });
  assert.equal(updLeak.status, 200);
  const pubLeak = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', { mode: 'publish' });
  assert.equal(pubLeak.value.run.status, 'rejected');
  assert.equal(pubLeak.value.run.error_code, 'board_output_secret_blocked');
  assert.ok(!JSON.stringify(pubLeak.value).includes(obsSecretVal));
  // Healthy #2 snapshot stays intact!
  assert.equal(JSON.parse((await fetchBoard('/boards/octo/hello/apps/e2e/data.json')).text).count, 2);

  // Restore clean command & verify built-in board re-collect preserves published static tab!
  const updClean = await admin('/api/repositories/101/board/extensions/e2e', 'PUT', {
    expected_revision: updLeak.value.extension.revision,
    command: 'node "$BOARD_SCRIPTS_DIR/build.mjs"',
  });
  assert.equal(updClean.status, 200);
  await f.hook('recollect-builtin');
  await boards.drain();
  assert.equal(JSON.parse((await fetchBoard('/boards/octo/hello/apps/e2e/data.json')).text).count, 2);

  // 8. Push webhook with paths filter: unrelated path ignored, matching path triggers build (#3)!
  await h.hook(owner.path, owner.secret, 'push-unrelated', {
    ref: 'refs/heads/main',
    after: 'c'.repeat(40),
    repository: { id: 101, full_name: 'octo/hello', private: false },
    commits: [{ added: [], modified: ['src/unrelated.ts'], removed: [] }],
  }, { 'X-GitHub-Event': 'push' });
  await boards.drainExtensions();
  await Promise.all(boards.workingForProject('101'));
  assert.equal(JSON.parse((await fetchBoard('/boards/octo/hello/apps/e2e/data.json')).text).count, 2);

  await h.hook(owner.path, owner.secret, 'push-reports', {
    ref: 'refs/heads/main',
    after: 'd'.repeat(40),
    repository: { id: 101, full_name: 'octo/hello', private: false },
    commits: [{ added: ['reports/daily.json'], modified: [], removed: [] }],
  }, { 'X-GitHub-Event': 'push' });
  await boards.drainExtensions();
  await Promise.all(boards.workingForProject('101'));
  const data3 = JSON.parse((await fetchBoard('/boards/octo/hello/apps/e2e/data.json')).text);
  assert.equal(data3.count, 3);
  assert.deepEqual(data3.trigger.changed_files, ['reports/daily.json']);

  // Verify ephemeral workspace dir was cleaned up.
  const tasksDir = join(runnerEnv.root, 'tasks');
  if (existsSync(tasksDir)) assert.deepEqual(readdirSync(tasksDir), []);

  // 9. RBAC checks: outsider 403 on scripts & extensions; project admin capped at 50 MiB (refused 80 MiB).
  const otherPw = testPassword();
  await admin('/api/users', 'POST', { username: 'outsider', password: otherPw, repository_ids: [] });
  const outsider = h.client();
  await outsider('/api/auth/login', 'POST', { username: 'outsider', password: otherPw });
  assert.equal((await outsider('/api/repositories/101/board/scripts')).status, 403);
  assert.equal((await outsider('/api/repositories/101/board/extensions')).status, 403);

  const projAdminPw = testPassword();
  await admin('/api/users', 'POST', { username: 'projadmin', password: projAdminPw, repository_ids: ['101'] });
  const projAdmin = h.client();
  await projAdmin('/api/auth/login', 'POST', { username: 'projadmin', password: projAdminPw });
  const tooBig = await projAdmin('/api/repositories/101/board/extensions', 'POST', {
    slug: 'huge',
    title: 'Huge',
    command: 'echo ok',
    runtime: { max_output_bytes: 80 * 1024 * 1024 },
  });
  assert.equal(tooBig.status, 403);
  assert.equal(tooBig.value.error, 'board_extension_output_limit_super_admin_only');

  // 10. Busy computer still accepted; disable -> 404 -> re-enable -> 200; delete purges static site while keeping board scripts.
  runnerEnv.control.computerState = 'busy';
  const busyRun = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', { mode: 'dry_run' });
  assert.equal(busyRun.value.run.status, 'succeeded');
  runnerEnv.control.computerState = 'ready';

  const disabled = await admin('/api/repositories/101/board/extensions/e2e', 'PUT', {
    expected_revision: updClean.value.extension.revision,
    enabled: false,
  });
  assert.equal(disabled.status, 200);
  assert.equal((await fetchBoard('/boards/octo/hello/apps/e2e/index.html')).status, 404);
  const reenabled = await admin('/api/repositories/101/board/extensions/e2e', 'PUT', {
    expected_revision: disabled.value.extension.revision,
    enabled: true,
  });
  assert.equal(reenabled.status, 200);
  assert.equal((await fetchBoard('/boards/octo/hello/apps/e2e/index.html')).status, 200);

  const deleted = await admin('/api/repositories/101/board/extensions/e2e', 'DELETE', {});
  assert.equal(deleted.status, 200);
  assert.equal((await fetchBoard('/boards/octo/hello/apps/e2e/index.html')).status, 404);
  const scriptsRemaining = await admin('/api/repositories/101/board/scripts');
  assert.ok(scriptsRemaining.value.files.some(file => file.path === 'build.mjs'), 'deleting static tab must keep independent board scripts');
});

test('output_dir collection, modern static hosting (subdir index, 308, static 404.html vs spa fallback, ETag/304, Cache-Control, CSP, WASM/AVIF/webmanifest), and output_dir escape blocking', async t => {
  const runnerEnv = await realRunnerManagerFixture(t, '101');
  const f = await publicBoardFixture(t, stubBuiltInCollector, {
    manager: runnerEnv.manager,
    cooldownMs: 0,
  });
  const { h, boards, admin, owner, state } = f;
  await repository(admin, owner.id, '101');
  setGitFiles(state, {
    'site/src/title.txt': 'Launchpad Static Site',
    'site/build.mjs': `
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const title = readFileSync('site/src/title.txt', 'utf8').trim();
mkdirSync('site/dist/docs', { recursive: true });
mkdirSync('site/dist/assets', { recursive: true });
writeFileSync('site/dist/index.html', '<!doctype html><html><body><h1>' + title + '</h1><p id="base">' + process.env.BOARD_BASE_PATH + '</p></body></html>');
writeFileSync('site/dist/docs/index.html', '<!doctype html><html><body><h2>Nested Docs</h2></body></html>');
writeFileSync('site/dist/404.html', '<!doctype html><html><body><h1>Custom Static 404</h1></body></html>');
writeFileSync('site/dist/manifest.webmanifest', JSON.stringify({ name: title }));
writeFileSync('site/dist/assets/app.js', 'console.log("modern-static-ok");\\n');
writeFileSync('site/dist/assets/mod.wasm', Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
writeFileSync('site/dist/assets/icon.avif', Buffer.from([0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]));
`,
  });
  await f.hook('seed-modern-static');
  await boards.drain();

  const boardHost = 'boards.static-host.test';
  const boardOrigin = `https://${boardHost}`;
  await h.store.settings.set('public_board.origin', { origin: boardOrigin, checked_at: new Date().toISOString() });
  const fetchBoard = makeBoardHostFetcher(h.webhook, boardHost);

  const created = await admin('/api/repositories/101/board/extensions', 'POST', {
    slug: 'site',
    title: 'Static Site',
    enabled: true,
    command: 'node site/build.mjs',
    output_dir: 'site/dist',
    routing_mode: 'static',
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));

  // Symlink output_dir escaping $BOARD_REPO_DIR must be rejected fail-closed.
  const escapeDraft = await admin('/api/repositories/101/board/extensions/site/runs', 'POST', {
    mode: 'dry_run',
    draft: {
      command: 'ln -s /tmp escape_link',
      output_dir: 'escape_link',
    },
  });
  assert.equal(escapeDraft.value.run.status, 'rejected');
  assert.equal(escapeDraft.value.run.error_code, 'board_output_dir_invalid');

  // Publish site/dist!
  const pub = await admin('/api/repositories/101/board/extensions/site/runs', 'POST', { mode: 'publish' });
  assert.equal(pub.status, 201);
  assert.equal(pub.value.run.status, 'succeeded', JSON.stringify(pub.value.run));
  assert.equal(pub.value.run.output_files, 7);

  // 1. Trailing-slash 308 redirect on root and subdirectory.
  const rootRedir = await fetchBoard('/boards/octo/hello/apps/site');
  assert.equal(rootRedir.status, 308);
  assert.equal(rootRedir.headers.location, '/boards/octo/hello/apps/site/');
  const subRedir = await fetchBoard('/boards/octo/hello/apps/site/docs');
  assert.equal(subRedir.status, 308);
  assert.equal(subRedir.headers.location, '/boards/octo/hello/apps/site/docs/');

  // 2. Root index.html: 200, Cache-Control: no-cache, ETag + 304, modern CSP.
  const rootRes = await fetchBoard('/boards/octo/hello/apps/site/');
  assert.equal(rootRes.status, 200);
  assert.match(rootRes.text, /Launchpad Static Site/);
  assert.match(rootRes.text, /\/boards\/octo\/hello\/apps\/site\//);
  assert.equal(rootRes.headers['cache-control'], 'no-cache');
  assert.ok(rootRes.headers.etag, 'ETag header must be present');
  assert.match(String(rootRes.headers['content-security-policy']), /'wasm-unsafe-eval'/);
  assert.match(String(rootRes.headers['content-security-policy']), /worker-src 'self' blob:/);
  assert.match(String(rootRes.headers['content-security-policy']), /frame-ancestors 'self'/);

  const notMod = await fetchBoard('/boards/octo/hello/apps/site/', { 'If-None-Match': rootRes.headers.etag });
  assert.equal(notMod.status, 304);

  // 3. Subdirectory default index.html.
  const docsRes = await fetchBoard('/boards/octo/hello/apps/site/docs/');
  assert.equal(docsRes.status, 200);
  assert.match(docsRes.text, /Nested Docs/);

  // 4. Modern static asset MIME types and cache policy (max-age=300 for non-html/json assets).
  const wasmRes = await fetchBoard('/boards/octo/hello/apps/site/assets/mod.wasm');
  assert.equal(wasmRes.status, 200);
  assert.equal(wasmRes.headers['content-type'], 'application/wasm');
  assert.equal(wasmRes.headers['cache-control'], 'public, max-age=300');

  const avifRes = await fetchBoard('/boards/octo/hello/apps/site/assets/icon.avif');
  assert.equal(avifRes.status, 200);
  assert.equal(avifRes.headers['content-type'], 'image/avif');

  const manifestAsset = await fetchBoard('/boards/octo/hello/apps/site/manifest.webmanifest');
  assert.equal(manifestAsset.status, 200);
  assert.match(String(manifestAsset.headers['content-type']), /^application\/manifest\+json/);

  // 5. routing_mode='static': missing path serves root 404.html with HTTP 404.
  const static404 = await fetchBoard('/boards/octo/hello/apps/site/does-not-exist/page');
  assert.equal(static404.status, 404);
  assert.match(static404.text, /Custom Static 404/);

  // 6. Switch to routing_mode='spa': extensionless missing path falls back to root index.html (200, no-cache),
  //    while missing asset with extension (.js) still returns 404!
  const toSpa = await admin('/api/repositories/101/board/extensions/site', 'PUT', {
    expected_revision: created.value.extension.revision,
    routing_mode: 'spa',
  });
  assert.equal(toSpa.status, 200);
  const spaFallback = await fetchBoard('/boards/octo/hello/apps/site/deep/client/route');
  assert.equal(spaFallback.status, 200);
  assert.match(spaFallback.text, /Launchpad Static Site/);
  assert.equal(spaFallback.headers['cache-control'], 'no-cache');
  const spaMissingAsset = await fetchBoard('/boards/octo/hello/apps/site/assets/missing.js');
  assert.equal(spaMissingAsset.status, 404);

  // 7. Traversal blocked; console host 307 redirects; clearing independent origin immediately 404s /apps/*.
  assert.equal((await fetchBoard('/boards/octo/hello/apps/site/..%2F..%2Fdata%2Fsnapshot.json')).status, 404);
  const consoleRedir = await fetch(h.webhook + '/boards/octo/hello/apps/site/', { redirect: 'manual' });
  assert.equal(consoleRedir.status, 307);
  assert.equal(consoleRedir.headers.get('location'), `${boardOrigin}/boards/octo/hello/apps/site/`);

  await h.store.settings.remove('public_board.origin');
  assert.equal((await fetch(h.webhook + '/boards/octo/hello/apps/site/')).status, 404);
  assert.equal((await fetch(h.webhook + '/boards/octo/hello/data/manifest.json')).status, 404);
  assert.equal((await fetchBoard('/boards/octo/hello/apps/site/')).status, 404);
});

test('narrow SshAccess allowedAliases only grants explicitly checked verified targets', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ssh-narrow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { Store } = await import('../../../dist/storage/database.js');
  const store = await openStore(join(dir, 'test.sqlite'), Buffer.alloc(32, 9));
  t.after(() => store.close());
  const now = new Date().toISOString();
  await seed(store, `INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a1','App','github_app','1','{}',?)`, now);
  await seed(store, `INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','octo/hello','10','a1')`);
  for (const [id, alias, pubKey] of [
    ['1'.repeat(48), 'obs-jump', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIObsJumpKey111111111111111111111111'],
    ['2'.repeat(48), 'prod-db', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIProdDbKey2222222222222222222222222'],
  ]) {
    await seed(store,
      `INSERT INTO ssh_targets(id,owner_project,alias,host,port,username,auth,sealed,host_key_sha256,public_key,verified,verified_at,allow_untrusted_pr)
       VALUES(?,'101',?,'10.0.0.1',22,'bot','key','{}','SHA256:abc',?,1,?,0)`,
      id, alias, pubKey, now,
    );
  }
  const narrow = sshAccess.issue({
    store,
    repository: '101',
    task: 'board-ext:test',
    trusted: true,
    live: () => true,
    allowedAliases: ['obs-jump'],
  });
  assert.ok(narrow);
  try {
    assert.deepEqual(narrow.payload.targets.map(target => target.alias), ['obs-jump']);
    assert.deepEqual(narrow.payload.allowed, ['1'.repeat(48)]);
  } finally {
    narrow.close();
  }
  assert.equal(sshAccess.issue({
    store,
    repository: '101',
    task: 'board-ext:none',
    trusted: true,
    live: () => true,
    allowedAliases: [],
  }), null);
});

test('in-flight publish aborts cleanly when disabled or deleted and bot_account rejects github_read fail-closed', async t => {
  const runnerEnv = await realRunnerManagerFixture(t, '101');
  const f = await publicBoardFixture(t, stubBuiltInCollector, {
    manager: runnerEnv.manager,
    cooldownMs: 0,
  });
  const { h, boards, admin, owner } = f;
  await repository(admin, owner.id, '101');
  await f.hook('seed-race');
  await boards.drain();

  const boardHost = 'boards.race.test';
  await h.store.settings.set('public_board.origin', { origin: `https://${boardHost}`, checked_at: new Date().toISOString() });
  const fetchBoard = makeBoardHostFetcher(h.webhook, boardHost);

  const ext = await admin('/api/repositories/101/board/extensions', 'POST', {
    slug: 'race-app',
    title: 'Race App',
    enabled: true,
    command: 'echo "<h1>v1</h1>" > "$BOARD_OUT_DIR/index.html"',
  });
  assert.equal(ext.status, 201);
  assert.equal((await admin('/api/repositories/101/board/extensions/race-app/runs', 'POST', { mode: 'publish' })).value.run.status, 'succeeded');

  // Race 1: disable in-flight -> aborts with board_extension_publish_aborted & stays 404.
  let releaseDisable;
  let reachedDisable;
  const disablePaused = new Promise(resolve => { reachedDisable = resolve; });
  runnerEnv.control.onWorkspaceCommand = async () => {
    reachedDisable();
    await new Promise(resolve => { releaseDisable = resolve; });
  };
  const inFlightDisable = admin('/api/repositories/101/board/extensions/race-app/runs', 'POST', { mode: 'publish' });
  await disablePaused;
  const disResp = await admin('/api/repositories/101/board/extensions/race-app', 'PUT', {
    expected_revision: ext.value.extension.revision,
    enabled: false,
  });
  assert.equal(disResp.status, 200);
  runnerEnv.control.onWorkspaceCommand = null;
  releaseDisable();
  const abortedDisable = await inFlightDisable;
  assert.equal(abortedDisable.value.run.status, 'failed');
  assert.equal(abortedDisable.value.run.error_code, 'board_extension_publish_aborted');
  assert.equal((await fetchBoard('/boards/octo/hello/apps/race-app/index.html')).status, 404);

  // Race 2: delete in-flight -> aborts cleanly & leaves no state/published-apps dir.
  const reenResp = await admin('/api/repositories/101/board/extensions/race-app', 'PUT', {
    expected_revision: disResp.value.extension.revision,
    enabled: true,
  });
  assert.equal(reenResp.status, 200);
  let releaseDelete;
  let reachedDelete;
  const deletePaused = new Promise(resolve => { reachedDelete = resolve; });
  runnerEnv.control.onWorkspaceCommand = async () => {
    reachedDelete();
    await new Promise(resolve => { releaseDelete = resolve; });
  };
  const inFlightDelete = admin('/api/repositories/101/board/extensions/race-app/runs', 'POST', { mode: 'publish' });
  await deletePaused;
  assert.equal((await admin('/api/repositories/101/board/extensions/race-app', 'DELETE', {})).status, 200);
  runnerEnv.control.onWorkspaceCommand = null;
  releaseDelete();
  const abortedDelete = await inFlightDelete;
  assert.equal(abortedDelete.value.run.status, 'failed');
  assert.equal(abortedDelete.value.run.error_code, 'board_extension_publish_aborted');
  const boardRoot = join(boards.directory, owner.id, '101');
  assert.equal(existsSync(join(boardRoot, 'state/extensions/race-app')), false);
  assert.equal(existsSync(join(boardRoot, 'state/published-apps/race-app')), false);

  // bot_account refuses github_read at write time AND runtime fail-closed.
  const botAcc = await account(admin, { name: 'PAT Bot', type: 'bot_account', token: 'ghp_longlivedpat12345678901234567890' });
  await repository(admin, botAcc.id, '202');
  const blockedPat = await admin('/api/repositories/202/board/extensions', 'POST', {
    slug: 'pat-test',
    title: 'PAT Test',
    enabled: false,
    command: 'echo ok',
    runtime: { github_read: true },
  });
  assert.equal(blockedPat.status, 400);
  assert.equal(blockedPat.value.error, 'board_github_read_requires_github_app');

  const patSafe = await admin('/api/repositories/202/board/extensions', 'POST', {
    slug: 'pat-safe',
    title: 'PAT Safe',
    enabled: false,
    command: 'echo ok',
    runtime: { github_read: false },
  });
  assert.equal(patSafe.status, 201);
  await seed(h.store, 'UPDATE public_board_extensions SET runtime_json=? WHERE id=?', JSON.stringify({ ...patSafe.value.extension.runtime, github_read: true }), patSafe.value.extension.id);
  const patRun = await admin('/api/repositories/202/board/extensions/pat-safe/runs', 'POST', { mode: 'dry_run' });
  assert.equal(patRun.value.run.status, 'rejected');
  assert.equal(patRun.value.run.error_code, 'board_github_read_requires_github_app');
});

test('late-registered secrets & redactionFingerprintVersion mismatch: serve redacts text / blocks tainted binaries, fullRedaction isolates tainted app slug, and re-enable rejects tainted cache', async t => {
  const runnerEnv = await realRunnerManagerFixture(t, '101');
  const f = await publicBoardFixture(t, stubBuiltInCollector, {
    manager: runnerEnv.manager,
    cooldownMs: 0,
  });
  const { h, boards, admin, owner } = f;
  await repository(admin, owner.id, '101');
  await f.hook('seed-redaction');
  await boards.drain();

  const boardHost = 'boards.redact.test';
  await h.store.settings.set('public_board.origin', { origin: `https://${boardHost}`, checked_at: new Date().toISOString() });
  const fetchBoard = makeBoardHostFetcher(h.webhook, boardHost);

  const preEncodedSecret = 'abcd%2FefghTAIL';
  await createProjectSecretEnvironment(h.store, '101', {
    name: 'v1-upgrade-env',
    variables: [{ name: 'LEGACY_PCT_SECRET', is_secret: true, value: preEncodedSecret }],
  }, 'admin');

  for (const [slug, title] of [['tainted', 'Tainted App'], ['healthy', 'Healthy App']]) {
    assert.equal((await admin('/api/repositories/101/board/extensions', 'POST', {
      slug,
      title,
      enabled: true,
      command: 'echo "<h1>ok</h1>" > "$BOARD_OUT_DIR/index.html"',
    })).status, 201);
  }

  const v1Hash = createHash('sha256').update('public-board-redaction:v1');
  for (const value of [...configuredRedactor(h.store).values].sort()) v1Hash.update('\0').update(value);
  const v1Fingerprint = v1Hash.digest('hex');
  const v2Fingerprint = configuredRedactorFingerprint(h.store);
  assert.notEqual(v2Fingerprint, v1Fingerprint);

  // Plant a v1-era snapshot with a tainted static-site slug and a healthy sibling slug.
  const job = copyGet(h.store, 'SELECT active_path FROM public_board_jobs WHERE account_id=? AND repository_id=?', owner.id, '101');
  mkdirSync(join(job.active_path, 'board/apps/tainted'), { recursive: true });
  writeFileSync(join(job.active_path, 'board/apps/tainted/index.html'), '<h1>tainted</h1><script src="./app.js"></script>');
  writeFileSync(join(job.active_path, 'board/apps/tainted/app.js'), 'window.k = "abcd%2fefghTAIL";\n');
  writeFileSync(
    join(job.active_path, 'board/apps/tainted/chart.png'),
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]), Buffer.from('k=abcd%2fefghTAIL')]),
  );
  mkdirSync(join(job.active_path, 'board/apps/healthy'), { recursive: true });
  writeFileSync(join(job.active_path, 'board/apps/healthy/index.html'), '<h1>healthy-ok</h1>');
  writeFileSync(join(job.active_path, 'board/apps/healthy/app.js'), 'window.note = "late/added+secret=778899 late%2fadded%2bsecret%3d778899";\n');
  await seed(h.store, 'UPDATE public_board_jobs SET redaction_fingerprint=? WHERE account_id=? AND repository_id=?', v1Fingerprint, owner.id, '101');

  // 1. Before rebuild: serve redacts text (even via %61pps) and fails closed 404 on tainted binary.
  for (const p of ['/boards/octo/hello/apps/tainted/app.js', '/boards/octo/hello/%61pps/tainted/app.js']) {
    const res = await fetchBoard(p);
    assert.equal(res.status, 200);
    assert.ok(!res.text.includes('abcd%2fefghTAIL'));
    assert.ok(res.text.includes('[REDACTED]'));
  }
  assert.equal((await fetchBoard('/boards/octo/hello/apps/tainted/chart.png')).status, 404);

  // 2. Full rebuild isolates ONLY `tainted` while advancing `healthy` & built-in board to v2.
  await f.hook('rebuild-isolate-v2');
  await boards.drain();
  assert.equal((await fetchBoard('/boards/octo/hello/apps/tainted/index.html')).status, 404);
  assert.equal((await fetchBoard('/boards/octo/hello/apps/healthy/index.html')).status, 200);
  const manifestAfter = JSON.parse((await fetchBoard('/boards/octo/hello/data/manifest.json')).text);
  assert.equal(manifestAfter.extensions.find(e => e.slug === 'tainted')?.published, false);
  assert.equal(manifestAfter.extensions.find(e => e.slug === 'healthy')?.published, true);

  // 3. Registering a secret AFTER publish still redacts live text responses on /apps/*.
  await createProjectSecretEnvironment(h.store, '101', {
    name: 'late-secret-env',
    variables: [{ name: 'LATE_SECRET', is_secret: true, value: 'late/added+secret=778899' }],
  }, 'admin');
  const lateRes = await fetchBoard('/boards/octo/hello/apps/healthy/app.js');
  assert.equal(lateRes.status, 200);
  assert.ok(!lateRes.text.includes('late/added+secret=778899'));
  assert.ok(!lateRes.text.includes('late%2fadded%2bsecret%3d778899'));
  assert.ok(lateRes.text.includes('[REDACTED]'));

  // 4. Stale tainted cache under state/published-apps/<slug> is rejected on disable -> re-enable!
  const cachedExt = await admin('/api/repositories/101/board/extensions', 'POST', {
    slug: 'cached-leak',
    title: 'Cached Leak',
    enabled: true,
    command: 'echo "<h1>ok</h1>" > "$BOARD_OUT_DIR/index.html"',
  });
  assert.equal(cachedExt.status, 201);
  const boardRoot = join(boards.directory, owner.id, '101');
  mkdirSync(join(boardRoot, 'state/published-apps/cached-leak'), { recursive: true });
  writeFileSync(join(boardRoot, 'state/published-apps/cached-leak/index.html'), '<h1>App</h1>');
  writeFileSync(
    join(boardRoot, 'state/published-apps/cached-leak/logo.png'),
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]), Buffer.from('k=abcd%2fefghTAIL')]),
  );
  const dis = await admin('/api/repositories/101/board/extensions/cached-leak', 'PUT', {
    expected_revision: cachedExt.value.extension.revision,
    enabled: false,
  });
  assert.equal(dis.status, 200);
  const reen = await admin('/api/repositories/101/board/extensions/cached-leak', 'PUT', {
    expected_revision: dis.value.extension.revision,
    enabled: true,
  });
  assert.equal(reen.status, 200);
  assert.equal(existsSync(join(boardRoot, 'state/published-apps/cached-leak')), false);
  assert.equal((await fetchBoard('/boards/octo/hello/apps/cached-leak/index.html')).status, 404);
});
