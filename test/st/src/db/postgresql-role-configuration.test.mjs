import test from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '../../../../dist/db/database.js';
import { Store } from '../../../../dist/storage/database.js';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { liveRoleConfiguration, saveConfiguration } from '../../../../dist/roles/definition.js';
import { createConsoleSkill, readSkillVersion, updateConsoleSkill } from '../../../../dist/roles/skill-library.js';
import { defaultManagerPrompt, readEffectiveManagerPrompt, readManagerPrompt, saveManager } from '../../../../dist/dispatch/settings.js';
import { readActionsScan } from '../../../../dist/actions/storage.js';
import { readPolicy } from '../../../../dist/projects/repo/configuration.js';

async function fixture(t) {
  const key = Buffer.alloc(32, 33);
  const store = await openStore(':memory:', key);
  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('a','fixture','bot_account','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/roles','10','a')");
  await seed(store, "INSERT INTO policies(repository_id) VALUES('101')");
  const url = new URL(process.env.BOT_TEST_DATABASE_URL);
  url.pathname = '/' + store.pg.pool.options.database;
  const database = new Database({ url: url.toString(), applicationName: 'bot-test-configuration-peer', max: 2 });
  const peer = await Store.open(':memory:', key, { database });
  t.after(async () => { await peer.closeAsync(); await database.close(); await store.closeAsync(); });
  return { store, peer, id: '101' };
}

test('two connections saving the same role configuration revision commit exactly one complete edit', async t => {
  const { store, peer, id } = await fixture(t);
  const save = (instance, suffix) => saveConfiguration(instance, id, { expected_revision: 0,
    roles: [{ role_id: 'dev', persona_prompt: 'Implement ' + suffix }],
    skills: [{ id: 'fixture', source: { type: 'inline', files: [{ path: 'notes.md', content: suffix }] } }],
  }, suffix);
  const results = await Promise.allSettled([save(store, 'one'), save(peer, 'two')]);
  const wins = results.filter(row => row.status === 'fulfilled'), misses = results.filter(row => row.status === 'rejected');
  assert.equal(wins.length, 1);
  assert.equal(misses.length, 1);
  assert.equal(misses[0].reason.code, 'role_configuration_conflict');
  const head = await liveRoleConfiguration(peer, id);
  assert.deepEqual(head, wins[0].value);
  const [history] = await peer.pg.sql`SELECT count(*)::int AS count FROM role_config_revisions WHERE repository_id=${id}`;
  assert.equal(history.count, 1);
  const [bundle] = await peer.pg.sql`SELECT files FROM skill_bundle_revisions WHERE repository_id=${id}`;
  assert.equal(JSON.parse(bundle.files)[0].content, head.updated_by);
});

test('two connections editing the same skill version retain the winner and the original bytes', async t => {
  const { store, peer, id } = await fixture(t);
  const files = content => [{ path: 'SKILL.md', content: '---\nname: Example\ndescription: This is an example skill.\n---\n' + content }];
  const first = await createConsoleSkill(store, id, { slug: 'example', files: files('original') }, 'admin');
  const edit = (instance, content) => updateConsoleSkill(instance, id, first.skill.id, { expected_version: 1, files: files(content) }, 'admin');
  const results = await Promise.allSettled([edit(store, 'one'), edit(peer, 'two')]);
  const wins = results.filter(row => row.status === 'fulfilled'), misses = results.filter(row => row.status === 'rejected');
  assert.equal(wins.length, 1);
  assert.equal(misses.length, 1);
  assert.equal(misses[0].reason.code, 'skill_revision_conflict');
  assert.deepEqual((await readSkillVersion(peer, id, first.skill.id, 2)).version, wins[0].value.version);
  assert.equal((await readSkillVersion(peer, id, first.skill.id, 1)).version.files[0].content, files('original')[0].content);
});

test('a Manager save publishes its policy and Actions generation together', async t => {
  const { store, peer, id } = await fixture(t);
  const change = { expected_revision: 0, events: { 'actions.run_failed': true } };
  await assert.rejects(store.pg.transaction(async () => {
    await saveManager(store, id, change, 'admin');
    assert.equal((await readPolicy(peer, id)).actions_failures_enabled, 0);
    assert.equal(await readActionsScan(peer, id), undefined);
    throw new Error('abort manager save');
  }), /abort manager save/);
  assert.equal((await readManagerPrompt(peer, id)).revision, 0);
  assert.equal((await readPolicy(peer, id)).actions_failures_enabled, 0);
  await saveManager(store, id, change, 'admin');
  assert.equal((await readManagerPrompt(peer, id)).revision, 1);
  const effective = await readEffectiveManagerPrompt(peer, id);
  assert.equal(effective.revision, 1);
  assert.equal(effective.content, defaultManagerPrompt);
  assert.equal((await readPolicy(peer, id)).actions_failures_enabled, 1);
  assert.ok((await readActionsScan(peer, id)).enabled_at);
});
