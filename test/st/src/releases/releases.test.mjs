import { releaseIdleDrafts } from '../../../../dist/releases/storage.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { validVersion, compareVersions, nextVersions } from '../../../../dist/releases/version.js';
import { releaseWorkflow, filter } from '../../../../dist/releases/workflow.js';
import { noCI, noRelease } from '../../../../dist/releases/preflight.js';
import { releaseFixture, workflow, writes, target, previous, other, tagObject, run } from '../../../fixtures/release-fixtures.mjs';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { ReleaseService } from '../../../../dist/releases/service.js';
import { testPassword } from '../../../fixtures/helpers.mjs';
import { runEventTasks } from '../../../fixtures/event-tasks.mjs';
import { workspaceProfile } from '../../../../dist/agent/profiles.js';
import { taskPermissions } from '../../../../dist/tasks/configuration.js';
import { selectedModel } from '../../../../dist/agent/model.js';
import { GitHub } from '../../../../dist/github/client.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { copyGet, copyAll, auditGet } from '../../../fixtures/identity-copies.mjs';

test('explicit console project administrators release with App tokens without a personal GitHub identity; suspension stops execution', async t => {
  const f = await releaseFixture(t), password = testPassword();
  const user = (await f.admin('/api/users', 'POST', { username: 'delegated-release', password, repository_ids: ['101'] })).value.user;
  const client = f.h.client(); await client('/api/auth/login', 'POST', { username: user.username, password });
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM external_identities WHERE principal_id=?', user.id).n, 0);
  const preview = (await client(f.endpoint + '/preflight?version=v1.2.3')).value;
  assert.equal(preview.available, true);
  const created = await client(f.endpoint, 'POST', { version: preview.version, target_sha: preview.target_sha, credential: preview.credential });
  assert.equal(created.status, 201); await f.service.tick();
  assert.ok(f.state.requests.some(r => r.method === 'POST' && r.path.endsWith('/git/refs') && r.token.startsWith('Bearer fixture-installation-')));
  assert.ok(f.state.requests.every(r => !r.token?.includes('fixture-user')));
  const writesBefore = writes(f.state).length;
  await seed(f.h.store, "INSERT INTO github_installations(ref,github_host,app_id,installation_id,account_id,target_id,status,scope_pending,updated_at) VALUES('github.com/123/55','github.com','123','55',?,'10','suspended',1,'fixture')", copyGet(f.h.store, "SELECT account_id FROM repositories WHERE id='101'").account_id);
  await seed(f.h.store, "INSERT INTO installation_repositories VALUES('github.com/123/55','101','fixture/project-101','10','fixture',1,0,'fixture')");
  await seed(f.h.store, 'UPDATE project_releases SET next_poll=0 WHERE id=?', created.value.release.id);
  await f.service.tick(); assert.equal(writes(f.state).length, writesBefore);
});

