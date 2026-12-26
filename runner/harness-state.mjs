import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { withWorkspaceLock } from './workspace-lock.mjs';

export async function readHarnessState(dir, { configuring = false } = {}) {
  try { return JSON.parse(await readFile(dir + '/harness-state.json', 'utf8')); }
  catch (error) {
    // A new configuration can replace a torn state left by an older runner.
    // A poll must never treat an unreadable owner as a normal exit.
    if (error.code === 'ENOENT' || (configuring && error instanceof SyntaxError)) return null;
    throw error;
  }
}

// The launcher, CLI supervisor and replacement can run in different processes.
// Serialize ownership checks with publication, never with a poll or a process wait.
// Returning undefined leaves the file alone; null clears it for a legacy config.
export function updateHarnessState(dir, transition, options) {
  const file = dir + '/harness-state.json';
  return withWorkspaceLock(file + '.lock', async () => {
    const previous = await readHarnessState(dir, options);
    const next = transition(previous);
    if (next === null) {
      await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    } else if (next !== undefined) {
      await writeFile(file + '.tmp', JSON.stringify(next), { mode: 0o600 });
      await rename(file + '.tmp', file);
    }
    return { previous, published: next !== undefined };
  });
}
