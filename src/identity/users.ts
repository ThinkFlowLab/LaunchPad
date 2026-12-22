import type { Queryable } from '../db/database.js';
import type { Store } from '../storage/database.js';
import { digest, fail, randomId } from '../core/security.js';
import { raiseRevisions } from './records.js';

// Console users and their sessions in PostgreSQL (design/postgresql W1 §4.4). What SQLite triggers did on the users
// table is an explicit step of the same transaction here: a user comes with its human principal, disabling or demoting
// one raises its authorization revision, deleting one deactivates the principal and revokes what it held.

const usernameTaken = (error: unknown) => (error as { code?: string; constraint_name?: string })?.code === '23505' &&
  (error as { constraint_name?: string }).constraint_name === 'users_username';

/** Creates a user and its principal (the same id); 409 username_exists when the name is taken in any letter case. */
export async function createUser(sql: Queryable, user: { id: string; username: string; passwordHash: string; role: string }): Promise<void> {
  try {
    await sql`INSERT INTO users (id, username, password_hash, role) VALUES (${user.id}, ${user.username}, ${user.passwordHash}, ${user.role})`;
  } catch (error) {
    if (usernameTaken(error)) return fail(409, 'username_exists');
    throw error;
  }
  await sql`INSERT INTO principals (id, kind, user_id) VALUES (${user.id}, 'human', ${user.id})`;
}
export const usersChanged = (store: Store) => store.changes.changed('users', 'principals', 'sessions');

/**
 * Locks every active super administrator, so of two requests that each disable or delete one of the last two only one
 * passes; 409 last_super_admin when `id` is the last one.
 */
export async function assertNotLastSuperAdmin(sql: Queryable, id: string): Promise<void> {
  const admins = await sql`SELECT id FROM users WHERE role = 'super_admin' AND active ORDER BY id FOR UPDATE`;
  if (admins.length <= 1 && admins.some(row => row.id === id)) fail(409, 'last_super_admin');
}

/** Enables or disables a user; disabling ends its sessions and counts as lost authority. */
export async function setUserActive(sql: Queryable, id: string, active: boolean): Promise<void> {
  const [before] = await sql`SELECT active FROM users WHERE id = ${id} FOR UPDATE`;
  if (!before) return fail(404, 'user_not_found');
  await sql`UPDATE users SET active = ${active} WHERE id = ${id}`;
  await sql`UPDATE principals SET active = ${active} WHERE user_id = ${id}`;
  if (before.active && !active) {
    await raiseRevisions(sql, [id]);
    await sql`DELETE FROM sessions WHERE user_id = ${id}`;
  }
}

/** Deletes a user: its sessions and delegations go with it, its principal stays inactive and its identities revoked. */
export async function deleteUser(sql: Queryable, id: string): Promise<void> {
  await sql`UPDATE principals SET active = false, authorization_revision = authorization_revision + 1 WHERE user_id = ${id}`;
  await sql`UPDATE external_identities SET status = 'revoked', credentials = NULL WHERE principal_id = ${id}`;
  await sql`UPDATE personal_github_delegations SET status = 'revoked', credentials = NULL, revoked_at = now(), updated_at = now()
    WHERE principal_id = ${id} AND status <> 'revoked'`;
  await sql`DELETE FROM scoped_grants WHERE principal_id = ${id}`;
  await sql`DELETE FROM users WHERE id = ${id}`;
}

/** Starts a 12 hour console session, removing expired ones. */
export async function createSession(store: Store, userId: string, identityId: string | null = null): Promise<{ token: string; csrf: string }> {
  const token = randomId(), csrf = randomId();
  await store.pg.transaction(async sql => {
    await sql`DELETE FROM sessions WHERE expires_at <= now()`;
    await sql`INSERT INTO sessions (token_hash, user_id, csrf, expires_at, identity_id)
      VALUES (${digest(token)}, ${userId}, ${csrf}, now() + interval '12 hours', ${identityId})`;
    await store.changes.changed('sessions');
  });
  return { token, csrf };
}

/** Ends sessions: one by its token's digest, or every session of a user or of an external identity. */
export async function endSessions(store: Store, by: { token_hash?: string; user_id?: string; identity_id?: string }): Promise<void> {
  const sql = store.pg.sql;
  if (by.token_hash) await sql`DELETE FROM sessions WHERE token_hash = ${by.token_hash}`;
  if (by.user_id) await sql`DELETE FROM sessions WHERE user_id = ${by.user_id}`;
  if (by.identity_id) await sql`DELETE FROM sessions WHERE identity_id = ${by.identity_id}`;
  await store.changes.changed('sessions');
}

/** Display name of a user/principal for audit/metadata summaries without leaking opaque placeholders. */
export function resolvePrincipalDisplayName(store: Store, principalId: string | null | undefined): string | null {
  if (!principalId) return null;
  const id = String(principalId);
  const ext = store.directory.identities(id).filter(i => i.provider === 'github' && i.status !== 'revoked')
    .sort((a, b) => b.verified_at - a.verified_at)[0];
  if (typeof ext?.display_name === 'string' && ext.display_name.trim()) return ext.display_name.trim();
  const user = store.directory.user(id);
  if (typeof user?.username === 'string' && user.username.trim()) {
    const placeholder = user.username.match(/^github:(\d+):/);
    return placeholder ? `账号 #${placeholder[1]}` : user.username;
  }
  return null;
}
