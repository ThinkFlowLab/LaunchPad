import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { credentialExamples, maskedExamples } from '../../fixtures/public-credentials.mjs';
import { readFile, readdir, mkdir, stat, writeFile } from 'node:fs/promises';
import { calendarRuns, panoramaWorkflows, publicBoardFixture } from '../../fixtures/public-board-fixtures.mjs';
import { PublicBoards } from '../../../dist/public-board/service.js';
import { getPublicBoardServeCacheStats } from '../../../dist/public-board/serve.js';
import { storeGithubPacer } from '../../../dist/github/pacer.js';
import { installationBucket, record as recordRateLimit } from '../../../dist/github/rate-limits.js';
import { testPassword } from '../../fixtures/helpers.mjs';
import { seed } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';

test('snapshot, history and dashboard data retain diagnostic text and mask only matching credentials', async t => {
  const sample = 'token = "my_custom_identifier_12345"\\n-----BEGIN CERTIFICATE-----';
  const { boards, hook, get, h } = await publicBoardFixture(t, async ({directory, repository, token}) => {
    const text = [sample, Buffer.from(token).toString('base64'), credentialExamples, 'end'].join(' | ');
    await mkdir(directory+'/board/data/history',{recursive:true});
    await writeFile(directory+'/board/data/snapshot.json',JSON.stringify({repository:{name:repository.full_name},text}));
    await writeFile(directory+'/board/data/history/manifest.json',JSON.stringify({text}));
    await writeFile(directory+'/summary.json',JSON.stringify({text}));
  });
  await hook('redaction'); await boards.drain();
  const root = copyGet(h.store, 'SELECT active_path FROM public_board_jobs').active_path;
  const expected = sample+' | [REDACTED] | '+maskedExamples+' | end';
  for (const path of ['board/data/snapshot.json','board/data/history/manifest.json','summary.json'])
    assert.equal(JSON.parse(await readFile(root+'/'+path,'utf8')).text,expected);
  assert.equal((await get('/dashboard/data/index.json')).data.repos[0].text,expected);
});

