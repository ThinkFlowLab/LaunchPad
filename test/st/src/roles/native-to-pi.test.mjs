import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { pinGroupBindingsToPi } from '../../../../dist/roles/native-to-pi.js';

test('a legacy Native channel binding moves to Pi and retains its authorization revision', async t => {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.closeAsync());
  const now = Date.now();
  await seed(store, `INSERT INTO channel_chats (id,provider,app_id,installation_tenant,chat_id,chat_type,connector_id,created_at,last_received_at)
    VALUES ('chat','feishu','app','tenant','oc-chat','group','connector',?,?)`, now, now);
  await seed(store, `INSERT INTO channel_service_bindings (id,chat_id,service_role_id,scope,principal_id,configured_by,owner_id,revision,harness,created_at,updated_at)
    VALUES ('binding','chat','group-assistant','repositories','principal','admin','admin',4,'native',?,?)`, now, now);
  const lines = [];
  await pinGroupBindingsToPi(store, line => lines.push(line));
  await pinGroupBindingsToPi(store, line => lines.push(line));
  await store.auditWritten();
  const [binding] = await store.pg.sql`SELECT harness, revision FROM channel_service_bindings WHERE id='binding'`;
  assert.deepEqual({ ...binding }, { harness: 'pi', revision: 4 });
  assert.equal(lines.length, 1);
  assert.equal((await store.pg.sql`SELECT id FROM audit WHERE action='channel.service_binding.native_retired' AND resource_id='binding'`).length, 1);
});
