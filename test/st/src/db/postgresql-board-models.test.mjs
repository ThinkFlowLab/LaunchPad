import test from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '../../../../dist/db/database.js';
import { Store } from '../../../../dist/storage/database.js';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { queueBoard } from '../../../../dist/public-board/state.js';
import { createBoardExtension } from '../../../../dist/public-board/extensions.js';
import { boardExtensionWebhook, claimDueExtensionTriggers } from '../../../../dist/public-board/extension-triggers.js';

// Two control-plane processes share the public board's PostgreSQL rows: each writer locks the row it changes, so a
// second process merges into or skips what the first holds instead of overwriting it.

const origin = JSON.stringify({ origin: 'https://boards.example.com', checked_at: '2026-01-01T00:00:00Z' });

async function fixture(t) {
  const key = Buffer.alloc(32, 34);
  const store = await openStore(':memory:', key);
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc1','App','github_app','1','{}','2026-01-01T00:00:00Z')");
  await seed(store, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at)
    VALUES('acc1','101','1','octo/hello','10','octo',0,1,'2026-01-01T00:00:00Z')`);
  // The peer opens on the same PostgreSQL database once the rows are there, as a second process loads its copies.
  const peer = async () => {
    const url = new URL(process.env.BOT_TEST_DATABASE_URL);
    url.pathname = '/' + store.pg.pool.options.database;
    const database = new Database({ url: url.toString(), applicationName: 'bot-test-board-peer', max: 2 });
    const opened = await Store.open(':memory:', key, { database });
    t.after(async () => { await opened.closeAsync(); await database.close(); });
    return opened;
  };
  t.after(() => store.closeAsync());
  return { store, peer };
}

const job = async store => (await store.pg.sql`SELECT generation, collected_generation, dirty_scopes FROM public_board_jobs
  WHERE account_id='acc1' AND repository_id='101'`)[0];

test('two connections queueing one board job merge both dirty scopes, whether the job is new or pending', async t => {
  const { store, peer: openPeer } = await fixture(t), peer = await openPeer();
  // New: one inserts the job, the other waits for it and merges into it.
  await Promise.all([queueBoard(store, 'acc1', '101', { scopes: ['issues'] }), queueBoard(peer, 'acc1', '101', { scopes: ['pulls'] })]);
  assert.deepEqual({ ...await job(store) }, { generation: 2, collected_generation: 0, dirty_scopes: 'issues,pulls' });
  // Pending: both lock the row in turn and add their scopes to the collected generation's.
  await store.pg.sql`UPDATE public_board_jobs SET collected_generation=1, generation=2, dirty_scopes='repo'`;
  await Promise.all([queueBoard(store, 'acc1', '101', { scopes: ['ci'] }), queueBoard(peer, 'acc1', '101', { scopes: ['releases'] })]);
  assert.deepEqual({ ...await job(peer) }, { generation: 4, collected_generation: 1, dirty_scopes: 'ci,releases,repo' });
});

test('two connections claiming a due extension trigger run it once', async t => {
  const { store, peer: openPeer } = await fixture(t);
  await store.settings.set('public_board.origin', JSON.parse(origin));
  const created = await createBoardExtension(store, '101', {
    slug: 'docs', title: 'Docs', command: 'npm run build', output_dir: 'dist', routing_mode: 'static',
    triggers: { webhooks: [{ event: 'push', branch: 'main' }], cooldown_ms: 0 },
  }, 'u1');
  const push = { ref: 'refs/heads/main', after: 'c'.repeat(40), repository: { id: 101 }, commits: [] };
  assert.deepEqual(await boardExtensionWebhook(store, 'acc1', 'push', push, { now: 110_000 }), [created.id]);
  const peer = await openPeer();
  const claims = await Promise.all([claimDueExtensionTriggers(store, 160_000), claimDueExtensionTriggers(peer, 160_000)]);
  assert.deepEqual(claims.map(claimed => claimed.length).sort(), [0, 1]);
  assert.equal(claims.flat()[0].triggerRef, 'push:' + 'c'.repeat(12));
  const [row] = await store.pg.sql`SELECT pending_trigger_json FROM public_board_extensions WHERE id=${created.id}`;
  assert.equal(row.pending_trigger_json, null);
  assert.equal((await claimDueExtensionTriggers(peer, 170_000)).length, 0);
});
