import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { seed } from '../../../fixtures/store.mjs';

test('routine background rows are left out before the limit, so they never push a person\'s change out of the audit list', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await h.store.auditWritten(); await seed(h.store, 'DELETE FROM audit');
  const row = (id, user, action, at) => h.store.pg.sql`INSERT INTO audit(id,user_id,repository_id,action,resource_id,created_at) VALUES(${id},${user},'101',${action},'x',${at})`;
  await row('change', 'u1', 'policy.updated', '2026-11-01T00:00:00Z');
  await row('by-hand', 'u1', 'review.pruning.inspected', '2026-11-01T00:01:00Z');
  await row('merged', 'system', 'merge_queue.merged', '2026-11-01T00:02:00Z');
  // More than one page of newer background rows, from several kinds of automatic author.
  await h.store.pg.sql`INSERT INTO audit(id,user_id,repository_id,action,resource_id,created_at)
    SELECT 'r'||n, (ARRAY['system','system:actions_schedule_guard','service:s1','task:t1'])[n%4+1], '101',
      (ARRAY['review.pruning.inspected','actions_schedule_guard.late_cancelled','event_trigger.fired','repository.board.task_data_written'])[n%4+1], 'x', '2026-11-02T00:00:00Z'::timestamptz + n * interval '1 minute'
    FROM generate_series(1,150) n`;
  const list = async query => (await admin('/api/audit?repository_id=101' + query)).value.audit.map(item => item.id);
  assert.deepEqual(await list(''), ['merged', 'by-hand', 'change']);
  const all = await list('&routine=1');
  assert.equal(all.length, 100);
  assert.ok(all.every(id => /^r\d+$/.test(id)));
  assert.equal((await admin('/api/audit?repository_id=101&routine=0')).status, 400);
});
