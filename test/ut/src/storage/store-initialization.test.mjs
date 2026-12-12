import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../../../fixtures/store.mjs';

test('a fresh control plane keeps its settings and schema on reopen without creating a SQLite file', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'store-init-')), path = join(directory, 'control.sqlite'), key = randomBytes(32);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const first = await openStore(path, key);
  await first.settings.set('tasks.concurrency', 3);
  await first.closeAsync();

  const reopened = await openStore(path, key);
  t.after(() => reopened.closeAsync());
  assert.equal(reopened.settings.get('tasks.concurrency'), 3);
  assert.equal(existsSync(path), false);
  assert.ok((await reopened.pg.sql`SELECT 1 FROM schema_migrations WHERE version >= 37`).length);
  assert.equal((await reopened.pg.sql`SELECT to_regclass('mirror_version_seq') AS name`)[0].name, null);
  assert.equal((await reopened.pg.sql`SELECT to_regprocedure('mirror_version_bump()') AS name`)[0].name, null);
});
