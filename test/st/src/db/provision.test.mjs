import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { provision, readPassword } from '../../../../dist/db/provision.js';
import { databaseUrl } from '../../../framework/postgres.mjs';

const server = process.env.BOT_TEST_DATABASE_URL;
const as = (role, password, database) => {
  const url = new URL(databaseUrl(server, database));
  url.username = role; url.password = password;
  return postgres(url.href, { max: 1, onnotice: () => {}, connect_timeout: 5 });
};
const tryLogin = async (role, password, database) => {
  const sql = as(role, password, database);
  try { return (await sql`SELECT current_user AS who`)[0].who; } finally { await sql.end(); }
};

test('db-init creates a login role and a database per account, each closed to the other, and applies a new password', async t => {
  const id = randomBytes(4).toString('hex'), dir = mkdtempSync(join(tmpdir(), 'db-init-'));
  const accounts = ['a', 'b'].map(name => ({ role: `r${name}_${id}`, database: `d${name}_${id}`, passwordFile: join(dir, name) }));
  const passwords = accounts.map(account => { const pw = randomBytes(32).toString('hex'); writeFileSync(account.passwordFile, pw + '\n'); return pw; });
  const connect = database => postgres(databaseUrl(server, database), { max: 1, onnotice: () => {} });
  t.after(async () => {
    const sql = connect('postgres');
    try {
      for (const { role, database } of accounts) { await sql.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`); await sql.unsafe(`DROP ROLE IF EXISTS ${role}`); }
    } finally { await sql.end(); rmSync(dir, { recursive: true, force: true }); }
  });

  const log = [];
  await provision(connect, accounts, line => log.push(line));
  await provision(connect, accounts, line => log.push(line));
  assert.equal(log.filter(line => line.includes('(role created)')).length, 2, 'roles are created once');

  const [a, b] = accounts;
  assert.equal(await tryLogin(a.role, passwords[0], a.database), a.role);
  await assert.rejects(tryLogin(a.role, passwords[0], b.database), error => error.code === '42501', 'no CONNECT on the other database');
  const owner = as(a.role, passwords[0], a.database);
  try {
    assert.equal((await owner`SELECT nspowner::regrole::text AS owner FROM pg_namespace WHERE nspname = 'public'`)[0].owner, a.role);
    await owner`CREATE TABLE mine(id int)`;
    assert.equal((await owner`SELECT count(*)::int AS n FROM pg_extension WHERE extname = 'pg_stat_statements'`)[0].n, 1);
  } finally { await owner.end(); }

  const changed = randomBytes(32).toString('hex');
  writeFileSync(a.passwordFile, changed);
  await provision(connect, accounts, () => {});
  await assert.rejects(tryLogin(a.role, passwords[0], a.database), error => error.code === '28P01');
  assert.equal(await tryLogin(a.role, changed, a.database), a.role);
});

test('a password file must hold only letters and digits, so it can sit inside DDL', t => {
  const dir = mkdtempSync(join(tmpdir(), 'db-init-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'ok'), 'a'.repeat(64) + '\n');
  assert.equal(readPassword(join(dir, 'ok')), 'a'.repeat(64));
  writeFileSync(join(dir, 'quote'), "x".repeat(30) + "'; DROP ROLE postgres; --");
  assert.throws(() => readPassword(join(dir, 'quote')), /must hold 24 to 128 letters and digits/);
  writeFileSync(join(dir, 'short'), 'abc');
  assert.throws(() => readPassword(join(dir, 'short')), /must hold 24 to 128 letters and digits/);
});
