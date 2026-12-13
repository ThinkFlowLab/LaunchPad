import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

process.umask(0o077);
const paths = process.argv.slice(2);
if (!paths.length) throw new Error('key file argument required');
for (const [index, path] of paths.entries()) {
  const internal = index > 0;
  mkdirSync(dirname(path), { recursive: true, mode: internal ? 0o750 : 0o700 });
  chmodSync(dirname(path), internal ? 0o750 : 0o700);
  try { writeFileSync(path, randomBytes(32), { flag: 'wx', mode: internal ? 0o640 : 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  chmodSync(path, internal ? 0o640 : 0o600);
  if (readFileSync(path).length !== 32) throw new Error('invalid existing key file');
}
console.log('Encryption key is ready');

// The page reader's API token (BOT_CRAWL4AI_TOKEN_FILE): text, drawn once, readable by the crawl4ai container's own user,
// which mounts only this volume. An operator may replace it with a token of their own; it only has to be non-empty.
const readerToken = process.env.BOT_CRAWL4AI_TOKEN_FILE;
if (readerToken) {
  mkdirSync(dirname(readerToken), { recursive: true }); chmodSync(dirname(readerToken), 0o755);
  try { writeFileSync(readerToken, randomBytes(32).toString('hex') + '\n', { flag: 'wx' }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  chmodSync(readerToken, 0o644);
  if (!readFileSync(readerToken, 'utf8').trim()) throw new Error('empty reader token file');
  console.log('Page reader token is ready');
}
// PostgreSQL passwords, one directory per login, each a volume of its own mounted only into the containers that use it.
// The modes let exactly those readers through: postgres (uid 70) reads its file as "other", the manager runs as root
// without CAP_DAC_OVERRIDE and reads through group 10001, and the control plane (uid 10001) owns its file.
const databasePasswords: [string | undefined, number, number][] = [
  [process.env.POSTGRES_PASSWORD_FILE, 0o755, 0o644],
  [process.env.BOT_DATABASE_PASSWORD_FILE, 0o700, 0o600],
  [process.env.MANAGER_DATABASE_PASSWORD_FILE, 0o750, 0o640],
];
for (const [path, directoryMode, fileMode] of databasePasswords) {
  if (!path) continue;
  mkdirSync(dirname(path), { recursive: true, mode: directoryMode }); chmodSync(dirname(path), directoryMode);
  try { writeFileSync(path, randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: fileMode }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  if (!readFileSync(path, 'utf8').trim()) throw new Error('empty database password file');
  chmodSync(path, fileMode);
}
if (databasePasswords.some(([path]) => path)) console.log('Database passwords are ready');
