// A second control plane process for test/st/src/tasks/guard-cross-process.test.mjs: it opens a store of its own on the
// same PostgreSQL database and makes the writes the test asks for over IPC, answering with the time each one committed.
import { join } from 'node:path';
import { Store } from '../../dist/storage/database.js';
import { Database } from '../../dist/db/database.js';
import { TaskCommands } from '../../dist/tasks/commands.js';
import { allocateLease, revokeRunTokens } from '../../dist/roles/role-run.js';
import { claimQueuedTask } from '../../dist/tasks/priority.js';

const { GUARD_WRITER_URL: url, GUARD_WRITER_KEY: key, GUARD_WRITER_DIR: dir } = process.env;
const database = new Database({ url, applicationName: 'bot-test-writer', max: 4, log: () => {} });
const store = await Store.open(join(dir, 'writer.db'), Buffer.from(key, 'hex'), { database });
// A console user who manages the project.
const actor = { id: 'op', role: 'project_admin', repositories: ['101'] }, commands = new TaskCommands(store);
const writes = {
  // A user pauses or cancels the task through the console's API.
  pause: () => commands.api(actor, 'POST', new URL('http://local/api/tasks/t/pause'), {}),
  cancel: () => commands.api(actor, 'POST', new URL('http://local/api/tasks/t/cancel'), {}),
  // A P0 task takes the only slot of the project from the running P2 task.
  preempt: () => claimQueuedTask(store, '101', ['task.request'], 1, Date.now(), [], true),
  // The run's capability token is revoked; another run takes the run's lease over.
  revoke: () => revokeRunTokens(store, 'r', 'cancelled'),
  takeover: () => allocateLease(store, 't', 'scope', 'r-next', 'claim'),
};
process.on('message', async ({ write }) => {
  try { await writes[write](); process.send({ write, at: performance.timeOrigin + performance.now() }); }
  catch (error) { process.send({ write, error: String(error?.stack ?? error) }); }
});
process.on('disconnect', () => { void store.closeAsync().then(() => database.close()).finally(() => process.exit(0)); });
process.send({ ready: true });