test('release versions and precedence follow SemVer without metadata or precision loss', () => {
  for (const v of ['v0.1.0', 'v1.2.3-beta', 'v1.2.3-beta.1', 'v1.2.3-rc.1', 'v999999999999999999.0.0']) assert.ok(validVersion(v), v);
  for (const v of ['v01.2.3', 'v1.2.3-', 'v1.2.3-beta.01', 'v1', '1.2.3', 'v1.2', 'v1.2.3+build', ' v1.2.3', 'v1.2.3\n', 'v1.2.3-a..b']) assert.ok(!validVersion(v), v);
  assert.ok(compareVersions('v1.2.3-beta.10', 'v1.2.3-beta.2') > 0);
  assert.ok(compareVersions('v1.2.3', 'v1.2.3-rc.1') > 0);
});
test('release workflow parses YAML and applies ordered GitHub tag filters', () => {
  assert.ok(releaseWorkflow(workflow, 'v1.2.3-beta.1').matched);
  assert.ok(!releaseWorkflow(workflow.replace("['v*']", "['v*', '!v*-beta*']"), 'v1.2.3-beta.1').matched);
  assert.ok(filter(['v*', '!v*-beta*', 'v1.2.3-beta.1'], 'v1.2.3-beta.1').matched);
  assert.ok(filter(['v[0-9]+.[0-9]+.[0-9]+'], 'v12.345.6').matched);
  for (const content of ['on: workflow_dispatch', 'on:\n  push:\n    branches: [main]', 'on: [', '# v*\non: workflow_dispatch']) assert.throws(() => releaseWorkflow(content, 'v1.2.3'));
});
test('release preflight checks immutable files, beta exclusions and diagnostic failures without writes', async t => {
  const f = await releaseFixture(t);
  assert.ok((await f.preview('v1.2.3-beta.1')).available);
  assert.equal((await f.preview('v01.2.3')).available, false);
  delete f.state.files['.github/ci-gates.json'];
  assert.equal((await f.preview()).checks[0].message, noCI);
  f.state.files['.github/ci-gates.json'] = '{}'; delete f.state.files['.github/workflows/release.yml'];
  assert.equal((await f.preview()).checks[1].message, noRelease);
  f.state.files['.github/workflows/release.yml'] = workflow.replace("['v*']", "['v*', '!v*-beta*']");
  const beta = await f.preview('v1.2.3-beta.1'); assert.equal(beta.available, false); assert.match(beta.checks[1].reason, /排除/);
  f.state.deny = '/repos/fixture/project-101/git/trees/' + 'a'.repeat(40);
  const denied = await f.preview(); assert.equal(denied.available, false); assert.match(denied.detail, /暂时无法检查/);
  assert.equal(writes(f.state).length, 0);
  assert.ok(f.state.tokens.every(token => Object.values(token.permissions).every(p => p === 'read')));
});
test('release endpoints enforce project and organization grants on every operation and CSRF', async t => {
  const f = await releaseFixture(t), password = testPassword();
  const user = (await f.admin('/api/users', 'POST', { username: 'release-admin', password, repository_ids: ['101'] })).value.user;
  const client = f.h.client(); await client('/api/auth/login', 'POST', { username: user.username, password });
  for (const [path, method] of [['', 'GET'], ['/preflight', 'GET'], ['/foreign', 'GET'], ['', 'POST'], ['/foreign/draft', 'PATCH'], ['/foreign/rerun', 'POST'], ['/foreign/publish', 'POST'], ['/foreign/observe', 'POST'], ['/foreign/resume', 'POST']])
    assert.equal((await client('/api/repositories/202/releases' + path, method, method === 'GET' ? undefined : {})).status, 403);
  assert.equal((await client(f.endpoint)).status, 200);
  assert.equal((await f.admin(f.endpoint, 'POST', {}, { 'X-CSRF-Token': '' })).status, 403);
  await f.admin('/api/project-admin-assignments', 'PUT', { user_id: user.id, repository_ids: [], organization_ids: ['10'] });
  assert.equal((await client('/api/repositories/202/releases')).status, 200);
});
test('confirmation binds the displayed SHA and preflight files, never silently advancing', async t => {
  const f = await releaseFixture(t), p = await f.preview(); f.state.head = other;
  assert.equal((await f.admin(f.endpoint, 'POST', { version: p.version, target_sha: p.target_sha, credential: p.credential })).status, 409);
  f.state.head = target; f.state.files['.github/workflows/release.yml'] += '\n# changed';
  assert.equal((await f.admin(f.endpoint, 'POST', { version: p.version, target_sha: target, credential: p.credential })).status, 409);
  assert.equal(copyGet(f.h.store, 'SELECT COUNT(*) n FROM project_releases').n, 0);
  assert.equal(writes(f.state).length, 0);
});
test('concurrent confirmations and workers create one record and one annotated tag', async t => {
  const f = await releaseFixture(t), p = await f.preview();
  const results = await Promise.all(Array.from({ length: 6 }, () => f.admin(f.endpoint, 'POST', { version: p.version, target_sha: target, credential: p.credential })));
  assert.ok(results.every(r => r.status === 201)); assert.equal(new Set(results.map(r => r.value.release.id)).size, 1);
  const id = results[0].value.release.id, secondStore = await openStore(f.h.database, f.h.key), second = new ReleaseService(secondStore, f.apiUrl);
  try { await Promise.all([f.service.worker.process(id), second.worker.process(id)]); } finally { secondStore.close(); }
  assert.equal(copyGet(f.h.store, 'SELECT COUNT(*) n FROM project_releases').n, 1);
  const mutations = writes(f.state);
  assert.equal(mutations.length, 2); assert.deepEqual(mutations[0].body, { tag: 'v1.2.3', message: 'v1.2.3', object: target, type: 'commit' });
  assert.deepEqual(mutations[1].body, { ref: 'refs/tags/v1.2.3', sha: tagObject });
  assert.equal(copyGet(f.h.store, 'SELECT stage FROM project_releases WHERE id=?', id).stage, 'waiting_run');
  assert.ok(f.state.tokens.every(token => token.repository_ids.join() === '101' && !token.permissions.workflows && !token.permissions.administration));
});
test('same lightweight or annotated tag is reused and a conflicting tag is never moved', async t => {
  for (const type of ['commit', 'tag']) {
    const f = await releaseFixture(t); f.state.tags['v1.2.3'] = { type, sha: type === 'tag' ? tagObject : target, commit: target };
    const result = await f.create(); assert.equal(result.status, 201);
    await f.service.tick(); assert.equal((await f.admin(f.endpoint + '/' + result.value.release.id)).value.release.stage, 'waiting_run');
    assert.equal(writes(f.state).length, 0);
  }
  const f = await releaseFixture(t), r = await f.create(); f.state.tags['v1.2.3'] = { type: 'commit', sha: other };
  await f.service.tick(); const failed = (await f.admin(f.endpoint + '/' + r.value.release.id)).value.release;
  assert.equal(failed.error, 'release_tag_conflict'); assert.ok(failed.detail.includes(target) && failed.detail.includes(other)); assert.equal(writes(f.state).length, 0);
});
test('uncertain tag writes are reconciled and an unknown tag object is never posted twice after restart', async t => {
  const f = await releaseFixture(t); f.state.unknown = '/repos/fixture/project-101/git/refs';
  const r = await f.create(); await f.service.tick();
  assert.equal((await f.admin(f.endpoint + '/' + r.value.release.id)).value.release.stage, 'waiting_run');
  assert.equal(writes(f.state).filter(r => r.path.endsWith('/git/refs')).length, 1);
  const g = await releaseFixture(t); g.state.unknown = '/repos/fixture/project-101/git/tags'; const result = await g.create(); await g.service.tick();
  assert.equal((await g.admin(g.endpoint + '/' + result.value.release.id)).value.release.stage, 'write_unknown');
  const restarted = new ReleaseService(g.h.store, g.apiUrl); await restarted.tick();
  assert.equal(writes(g.state).filter(r => r.path.endsWith('/git/tags')).length, 1);
  assert.equal(copyGet(g.h.store, "SELECT state FROM release_effects WHERE kind='tag_object'").state, 'unknown');
});
async function observe(f) { const r = await f.create(); await f.service.worker.process(r.value.release.id); await f.service.worker.process(r.value.release.id); return (await f.admin(f.endpoint + '/' + r.value.release.id)).value.release; }
const job = (overrides = {}) => ({ id: 1, run_id: 800, run_attempt: 1, name: 'release lane', status: 'completed', conclusion: 'success', html_url: 'https://github.com/fixture/project-101/actions/runs/800/job/1', ...overrides });
test('Actions binding rejects other workflows, other tags, dispatches, wrong repositories and older runs', async t => {
  const f = await releaseFixture(t);
  f.state.runs = [run({ workflow_id: 44 }), run({ head_branch: 'v9.0.0' }), run({ event: 'workflow_dispatch' }), run({ repository: { id: 202 } }), run({ created_at: '2020-01-01T00:00:00Z' })];
  const r = await observe(f); assert.equal(r.stage, 'waiting_run'); assert.equal(r.run_id, undefined); assert.match(r.detail, /等待 Release/);
  assert.ok(!writes(f.state).some(r => r.path.endsWith('/releases')));
});
test('Actions association ambiguity is diagnosed instead of guessing a successful run', async t => {
  const f = await releaseFixture(t); f.state.runs = [run(), run({ id: 801 })]; f.state.jobs = [job()];
  const r = await observe(f); assert.equal(r.error, 'release_run_ambiguous'); assert.equal(r.candidates.length, 2);
  const g = await releaseFixture(t); g.state.files['.github/workflows/release.yml'] = workflow.replace("tags: ['v*']", "tags: ['v*']\n    branches: ['v*']"); g.state.runs = [run()]; g.state.jobs = [job()];
  assert.equal((await observe(g)).error, 'release_run_ambiguous');
});
test('failed, cancelled, timed out, skipped and neutral jobs never advance to a draft', async t => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'skipped', 'neutral']) {
    const f = await releaseFixture(t); f.state.runs = [run({ conclusion })]; f.state.jobs = conclusion === 'cancelled' ? [] : [job({ conclusion, steps: [{ number: 1, name: 'Build artifacts', conclusion }] })];
    const r = await observe(f); assert.equal(r.stage, 'failed'); assert.equal(r.error, 'release_ci_unsuccessful'); assert.ok(r.detail.includes(conclusion));
    assert.equal(r.run.conclusion, conclusion); assert.equal(r.run.jobs.length, f.state.jobs.length);
    await new ReleaseService(f.h.store, f.apiUrl).tick(); assert.ok(!writes(f.state).some(r => /rerun|releases$/.test(r.path)));
  }
});
test('only all jobs from the matching attempt allow progress; permission failures preserve Actions facts', async t => {
  const f = await releaseFixture(t); f.state.runs = [run()]; f.state.jobs = [job(), job({ id: 2, conclusion: 'skipped' })];
  assert.equal((await observe(f)).stage, 'failed');
  const g = await releaseFixture(t); g.state.runs = [run()]; g.state.jobs = [job()];
  g.state.deny = '/repos/fixture/project-101/actions/runs/800/attempts/1/jobs';
  const r = await observe(g); assert.equal(r.stage, 'waiting_permission'); assert.equal(r.run_id, 800); assert.ok(r.actions_url); assert.equal(r.error, 'github_permission_403');
  g.state.deny = ''; const resumed = await g.admin(g.endpoint + '/' + r.id + '/resume', 'POST', { revision: r.revision }); assert.equal(resumed.status, 201);
  await new ReleaseService(g.h.store, g.apiUrl).worker.process(r.id);
  assert.equal((await g.admin(g.endpoint + '/' + r.id)).value.release.stage, 'preparing_notes');
});
test('manual rerun keeps the bound run and tag and waits for a higher attempt', async t => {
  const f = await releaseFixture(t); f.state.runs = [run({ conclusion: 'failure' })]; f.state.jobs = [job({ conclusion: 'failure' })];
  const r = await observe(f), before = writes(f.state).length;
  f.state.custom = async ({ method, path, send }) => { if (path.endsWith('/rerun') && method === 'POST') { send({}, 201); return true; } };
  const rerun = await f.admin(f.endpoint + '/' + r.id + '/rerun', 'POST', { revision: r.revision }); assert.equal(rerun.status, 201);
  f.state.runs[0].conclusion = 'success'; f.state.jobs = [job()]; await f.service.worker.process(r.id);
  let current = (await f.admin(f.endpoint + '/' + r.id)).value.release; assert.equal(current.stage, 'running'); assert.equal(current.ci_success, null);
  f.state.runs[0].run_attempt = 2; f.state.jobs = [job({ run_attempt: 2 })]; await f.pollDue(r.id);
  current = (await f.admin(f.endpoint + '/' + r.id)).value.release; assert.equal(current.stage, 'preparing_notes'); assert.equal(current.ci_success.attempt, 2);
  assert.deepEqual(writes(f.state).slice(before).map(r => r.path), ['/repos/fixture/project-101/actions/runs/800/rerun']);
  assert.equal(copyGet(f.h.store, 'SELECT COUNT(*) n FROM release_attempts WHERE release_id=?', r.id).n, 2);
  assert.ok(f.state.tokens.some(t => t.permissions.actions === 'write' && t.permissions.contents === 'read'));
});
test('rerun refuses a moved tag and never issues a dispatch or tag write', async t => {
  const f = await releaseFixture(t); f.state.runs = [run({ conclusion: 'failure' })]; f.state.jobs = [job({ conclusion: 'failure' })];
  const r = await observe(f), before = writes(f.state).length; f.state.tags[r.version] = { type: 'commit', sha: other };
  await f.admin(f.endpoint + '/' + r.id + '/rerun', 'POST', { revision: r.revision });
  assert.equal(writes(f.state).length, before);
  assert.equal((await f.admin(f.endpoint + '/' + r.id)).value.release.error, 'release_tag_conflict');
});
// notes: the agent of the release.notes task (which runs in the project computer), when the release asks for one.
async function toDraft(f, version = 'v1.2.3', notes) {
  f.state.runs = [run({ head_branch: version, head_sha: f.state.head })]; f.state.jobs = [job()];
  const created = await f.create(version); assert.equal(created.status, 201);
  for (let i = 0; i < 5; i++) { await f.pollDue(created.value.release.id); if (notes) await runEventTasks(f.h.store, 'release.notes', notes); }
  return (await f.admin(f.endpoint + '/' + created.value.release.id)).value.release;
}
test('release notes freeze the highest reachable SemVer tag and verified merge, squash and rebase PR sources', async t => {
  const f = await releaseFixture(t);
  f.state.tags = { 'v1.2.0-beta.2': { type: 'commit', sha: previous }, 'v1.2.0-beta.10': { type: 'tag', sha: 'e'.repeat(40), commit: previous }, 'v99.0.0': { type: 'commit', sha: other } };
  f.state.prs[target] = [1, 2, 3].map(number => ({ number, title: ['Merge change', 'Squash change', 'Rebase change'][number - 1], merged_at: '2026-01-01T00:00:00Z', merge_commit_sha: target, base: { repo: { id: 101 } }, html_url: `https://github.com/fixture/project-101/pull/${number}` }));
  f.state.prs[target].push({ number: 4, merged_at: '2026-01-01T00:00:00Z', merge_commit_sha: other, base: { repo: { id: 101 } } });
  const r = await toDraft(f); assert.equal(r.stage, 'draft'); assert.equal(r.previous_tag.name, 'v1.2.0-beta.10'); assert.equal(r.previous_tag.sha, previous);
  assert.equal(r.sources.length, 4); assert.ok(!r.body.includes('Initial commit')); assert.ok(r.body.includes('#1') && r.body.includes('#2') && r.body.includes('#3'));
  assert.equal(r.skill.source, 'builtin'); assert.equal(r.skill.version, 'release-notes-v1'); assert.ok(r.skill.hash);
  const draft = writes(f.state).find(r => r.path.endsWith('/releases')); assert.equal(draft.body.draft, true); assert.equal(draft.body.tag_name, r.version);
});
test('a first release still confirms and describes the existing history', async t => {
  const f = await releaseFixture(t), first = await toDraft(f); assert.equal(first.previous_tag, null); assert.match(first.body, /从仓库历史起算/); assert.ok(first.body.includes('Initial commit'));
});
test('preflight and notes subtract every ancestor of the previous tag, including earlier merged history', async t => {
  const f = await releaseFixture(t);
  f.state.commits.push({ sha: other, commit: { message: 'Earlier merged change' }, html_url: 'https://github.com/fixture/project-101/commit/' + other });
  f.state.histories[previous] = f.state.commits.filter(commit => commit.sha !== target);
  f.state.tags['v1.2.2'] = { type: 'commit', sha: previous };
  const p = await f.preview(); assert.equal(p.available, true); assert.equal(p.no_changes, false);
  const draft = await toDraft(f); assert.deepEqual(draft.sources.map(source => source.sha), [target]);
  assert.ok(!draft.body.includes('Earlier merged change')); assert.ok(!draft.body.includes('Initial commit'));
});
test('an empty source range blocks preflight and confirmation without creating a record, tag or Release', async t => {
  for (const type of ['commit', 'tag']) {
    const f = await releaseFixture(t);
    f.state.tags['v1.2.2'] = type === 'tag' ? { type, sha: tagObject, commit: target } : { type, sha: target };
    const tags = structuredClone(f.state.tags), p = await f.preview();
    assert.equal(p.no_changes, true); assert.equal(p.available, false); assert.equal(p.previous_tag.sha, target);
    assert.match(p.checks.find(c => !c.ok).message, /没有新变更.*跳过/);
    const result = await f.admin(f.endpoint, 'POST', { version: p.version, target_sha: target, credential: p.credential });
    assert.equal(result.status, 409); assert.equal(result.value.error, 'release_no_changes');
    await f.service.tick();
    assert.equal(copyGet(f.h.store, 'SELECT COUNT(*) n FROM project_releases').n, 0);
    assert.deepEqual(f.state.tags, tags); assert.deepEqual(f.state.releases, []); assert.deepEqual(writes(f.state), []);
  }
});
test('version hints keep the major version and lead a prerelease to its stable version', () => {
  assert.deepEqual(nextVersions('v1.2.3'), ['v1.2.4', 'v1.3.0']);
  assert.deepEqual(nextVersions('v0.1.0'), ['v0.1.1', 'v0.2.0']);
  assert.deepEqual(nextVersions('v1.3.0-beta.2'), ['v1.3.0']);
  assert.deepEqual(nextVersions('v999999999999999999.0.9'), ['v999999999999999999.0.10', 'v999999999999999999.1.0']);
});
test('a version not above the previous reachable tag is refused with a hint before any write', async t => {
  const f = await releaseFixture(t);
  // v1.2.2 is reachable from the candidate; v99.0.0 sits on a commit outside its history and is not compared.
  f.state.tags = { 'v1.2.2': { type: 'commit', sha: previous }, 'v99.0.0': { type: 'commit', sha: other } };
  for (const version of ['v1.2.1', 'v1.2.2-rc.1', 'v0.9.0']) {
    const p = await f.preview(version);
    assert.equal(p.available, false, version); assert.equal(p.version_behind, true, version); assert.equal(p.no_changes, false, version);
    assert.equal(p.previous_tag.name, 'v1.2.2'); assert.deepEqual(p.suggested_versions, ['v1.2.3', 'v1.3.0']);
    const failed = p.checks.filter(c => !c.ok); assert.equal(failed.length, 1, version);
    assert.equal(failed[0].message, `版本 ${version} 不高于上一枚版本标签 v1.2.2，不能发布。请填写更高的版本，例如 v1.2.3 或 v1.3.0。`);
    const result = await f.admin(f.endpoint, 'POST', { version, target_sha: target, credential: p.credential });
    assert.equal(result.status, 409, version); assert.equal(result.value.error, 'release_version_not_higher'); assert.equal(result.value.release, undefined);
  }
  await f.service.tick();
  assert.equal(copyGet(f.h.store, 'SELECT COUNT(*) n FROM project_releases').n, 0); assert.deepEqual(writes(f.state), []);
  const blank = await f.preview('');
  assert.equal(blank.checks.at(-1).ok, false); assert.equal(blank.checks.at(-1).message, '版本号需要高于上一枚版本标签 v1.2.2，例如 v1.2.3 或 v1.3.0');
  for (const version of ['v1.2.3', 'v1.2.3-beta.1', 'v2.0.0']) {
    const p = await f.preview(version);
    assert.equal(p.available, true, version); assert.equal(p.version_behind, false, version);
    assert.equal(p.checks.at(-1).message, `版本 ${version} 高于上一枚版本标签 v1.2.2`);
  }
  assert.equal((await f.create('v1.2.3')).status, 201);
});
test('a prerelease previous tag accepts later prereleases and its stable version only', async t => {
  const f = await releaseFixture(t); f.state.tags = { 'v1.3.0-beta.2': { type: 'commit', sha: previous } };
  const lower = await f.preview('v1.3.0-beta.1');
  assert.equal(lower.available, false); assert.match(lower.checks.at(-1).message, /不高于上一枚版本标签 v1\.3\.0-beta\.2.*例如 v1\.3\.0。$/);
  for (const version of ['v1.3.0-beta.10', 'v1.3.0-rc.1', 'v1.3.0']) assert.equal((await f.preview(version)).available, true, version);
  assert.equal((await f.preview('v1.2.9')).version_behind, true);
});
test('without a previous version tag the version order is not compared', async t => {
  const f = await releaseFixture(t), p = await f.preview('v0.0.1');
  assert.equal(p.available, true); assert.equal(p.version_behind, false); assert.deepEqual(p.suggested_versions, []);
  assert.deepEqual(p.checks.at(-1), { ok: true, message: '还没有上一枚版本标签，不比较版本号' });
});
test('an existing record of a version now below a newer tag is still returned for viewing and recovery', async t => {
  const f = await releaseFixture(t), first = await f.create('v1.2.3'); assert.equal(first.status, 201);
  f.state.tags['v1.3.0'] = { type: 'commit', sha: previous };
  assert.equal((await f.preview('v1.2.3')).version_behind, true);
  const again = await f.create('v1.2.3'); assert.equal(again.status, 201); assert.equal(again.value.release.id, first.value.release.id);
  assert.equal(copyGet(f.h.store, 'SELECT COUNT(*) n FROM project_releases').n, 1);
});
function advanceHead(f) {
  f.state.histories[f.state.head] = structuredClone(f.state.commits);
  f.state.head = other;
  f.state.commits.unshift({ sha: other, commit: { message: 'Add another change' }, html_url: 'https://github.com/fixture/project-101/commit/' + other });
}
test('an idle draft does not bypass no-changes confirmation and a new commit creates a second draft', async t => {
  const f = await releaseFixture(t), first = await toDraft(f);
  assert.equal(first.stage, 'draft');
  assert.equal(copyGet(f.h.store, 'SELECT active FROM project_releases WHERE id=?', first.id).active, 0);
  const tags = structuredClone(f.state.tags), releases = structuredClone(f.state.releases), before = writes(f.state).length;
  await seed(f.h.store, 'UPDATE project_releases SET active=1 WHERE id=?', first.id);
  const p = await f.preview('v1.2.4'); assert.equal(p.no_changes, true); assert.equal(p.available, false);
  for (let i = 0; i < 2; i++) {
    const result = await f.admin(f.endpoint, 'POST', { version: p.version, target_sha: p.target_sha, credential: p.credential });
    assert.equal(result.status, 409); assert.equal(result.value.error, 'release_no_changes'); assert.equal(result.value.release, undefined);
  }
  assert.equal(copyGet(f.h.store, 'SELECT COUNT(*) n FROM project_releases').n, 1);
  assert.deepEqual(f.state.tags, tags); assert.deepEqual(f.state.releases, releases); assert.equal(writes(f.state).length, before);
  assert.equal(copyGet(f.h.store, 'SELECT active FROM project_releases WHERE id=?', first.id).active, 0);
  const again = await f.create(first.version); assert.equal(again.status, 201); assert.equal(again.value.release.id, first.id);
  advanceHead(f);
  assert.equal((await f.preview('v1.2.4')).available, true);
  const second = await toDraft(f, 'v1.2.4');
  assert.equal(second.stage, 'draft'); assert.equal(second.version, 'v1.2.4'); assert.equal(second.target_sha, other); assert.notEqual(second.id, first.id);
  assert.equal(second.previous_tag.sha, target); assert.deepEqual(second.sources.map(source => source.sha), [other]);
  assert.equal(copyGet(f.h.store, 'SELECT COUNT(*) n FROM project_releases').n, 2);
  assert.ok(copyAll(f.h.store, 'SELECT active,lease,stage FROM project_releases').every(row => row.active === 0 && row.lease === null && row.stage === 'draft'));
  assert.equal(f.state.tags[first.version].commit, target); assert.equal(f.state.tags[second.version].commit, other);
  assert.equal(f.state.releases.length, 2); assert.ok(f.state.releases.every(release => release.draft === true));
  assert.deepEqual(f.state.releases[0], releases[0]);
  assert.ok(!writes(f.state).some(request => request.body?.draft === false || request.method === 'DELETE'));
  const listed = (await f.admin(f.endpoint)).value.releases;
  assert.deepEqual(new Set(listed.map(release => release.id)), new Set([first.id, second.id]));
  assert.equal((await f.create(first.version)).value.release.id, first.id);
  assert.equal((await f.create(second.version)).value.release.id, second.id);
});
test('another active version returns repository busy while same-version confirmation keeps its own record', async t => {
  const f = await releaseFixture(t), created = await f.create(), first = created.value.release;
  const p = await f.preview('v1.2.4'); assert.equal(p.available, true);
  for (const stage of ['tagging', 'waiting_run', 'running', 'preparing_notes', 'creating_draft', 'publishing', 'waiting_permission', 'write_unknown']) {
    await seed(f.h.store, 'UPDATE project_releases SET stage=? WHERE id=?', stage, first.id);
    const result = await f.admin(f.endpoint, 'POST', { version: p.version, target_sha: p.target_sha, credential: p.credential });
    assert.equal(result.status, 409, stage); assert.equal(result.value.error, 'release_repository_busy', stage); assert.equal(result.value.release, undefined);
    assert.equal((await f.create(first.version)).value.release.id, first.id);
    assert.equal(copyGet(f.h.store, 'SELECT active FROM project_releases WHERE id=?', first.id).active, 1);
  }
  assert.equal(copyGet(f.h.store, 'SELECT COUNT(*) n FROM project_releases').n, 1); assert.deepEqual(writes(f.state), []);
  await seed(f.h.store, "UPDATE project_releases SET stage='tagging' WHERE id=?", first.id); await f.service.worker.process(first.id);
  assert.equal((await f.preview('v1.2.4')).no_changes, true);
  const blocked = await f.create('v1.2.4'); assert.equal(blocked.status, 409); assert.equal(blocked.value.error, 'release_repository_busy');
  assert.equal(blocked.value.release, undefined); assert.equal((await f.create(first.version)).value.release.id, first.id);
});
test('concurrent different-version confirmations return one record and one repository-busy response', async t => {
  const f = await releaseFixture(t), results = await Promise.all([f.create('v1.2.3'), f.create('v1.2.4')]);
  assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
  const accepted = results.find(result => result.status === 201), busy = results.find(result => result.status === 409);
  assert.equal(accepted.value.release.version, results[0] === accepted ? 'v1.2.3' : 'v1.2.4');
  assert.equal(busy.value.error, 'release_repository_busy'); assert.equal(busy.value.release, undefined);
  assert.equal(copyGet(f.h.store, 'SELECT COUNT(*) n FROM project_releases').n, 1); assert.deepEqual(writes(f.state), []);
});
test('startup frees legacy and expired draft claims while preserving live claims and active workflow stages', async t => {
  const f = await releaseFixture(t), created = await f.create(), id = created.value.release.id;
  for (const [lease, leaseUntil, active] of [[null, 0, 0], ['expired', Date.now() - 1, 0], ['live', Date.now() + 300000, 1]]) {
    await seed(f.h.store, "UPDATE project_releases SET stage='draft',active=1,lease=?,lease_until=? WHERE id=?", lease, leaseUntil, id);
    await releaseIdleDrafts(f.h.store.pg.sql, null, Date.now());
    const row = copyGet(f.h.store, 'SELECT * FROM project_releases WHERE id=?', id);
    assert.equal(row.active, active); assert.equal(row.lease, active ? lease : null);
  }
  for (const stage of ['tagging', 'waiting_run', 'running', 'preparing_notes', 'creating_draft', 'publishing', 'waiting_permission', 'write_unknown']) {
    await seed(f.h.store, 'UPDATE project_releases SET stage=?,active=1,lease=NULL,lease_until=0 WHERE id=?', stage, id);
    await releaseIdleDrafts(f.h.store.pg.sql, null, Date.now());
    const row = await f.service.claim(id); await f.service.save(row, {}); await f.service.unlock(row);
    assert.equal(copyGet(f.h.store, 'SELECT active FROM project_releases WHERE id=?', id).active, 1, stage);
  }
  for (const stage of ['draft', 'failed', 'published', 'externally_published']) {
    await seed(f.h.store, 'UPDATE project_releases SET stage=? WHERE id=?', stage, id);
    const row = await f.service.claim(id); await f.service.save(row, {}); await f.service.unlock(row);
    assert.equal(copyGet(f.h.store, 'SELECT active FROM project_releases WHERE id=?', id).active, 0, stage);
  }
});
test('expired draft claims are released on confirmation without restarting the service', async t => {
  const f = await releaseFixture(t), first = await toDraft(f), row = await f.service.claim(first.id);
  await seed(f.h.store, 'UPDATE project_releases SET lease_until=? WHERE id=?', Date.now() - 1, first.id);
  advanceHead(f);
  const second = await f.create('v1.2.4'); assert.equal(second.status, 201); assert.equal(second.value.release.version, 'v1.2.4');
  assert.equal(copyGet(f.h.store, 'SELECT active FROM project_releases WHERE id=?', first.id).active, 0);
  await assert.rejects(() => f.service.guard(row), error => error.code === 'release_lease_lost');
  await f.service.unlock(row);
  assert.equal(copyGet(f.h.store, 'SELECT active FROM project_releases WHERE id=?', second.value.release.id).active, 1);
});
test('confirmation rechecks the range when another version tags the candidate after preflight', async t => {
  const f = await releaseFixture(t), p = await f.preview(); assert.equal(p.available, true);
  f.state.tags['v1.2.2'] = { type: 'commit', sha: target };
  const result = await f.admin(f.endpoint, 'POST', { version: p.version, target_sha: target, credential: p.credential });
  assert.equal(result.status, 409); assert.equal(result.value.error, 'release_candidate_changed');
  assert.equal((await f.preview()).no_changes, true);
  assert.equal(copyGet(f.h.store, 'SELECT COUNT(*) n FROM project_releases').n, 0); assert.deepEqual(writes(f.state), []);
});
test('an existing failed record can still be viewed and resumed when a later tag makes its range empty', async t => {
  const f = await releaseFixture(t), created = await f.create(), id = created.value.release.id;
  f.state.deny = '/repos/fixture/project-101/git/tags'; await f.service.worker.process(id);
  const failed = (await f.admin(f.endpoint + '/' + id)).value.release; assert.equal(failed.stage, 'waiting_permission');
  f.state.tags['v1.2.2'] = { type: 'commit', sha: target }; f.state.deny = '';
  assert.equal((await f.preview()).available, false);
  const again = await f.create(); assert.equal(again.value.release.id, id);
  const resumed = await f.admin(f.endpoint + '/' + id + '/resume', 'POST', { revision: failed.revision });
  assert.equal(resumed.value.release.stage, 'tagging'); await f.service.worker.process(id);
  assert.equal((await f.admin(f.endpoint + '/' + id)).value.release.stage, 'waiting_run');
  assert.equal(copyGet(f.h.store, 'SELECT COUNT(*) n FROM project_releases').n, 1);
  assert.equal(f.state.tags['v1.2.2'].sha, target);
});
