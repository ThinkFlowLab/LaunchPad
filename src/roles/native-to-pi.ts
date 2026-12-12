import type { Store } from '../storage/database.js';
import { channelRun } from '../channels/repo.js';

/**
 * Group assistants run only on Pi (#1255, #1257, #1337). Their bindings live in PostgreSQL, so at every start one still
 * saved on Native moves to Pi here, as #1257 retires it for service roles. The revision stays: it is part of the group's
 * authorization fence, and the backend does not change what the group may do. Bindings on other backends moved once with
 * #1337, before the bindings left SQLite; nothing can save another backend any more.
 */
export async function pinGroupBindingsToPi(s: Store, log: (line: string) => void = line => console.log(line)): Promise<void> {
  const moved = (await channelRun(s, "UPDATE channel_service_bindings SET harness='pi' WHERE harness='native' RETURNING id")).rows.map(row => String(row.id)).sort();
  for (const id of moved) s.audit('migration:1257', 'channel.service_binding.native_retired', id);
  if (moved.length) log(`[migration:1257] Native retired: ${moved.length} group bindings moved to Pi`);
}