test('verified deliveries update both public contracts through the real local collectors on the webhook listener', async t => {
  const { h, boards, state, hook, get, boardOrigin } = await publicBoardFixture(t);
  for (const path of ['/dashboard/', '/boards/octo/hello/']) assert.equal((await fetch(boardOrigin + path)).status, 200);
  // Console host redirects board paths to the independent board origin (never serves them directly).
  const redirected = await fetch(h.webhook + '/dashboard/', { redirect: 'manual' });
  assert.equal(redirected.status, 307);
  assert.equal(redirected.headers.get('location'), boardOrigin + '/dashboard/');
  // The console shares the listener; public boards need no session, while its API still does.
  assert.equal((await fetch(h.webhook + '/api/users')).status, 401);
  assert.equal((await hook('bad', { 'X-Hub-Signature-256': 'sha256=' + '0'.repeat(64) })).status, 401);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM public_board_jobs').n, 0);
  assert.equal((await hook('first')).status, 200);
  await boards.drain();
  const job = copyGet(h.store, 'SELECT * FROM public_board_jobs');
  assert.equal(job.last_error, null, JSON.stringify(job));
  assert.equal(job.collected_generation, 1);
  const snapshot = (await get('/boards/octo/hello/data/snapshot.json')).data;
  assert.equal(snapshot.repository.name, 'octo/hello');
  assert.equal(snapshot.repository.stars, 1);
  assert.ok(snapshot.sections.ci);
  // Generic data only (#938) + Schema v6 layout v2: no gate verdicts, dead lanes/scheduled, duplicate top-level trees or inline board/details.
  assert.equal(snapshot.schema_version, 6);
  assert.equal(snapshot.layout_version, 2);
  assert.deepEqual(Object.keys(snapshot.sections).sort(), ['ci', 'issues', 'ops', 'prs', 'repo']);
  assert.equal(snapshot.sections.ci.data.gates, undefined);
  assert.equal(snapshot.sections.ci.data.lanes, undefined);
  assert.equal(snapshot.issues, undefined);
  assert.equal(snapshot.prs, undefined);
  assert.equal(snapshot.quality.workflows, undefined);
  assert.equal(snapshot.board, undefined);
  assert.equal(snapshot.details, undefined);
  const manifest = (await get('/boards/octo/hello/data/manifest.json')).data;
  assert.ok(manifest.snapshot_etag && manifest.board_etag && manifest.details_etag);
  assert.equal(manifest.assets['snapshot.json'], manifest.snapshot_etag);
  assert.equal((await get('/boards/octo/hello/data/board.json')).status, 200);
  assert.equal((await get('/boards/octo/hello/data/details.json')).status, 200);
  assert.equal((await get('/boards/octo/hello/data/history/manifest.json')).status, 200);
  assert.deepEqual((await get('/dashboard/data/index.json')).data.repos.map(r => r.fullName), ['octo/hello']);
  // The gate page's data and the E2E records are gone with them.
  for (const path of ['/dashboard/data/gate/index.json', '/dashboard/data/gate/octo/hello.json', '/boards/octo/hello/data/e2e/index.json', '/boards/octo/hello/e2e/1/index.html'])
    assert.equal((await get(path)).status, 404, path);
  assert.equal((await get('/dashboard/data/octo/hello/latest.json')).data.repo.stars, 1);
  const html = await (await fetch(boardOrigin + '/dashboard/')).text();
  for (const asset of [...html.matchAll(/(?:src|href)="(\/dashboard\/[^"#]+)"/g)].map(m => m[1])) assert.equal((await fetch(boardOrigin + asset)).status, 200, asset);
  assert.equal((await fetch(boardOrigin + '/boards/octo/hello/.sync/state.json')).status, 404);
  assert.equal((await fetch(boardOrigin + '/boards/octo/hello/data/%2e%2e/secret.json')).status, 404);
  const generation = job.generation;
  assert.equal((await hook('first')).value.duplicate, true);
  assert.equal(copyGet(h.store, 'SELECT generation FROM public_board_jobs').generation, generation);
  state.stars = 9;
  await hook('second'); await boards.drain();
  assert.equal((await get('/boards/octo/hello/data/snapshot.json')).data.repository.stars, 9);
  assert.equal((await get('/boards/octo/hello/data/history/manifest.json')).status, 200);
  assert.equal((await get('/dashboard/data/octo/hello/latest.json')).data.repo.stars, 9);
  assert.ok(state.requests.filter(r => !['GET', 'DELETE'].includes(r.method)).every(r => r.path.endsWith('/access_tokens')));
  assert.ok(state.requests.filter(r => r.path.endsWith('/access_tokens')).every(r => r.body.repository_ids[0] === 101 && Object.values(r.body.permissions).every(p => p === 'read')));
  assert.equal(state.tokens, state.revoked);
  assert.ok(!JSON.stringify(snapshot).includes('ghs_fixture_read'));
  const otherAccount = 'f'.repeat(48);
  await seed(h.store, `INSERT INTO accounts(id,name,type,credentials,created_at) VALUES(?,?,'bot_account',?,?)`, otherAccount, 'Second coverage', h.store.secrets.seal({ token: 'fixture-second-token' }, `account:${otherAccount}`), new Date().toISOString());
  await seed(h.store, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at)
    SELECT ?,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at FROM installed_repositories LIMIT 1`, otherAccount);
  assert.equal((await get('/dashboard/data/index.json')).data.repos.length, 1);
  state.private = true; await hook('visibility-private');
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM installed_repositories WHERE private=1').n, 2);
  assert.equal((await get('/boards/octo/hello/data/snapshot.json')).status, 404);
  assert.deepEqual((await get('/dashboard/data/index.json')).data.repos, []);
});

test('the Actions calendar groups every trigger, keeps reruns on their creation day and distinguishes uncollected days', async t => {
  const { boards, state, hook, get } = await publicBoardFixture(t);
  state.runs = false;
  state.failRunBackfill = true;
  const date = calendarRuns(state);
  await hook('calendar'); await boards.drain();
  const readCi = async () => (await get('/boards/octo/hello/data/snapshot.json')).data.sections.ci.data;
  const ci = await readCi();
  assert.equal(ci.lanes, undefined, 'Schema v6 no longer duplicates legacy lanes');
  assert.equal(ci.calendar_zone, 'Asia/Shanghai');
  const days = ci.calendar_days;
  assert.equal(days.length, 30);
  const i = days.findIndex(day => day.date === date);
  assert.equal(i, 27);
  assert.ok(days.slice(0, i - 1).every(day => !day.collected));
  assert.ok(days.slice(i - 1).every(day => day.collected));
  const allRunsByDay = Array.from({ length: 30 }, (_, col) => ci.catalog.flatMap(wf => wf.calendar_30d[col] || []));
  const allIds = new Set(allRunsByDay.flat().map(r => r.id));
  for (const id of [8100, 8101, 8102, 8103, 8104, 8105, 8106, 8107, 8108, 8109, 8110, 8111]) {
    assert.ok(allIds.has(id), `expected run ${id} in Schema v6 panorama calendar`);
  }
  const retry = allRunsByDay[i - 1].find(run => run.id === 8100);
  assert.ok(retry, 'rerun attempt 2 must stay anchored on its original creation day');
  assert.deepEqual([retry.attempt, retry.conclusion, retry.duration_s, retry.time, retry.sha],
    [2, 'success', 45, '23:59:00', 'bcdef01']);
  const prRunsOnDate = allRunsByDay[i].filter(run => run.id === 8101 || run.id === 8102).sort((a, b) => a.time.localeCompare(b.time));
  assert.deepEqual(prRunsOnDate.map(run => run.time), ['00:00:05', '00:00:30']);
  const running = allRunsByDay[i].find(run => run.id === 8111);
  assert.equal(running.duration_s, null);
  assert.ok(!state.requests.some(r => /actions\/runs\/(8100|8103|8111)\/artifacts/.test(r.path)));
  // Once the scan reaches repository creation, the earlier empty days are known.
  state.failRunBackfill = false;
  await hook('completed-backfill'); await boards.drain();
  assert.ok((await readCi()).calendar_days.every(day => day.collected));
});

test('installation seeds initial collection and repositories without CI still get their community data and board', async t => {
  const { boards, state, get } = await publicBoardFixture(t);
  state.runs = false; await boards.seed(); await boards.drain();
  assert.equal((await get('/dashboard/data/index.json')).data.repos.length, 1);
  const snapshot = (await get('/boards/octo/hello/data/snapshot.json')).data;
  assert.equal(snapshot.repository.name, 'octo/hello');
  assert.deepEqual(snapshot.sections.ci.data.workflows.filter(w => w.all.total), []);
});

test('private exports stay absent until explicit local consent and are withdrawn immediately on uninstall', async t => {
  const { h, boards, admin, state, hook, get, boardOrigin } = await publicBoardFixture(t);
  state.private = true; await seed(h.store, 'UPDATE installed_repositories SET private=1');
  await hook('private-unapproved'); await boards.seed(); await boards.drain();
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM public_board_jobs').n, 0);
  assert.equal((await fetch(boardOrigin + '/boards/octo/hello/')).status, 404);
  assert.deepEqual((await get('/dashboard/data/index.json')).data.repos, []);
  assert.equal((await admin('/api/installations/101/board', 'PATCH', { enabled: true })).status, 200);
  await hook('private-approved'); await boards.drain();
  assert.equal((await get('/boards/octo/hello/data/snapshot.json')).status, 200);
  assert.equal((await get('/dashboard/data/index.json')).data.repos.length, 1);
  assert.ok(!state.requests.some(r => r.path.includes('/dashboard') || r.path.endsWith('/pulls') && r.method === 'POST'));
  await seed(h.store, 'UPDATE installed_repositories SET installed=0');
  assert.equal((await fetch(boardOrigin + '/boards/octo/hello/data/snapshot.json')).status, 404);
  assert.deepEqual((await get('/dashboard/data/index.json')).data.repos, []);
});

test('pending generations survive service restart, failures preserve data, and events arriving during collection are retained', async t => {
  const { h, boards, state, hook, get } = await publicBoardFixture(t);
  await hook('initial'); await boards.drain();
  state.fail = true; await hook('failure'); await boards.drain();
  assert.equal(copyGet(h.store, 'SELECT last_error FROM public_board_jobs').last_error, 'collection_failed');
  assert.equal((await get('/boards/octo/hello/data/snapshot.json')).data.repository.stars, 1);
  state.fail = false; state.stars = 3;
  await hook('restart');
  const restarted = new PublicBoards(h.store, boards.directory, boards.apiUrl, async input => {
    await hook('during-collection'); await boards.collector(input);
  });
  await restarted.drain();
  const pending = copyGet(h.store, 'SELECT * FROM public_board_jobs');
  assert.ok(pending.generation > pending.collected_generation);
  const final = new PublicBoards(h.store, boards.directory, boards.apiUrl); await final.drain();
  assert.equal((await get('/boards/octo/hello/data/snapshot.json')).data.repository.stars, 3);
  assert.equal(copyGet(h.store, 'SELECT generation=collected_generation ok FROM public_board_jobs').ok, 1);
  const files = await readdir(boards.directory, { recursive: true });
  assert.ok(files.some(f => f.endsWith('.sync/state.json')));
  const output = await readFile(copyGet(h.store, 'SELECT active_path FROM public_board_jobs').active_path + '/board/data/snapshot.json', 'utf8');
  assert.ok(!output.includes('ghs_fixture_read'));
});

test('list switches work before project activation, public defaults on, and private defaults off', async t => {
  const { h, admin, state, hook } = await publicBoardFixture(t);
  const listed = async () => (await admin('/api/installations')).value.repositories.find(row => row.id === '101');
  assert.equal((await listed()).registered, false);
  assert.equal((await listed()).board_enabled, true);
  state.private = true; await hook('private-default');
  assert.equal((await listed()).board_enabled, false);
  const requests = state.requests.length;
  assert.deepEqual((await admin('/api/installations/101/board', 'PATCH', { enabled: true })).value.board.state, 'collecting');
  assert.equal((await listed()).board_enabled, true);
  assert.equal((await listed()).registered, false);
  assert.equal(state.requests.length, requests, 'Changing publication is local and does not call GitHub');
  assert.equal((await admin('/api/installations/101/board', 'PATCH', { enabled: false })).value.board.enabled, false);
  assert.equal((await listed()).board_enabled, false);
});

test('turning off removes snapshots and the dashboard data immediately and persists through restart', async t => {
  const { h, boards, admin, hook, get } = await publicBoardFixture(t);
  await hook('publish'); await boards.drain();
  const generation = copyGet(h.store, 'SELECT generation FROM public_board_jobs').generation;
  assert.equal((await get('/dashboard/data/index.json')).data.repos.length, 1);
  assert.equal((await admin('/api/installations/101/board', 'PATCH', { enabled: false })).status, 200);
  assert.equal((await get('/boards/octo/hello/data/snapshot.json')).status, 404);
  assert.equal((await get('/dashboard/data/octo/hello/latest.json')).status, 404);
  assert.deepEqual((await get('/dashboard/data/index.json')).data.repos, []);
  await hook('while-off'); await boards.seed(); await boards.drain();
  assert.equal(copyGet(h.store, 'SELECT generation FROM public_board_jobs').generation, generation);
  await h.stop(); await h.start();
  assert.equal((await admin('/api/installations')).value.repositories[0].board_enabled, false);
  assert.equal((await get('/boards/octo/hello/data/snapshot.json')).status, 404);
  assert.equal((await admin('/api/installations/101/board', 'PATCH', { enabled: true })).status, 200);
  assert.equal((await get('/boards/octo/hello/data/snapshot.json')).status, 200);
  assert.equal((await get('/dashboard/data/index.json')).data.repos.length, 1);
});

test('saved choices survive visibility changes while unsaved repositories follow the new default', async t => {
  const { admin, state, hook, get } = await publicBoardFixture(t);
  const enabled = async () => (await admin('/api/installations')).value.repositories[0].board_enabled;
  assert.equal(await enabled(), true);
  state.private = true; await hook('unsaved-private'); assert.equal(await enabled(), false);
  state.private = false; await hook('unsaved-public'); assert.equal(await enabled(), true);
  await admin('/api/installations/101/board', 'PATCH', { enabled: true });
  state.private = true; await hook('saved-on-private'); assert.equal(await enabled(), true);
  state.private = false; await hook('saved-on-public'); assert.equal(await enabled(), true);
  await admin('/api/installations/101/board', 'PATCH', { enabled: false });
  state.private = true; await hook('saved-off-private'); assert.equal(await enabled(), false);
  state.private = false; await hook('saved-off-public'); assert.equal(await enabled(), false);
  assert.equal((await get('/boards/octo/hello/data/snapshot.json')).status, 404);
});

test('switch mutations require a super administrator, CSRF, an installed repository, and a boolean', async t => {
  const { h, admin } = await publicBoardFixture(t);
  assert.equal((await h.client()('/api/installations/101/board', 'PATCH', { enabled: false })).status, 401);
  assert.equal((await admin('/api/installations/101/board', 'PATCH', { enabled: false }, { 'X-CSRF-Token': '' })).status, 403);
  for (const enabled of ['false', 0, null]) assert.equal((await admin('/api/installations/101/board', 'PATCH', { enabled })).status, 400);
  assert.equal((await admin('/api/installations/999/board', 'PATCH', { enabled: true })).status, 404);
  const password = testPassword(), member = h.client();
  await admin('/api/users', 'POST', { username: 'member', password, repository_ids: [] });
  await member('/api/auth/login', 'POST', { username: 'member', password });
  assert.equal((await member('/api/installations/101/board', 'PATCH', { enabled: true })).status, 403);
  await seed(h.store, 'UPDATE installed_repositories SET installed=0');
  assert.equal((await admin('/api/installations/101/board', 'PATCH', { enabled: true })).status, 404);
});

test('turning off during collection prevents the in-flight snapshot from being published', async t => {
  let release, entered;
  const waiting = new Promise(resolve => { release = resolve; }), collecting = new Promise(resolve => { entered = resolve; });
  const { h, boards, admin, hook, get } = await publicBoardFixture(t, async input => {
    await mkdir(input.directory + '/board/data', { recursive: true });
    await writeFile(input.directory + '/board/data/snapshot.json', JSON.stringify({ repository: { name: input.repository.full_name } }));
    entered(); await waiting;
  });
  await hook('in-flight'); const work = boards.drain(); await collecting;
  await admin('/api/installations/101/board', 'PATCH', { enabled: false });
  release(); await work;
  assert.equal(copyGet(h.store, 'SELECT active_path FROM public_board_jobs').active_path, null);
  assert.equal((await get('/boards/octo/hello/data/snapshot.json')).status, 404);
});

// #938: a board published by an older version still has the gate page's data, E2E record pages and, in its private
// state, tagged catalogs, coverage stores and run records with test reports. The next collection removes them.
test('collecting again after the upgrade removes what the gate, coverage and E2E views left, published and private', async t => {
  const { h, boards, hook, get } = await publicBoardFixture(t);
  const { join } = await import('node:path'), { existsSync } = await import('node:fs');
  await hook('first'); await boards.drain();
  const job = copyGet(h.store, 'SELECT * FROM public_board_jobs'), stateDir = join(boards.directory, job.account_id, job.repository_id, 'state');
  // What the older collector wrote beside the generic data.
  await writeFile(join(job.active_path, 'gate.json'), '{"branchData":[]}');
  for (const dir of ['board/e2e/7', 'board/data/e2e']) await mkdir(join(job.active_path, dir), { recursive: true });
  await writeFile(join(job.active_path, 'board/e2e/7/index.html'), '<p>old</p>');
  await writeFile(join(job.active_path, 'board/data/e2e/index.json'), '{"records":[]}');
  for (const name of ['tagged.json', 'coverage.json', 'coverage-sources.json']) await writeFile(join(stateDir, '.sync', name), '{}');
  const sync = JSON.parse(await readFile(join(stateDir, '.sync/state.json'), 'utf8'));
  delete sync.retired_fields; await writeFile(join(stateDir, '.sync/state.json'), JSON.stringify(sync));
  const records = join(stateDir, 'site/data/history/records/runs'), [shard] = await readdir(records);
  const stored = JSON.parse(await readFile(join(records, shard), 'utf8'));
  for (const run of Object.values(stored)) Object.assign(run, { channel: 'gate', tests: [{ name: 'ut-results', counts: { tests: 3 } }], coverage: [{ lines: 80 }], reports_status: 'available' });
  await writeFile(join(records, shard), JSON.stringify(stored));

  await hook('after-upgrade'); await boards.drain();
  const active = copyGet(h.store, 'SELECT active_path FROM public_board_jobs').active_path;
  assert.notEqual(active, job.active_path);
  for (const path of ['gate.json', 'board/e2e', 'board/data/e2e']) assert.equal(existsSync(join(active, path)), false, path);
  for (const name of ['tagged.json', 'coverage.json', 'coverage-sources.json']) assert.equal(existsSync(join(stateDir, '.sync', name)), false, name);
  // The run records, private and published, keep only the generic fields; the former "gate" channel is "ci".
  for (const file of [join(records, shard), join(active, 'board/data/history/records/runs', shard)]) {
    const runs = Object.values(JSON.parse(await readFile(file, 'utf8')));
    assert.ok(runs.length > 0, file);
    for (const run of runs) {
      assert.equal(run.channel, 'ci', file);
      for (const field of ['tests', 'coverage', 'reports_status']) assert.equal(field in run, false, `${file}: ${field}`);
    }
  }
  assert.equal((await get('/boards/octo/hello/data/snapshot.json')).data.schema_version, 6);
});

test('noise events are filtered, cooldown coalesces repeated webhooks, and unchanged shards reuse hard links until credentials rotate', async t => {
  let clock = 10_000_000;
  const finalized = [];
  let runCount = 0;
  const rotatedSecret = 'newly_registered_model_secret_987654321';
  const { h, boards, admin, hook, get } = await publicBoardFixture(t, async input => {
    runCount++;
    await mkdir(input.directory + '/board/data/history/records/issues', { recursive: true });
    await writeFile(input.directory + '/board/data/snapshot.json', JSON.stringify({
      repository: { name: input.repository.full_name },
      run: runCount,
      scopes: input.dirtyScopes,
    }));
    await writeFile(input.directory + '/summary.json', JSON.stringify({ fullName: input.repository.full_name, run: runCount }));
    // Only write the historical shard on run 1; later runs inherit it via hard link.
    if (runCount === 1) {
      await writeFile(input.directory + '/board/data/history/records/issues/000000000000.json', JSON.stringify({
        '1': { body: `historical shard mentioning ${rotatedSecret}` },
      }));
    }
  }, {
    cooldownMs: 5 * 60_000,
    now: () => clock,
    onFinalized: info => finalized.push(info),
  });

  // Noise events never enqueue a job.
  for (const [id, event] of [['n1', 'check_run'], ['n2', 'status'], ['n3', 'workflow_job'], ['n4', 'deployment_status']]) {
    assert.equal((await hook(id, { 'X-GitHub-Event': event })).status, 200);
  }
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM public_board_jobs').n, 0);

  // First real webhook runs immediately (active_path IS NULL), even with a 5-minute cooldown configured.
  assert.equal((await hook('first-issue', { 'X-GitHub-Event': 'issues' })).status, 200);
  await boards.drain();
  assert.equal(runCount, 1);
  assert.equal(finalized.length, 1);
  assert.equal(finalized[0].fullRedaction, true);
  const firstActive = copyGet(h.store, 'SELECT active_path FROM public_board_jobs').active_path;
  const firstShardStat = await stat(firstActive + '/board/data/history/records/issues/000000000000.json');

  // Webhooks within the 5-minute cooldown coalesce and do not trigger collection early.
  clock += 30_000;
  assert.equal((await hook('pr-1', { 'X-GitHub-Event': 'pull_request' })).status, 200);
  clock += 30_000;
  assert.equal((await hook('issue-2', { 'X-GitHub-Event': 'issues' })).status, 200);
  await boards.drain();
  assert.equal(runCount, 1, 'drain within cooldown window performs no collection');

  // Advancing past cooldown runs a single coalesced collection with merged scopes and hard-linked untouched shard.
  clock = 10_000_000 + 5 * 60_000;
  await boards.drain();
  assert.equal(runCount, 2);
  assert.equal(finalized.length, 2);
  assert.equal(finalized[1].fullRedaction, false);
  assert.equal(finalized[1].result.reusedFiles, 1, 'unchanged historical shard skipped re-redaction');
  const secondActive = copyGet(h.store, 'SELECT active_path FROM public_board_jobs').active_path;
  const secondShardStat = await stat(secondActive + '/board/data/history/records/issues/000000000000.json');
  assert.equal(secondShardStat.ino, firstShardStat.ino, 'unchanged historical shard shares inode via hard link');
  assert.deepEqual((await get('/boards/octo/hello/data/snapshot.json')).data.scopes, ['issues', 'pulls']);

  // Adding a new deployment credential immediately protects live reads AND forces full re-redaction on next build.
  const modelId = 'm'.repeat(48);
  await seed(h.store,
    `INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,NULL,'https://api.example','gpt',?,1,?)`,
    modelId, h.store.secrets.seal({ value: rotatedSecret }, `model:${modelId}`), new Date().toISOString(),
  );
  // Before the next collection runs, HTTP serve detects the fingerprint mismatch and redacts live.
  const liveShard = (await get('/boards/octo/hello/data/history/records/issues/000000000000.json')).data;
  assert.equal(liveShard['1'].body, 'historical shard mentioning [REDACTED]');

  // Manual board enable bypasses cooldown immediately and re-redacts the historical shard off the main thread.
  clock += 5_000;
  assert.equal((await admin('/api/installations/101/board', 'PATCH', { enabled: true })).status, 200);
  await boards.drain();
  assert.equal(runCount, 3);
  assert.equal(finalized[2].fullRedaction, true);
  assert.equal(finalized[2].result.rewrittenFiles, 1);
  const thirdActive = copyGet(h.store, 'SELECT active_path FROM public_board_jobs').active_path;
  const thirdDisk = JSON.parse(await readFile(thirdActive + '/board/data/history/records/issues/000000000000.json', 'utf8'));
  assert.equal(thirdDisk['1'].body, 'historical shard mentioning [REDACTED]');
  // The previous snapshot remains immutable on disk during its 60s concurrent-read grace period.
  const secondDisk = JSON.parse(await readFile(secondActive + '/board/data/history/records/issues/000000000000.json', 'utf8'));
  assert.equal(secondDisk['1'].body, `historical shard mentioning ${rotatedSecret}`);
});

test('built-in public board collection routes through the unified GitHub quota pool, hides real installation tokens, and backs off on rate limit', async t => {
  const observed = [];
  const { h, boards, owner, hook } = await publicBoardFixture(t, async input => {
    observed.push({ token: input.token, apiUrl: input.apiUrl });
    // Real installation token must stay in control plane; collector gets an ephemeral proxy token & loopback URL.
    assert.match(input.token, /^ghpx_/);
    assert.ok(!input.token.includes('ghs_fixture_read'));
    assert.notEqual(input.apiUrl, boards.apiUrl);
    const res = await fetch(`${input.apiUrl}/repos/octo/hello`, {
      headers: { Authorization: `Bearer ${input.token}` },
    });
    if (res.status === 429) throw new Error('rate_limited_from_proxy');
    assert.equal(res.status, 200);
    await mkdir(input.directory + '/board/data', { recursive: true });
    await writeFile(input.directory + '/board/data/snapshot.json', JSON.stringify({ repository: { name: input.repository.full_name } }));
    await writeFile(input.directory + '/summary.json', JSON.stringify({ repo: input.repository.full_name }));
  });

  await hook('unified-pool-ok');
  await boards.drain();
  assert.equal(observed.length, 1);
  const instKey = 'installation:1';
  assert.ok(storeGithubPacer(h.store).snapshot(instKey).reads_last_minute >= 1, 'collector reads must enter unified pacer');

  // When the shared installation quota pool enters background low-quota reserve (<=5%), collector gets 429 and job aligns next_attempt to reset_at.
  const resetAt = Date.now() + 900_000;
  await recordRateLimit(h.store, installationBucket(owner.id, '1', 'octo'), 'core', {
    quota: 5000,
    remaining: 100,
    used: 4900,
    reset_at: resetAt,
  });
  await hook('unified-pool-reserved');
  await boards.drain();
  const job = copyGet(h.store, 'SELECT last_error, next_attempt FROM public_board_jobs');
  assert.equal(job.last_error, 'github_rate_limited');
  assert.ok(job.next_attempt >= resetAt, `expected next_attempt >= resetAt (${resetAt}), got ${job.next_attempt}`);
});

test('dual-source workflow catalog produces Schema v6 panorama, serves redacted per-workflow shards with hard-link reuse, and prunes obsolete shards', async t => {
  const { h, boards, state, hook, get, boardOrigin } = await publicBoardFixture(t);
  panoramaWorkflows(state);
  // Register a secret and embed it in a Nightly job step name to verify off-thread shard redaction.
  const leakedSecret = 'super_secret_ci_shard_token_XYZ789';
  const modelId = 's'.repeat(48);
  await seed(h.store,
    `INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,NULL,'https://api.example','gpt',?,1,?)`,
    modelId, h.store.secrets.seal({ value: leakedSecret }, `model:${modelId}`), new Date().toISOString(),
  );
  state.jobs[9205][1].steps[0].name = `Run scenario suite with ${leakedSecret}`;

  await hook('panorama-first');
  await boards.drain();

  const snapshot = (await get('/boards/octo/hello/data/snapshot.json')).data;
  assert.equal(snapshot.schema_version, 6);
  const ci = snapshot.sections.ci.data;
  assert.ok(Array.isArray(ci.catalog) && ci.catalog.length >= 7);
  assert.ok(ci.summary.yaml_parse_errors >= 1, 'invalid YAML file is recorded in yaml_parse_errors without aborting catalog');
  assert.ok(ci.alerts.some(a => a.type === 'branch_streak' && a.workflow_id === 102 && a.streak === 2));
  assert.ok(!ci.alerts.some(a => a.workflow_id === 105), 'non-active disabled_inactivity workflow must not enter active-only alerts');
  assert.ok(ci.catalog.some(w => w.id === 105 && w.state === 'disabled_inactivity'));
  assert.ok(ci.topology.disabled_summary.some(w => w.key === '105' && w.state === 'disabled_inactivity'));
  assert.ok(ci.topology.edges.some(e => e.kind === 'workflow_call'));
  assert.ok(ci.topology.edges.some(e => e.kind === 'workflow_run' && e.from === 'wf:102' && e.to === 'wf:103'));
  assert.equal(ci.workflow_shards['102'], './data/ci/wf-102.json');

  // Static ci-view.js asset and per-workflow shard JSON are served over HTTP with redaction and ETag/304.
  assert.equal((await fetch(boardOrigin + '/boards/octo/hello/ci-view.js')).status, 200);
  const shardRes = await fetch(boardOrigin + '/boards/octo/hello/data/ci/wf-102.json');
  assert.equal(shardRes.status, 200);
  const etag = shardRes.headers.get('etag');
  assert.ok(etag);
  assert.equal((await fetch(boardOrigin + '/boards/octo/hello/data/ci/wf-102.json', { headers: { 'If-None-Match': etag } })).status, 304);
  const shard = await shardRes.json();
  assert.equal(shard.workflow.name, 'Nightly E2E');
  assert.equal(shard.default_branch_streak.failure_streak, 2);
  assert.ok(shard.metrics.some(m => m.name === 'pass rate' && m.unit === '%'));
  assert.ok(!JSON.stringify(shard).includes(leakedSecret), 'secret inside per-workflow shard must be redacted');
  assert.ok(JSON.stringify(shard).includes('[REDACTED]'));

  // Second collection with a repo-only change (stars) reuses unchanged workflow YAML blobs AND hard-links unchanged wf-*.json!
  const active1 = copyGet(h.store, 'SELECT active_path FROM public_board_jobs').active_path;
  const shard1Stat = await stat(`${active1}/board/data/ci/wf-101.json`);
  const shard103Stat1 = await stat(`${active1}/board/data/ci/wf-103.json`);
  const beforeReqs = state.requests.length;
  state.stars = 42;
  await hook('panorama-second');
  await boards.drain();
  const afterPaths = state.requests.slice(beforeReqs).map(r => r.path);
  assert.ok(!afterPaths.some(p => /\/contents\/\.github\/workflows\/[^/]+$/.test(p)), `unchanged YAML blobs must not be re-fetched: ${JSON.stringify(afterPaths)}`);
  const active2 = copyGet(h.store, 'SELECT active_path FROM public_board_jobs').active_path;
  assert.notEqual(active2, active1);
  const shard2Stat = await stat(`${active2}/board/data/ci/wf-101.json`);
  const shard103Stat2 = await stat(`${active2}/board/data/ci/wf-103.json`);
  assert.equal(shard2Stat.ino, shard1Stat.ino, 'unchanged per-workflow shard wf-101 must reuse hard link across generations');
  assert.equal(shard103Stat2.ino, shard103Stat1.ino, 'unchanged downstream shard wf-103 must reuse hard link across generations');

  // Removing a YAML-only workflow prunes its stale shard from the next published generation.
  const reusableItem = ci.catalog.find(w => w.path === '.github/workflows/_reusable-unit.yml');
  assert.ok(reusableItem);
  assert.equal((await get(`/boards/octo/hello/data/ci/wf-${reusableItem.key}.json`)).status, 200);
  delete state.workflowFiles['_reusable-unit.yml'];
  await hook('panorama-prune');
  await boards.drain();
  assert.equal((await get(`/boards/octo/hello/data/ci/wf-${reusableItem.key}.json`)).status, 404);
});

test('public board serve negotiates precompressed .gz with zero-read 304, versioned edge caching, delivery-health cache, and fail-closed redaction fallback', async t => {
  const rotatedSecret = 'serve_cache_rotated_secret_778899';
  const { h, boards, hook, boardOrigin } = await publicBoardFixture(t, async input => {
    await mkdir(input.directory + '/board/data/ci', { recursive: true });
    await writeFile(input.directory + '/board/data/snapshot.json', JSON.stringify({
      schema_version: 6,
      layout_version: 2,
      generated_at: '2026-12-16T00:00:00Z',
      repo: input.repository.full_name,
      repository: { name: input.repository.full_name },
      sections: { ci: { status: 'ok', data: { workflows: [], catalog: [], padding: `${rotatedSecret} ${'P'.repeat(6000)}` } } },
    }));
    await writeFile(input.directory + '/board/data/board.json', JSON.stringify({
      repo: input.repository.full_name,
      fields: { status: { options: [] } },
      rules: {},
      items: Array.from({ length: 120 }, (_, idx) => ({ id: `issue:${idx}`, title: `Card ${idx} ${'Z'.repeat(40)}` })),
    }));
    await writeFile(input.directory + '/board/data/details.json', JSON.stringify({ 'issue:1': { body: 'short' } }));
    await writeFile(input.directory + '/board/data/manifest.json', JSON.stringify({
      schema: 'launchpad.board-manifest/v1',
      repository: input.repository.full_name,
      generated_at: '2026-12-16T00:00:00Z',
      extensions: [],
    }));
    await writeFile(input.directory + '/summary.json', JSON.stringify({ fullName: input.repository.full_name }));
  });

  await hook('serve-perf-init');
  await boards.drain();

  const rawGet = (path, headers = {}) => new Promise((resolveReq, rejectReq) => {
    const target = new URL(path, boardOrigin);
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method: 'GET',
      headers: { Connection: 'close', ...headers },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolveReq({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', rejectReq);
    req.end();
  });

  // 1. Direct download of precompressed .gz sidecar is strictly rejected with 404.
  assert.equal((await rawGet('/boards/octo/hello/data/snapshot.json.gz')).status, 404);
  assert.equal((await rawGet('/boards/octo/hello/data/board.json.gz')).status, 404);

  // 2. manifest.json stays Cache-Control: no-cache and exposes asset digests.
  const manifestRes = await rawGet('/boards/octo/hello/data/manifest.json');
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.headers['cache-control'], 'no-cache');
  const manifest = JSON.parse(manifestRes.body.toString('utf8'));
  assert.ok(manifest.snapshot_etag && manifest.board_etag && manifest.details_etag);

  // 3. Negotiated gzip vs identity representations carry distinct RFC 9110 ETags and Vary: Accept-Encoding.
  const versionedPath = `/boards/octo/hello/data/snapshot.json?v=${encodeURIComponent(manifest.snapshot_etag)}`;
  const gzRes = await rawGet(versionedPath, { 'Accept-Encoding': 'gzip, deflate' });
  assert.equal(gzRes.status, 200);
  assert.equal(gzRes.headers['content-encoding'], 'gzip');
  assert.equal(gzRes.headers.vary, 'Accept-Encoding');
  assert.equal(gzRes.headers['cache-control'], 'public, max-age=300, s-maxage=300');
  assert.equal(gzRes.headers.etag, `"${manifest.snapshot_etag}-gz"`);

  const plainRes = await rawGet(versionedPath);
  assert.equal(plainRes.status, 200);
  assert.equal(plainRes.headers['content-encoding'], undefined);
  assert.equal(plainRes.headers.vary, 'Accept-Encoding');
  assert.equal(plainRes.headers['cache-control'], 'public, max-age=300, s-maxage=300');
  assert.equal(plainRes.headers.etag, `"${manifest.snapshot_etag}"`);
  assert.deepEqual(gunzipSync(gzRes.body), plainRes.body);

  // 4. Stale or missing ?v= falls back to Cache-Control: no-cache so stale content is never edge-cached.
  assert.equal((await rawGet('/boards/octo/hello/data/snapshot.json')).headers['cache-control'], 'no-cache');
  assert.equal((await rawGet('/boards/octo/hello/data/snapshot.json?v=outdated-digest')).headers['cache-control'], 'no-cache');

  // 5. Conditional 304 served purely from metadata cache (zero readFile / zero SHA-256 misses).
  const before304 = getPublicBoardServeCacheStats();
  const gz304 = await rawGet(versionedPath, { 'Accept-Encoding': 'gzip', 'If-None-Match': gzRes.headers.etag });
  assert.equal(gz304.status, 304);
  assert.equal(gz304.headers.etag, gzRes.headers.etag);
  assert.equal(gz304.headers.vary, 'Accept-Encoding');
  const plain304 = await rawGet(versionedPath, { 'If-None-Match': plainRes.headers.etag });
  assert.equal(plain304.status, 304);
  const after304 = getPublicBoardServeCacheStats();
  assert.equal(after304.metaMisses, before304.metaMisses, '304 must not trigger a cache miss or re-hash');
  assert.equal(after304.metaHits, before304.metaHits + 2, 'both gzip and plain 304 must hit metadata cache');

  // 6. delivery-health.json caches in memory per store/repo/window/fingerprint, serves 304, and safely falls back invalid windows to 7d.
  const dhBefore = getPublicBoardServeCacheStats();
  const dh1 = await rawGet('/boards/octo/hello/data/delivery-health.json');
  assert.equal(dh1.status, 200);
  assert.equal(dh1.headers['cache-control'], 'no-cache');
  assert.ok(dh1.headers.etag);
  const dh1Body = JSON.parse(dh1.body.toString('utf8'));
  assert.equal(dh1Body.observability?.window?.days, 7);
  const dh2 = await rawGet('/boards/octo/hello/data/delivery-health.json', { 'If-None-Match': dh1.headers.etag });
  assert.equal(dh2.status, 304);
  // Explicit 7d and invalid window params share the exact 7d cache entry (prevents arbitrary-range DoS).
  const dhExplicit7d = await rawGet('/boards/octo/hello/data/delivery-health.json?window=7d');
  assert.equal(dhExplicit7d.status, 200);
  assert.equal(dhExplicit7d.headers.etag, dh1.headers.etag);
  const dhInvalid = await rawGet('/boards/octo/hello/data/delivery-health.json?window=999d');
  assert.equal(dhInvalid.status, 200);
  assert.equal(dhInvalid.headers.etag, dh1.headers.etag);
  // Distinct whitelisted windows (30d, 90d, 180d) compute and cache independently with zero sensitive fields.
  for (const [winKey, expectedDays] of [['30d', 30], ['90d', 90], ['180d', 180]]) {
    const winRes = await rawGet(`/boards/octo/hello/data/delivery-health.json?window=${winKey}`);
    assert.equal(winRes.status, 200);
    assert.ok(winRes.headers.etag);
    const winJson = JSON.parse(winRes.body.toString('utf8'));
    assert.equal(winJson.observability?.window?.days, expectedDays);
    const serialized = JSON.stringify(winJson);
    assert.ok(!serialized.includes('author_login'), `window ${winKey} must not leak author_login`);
    assert.ok(!serialized.includes('task_id'), `window ${winKey} must not leak task_id`);
    const win304 = await rawGet(`/boards/octo/hello/data/delivery-health.json?window=${winKey}`, { 'If-None-Match': winRes.headers.etag });
    assert.equal(win304.status, 304);
  }
  const dhAfter = getPublicBoardServeCacheStats();
  assert.equal(dhAfter.deliveryMisses, dhBefore.deliveryMisses + 4, 'only the 4 whitelisted windows may miss cache');
  assert.equal(dhAfter.deliveryHits, dhBefore.deliveryHits + 6, '304s, explicit 7d, and invalid window fallback must hit cache');

  // 7. Adding a new credential immediately breaks fingerprint match -> bypasses .gz sidecar & edge cache and redacts live!
  const modelId = 'z'.repeat(48);
  await seed(h.store,
    `INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,NULL,'https://api.example','gpt',?,1,?)`,
    modelId, h.store.secrets.seal({ value: rotatedSecret }, `model:${modelId}`), new Date().toISOString(),
  );
  const fallbackRes = await rawGet(versionedPath, { 'Accept-Encoding': 'gzip' });
  assert.equal(fallbackRes.status, 200);
  assert.equal(fallbackRes.headers['content-encoding'], undefined, 'fingerprint mismatch must not send precompressed .gz');
  assert.equal(fallbackRes.headers['cache-control'], 'no-cache', 'fingerprint mismatch must not emit public edge max-age');
  const fallbackText = fallbackRes.body.toString('utf8');
  assert.ok(!fallbackText.includes(rotatedSecret), 'live redaction fallback must scrub newly registered credential');
  assert.ok(fallbackText.includes('[REDACTED]'));
});

test('public board serves content-addressed report assets (PNG only, CSP none, 304) and whole-directory CAS-hardlinked archived widgets with live secret redaction', async t => {
  const { h, admin, owner, boards, hook, boardOrigin } = await publicBoardFixture(t);
  const act = await admin('/api/installations/101/activate', 'POST', { account_id: owner.id });
  assert.equal(act.status, 201);
  await hook('v2-assets-archives');
  await boards.drain();

  const png1x1 = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
    'hex',
  );
  // 1. Report asset upload: PNG succeeds, deduplicates on retry, serves with immutable CSP default-src 'none' & 304 ETag.
  const up1 = await admin('/api/repositories/101/board/report-assets', 'POST', {
    content_base64: `data:image/png;base64,${png1x1.toString('base64')}`,
    filename: 'chart.png',
  });
  assert.equal(up1.status, 201);
  assert.equal(up1.value.ext, 'png');
  assert.equal(up1.value.deduplicated, false);
  assert.match(up1.value.url, /^\.\/data\/report-assets\/[0-9a-f]{64}\.png$/);

  const up2 = await admin('/api/repositories/101/board/report-assets', 'POST', {
    content_base64: png1x1.toString('base64'),
    filename: 'chart-copy.png',
  });
  assert.equal(up2.status, 201);
  assert.equal(up2.value.deduplicated, true);
  assert.equal(up2.value.url, up1.value.url);

  // Reject SVG and secret-bearing payloads fail-closed.
  const svgUp = await admin('/api/repositories/101/board/report-assets', 'POST', {
    content_base64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8').toString('base64'),
    filename: 'xss.svg',
  });
  assert.equal(svgUp.status, 400);
  assert.equal(svgUp.value.error, 'unsupported_board_report_asset_type');

  const pngWithToken = Buffer.concat([png1x1, Buffer.from(' ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 'utf8')]);
  const secUp = await admin('/api/repositories/101/board/report-assets', 'POST', {
    content_base64: pngWithToken.toString('base64'),
    filename: 'leak.png',
  });
  assert.equal(secUp.status, 400);
  assert.equal(secUp.value.error, 'board_report_secret_blocked');

  const assetRel = up1.value.url.slice(2);
  const imgRes = await fetch(`${boardOrigin}/boards/octo/hello/${assetRel}`);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('content-type'), 'image/png');
  assert.equal(imgRes.headers.get('content-security-policy'), "default-src 'none'");
  assert.equal(imgRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  const imgEtag = imgRes.headers.get('etag');
  assert.ok(imgEtag);
  const imgBytes = Buffer.from(await imgRes.arrayBuffer());
  assert.deepEqual(imgBytes, png1x1);

  const img304 = await fetch(`${boardOrigin}/boards/octo/hello/${assetRel}`, {
    headers: { 'If-None-Match': imgEtag },
  });
  assert.equal(img304.status, 304);

  // 2. Whole-directory archived custom widget with CAS hardlinks across periods + live secret redaction.
  const nowIso = new Date().toISOString();
  await h.store.pg.sql`INSERT INTO public_board_extensions(id,repository_id,slug,title,sort_order,enabled,command,created_by,updated_by,created_at,updated_at)
    VALUES('ext-nightly','101','nightly','Nightly 质量',10,1,'echo ok','u1','u1',${nowIso},${nowIso})`;
  const activePath = copyGet(h.store, 'SELECT active_path FROM public_board_jobs WHERE repository_id=?', '101').active_path;
  const liveWidgetDir = `${activePath}/board/apps/nightly`;
  await mkdir(liveWidgetDir, { recursive: true });
  const sharedHtml = '<!doctype html><html><body><div id="w">Nightly Widget Shell</div></body></html>';
  const laterSecret = 'ARCHIVE_WIDGET_LATE_SECRET_TOKEN_778899';
  await writeFile(`${liveWidgetDir}/index.html`, sharedHtml, 'utf8');
  await writeFile(`${liveWidgetDir}/data.json`, JSON.stringify({ period: 'W10-frozen', marker: laterSecret }), 'utf8');

  const rmSave = await admin('/api/repositories/101/board/reports/roadmap', 'PUT', {
    expected_revision: 1,
    defaults: {
      show_roadmap: true,
      embedded_widgets: [{
        slug: 'nightly',
        title: 'Nightly 每日门禁日历',
        entry: 'index.html',
        placement: 'replace_scheduled_ci',
        height: 460,
      }],
    },
    roadmap: [],
  });
  assert.equal(rmSave.status, 200);

  const saveW10 = await admin('/api/repositories/101/board/reports/2099-W10', 'PUT', {
    expected_revision: 0,
    period_label: '3/2 – 3/8',
    health_status: 'on_track',
    executive_summary: `见图 ![chart](${up1.value.url})`,
    weekly_plan: [],
    next_week_plan: [{ title: '下周发布', target: '0 回归', owner: '发版组' }],
    custom_sections: [],
  });
  assert.equal(saveW10.status, 200);

  // Roll over 2099-W10 -> 2099-W11 seals W10 and archives board/apps/nightly/* into CAS hardlinks.
  const roll1 = await admin('/api/repositories/101/board/reports/2099-W11/rollover', 'POST', {
    source_period_key: '2099-W10',
    period_label: '3/9 – 3/15',
  });
  assert.equal(roll1.status, 201);

  // Mutate live widget data.json for W11 while keeping index.html identical.
  await writeFile(`${liveWidgetDir}/data.json`, JSON.stringify({ period: 'W11-updated', marker: 'safe-value' }), 'utf8');

  // Roll over 2099-W11 -> 2099-W12 seals W11 too.
  const roll2 = await admin('/api/repositories/101/board/reports/2099-W12/rollover', 'POST', {
    source_period_key: '2099-W11',
    period_label: '3/16 – 3/22',
  });
  assert.equal(roll2.status, 201);

  // Unchanged index.html MUST share the exact same inode via CAS hardlink across 2099-W10 and 2099-W11!
  const w10HtmlStat = await stat(`${boards.directory}/report-archives/101/2099-W10/apps/nightly/index.html`);
  const w11HtmlStat = await stat(`${boards.directory}/report-archives/101/2099-W11/apps/nightly/index.html`);
  assert.equal(w10HtmlStat.ino, w11HtmlStat.ino, 'unchanged widget HTML must deduplicate via CAS hardlink across archived periods');
  const w10DataStat = await stat(`${boards.directory}/report-archives/101/2099-W10/apps/nightly/data.json`);
  const w11DataStat = await stat(`${boards.directory}/report-archives/101/2099-W11/apps/nightly/data.json`);
  assert.notEqual(w10DataStat.ino, w11DataStat.ino, 'changed weekly widget data.json must keep distinct immutable snapshots');

  // Historical HTTP playback serves W10's frozen data.json, W11's updated data.json, and 404 for unarchived W12!
  const w10HtmlRes = await fetch(`${boardOrigin}/boards/octo/hello/report-archives/2099-W10/apps/nightly/`);
  assert.equal(w10HtmlRes.status, 200);
  assert.match(await w10HtmlRes.text(), /Nightly Widget Shell/);

  const w10DataRes = await fetch(`${boardOrigin}/boards/octo/hello/report-archives/2099-W10/apps/nightly/data.json`);
  assert.equal(w10DataRes.status, 200);
  assert.equal((await w10DataRes.json()).period, 'W10-frozen');

  const w11DataRes = await fetch(`${boardOrigin}/boards/octo/hello/report-archives/2099-W11/apps/nightly/data.json`);
  assert.equal(w11DataRes.status, 200);
  assert.equal((await w11DataRes.json()).period, 'W11-updated');

  const w12NotFound = await fetch(`${boardOrigin}/boards/octo/hello/report-archives/2099-W12/apps/nightly/`);
  assert.equal(w12NotFound.status, 404);

  // Register a new secret AFTER archiving -> archived widget playback MUST redact live (never skip redaction via fast path)!
  const lateModelId = 'y'.repeat(48);
  await seed(
    h.store,
    `INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,NULL,'https://api.example','gpt',?,1,?)`,
    lateModelId,
    h.store.secrets.seal({ value: laterSecret }, `model:${lateModelId}`),
    new Date().toISOString(),
  );
  const redactedArchived = await fetch(`${boardOrigin}/boards/octo/hello/report-archives/2099-W10/apps/nightly/data.json`);
  assert.equal(redactedArchived.status, 200);
  const redactedText = await redactedArchived.text();
  assert.ok(!redactedText.includes(laterSecret), 'archived widget must redact newly registered credentials live');
  assert.ok(redactedText.includes('[REDACTED]'));
});
