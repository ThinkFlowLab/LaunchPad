// #1068: a project without a configuration of its own runs the recommended configuration and follows built-in updates;
// saving makes it the project's own; restoring the defaults and a one-time migration return unchanged projects to them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { openStore, seed, seedRoleHead } from '../../../fixtures/store.mjs';
import { roleApi } from '../../../../dist/roles/api.js';
import { defaultRoles, resolveRole, roleConfiguration } from '../../../../dist/roles/definition.js';
import { recommendedBackend } from '../../../../dist/roles/backends.js';
import { rolePool, roleTemplate } from '../../../../dist/roles/pool.js';
import { captureTaskConfiguration } from '../../../../dist/tasks/configuration.js';
import { roleConfig } from '../../../../dist/roles/run.js';
import { auditAll, copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';

const admin = { id: 'admin', role: 'project_admin', repositories: ['r', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10', 'legacy', 'custom-legacy'] };
const url = repo => new URL(`http://local/api/repositories/${repo}/roles`);
const get = (s, repo = 'r') => roleApi(s, admin, 'GET', url(repo), {});
const put = async (s, body, repo = 'r') => (await roleApi(s, admin, 'PUT', url(repo), { expected_revision: (await get(s, repo)).revision, ...body })).configuration;
const rejects = (fn, code, field) => assert.rejects(fn, e => { assert.equal(e.code, code); if (field) assert.equal(e.field, field); return true; });
const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 16);
const stored = (s, repo = 'r') => JSON.parse(copyGet(s, 'SELECT config FROM role_config_heads WHERE repository_id=?', repo).config);
const revisions = (s, repo = 'r') => copyAll(s, 'SELECT revision,actor FROM role_config_revisions WHERE repository_id=? ORDER BY revision', repo).map(row => [row.revision, row.actor]);

async function fixture(t) {
  const s = await openStore(':memory:', randomBytes(32));
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  for (const id of admin.repositories) await seed(s, 'INSERT INTO repositories VALUES(?,?,?,?)', id, 'fixture/' + id, 'o', 'a');
  await seed(s, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r','http://127.0.0.1:9/v1/responses','fixture',?,'now')", s.secrets.seal({ value: 'fixture-key' }, 'model:m'));
  await seed(s, "INSERT INTO policies(repository_id,model_id,enabled,development_enabled,review_enabled) VALUES('r','m',1,1,1)");
  t.after(() => s.close());
  return s;
}
const task = async (s, id) => {
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation) VALUES(?,'r','task.request','running','fixture','{}',1,1)", id);
  await captureTaskConfiguration(s, id);
  return copyGet(s, 'SELECT * FROM tasks WHERE id=?', id);
};
// A built-in default changed by a later version: the reviewer's template.
function changeBuiltinTemplate(t, role, text) {
  const entry = rolePool.find(r => r.id === role), before = entry.prompt;
  entry.prompt = text; t.after(() => { entry.prompt = before; });
}

test('a project without a configuration runs, shows and previews the recommended configuration', async t => {
  const s = await fixture(t), view = await get(s);
  assert.equal(view.configured, false);
  assert.equal(view.configuration.follows_default, true);
  assert.equal(view.revision, 0);
  assert.equal(view.configuration.legacy, undefined);
  assert.deepEqual(view.configuration.roles, defaultRoles());
  assert.deepEqual(view.configuration.roles.map(r => r.role_id), rolePool.map(r => r.id));
  // One recommendation: every role, control-plane roles included, on the recommended backend (#1068 replaced native).
  assert.equal(recommendedBackend, 'pi');
  for (const role of view.configuration.roles) {
    assert.equal(role.harness_ref.id, recommendedBackend, role.role_id);
    assert.equal(role.persona_prompt, roleTemplate(role.role_id));
  }
  assert.equal(view.recommended_backend, recommendedBackend);
  // The preview is what a run starts with: the role's own backend, not a legacy binding.
  for (const entry of view.preview) {
    assert.equal(entry.error, undefined, entry.role + ': ' + entry.detail);
    assert.equal(entry.harness.id, recommendedBackend, entry.role);
    assert.equal(entry.harness.source, 'role', entry.role);
  }
  assert.deepEqual(view.preview.map(entry => entry.role), rolePool.map(r => r.id));
  // The review and Actions entries run the dev role's own backend too.
  assert.equal((await resolveRole(s, 'r', 'dev', 'review.pull_request', { entryExecutor: true, persist: false })).snapshot.harness.source, 'role');
});

test('an unchanged project follows a changed built-in default; a custom one and a started task keep theirs', async t => {
  const s = await fixture(t), original = roleTemplate('test');
  await put(s, { roles: [{ role_id: 'reviewer', persona_prompt: 'Our own reviewer instructions.' }] }, 'p2');
  const started = await task(s, 'before');
  assert.equal((await roleConfig(s, started)).roles.find(r => r.role_id === 'test').persona_prompt, original);

  changeBuiltinTemplate(t, 'test', 'Tester template of a later version.');
  // The project without a configuration, and a task it creates now, use the new default.
  assert.equal((await get(s)).configuration.roles.find(r => r.role_id === 'test').persona_prompt, 'Tester template of a later version.');
  assert.match((await resolveRole(s, 'r', 'test', 'task.request', { persist: false })).system, /Tester template of a later version\.$/);
  const created = await task(s, 'after');
  assert.equal((await roleConfig(s, created)).roles.find(r => r.role_id === 'test').persona_prompt, 'Tester template of a later version.');
  // A task that started earlier keeps the configuration it froze.
  assert.equal((await roleConfig(s, started)).roles.find(r => r.role_id === 'test').persona_prompt, original);
  // A custom project keeps its saved configuration, the roles it did not edit included.
  const custom = (await get(s, 'p2')).configuration;
  assert.equal(custom.roles.find(r => r.role_id === 'reviewer').persona_prompt, 'Our own reviewer instructions.');
  assert.equal(custom.roles.find(r => r.role_id === 'test').persona_prompt, original);
});

test('restoring a configuration from before RoleDefinitionV2 keeps it readable as a revision', async t => {
  const s = await fixture(t), legacy = { enabled: true, harnesses: { dev: 'codex' }, roles: [{ id: 'dev', prompt: 'Review first' }] };
  await seedRoleHead(s, 'r', legacy);
  const before = await get(s);
  assert.deepEqual([before.configured, before.revision, before.configuration.legacy], [true, 0, true]);
  const restored = await put(s, { follow_default: true });
  assert.deepEqual([restored.revision, restored.follows_default], [2, true]);
  const history = await s.pg.sql`SELECT revision,actor FROM role_config_revisions WHERE repository_id='r' ORDER BY revision`;
  assert.deepEqual(history.map(row => [Number(row.revision), row.actor]), [[1, 'admin'], [2, 'admin']]);
  assert.deepEqual(revisions(s), [[1, 'admin'], [2, 'admin']]);
  // Revision 1 is the legacy configuration as it was read: its backend choice and project instructions included.
  const kept = (await roleApi(s, admin, 'GET', new URL('http://local/api/repositories/r/roles?revision=1'), {})).configuration;
  assert.deepEqual(kept.roles.map(role => role.role_id), before.configuration.roles.map(role => role.role_id));
  assert.equal(kept.roles.find(role => role.role_id === 'dev').harness_ref.id, 'codex');
  assert.match(kept.roles.find(role => role.role_id === 'dev').persona_prompt, /Project instructions:\nReview first$/);
  assert.deepEqual(kept.roles, before.configuration.roles);
  assert.equal((await get(s)).configured, false);
});

test('saving makes the configuration the project\'s own; restoring the defaults is a new revision that keeps the history', async t => {
  const s = await fixture(t);
  await seed(s, "UPDATE policies SET role_concurrency='{\"dev\":2,\"security\":1}' WHERE repository_id='r'");
  const saved = await put(s, { roles: [{ role_id: 'dev', harness_ref: { id: 'codex' } }, { role_id: 'security', persona_prompt: 'Check secrets.' }] });
  assert.equal(saved.revision, 1);
  assert.equal(saved.follows_default, undefined);
  assert.ok(saved.roles.every(role => role.revision === 1), 'leaving the defaults saves every role for the first time');
  const custom = await get(s);
  assert.equal(custom.configured, true);
  assert.equal(custom.configuration.roles.find(r => r.role_id === 'dev').harness_ref.id, 'codex');

  await rejects(() => put(s, { follow_default: false }), 'invalid_role_configuration', 'follow_default');
  await rejects(() => put(s, { follow_default: true, roles: [] }), 'unknown_field', 'roles');
  await rejects(() => roleApi(s, admin, 'PUT', url('r'), { follow_default: true }), 'expected_revision_required', 'expected_revision');
  await rejects(() => roleApi(s, admin, 'PUT', url('r'), { expected_revision: 0, follow_default: true }), 'role_configuration_conflict', 'expected_revision');

  const restored = await put(s, { follow_default: true });
  assert.equal(restored.revision, 2);
  assert.equal(restored.follows_default, true);
  assert.deepEqual(restored.roles, defaultRoles());
  const view = await get(s);
  assert.equal(view.configured, false);
  assert.deepEqual(view.configuration.roles, defaultRoles());
  // Stored: a revision without roles, so later versions expand their own defaults.
  assert.deepEqual(Object.keys(stored(s)).sort(), ['follows_default', 'revision', 'schema', 'updated_at', 'updated_by']);
  assert.deepEqual(revisions(s), [[1, 'admin'], [2, 'admin']]);
  assert.equal(view.revisions.length, 2);
  // The custom revision stays readable; the defaults revision reads as the defaults.
  assert.equal((await roleApi(s, admin, 'GET', new URL('http://local/api/repositories/r/roles?revision=1'), {})).configuration.roles.find(r => r.role_id === 'security').persona_prompt, 'Check secrets.');
  assert.equal((await roleApi(s, admin, 'GET', new URL('http://local/api/repositories/r/roles?revision=2'), {})).configuration.follows_default, true);
  assert.deepEqual((await auditAll(s, "SELECT action,resource_id FROM audit WHERE repository_id='r' ORDER BY rowid")).map(row => [row.action, row.resource_id]), [['roles.configure', '1'], ['roles.follow_default', '2']]);
  // A limit for a role the configuration no longer has is dropped with it.
  assert.deepEqual(JSON.parse(copyGet(s, "SELECT role_concurrency FROM policies WHERE repository_id='r'").role_concurrency), { dev: 2 });
  // Restoring again changes nothing.
  assert.equal((await put(s, { follow_default: true })).revision, 2);
  assert.equal(revisions(s).length, 2);
  // Saving from the restored defaults starts the next custom revision.
  assert.equal((await put(s, { roles: [{ role_id: 'ux', enabled: false }] })).revision, 3);
  assert.equal((await get(s)).configured, true);
});

test('the console route saves and restores through the management command that checks its fields', async t => {
  // The role routes are served with the task engine; this one never runs a task.
  const h = await harness(t, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  assert.equal((await admin('/api/repositories/101/roles')).value.configured, false);
  const saved = await admin('/api/repositories/101/roles', 'PUT', { expected_revision: 0, roles: [{ role_id: 'ux', enabled: false }] });
  assert.equal(saved.status, 200, JSON.stringify(saved.value));
  assert.equal((await admin('/api/repositories/101/roles')).value.configured, true);
  const mixed = await admin('/api/repositories/101/roles', 'PUT', { expected_revision: 1, follow_default: true, roles: [] });
  assert.deepEqual([mixed.status, mixed.value.error, mixed.value.field], [400, 'unknown_field', 'roles']);
  const restored = await admin('/api/repositories/101/roles', 'PUT', { expected_revision: 1, follow_default: true });
  assert.equal(restored.status, 200, JSON.stringify(restored.value));
  assert.deepEqual([restored.value.configuration.revision, restored.value.configuration.follows_default], [2, true]);
  const view = (await admin('/api/repositories/101/roles')).value;
  assert.deepEqual([view.configured, view.configuration.roles.find(role => role.role_id === 'ux').enabled], [false, true]);
});

test('legacy saved configurations containing retired coordinator load, preview and re-save cleanly without losing historical revisions or snapshots', async t => {
  const s = await fixture(t);
  const config = await put(s, { roles: [{ role_id: 'dev', harness_ref: { id: 'codex' } }] });
  const legacySaved = {
    ...config,
    roles: [
      {
        role_id: 'coordinator',
        revision: 1,
        enabled: true,
        kind: 'controller',
        name: 'Task Coordinator',
        responsibility: 'Resolves explicit cross-task coordination requests without product execution or acceptance authority.',
        persona_prompt: 'Old coordinator prompt.',
        model_profile_ref: null,
        skill_bundle_ref: null,
        harness_ref: { id: 'pi', version: '1.4.0' },
        permissions: { project_tasks: 'write' },
        environment_profile_ref: { id: 'control-session', version: 'legacy' },
        budget_policy_ref: { id: 'entry-default', version: 'legacy' },
        output_schema_ref: { id: 'coordination-result', version: 'legacy' },
      },
      ...config.roles.map(r => r.role_id === 'manager' ? { ...r, name: 'Project controller' } : r),
    ],
  };
  await seedRoleHead(s, 'r', legacySaved);
  await seed(s, "UPDATE role_config_revisions SET config=? WHERE repository_id='r' AND revision=1", JSON.stringify(legacySaved));
  // Loading and previewing filters out retired coordinator without schema errors.
  const view = await get(s);
  assert.equal(view.configuration.roles.some(role => role.role_id === 'coordinator'), false);
  assert.equal(view.preview.every(entry => !entry.error), true);
  // Saving new edits succeeds cleanly and omits coordinator in the new revision.
  const updated = await put(s, { roles: [{ role_id: 'ux', enabled: false }] });
  assert.equal(updated.revision, 2);
  assert.equal(updated.roles.some(role => role.role_id === 'coordinator'), false);
  // Historical revision 1 stays readable for audit.
  const rev1 = (await roleApi(s, admin, 'GET', new URL('http://local/api/repositories/r/roles?revision=1'), {})).configuration;
  assert.equal(rev1.roles.some(role => role.role_id === 'coordinator'), true);
  // Creating a new role named coordinator is rejected as retired.
  await rejects(() => put(s, { roles: [{ role_id: 'coordinator', persona_prompt: 'retry' }] }), 'retired_role', 'roles[0].role_id');
  // Historical task details with coordinator role runs & snapshots remain readable.
  const now = new Date().toISOString();
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation) VALUES('hist-coord','r','task.request','completed','historical','{}',1,1)");
  await seed(s, "INSERT INTO role_snapshots VALUES('snap-coord','r','coordinator',1,1,?,?)", JSON.stringify({ role_id: 'coordinator', name: 'Task Coordinator', harness: { id: 'native' } }), now);
  await seed(s, "INSERT INTO task_runs(id,task_id,attempt,revision,kind,status,started_at,ended_at,context_snapshot,config_snapshot,role,role_snapshot,harness) VALUES('run-coord','hist-coord',1,1,'role','succeeded',?,?,'{}','{}','coordinator','snap-coord','native')", now, now);
  const taskRoles = await roleApi(s, admin, 'GET', new URL('http://local/api/tasks/hist-coord/roles'), {});
  assert.equal(taskRoles.runs.length, 1);
  assert.equal(taskRoles.runs[0].role, 'coordinator');
  assert.equal(taskRoles.snapshots['snap-coord'].name, 'Task Coordinator');
});

test('default roles list omits coordinator and names manager as Manager with updated duties', async t => {
  const s = await fixture(t), view = await get(s);
  assert.deepEqual(view.configuration.roles.map(r => r.role_id), ['manager', 'dev', 'test', 'reviewer', 'ux', 'qa']);
  const manager = view.configuration.roles.find(r => r.role_id === 'manager');
  assert.equal(manager.name, 'Manager');
  assert.match(manager.responsibility, /event dispatch/i);
  assert.match(manager.responsibility, /cross-task/i);
});
