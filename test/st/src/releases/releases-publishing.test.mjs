import { releaseIdleDrafts } from '../../../../dist/releases/storage.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { releaseFixture, workflow, writes, target, previous, other, run } from '../../../fixtures/release-fixtures.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { ReleaseService } from '../../../../dist/releases/service.js';
import { runEventTasks } from '../../../fixtures/event-tasks.mjs';
import { workspaceProfile } from '../../../../dist/agent/profiles.js';
import { taskPermissions } from '../../../../dist/tasks/configuration.js';
import { selectedModel } from '../../../../dist/agent/model.js';
import { GitHub } from '../../../../dist/github/client.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { copyGet, auditGet } from '../../../fixtures/identity-copies.mjs';

async function observe(f) { const r = await f.create(); await f.service.worker.process(r.value.release.id); await f.service.worker.process(r.value.release.id); return (await f.admin(f.endpoint + '/' + r.value.release.id)).value.release; }
const job = (overrides = {}) => ({ id: 1, run_id: 800, run_attempt: 1, name: 'release lane', status: 'completed', conclusion: 'success', html_url: 'https://github.com/fixture/project-101/actions/runs/800/job/1', ...overrides });
async function toDraft(f, version = 'v1.2.3', notes) {
  f.state.runs = [run({ head_branch: version, head_sha: f.state.head })]; f.state.jobs = [job()];
  const created = await f.create(version); assert.equal(created.status, 201);
  for (let i = 0; i < 5; i++) { await f.pollDue(created.value.release.id); if (notes) await runEventTasks(f.h.store, 'release.notes', notes); }
  return (await f.admin(f.endpoint + '/' + created.value.release.id)).value.release;
}
function advanceHead(f) {
  f.state.histories[f.state.head] = structuredClone(f.state.commits);
  f.state.head = other;
  f.state.commits.unshift({ sha: other, commit: { message: 'Add another change' }, html_url: 'https://github.com/fixture/project-101/commit/' + other });
}

