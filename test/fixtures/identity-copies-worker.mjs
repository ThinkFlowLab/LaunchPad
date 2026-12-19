// Reads identity copies for loadCopiesNow (identity-copies.mjs) while the test's thread waits on `done`.
import { parentPort } from 'node:worker_threads';
import postgres from 'postgres';
import { readCopies } from './identity-copies.mjs';

const clients = new Map();
parentPort.on('message', async ({ url, tables, port, done }) => {
  try {
    let sql = clients.get(url);
    // One short-lived connection per database: a test database dropped WITH (FORCE) ends it, the next read reconnects.
    if (!sql) clients.set(url, sql = postgres(url, { max: 1, idle_timeout: 2, connect_timeout: 15, fetch_types: false, onnotice: () => {}, connection: { TimeZone: 'UTC', application_name: 'bot-test-copies' } }));
    const rows = tables.length === 1
      ? await readCopies(sql, tables)
      : await sql.begin('isolation level repeatable read read only', pg => readCopies(pg, tables));
    port.postMessage({ rows });
  } catch (error) {
    port.postMessage({ error: String(error?.message ?? error) });
  } finally {
    // The waiting thread takes the answer off its end of the channel and closes it.
    Atomics.store(done, 0, 1);
    Atomics.notify(done, 0);
  }
});
