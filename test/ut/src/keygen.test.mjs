import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const keygen = new URL('../../../dist/keygen.js', import.meta.url).pathname;

test('key-init writes one PostgreSQL password per login with the mode its reader needs, and keeps it on the next start', t => {
  const dir = mkdtempSync(join(tmpdir(), 'keygen-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = { postgres: join(dir, 'postgres', 'password'), bot: join(dir, 'bot', 'password'), manager: join(dir, 'manager', 'password') };
  const run = () => execFileSync(process.execPath, [keygen, join(dir, 'keys', 'master.key')], {
    env: { ...process.env, BOT_TOOL_RESULTS_DIR: '', POSTGRES_PASSWORD_FILE: files.postgres, BOT_DATABASE_PASSWORD_FILE: files.bot, MANAGER_DATABASE_PASSWORD_FILE: files.manager },
    encoding: 'utf8',
  });
  assert.match(run(), /Database passwords are ready/);
  const first = Object.fromEntries(Object.entries(files).map(([name, file]) => [name, readFileSync(file, 'utf8')]));
  for (const password of Object.values(first)) assert.match(password, /^[0-9a-f]{64}\n$/);
  assert.equal(new Set(Object.values(first)).size, 3);
  const mode = path => (statSync(path).mode & 0o777).toString(8);
  assert.deepEqual([mode(files.postgres), mode(join(dir, 'postgres'))], ['644', '755']);
  assert.deepEqual([mode(files.bot), mode(join(dir, 'bot'))], ['600', '700']);
  assert.deepEqual([mode(files.manager), mode(join(dir, 'manager'))], ['640', '750']);
  run();
  for (const [name, file] of Object.entries(files)) assert.equal(readFileSync(file, 'utf8'), first[name]);
});
