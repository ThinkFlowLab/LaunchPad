import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { computerResultOwner } from '../runner/result-owner.mjs';
import postgres from 'postgres';
import { provision, readPassword } from './db/provision.js';

// Entry of the one-shot `db-init` Compose service (see src/db/provision.ts).
async function main(): Promise<void> {
  const env = (name: string) => {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  const password = readPassword(env('POSTGRES_PASSWORD_FILE'));
  const connect = (database: string) => postgres({
    host: process.env.POSTGRES_HOST?.trim() || 'postgres',
    port: Number(process.env.POSTGRES_PORT || 5432),
    username: 'postgres', database, password,
    max: 1, connect_timeout: 30, onnotice: () => {},
    connection: { application_name: 'bot-db-init' },
  });
  await provision(connect, [
    { role: 'bot', database: 'bot', passwordFile: env('BOT_DATABASE_PASSWORD_FILE') },
    { role: 'bot_manager', database: 'bot_manager', passwordFile: env('MANAGER_DATABASE_PASSWORD_FILE') },
  ]);

  // Create mount subpaths before the manager restores projects. The first boot has no repositories table yet.
  const results = process.env.BOT_TOOL_RESULTS_DIR;
  if (!results) return;
  mkdirSync(results, { recursive: true, mode: 0o755 });
  chmodSync(results, 0o755);
  const bot = connect('bot');
  try {
    const [schema] = await bot`SELECT to_regclass('public.repositories') AS repositories`;
    if (schema?.repositories) {
      for (const { id } of await bot<{ id: string }[]>`SELECT id FROM public.repositories`) {
        const directory = join(results, computerResultOwner('project', id));
        mkdirSync(directory, { recursive: true, mode: 0o755 });
        chmodSync(directory, 0o755);
      }
    }
  } finally { await bot.end(); }
}

main().catch(error => { console.error('[db-init] failed:', error instanceof Error ? error.message : error); process.exit(1); });
