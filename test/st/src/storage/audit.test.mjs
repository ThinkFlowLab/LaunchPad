import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../../../fixtures/store.mjs';

// The audit lives in PostgreSQL (design/postgresql W11a): a row recorded in a transaction commits or rolls back with it,
// one recorded outside is written in the background.
const actions = async store => (await store.pg.sql`SELECT action FROM audit ORDER BY seq`).map(row => row.action);

test('an audit recorded in a PostgreSQL transaction commits with it; a rollback, also of a savepoint, leaves no row', async t => {
  const store = await openStore(':memory:', randomBytes(32)); t.after(() => store.close());
  await store.pg.transaction(async () => {
    store.audit('admin', 'kept.first', 'r1', '101');
    await assert.rejects(store.pg.transaction(async () => { store.audit('admin', 'savepoint.rolled_back', 'r2'); throw new Error('inner'); }), /inner/);
    store.audit('admin', 'kept.second', 'r3');
  });
  // Committed with the transaction: nothing is left to wait for.
  assert.deepEqual(await actions(store), ['kept.first', 'kept.second']);
  await assert.rejects(store.pg.transaction(async sql => {
    await sql`SELECT 1`;
    store.audit('admin', 'rolled_back', 'r4');
    throw new Error('outer');
  }), /outer/);
  await store.auditWritten();
  assert.deepEqual(await actions(store), ['kept.first', 'kept.second']);
  const [row] = await store.pg.sql`SELECT user_id, repository_id, resource_id, created_at FROM audit WHERE action='kept.first'`;
  assert.deepEqual({ ...row, created_at: row.created_at instanceof Date }, { user_id: 'admin', repository_id: '101', resource_id: 'r1', created_at: true });
});

test('audit writes outside a transaction are drained when the store closes', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'audit-close-')), path = join(directory, 'control.sqlite'), key = randomBytes(32);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = await openStore(path, key);
  store.audit('system', 'outside', 'r1');
  await store.closeAsync();
  const reopened = await openStore(path, key);
  t.after(() => reopened.closeAsync());
  assert.ok((await actions(reopened)).includes('outside'));
});