test('existing drafts preserve manual text and an existing published release never returns to draft', async t => {
  for (const draft of [true, false]) {
    const f = await releaseFixture(t); f.state.releases = [{ id: 900, tag_name: 'v1.2.3', draft, body: 'Human edited text', html_url: 'https://github.com/fixture/project-101/releases/tag/v1.2.3' }];
    const r = await toDraft(f); assert.equal(r.stage, draft ? 'draft' : 'externally_published'); assert.equal(r.release_id, 900); assert.equal(r.body, 'Human edited text');
    assert.equal(writes(f.state).filter(r => /\/releases(?:\/|$)/.test(r.path)).length, 0);
  }
});
test('draft saving enforces both revisions and preserves external edits instead of overwriting them', async t => {
  const f = await releaseFixture(t), r = await toDraft(f);
  const saved = await f.admin(f.endpoint + '/' + r.id + '/draft', 'PATCH', { revision: r.revision, body_revision: r.body_revision, body: 'Human edited notes' });
  assert.equal(saved.status, 200); assert.equal(f.state.releases[0].body, 'Human edited notes');
  assert.equal(copyGet(f.h.store, 'SELECT active FROM project_releases WHERE id=?', r.id).active, 0);
  assert.equal((await f.admin(f.endpoint + '/' + r.id + '/draft', 'PATCH', { revision: r.revision, body_revision: r.body_revision, body: 'Stale overwrite' })).status, 409);
  const current = saved.value.release; f.state.releases[0].body = 'Edited directly on GitHub';
  assert.equal((await f.admin(f.endpoint + '/' + r.id + '/draft', 'PATCH', { revision: current.revision, body_revision: current.body_revision, body: 'Overwrite external changes' })).status, 409);
  assert.equal(f.state.releases[0].body, 'Edited directly on GitHub');
  assert.equal((await f.admin(f.endpoint + '/' + r.id)).value.release.body, 'Edited directly on GitHub');
  assert.equal(copyGet(f.h.store, 'SELECT active FROM project_releases WHERE id=?', r.id).active, 0);
  assert.ok(writes(f.state).filter(r => r.method === 'PATCH').every(r => Object.keys(r.body).join() === 'body'));
});
test('manual draft saving holds the repository only until the edit finishes', async t => {
  const f = await releaseFixture(t), first = await toDraft(f); advanceHead(f);
  let checked = false;
  f.state.custom = async ({ method, path }) => {
    if (method !== 'PATCH' || !path.endsWith('/releases/' + first.release_id)) return false;
    const row = copyGet(f.h.store, 'SELECT active,lease FROM project_releases WHERE id=?', first.id);
    assert.equal(row.active, 1); assert.ok(row.lease);
    await releaseIdleDrafts(f.h.store.pg.sql, null, Date.now());
    assert.equal(copyGet(f.h.store, 'SELECT active FROM project_releases WHERE id=?', first.id).active, 1);
    const blocked = await f.create('v1.2.4'); assert.equal(blocked.status, 409); assert.equal(blocked.value.error, 'release_repository_busy');
    checked = true; return false;
  };
  const saved = await f.admin(f.endpoint + '/' + first.id + '/draft', 'PATCH', { revision: first.revision, body_revision: first.body_revision, body: 'Reviewed notes' });
  assert.equal(saved.status, 200); assert.ok(checked); assert.equal(saved.value.release.stage, 'draft');
  assert.equal(copyGet(f.h.store, 'SELECT active FROM project_releases WHERE id=?', first.id).active, 0);
  assert.equal((await f.create('v1.2.4')).status, 201); assert.equal(f.state.releases[0].draft, true);
});
test('repository release-notes Skill is explicitly loaded at the target SHA into a release.notes task that can only read', async t => {
  const f = await releaseFixture(t), skill = 'Group real commits under Changes. Do not invent results.';
  f.state.files['.agents/skills/release-notes/SKILL.md'] = skill;
  await f.admin('/api/models', 'POST', { repository_id: '101', api_url: f.apiUrl + '/v1', api_key: 'fixture-model-release-key', model_name: 'notes-fixture' });
  const model = copyGet(f.h.store, 'SELECT id FROM models WHERE repository_id=?', '101');
  const fallback = (await f.admin('/api/models', 'POST', { repository_id: '101', api_url: f.apiUrl + '/v1', api_key: 'fixture-default-model-key', model_name: 'default-fixture' })).value.model;
  await f.admin('/api/repositories/101/policy', 'PATCH', { model_id: model.id });
  let seen;
  const r = await toDraft(f, 'v1.2.3', ({ input, target: event }) => { seen = { input, event }; return { groups: [{ heading: 'Changes', source_ids: input.sources.map(s => s.id) }] }; });
  assert.equal(r.stage, 'draft'); assert.equal(r.skill.source, 'repository'); assert.equal(r.skill.sha, target); assert.match(r.body, /## Changes/);
  // The task works on a checkout of the release commit, with the verified sources and the Skill as context files.
  const task = copyGet(f.h.store, "SELECT * FROM tasks WHERE kind='release.notes' OR (kind='task.request' AND json_extract(input,'$.event_adapter')='release.notes')");
  assert.deepEqual([task.status, task.head_sha, seen.event.sha], ['succeeded', target, target]);
  assert.equal(seen.event.files['release-notes-skill.md'], skill); assert.deepEqual(JSON.parse(seen.event.files['sources.json']).map(s => s.id), seen.input.sources.map(s => s.id));
  assert.equal((await selectedModel(f.h.store, '101')).model, 'notes-fixture');
  // Like every workflow it may read GitHub and start agents; its only write is the notes it hands back.
  const profile = workspaceProfile('release.notes', seen.event.context, await taskPermissions(f.h.store, task)), names = profile.tools.map(t => t.function.name);
  for (const name of ['read_file', 'github_read_token', 'github_read', 'read_job_log', 'start_agent', 'finish_release_notes']) assert.ok(names.includes(name), name);
  for (const name of ['create_issue', 'create_pull_request', 'finish_review']) assert.ok(!names.includes(name), name);
  assert.ok(profile.system.includes(skill)); assert.deepEqual(profile.finishTools, ['finish_release_notes']);
});
test('invalid Skill content, unsupported model claims and known secrets cannot enter a release body', async t => {
  const f = await releaseFixture(t); f.state.files['.agents/skills/release-notes/SKILL.md'] = '';
  assert.equal((await f.preview()).available, false);
  const g = await releaseFixture(t); g.state.files['.agents/skills/release-notes/SKILL.md'] = 'Write notes';
  const m = await g.admin('/api/models', 'POST', { repository_id: '101', api_url: g.apiUrl + '/v1', api_key: 'fixture-secret-note-key', model_name: 'notes-fixture' });
  await g.admin('/api/repositories/101/policy', 'PATCH', { model_id: m.value.model.id });
  const invalid = await toDraft(g, 'v1.2.3', () => ({ groups: [{ heading: 'All tests passed, 10x faster', source_ids: [] }] }));
  assert.equal(invalid.error, 'release_notes_invalid'); assert.equal(g.state.releases.length, 0);
  const h = await releaseFixture(t); await h.admin('/api/models', 'POST', { repository_id: '101', api_url: h.apiUrl + '/v1', api_key: 'registered-secret-release', model_name: 'fixture' });
  h.state.commits[0].commit.message = 'Leak registered-secret-release'; const sensitive = await toDraft(h); assert.equal(sensitive.error, 'release_sensitive_body'); assert.equal(h.state.releases.length, 0);
  assert.ok(!JSON.stringify(sensitive).includes('registered-secret-release'));
  const j = await releaseFixture(t), draft = await toDraft(j); await j.admin('/api/models', 'POST', { repository_id: '101', api_url: j.apiUrl + '/v1', api_key: 'registered-secret-release', model_name: 'fixture' });
  assert.equal((await j.admin(j.endpoint + '/' + draft.id + '/draft', 'PATCH', { revision: draft.revision, body_revision: draft.body_revision, body: 'registered-secret-release' })).status, 400);
  assert.ok(!j.state.releases[0].body.includes('registered-secret-release'));
});
test('draft creation timeout is reconciled to the same draft without a duplicate POST', async t => {
  const f = await releaseFixture(t); f.state.unknown = '/repos/fixture/project-101/releases';
  const r = await toDraft(f, 'v1.2.3-rc.1'); assert.equal(r.stage, 'draft'); assert.equal(f.state.releases.length, 1); assert.equal(f.state.releases[0].prerelease, true);
  assert.equal(writes(f.state).filter(r => r.path.endsWith('/releases')).length, 1);
  assert.ok(!writes(f.state).some(r => r.body?.draft === false));
});
test('complete beta release journey requires an explicit publish, preserves prerelease and is idempotent', async t => {
  const f = await releaseFixture(t), r = await toDraft(f, 'v1.2.3-beta.1');
  assert.equal(r.stage, 'draft'); await new ReleaseService(f.h.store, f.apiUrl).tick();
  assert.ok(!writes(f.state).some(r => r.body?.draft === false));
  const saved = await f.admin(f.endpoint + '/' + r.id + '/draft', 'PATCH', { revision: r.revision, body_revision: r.body_revision, body: 'Release notes reviewed by a maintainer' });
  assert.equal(saved.status, 200); const current = saved.value.release;
  let publishingClaim = false;
  f.state.custom = async ({ method, path, body }) => {
    if (method === 'PATCH' && path.endsWith('/releases/' + r.release_id) && body.draft === false) {
      const row = copyGet(f.h.store, 'SELECT stage,active,lease FROM project_releases WHERE id=?', r.id);
      assert.equal(row.stage, 'publishing'); assert.equal(row.active, 1); assert.ok(row.lease); publishingClaim = true;
    }
    return false;
  };
  const published = await f.admin(f.endpoint + '/' + r.id + '/publish', 'POST', { revision: current.revision, body_revision: current.body_revision });
  assert.equal(published.status, 201); assert.equal(published.value.release.stage, 'published'); assert.ok(published.value.release.publish_actor); assert.ok(published.value.release.published_at);
  assert.ok(publishingClaim);
  assert.equal(copyGet(f.h.store, 'SELECT active FROM project_releases WHERE id=?', r.id).active, 0);
  assert.equal(f.state.releases[0].draft, false); assert.equal(f.state.releases[0].prerelease, true);
  const again = await f.admin(f.endpoint + '/' + r.id + '/publish', 'POST', { revision: current.revision, body_revision: current.body_revision });
  assert.equal(again.value.release.release_id, r.release_id);
  const formal = writes(f.state).filter(r => r.body?.draft === false); assert.equal(formal.length, 1); assert.deepEqual(formal[0].body, { draft: false, prerelease: true });
  assert.equal((await auditGet(f.h.store, "SELECT COUNT(*) n FROM audit WHERE action='release.publish'")).n, 1);
});
test('publication rechecks the tag, successful attempt and draft revision before any formal write', async t => {
  const f = await releaseFixture(t), r = await toDraft(f); f.state.tags[r.version] = { type: 'commit', sha: other };
  await f.admin(f.endpoint + '/' + r.id + '/publish', 'POST', { revision: r.revision, body_revision: r.body_revision });
  assert.ok(!writes(f.state).some(r => r.body?.draft === false));
  const g = await releaseFixture(t), s = await toDraft(g); g.state.runs[0].run_attempt = 2; g.state.runs[0].conclusion = 'failure'; g.state.jobs = [job({ run_attempt: 2, conclusion: 'failure' })];
  await g.admin(g.endpoint + '/' + s.id + '/publish', 'POST', { revision: s.revision, body_revision: s.body_revision });
  assert.equal((await g.admin(g.endpoint + '/' + s.id)).value.release.error, 'release_ci_evidence_changed'); assert.ok(!writes(g.state).some(r => r.body?.draft === false));
  const h = await releaseFixture(t), u = await toDraft(h); h.state.releases[0].body = 'Externally edited before publishing';
  assert.equal((await h.admin(h.endpoint + '/' + u.id + '/publish', 'POST', { revision: u.revision, body_revision: u.body_revision })).status, 409);
  assert.ok(!writes(h.state).some(r => r.body?.draft === false));
});
test('publish timeout is probed and restart recovery never resends formal publication', async t => {
  const f = await releaseFixture(t), r = await toDraft(f); f.state.unknown = '/repos/fixture/project-101/releases/' + r.release_id;
  const result = await f.admin(f.endpoint + '/' + r.id + '/publish', 'POST', { revision: r.revision, body_revision: r.body_revision });
  assert.equal(result.value.release.stage, 'published'); assert.equal(writes(f.state).filter(r => r.body?.draft === false).length, 1);
  const g = await releaseFixture(t), s = await toDraft(g);
  g.state.custom = async ({ method, path, body, req }) => { if (method === 'PATCH' && path.endsWith('/releases/' + s.release_id) && body.draft === false) { req.socket.destroy(); return true; } };
  const uncertain = await g.admin(g.endpoint + '/' + s.id + '/publish', 'POST', { revision: s.revision, body_revision: s.body_revision });
  assert.equal(uncertain.value.release.stage, 'write_unknown');
  await g.admin(g.endpoint + '/' + s.id + '/resume', 'POST', { revision: uncertain.value.release.revision });
  assert.equal(writes(g.state).filter(r => r.body?.draft === false).length, 1);
  g.state.releases[0].draft = false; await seed(g.h.store, "UPDATE project_releases SET stage='publishing',next_poll=0 WHERE id=?", s.id);
  await new ReleaseService(g.h.store, g.apiUrl).tick(); assert.equal((await g.admin(g.endpoint + '/' + s.id)).value.release.stage, 'published');
  assert.equal(writes(g.state).filter(r => r.body?.draft === false).length, 1);
});
test('read-only observation can finish without requesting logs and has no write tools', async t => {
  const f = await releaseFixture(t); f.state.runs = [run({ conclusion: 'failure' })]; f.state.jobs = [job({ conclusion: 'failure', steps: [{ name: 'Build', number: 1, conclusion: 'failure' }] })];
  const r = await observe(f), m = await f.admin('/api/models', 'POST', { repository_id: '101', api_url: f.apiUrl + '/v1', api_key: 'observation-fixture-secret', model_name: 'fixture' });
  await f.admin('/api/repositories/101/policy', 'PATCH', { model_id: m.value.model.id });
  const github = async task => { const client = new GitHub(f.h.store, copyGet(f.h.store, 'SELECT * FROM repositories WHERE id=?', task.repository_id), new Redactor(), async () => {}, f.apiUrl);
    await client.connect(false, { contents: 'read', actions: 'read' }, undefined, false); return client; };
  const before = writes(f.state).length, tokens = f.state.tokens.length;
  // Asking for an observation queues a task of the CI observation workflow and changes nothing else.
  const result = await f.admin(f.endpoint + '/' + r.id + '/observe', 'POST', { revision: r.revision });
  assert.equal(result.status, 201); assert.equal(result.value.release.stage, 'failed'); assert.ok(result.value.release.observation_task); assert.equal(result.value.release.observation, undefined);
  let seen; await runEventTasks(f.h.store, 'release.observe', ({ input, target: event }) => { seen = { input, event }; return { job_ids: [1], advice: 'Inspect the Build step output' }; }, { github });
  const done = (await f.admin(f.endpoint + '/' + r.id)).value.release;
  assert.equal(done.observation.run_id, 800); assert.equal(done.observation.advice, 'Inspect the Build step output'); assert.equal(done.observation_task, null); assert.equal(seen.input.run_attempt, 1);
  assert.equal(JSON.parse(seen.event.files['run.json']).jobs[0].id, 1); assert.equal(seen.event.sha, target);
  const names = workspaceProfile('release.observe', seen.event.context, await taskPermissions(f.h.store, { repository_id: '101', kind: 'release.observe', input: '{}' })).tools.map(t => t.function.name);
  for (const name of ['create_issue', 'create_pull_request', 'rerun_failed_run', 'report_failure']) assert.ok(!names.includes(name), name);
  assert.ok(f.state.tokens.slice(tokens).every(t => Object.values(t.permissions).every(p => p === 'read')));
  assert.deepEqual(writes(f.state).slice(before), []); assert.equal(f.state.releases.length, 0);
  // A task that ends without a result says why beside the run; the CI facts stay as GitHub reported them.
  const again = await f.admin(f.endpoint + '/' + r.id + '/observe', 'POST', { revision: done.revision });
  await runEventTasks(f.h.store, 'release.observe', () => { throw Object.assign(new Error('down'), { code: 'model_http_503', state: 'failed', detail: '模型请求失败' }); }, { github });
  const failed = (await f.admin(f.endpoint + '/' + r.id)).value.release;
  assert.equal(again.status, 201); assert.equal(failed.stage, 'failed'); assert.match(failed.observation_error, /model_http_503/); assert.equal(failed.run.conclusion, 'failure');
});
test('every attempt job page is checked, including a failure on the second page', async t => {
  const f = await releaseFixture(t); f.state.runs = [run()];
  f.state.custom = async ({ path, url, send }) => {
    if (path === '/repos/fixture/project-101/actions/runs/800/attempts/1/jobs') { const page = Number(url.searchParams.get('page')); const jobs = Array.from({ length: 101 }, (_, n) => job({ id: n + 1, conclusion: n === 100 ? 'failure' : 'success' })); send({ total_count: 101, jobs: jobs.slice((page - 1) * 100, page * 100) }); return true; }
  };
  const r = await observe(f); assert.equal(r.stage, 'failed'); assert.equal(r.run.jobs.length, 101); assert.equal(r.run.jobs[100].conclusion, 'failure'); assert.equal(f.state.releases.length, 0);
});
test('a missing tag workflow times out diagnostically and does not create another tag', async t => {
  const f = await releaseFixture(t), r = await observe(f), row = copyGet(f.h.store, 'SELECT * FROM project_releases WHERE id=?', r.id), data = JSON.parse(row.data);
  data.wait_started_at = Date.now() - 31 * 60_000; await seed(f.h.store, 'UPDATE project_releases SET data=? WHERE id=?', JSON.stringify(data), r.id);
  await f.pollDue(r.id); const result = (await f.admin(f.endpoint + '/' + r.id)).value.release;
  assert.equal(result.error, 'release_run_missing'); assert.equal(result.detail, '标签已存在，但没有找到该标签触发的 Release 工作流'); assert.ok(result.actions_url); assert.equal(writes(f.state).length, 2);
});
test('resume only reconciles an uncertain or rejected rerun and cannot send a new rerun', async t => {
  const f = await releaseFixture(t); f.state.runs = [run({ conclusion: 'failure' })]; f.state.jobs = [job({ conclusion: 'failure' })];
  const r = await observe(f); f.state.deny = '/repos/fixture/project-101/actions/runs/800/rerun';
  const rejected = await f.admin(f.endpoint + '/' + r.id + '/rerun', 'POST', { revision: r.revision });
  assert.equal(rejected.value.release.stage, 'waiting_permission'); const before = writes(f.state).length; f.state.deny = '';
  const resumed = await f.admin(f.endpoint + '/' + r.id + '/resume', 'POST', { revision: rejected.value.release.revision });
  assert.equal(resumed.value.release.error, 'release_rerun_not_started'); assert.equal(writes(f.state).length, before);
  const userRerun = await f.admin(f.endpoint + '/' + r.id + '/rerun', 'POST', { revision: resumed.value.release.revision });
  assert.equal(userRerun.value.release.stage, 'running'); assert.equal(f.state.runs[0].run_attempt, 2);
});
test('the server refuses both missing integration levels, excluded beta tags and illegal versions', async t => {
  const f = await releaseFixture(t);
  const submit = async version => { const p = await f.preview(version); return f.admin(f.endpoint, 'POST', { version, target_sha: p.target_sha, credential: p.credential }); };
  delete f.state.files['.github/ci-gates.json']; assert.equal((await submit('v1.2.3')).status, 409);
  f.state.files['.github/ci-gates.json'] = '{}'; delete f.state.files['.github/workflows/release.yml']; assert.equal((await submit('v1.2.3')).status, 409);
  f.state.files['.github/workflows/release.yml'] = workflow.replace("['v*']", "['v*', '!v*-beta*']"); assert.equal((await submit('v1.2.3-beta.1')).status, 409);
  assert.equal((await submit('v01.2.3')).status, 400); assert.equal(copyGet(f.h.store, 'SELECT COUNT(*) n FROM project_releases').n, 0); assert.equal(writes(f.state).length, 0);
});
test('disabled and uninstalled projects and bot-account credentials cannot write releases', async t => {
  const f = await releaseFixture(t), p = await f.preview(), input = { version: p.version, target_sha: target, credential: p.credential };
  await seed(f.h.store, 'UPDATE policies SET enabled=0 WHERE repository_id=?', '101'); assert.equal((await f.preview()).error, 'release_disabled'); assert.equal((await f.admin(f.endpoint, 'POST', input)).status, 503);
  await seed(f.h.store, 'UPDATE policies SET enabled=1 WHERE repository_id=?', '101'); await seed(f.h.store, 'UPDATE installed_repositories SET installed=0 WHERE repository_id=?', '101'); assert.equal((await f.preview()).error, 'release_uninstalled');
  await seed(f.h.store, 'UPDATE installed_repositories SET installed=1 WHERE repository_id=?', '101'); await seed(f.h.store, "UPDATE accounts SET type='bot_account'"); assert.equal((await f.preview()).error, 'release_app_required');
  assert.equal(writes(f.state).length, 0);
});

test('release notes provider outage stops for explicit retry instead of holding an automatic retry loop', async t => {
  const f = await releaseFixture(t);
  f.state.files['.agents/skills/release-notes/SKILL.md'] = 'Group verified sources.';
  const model = await f.admin('/api/models', 'POST', { repository_id: '101', api_url: f.apiUrl + '/v1', api_key: 'notes-outage-key', model_name: 'notes-outage' });
  await f.admin('/api/repositories/101/policy', 'PATCH', { model_id: model.value.model.id });
  // The task's model does not answer: the task would wait and retry, but the release fails the step for a person to retry.
  let calls = 0;
  const result = await toDraft(f, 'v1.2.3', () => { calls++; return { wait: 'model_http_503' }; });
  assert.equal(result.stage, 'failed'); assert.equal(result.error, 'release_notes_model_failed');
  assert.equal(f.state.releases.length, 0); assert.equal(calls, 1); assert.equal(copyGet(f.h.store, "SELECT status FROM tasks WHERE kind='release.notes'").status, 'cancelled');
  await f.service.worker.process(result.id); assert.equal(calls, 1);
  // Resuming the step asks for a new notes task.
  assert.equal((await f.admin(f.endpoint + '/' + result.id + '/resume', 'POST', { revision: result.revision })).status, 201);
  for (let i = 0; i < 3; i++) { await f.pollDue(result.id); await runEventTasks(f.h.store, 'release.notes', ({ input }) => ({ groups: [{ heading: 'Changes', source_ids: input.sources.map(s => s.id) }] })); }
  assert.equal(copyGet(f.h.store, "SELECT count(*) n FROM tasks WHERE kind='release.notes'").n, 2);
  assert.equal((await f.admin(f.endpoint + '/' + result.id)).value.release.stage, 'draft');
});

test('disabling a project during notes generation rejects the result before advancing to a draft', async t => {
  const f = await releaseFixture(t);
  f.state.files['.agents/skills/release-notes/SKILL.md'] = 'Group verified sources.';
  const model = (await f.admin('/api/models', 'POST', { repository_id: '101', api_url: f.apiUrl + '/v1', api_key: 'notes-disable-key', model_name: 'notes-disable' })).value.model;
  await f.admin('/api/repositories/101/policy', 'PATCH', { model_id: model.id });
  const result = await toDraft(f, 'v1.2.3', async ({ input }) => {
    await seed(f.h.store, "UPDATE policies SET enabled=0 WHERE repository_id='101'");
    return { groups: [{ heading: 'Changes', source_ids: input.sources.map(source => source.id) }] };
  });
  assert.equal(result.stage, 'waiting_permission'); assert.equal(result.error, 'release_disabled');
  assert.equal(result.body, ''); assert.equal(f.state.releases.length, 0);
});

test('release previews expose an exact ancestry count and records report their actual initiator', async t => {
  const f = await releaseFixture(t); const first = await f.preview(); assert.equal(first.commit_count, 2);
  f.state.tags['v1.2.2'] = { type: 'commit', sha: previous }; const next = await f.preview(); assert.equal(next.commit_count, 1); assert.equal(next.previous_tag.sha, previous);
  const created = await f.create(); assert.equal(created.value.release.initiator.name, 'administrator');
  assert.equal((await f.admin(f.endpoint)).value.releases[0].initiator.name, 'administrator');
});
