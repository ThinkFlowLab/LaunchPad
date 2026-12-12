import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
import {
  accountActorSummary,
  bodyMentionsBot,
  resolveMentionNames,
  resolveMentionSpec,
} from '../../../../dist/github/mentions.js';
import { mentionsBot } from '../../../../dist/review/queue.js';
import { recordAccountActor } from '../../../../dist/app/accounts.js';

function withMentionEnv(t, value) {
  const prev = process.env.BOT_MENTION_NAMES;
  t.after(() => {
    if (prev === undefined) delete process.env.BOT_MENTION_NAMES;
    else process.env.BOT_MENTION_NAMES = prev;
  });
  if (value === undefined) delete process.env.BOT_MENTION_NAMES;
  else process.env.BOT_MENTION_NAMES = value;
}

async function seedStore(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 7));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('app-a','Alpha App','github_app','1001','{}','2026-01-01')");
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('app-b','Beta App','github_app','1002','{}','2026-01-01')");
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('bot-c','Carol Token','bot_account',NULL,'{}','2026-01-01')");
  await seed(store, "INSERT INTO repositories VALUES('101','org/repo-a','10','app-a')");
  await seed(store, "INSERT INTO repositories VALUES('202','org/repo-b','10','app-b')");
  await seed(store, "INSERT INTO repositories VALUES('303','org/repo-c','10','bot-c')");
  return store;
}

test('recordAccountActor persists early login without clobbering known numeric actor_id', async t => {
  const store = await seedStore(t);
  await recordAccountActor(store, 'app-a', 'alpha-launchpad[bot]');
  let row = copyGet(store, 'SELECT actor_id,login FROM github_actors WHERE account_id=?', 'app-a');
  assert.deepEqual({ actor_id: row.actor_id, login: row.login }, { actor_id: '', login: 'alpha-launchpad[bot]' });

  // Live GitHub client upgrades empty actor_id with numeric id.
  await recordAccountActor(store, 'app-a', 'alpha-launchpad[bot]', '77001');
  row = copyGet(store, 'SELECT actor_id,login FROM github_actors WHERE account_id=?', 'app-a');
  assert.deepEqual({ actor_id: row.actor_id, login: row.login }, { actor_id: '77001', login: 'alpha-launchpad[bot]' });

  // Later slug-only sync (actorId = '') preserves numeric actor_id while updating login if renamed.
  await recordAccountActor(store, 'app-a', 'alpha-renamed[bot]');
  row = copyGet(store, 'SELECT actor_id,login FROM github_actors WHERE account_id=?', 'app-a');
  assert.deepEqual({ actor_id: row.actor_id, login: row.login }, { actor_id: '77001', login: 'alpha-renamed[bot]' });
});

test('resolveMentionSpec adapts per repository account, preserves @bot, deduplicates, and honors off', async t => {
  withMentionEnv(t, undefined);
  const store = await seedStore(t);
  await recordAccountActor(store, 'app-a', 'alpha-launchpad[bot]');
  await recordAccountActor(store, 'app-b', 'beta-launchpad[bot]');
  await recordAccountActor(store, 'bot-c', 'carol-reviewer', '88001');

  assert.deepEqual(await resolveMentionSpec(store, '101'), {
    names: ['bot', 'agent-ci-infra-bot', 'alpha-launchpad'],
    appSlug: 'alpha-launchpad',
  });
  assert.deepEqual(await resolveMentionSpec(store, '202'), {
    names: ['bot', 'agent-ci-infra-bot', 'beta-launchpad'],
    appSlug: 'beta-launchpad',
  });
  assert.deepEqual(await resolveMentionSpec(store, '303'), {
    names: ['bot', 'agent-ci-infra-bot', 'carol-reviewer'],
    appSlug: null,
  });

  // Switching repo 101 from app-a to app-b immediately adapts mention names.
  await seed(store, "UPDATE repositories SET account_id='app-b' WHERE id='101'");
  assert.deepEqual(await resolveMentionNames(store, '101'), ['bot', 'agent-ci-infra-bot', 'beta-launchpad']);

  // Deduplication is case-insensitive while retaining appSlug for [bot] matching.
  process.env.BOT_MENTION_NAMES = 'bot, Beta-Launchpad , custom-name';
  assert.deepEqual(await resolveMentionSpec(store, '101'), {
    names: ['bot', 'Beta-Launchpad', 'custom-name'],
    appSlug: 'beta-launchpad',
  });

  // BOT_MENTION_NAMES=off disables everything, including adaptive App slug.
  process.env.BOT_MENTION_NAMES = ' OFF ';
  assert.deepEqual(await resolveMentionSpec(store, '101'), { names: [], appSlug: null });
});

