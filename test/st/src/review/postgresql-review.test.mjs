import test from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '../../../../dist/db/database.js';
import { Store } from '../../../../dist/storage/database.js';
import { configureDispatch } from '../../../../dist/dispatch/worker.js';
import { recordEvent } from '../../../../dist/dispatch/store.js';
import { syncBotPullRequestState } from '../../../../dist/review/bot-pr-wake.js';
import { syncBotPullRequestAfterWrite } from '../../../../dist/github/bot-pr-write-sync.js';
import { settleProgress, startProgress } from '../../../../dist/review/progress.js';
import { botPrState, changeBotPrState, claimBotPrWork, ownedBotPr, recordBotPrHead, registerBotPr } from '../../../../dist/review/repo.js';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { seed, storeDatabaseUrl } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

configureDispatch(null);
const sha = letter => letter.repeat(40);

async function fixture(t, { reviewEnabled = false } = {}) {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  if (reviewEnabled) {
    const policy = await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true });
    assert.equal(policy.status, 200);
  }
  const database = new Database({ url: storeDatabaseUrl(h.database), applicationName: 'review-peer' });
  const peer = await Store.open(h.database, h.key, { database, readWorkers: 0 });
  t.after(async () => { await peer.closeAsync(); await database.close(); });
  return { store: h.store, peer };
}

const pr = (head, base, time, state = 'open') => ({
  number: 7, state, user: { id: 9 }, head: { sha: sha(head), ref: 'bot/7', repo: { id: 101 } },
  base: { sha: sha(base), ref: 'main' }, updated_at: time,
});
const old = '2026-12-01T00:00:00Z', newer = '2026-12-02T00:00:00Z';

async function register(store) {
  await registerBotPr(store, { repository_id: '101', number: 7, pr_id: '77', author_id: '9',
    head_repository_id: '101', branch: 'bot/7', sha: sha('a'), source_task_id: 'dev' });
}

test('a late patrol cannot replace newer head/base and revision receipts deduplicate across connections', async t => {
  const { store, peer } = await fixture(t);
  await register(store);
  await syncBotPullRequestState(store, '101', pr('a', 'b', old));
  const claim = await claimBotPrWork(store, 'reconcile', '101', 7);
  assert.ok(claim);
  assert.equal(await claimBotPrWork(peer, 'reconcile', '101', 7), undefined);
  assert.equal(await syncBotPullRequestState(peer, '101', pr('c', 'd', newer)), true);
  assert.equal(await syncBotPullRequestState(store, '101', pr('a', 'b', old), undefined, claim), false);
  assert.equal(await changeBotPrState(store, '101', 7, { patrol_status: 'obsolete' }, claim), false);
  const state = await botPrState(store, '101', 7);
  assert.deepEqual([state.head_sha, state.base_sha], [sha('c'), sha('d')]);
  await Promise.all([recordBotPrHead(store, '101', 7, sha('e'), false), recordBotPrHead(peer, '101', 7, sha('e'), false)]);
  assert.equal((await ownedBotPr(store, '101', 7)).revisions, 1);

  await syncBotPullRequestState(store, '101', pr('e', 'd', newer, 'closed'));
  const cleanup = await claimBotPrWork(store, 'branch_cleanup', '101', 7);
  assert.ok(cleanup);
  await peer.pg.sql`UPDATE bot_pr_states SET branch_cleanup_lease_until=0 WHERE repository_id='101' AND number=7`;
  const reclaimed = await claimBotPrWork(peer, 'branch_cleanup', '101', 7);
  assert.ok(reclaimed);
  assert.equal(await changeBotPrState(store, '101', 7, { branch_cleanup_status: 'deleted' }, cleanup), false);
  assert.equal(await changeBotPrState(peer, '101', 7, { branch_cleanup_status: 'already_deleted' }, reclaimed), true);
});

test('confirming a close cancels pending events, commands and claims in one transaction', async t => {
  const { store, peer } = await fixture(t, { reviewEnabled: true });
  await register(store);
  await syncBotPullRequestState(store, '101', pr('a', 'b', old));
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,claim_token,created_at,updated_at) VALUES('dev','101','task.request','running','dev','{}',7,'running-token',?,?)", old, old);
  await seed(store, "INSERT INTO task_claims(task_id,repository_id,token,claimed_at) VALUES('dev','101','running-token',?)", old);
  await recordEvent(store, { repositoryId: '101', key: 'queued-pr', type: 'pull_request.updated', source: 'github',
    summary: 'PR', object: { type: 'pr', number: 7 }, facts: {},
    options: [{ id: 'review', work: 'review.pr', title: 'Review', spec: { type: 'generic' } }] });
  assert.equal((await peer.pg.sql`SELECT state FROM dispatch_events WHERE event_key='queued-pr'`)[0].state, 'pending');
  await peer.pg.sql.unsafe(`CREATE FUNCTION test_reject_cancel() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.status = 'cancelled' THEN RAISE EXCEPTION 'cancel rejected'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_cancel BEFORE UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION test_reject_cancel()`);
  const close = () => syncBotPullRequestAfterWrite(store, { id: '101' }, { kind: 'user' }, 'PATCH', '/pulls/7', pr('a', 'b', newer, 'closed'));
  await assert.rejects(close, /cancel rejected/);
  assert.equal((await botPrState(peer, '101', 7)).state, 'open');
  assert.equal((await peer.pg.sql`SELECT state FROM dispatch_events WHERE event_key='queued-pr'`)[0].state, 'pending');
  assert.equal((await peer.pg.sql`SELECT token FROM task_claims WHERE task_id='dev'`)[0].token, 'running-token');
  await peer.pg.sql`DROP TRIGGER reject_cancel ON tasks`;
  await close();
  assert.equal((await botPrState(peer, '101', 7)).state, 'closed');
  assert.equal((await peer.pg.sql`SELECT state FROM dispatch_events WHERE event_key='queued-pr'`)[0].state, 'decided');
  assert.equal((await peer.pg.sql`SELECT status FROM tasks WHERE id='dev'`)[0].status, 'cancelled');
  assert.equal((await peer.pg.sql`SELECT token FROM task_claims WHERE task_id='dev'`).length, 0);
});

test('progress writers on different tasks cannot write the same Issue concurrently', async t => {
  const { store, peer } = await fixture(t);
  for (const id of ['dev-a', 'dev-b']) {
    await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,created_at,updated_at) VALUES(?,'101','development.issue','running','dev','{}',9,?,?)", id, old, old);
    await startProgress(store, copyGet(store, 'SELECT * FROM tasks WHERE id=?', id), { title: 'Fix the issue' });
  }
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const requests = [];
  const client = { path: path => path, actorId: '9', request: async (method, path) => {
    requests.push([method, path]);
    if (method === 'POST' && path === '/issues/9/comments') {
      entered.resolve();
      await resume.promise;
      return { id: 123 };
    }
    return { name: 'label' };
  } };
  const working = settleProgress(store, 'dev-b', client);
  try {
    await Promise.race([entered.promise, working.then(() => { throw new Error('no comment sent'); })]);
    const before = requests.length;
    assert.equal(await settleProgress(peer, 'dev-a', client), false);
    assert.equal(requests.length, before);
  } finally {
    resume.resolve();
    await working;
  }
});
