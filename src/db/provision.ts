import { readFileSync } from 'node:fs';
import postgres from 'postgres';

// Run by the one-shot `db-init` service (src/db-init.ts): logs in as the PostgreSQL superuser and makes sure the
// control plane and the manager each have a login role and a database of their own, with the passwords key-init
// generated. It runs at every `docker compose up`, so it is idempotent and also applies a changed password file. Neither
// database accepts connections from the other's role; the superuser password never leaves this container and the
// postgres service.

export interface Account { role: string; database: string; passwordFile: string }

// key-init writes 64 hex characters; anything else is refused rather than escaped, because the password ends up inside
// a DDL statement, which takes no parameters.
const passwordPattern = /^[A-Za-z0-9]{24,128}$/;
const identifier = /^[a-z_][a-z0-9_]{0,62}$/;

export function readPassword(file: string): string {
  const password = readFileSync(file, 'utf8').trim();
  if (!passwordPattern.test(password)) throw new Error(`${file} must hold 24 to 128 letters and digits`);
  return password;
}

/** `connect(database)` logs in as the superuser to that database; the caller ends what it returns. */
export async function provision(connect: (database: string) => postgres.Sql, accounts: Account[], log: (line: string) => void = console.log): Promise<void> {
  const server = connect('postgres');
  try {
    for (const account of accounts) {
      if (!identifier.test(account.role) || !identifier.test(account.database)) throw new Error(`invalid role or database name: ${account.role}/${account.database}`);
      const password = readPassword(account.passwordFile);
      const [existing] = await server`SELECT 1 AS found FROM pg_roles WHERE rolname = ${account.role}`;
      await server.unsafe(`${existing ? 'ALTER' : 'CREATE'} ROLE ${account.role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${password}'`);
      const [database] = await server`SELECT 1 AS found FROM pg_database WHERE datname = ${account.database}`;
      if (!database) await server.unsafe(`CREATE DATABASE ${account.database} OWNER ${account.role}`);
      await server.unsafe(`REVOKE ALL ON DATABASE ${account.database} FROM PUBLIC`);
      await server.unsafe(`GRANT CONNECT, TEMPORARY ON DATABASE ${account.database} TO ${account.role}`);
      log(`[db-init] role ${account.role} and database ${account.database} ready${existing ? '' : ' (role created)'}`);
    }
  } finally { await server.end(); }
  for (const account of accounts) {
    const db = connect(account.database);
    try {
      // Query statistics for slow-query analysis; needs pg_stat_statements in shared_preload_libraries.
      await db`CREATE EXTENSION IF NOT EXISTS pg_stat_statements`;
      // The schema belongs to the role, not to the superuser that created the database.
      await db.unsafe(`ALTER SCHEMA public OWNER TO ${account.role}`);
    } finally { await db.end(); }
  }
}