test('accountActorSummary falls back to onboarding.app slug before first sync', async t => {
  withMentionEnv(t, undefined);
  const store = await seedStore(t);
  await store.settings.set('onboarding.app', { account_id: 'app-a', app_id: '1001', slug: 'onboarded-app' });
  assert.deepEqual(await accountActorSummary(store, 'app-a', 'github_app'), {
    actor_login: 'onboarded-app[bot]',
    app_slug: 'onboarded-app',
  });
  assert.deepEqual(await resolveMentionNames(store, '101'), ['bot', 'agent-ci-infra-bot', 'onboarded-app']);
  // Does not bleed into another account.
  assert.deepEqual(await resolveMentionNames(store, '202'), ['bot', 'agent-ci-infra-bot']);
});

test('bodyMentionsBot and mentionsBot match @<slug>, @<slug>[bot], and @bot with strict boundaries', async t => {
  withMentionEnv(t, undefined);
  const store = await seedStore(t);
  await recordAccountActor(store, 'app-a', 'alpha-launchpad[bot]');
  await recordAccountActor(store, 'app-b', 'beta-launchpad[bot]');

  const specA = await resolveMentionSpec(store, '101');
  for (const text of [
    '@bot please review',
    '@alpha-launchpad check this',
    '@alpha-launchpad[bot] check this',
    '@ALPHA-LAUNCHPAD[BOT], please',
    '(@alpha-launchpad[bot])',
    '[@alpha-launchpad](https://github.com/apps/alpha-launchpad)',
  ]) {
    assert.equal(bodyMentionsBot(text, specA), true, `expected match: ${text}`);
  }
  for (const text of [
    '@beta-launchpad check this',
    '@beta-launchpad[bot] check this',
    '@alpha-launchpad-extra',
    '@alpha-launchpad2',
    '@alpha-launchpad[bot]extra',
    '@alpha-launchpad[bot]-extra',
    '@alpha-launchpad[bot]2',
    'user@alpha-launchpad',
    'user@alpha-launchpad[bot]',
  ]) {
    assert.equal(bodyMentionsBot(text, specA), false, `expected non-match: ${text}`);
  }

  const makePayload = (action, body, prevBody) => ({
    action,
    sender: { type: 'User', login: 'alice' },
    issue: { number: 12, state: 'open' },
    comment: { id: 500, body },
    ...(prevBody !== undefined ? { changes: { body: { from: prevBody } } } : {}),
  });
  assert.equal(await mentionsBot('issue_comment', makePayload('created', '@alpha-launchpad[bot] review'), store, '101'), true);
  assert.equal(await mentionsBot('issue_comment', makePayload('created', '@beta-launchpad[bot] review'), store, '101'), false);
  assert.equal(await mentionsBot('issue_comment', makePayload('created', '@beta-launchpad[bot] review'), store, '202'), true);
  // Edited comment newly adding @alpha-launchpad[bot] triggers; editing one that already mentioned @alpha-launchpad does not.
  assert.equal(await mentionsBot('issue_comment', makePayload('edited', 'please @alpha-launchpad[bot]', 'please check'), store, '101'), true);
  assert.equal(await mentionsBot('issue_comment', makePayload('edited', 'please @alpha-launchpad[bot]', 'please @alpha-launchpad'), store, '101'), false);
});
