import { type IncomingMessage } from 'node:http';
import { type Store } from '../storage/database.js';
import { digest, fail, type Json } from '../core/security.js';
import { authorize, effectiveRepositories, resolveActor, type ActorContext } from '../identity/authorization.js';
import type { Queryable } from '../db/database.js';

export interface Actor { id: string; username: string; role: 'super_admin' | 'project_admin'; csrf: string; repositories: string[]; context?: ActorContext; github?: { login: string; avatar_url: string }; }
export const sessionToken = (req: IncomingMessage): string => req.headers.cookie?.split(';').map(x => x.trim()).find(x => x.startsWith('bot_session='))?.slice(12) || '';
export function actor(store: Store, req: IncomingMessage): Actor {
  const token = sessionToken(req), context = resolveActor(store, token), directory = store.directory;
  const session = directory.session(digest(token)), user = session && session.expires_at > Date.now() ? directory.user(session.user_id) : undefined;
  if (!session || !user?.active) return fail(401, 'login_required');
  // The GitHub identity the session signed in with, while it is not revoked (a person's principal id is their user id).
  const identity = session.identity_id ? directory.identity(session.identity_id) : undefined;
  const signedIn = identity?.principal_id === user.id && identity.provider === 'github' && identity.host === 'github.com' && identity.status !== 'revoked' ? identity : undefined;
  // Repositories granted one by one, plus every project of an organization granted as a whole. Read on each request, so a
  // project enabled later is in scope without logging in again.
  const repositories = effectiveRepositories(store, context);
  // Use the verified numeric GitHub identity for avatars, including sessions created before profile display existed.
  const github = signedIn?.display_name && /^[1-9]\d*$/.test(signedIn.external_actor) ? {
    login: signedIn.display_name, avatar_url: `https://avatars.githubusercontent.com/u/${signedIn.external_actor}?s=64&v=4`
  } : undefined;
  return { id: user.id, username: user.username, role: user.role as Actor['role'], csrf: session.csrf, repositories, context, github };
}
export function superAdmin(user: Actor): void { if (user.role !== 'super_admin') fail(403, 'super_admin_required'); if (user.context) authorize(user.context, 'platform.manage'); }
export function repository(store: Store, user: Actor, id: string): void {
  if (user.role !== 'super_admin' && !user.repositories.includes(id)) fail(403, 'repository_forbidden');
  // A repository installed but not started yet has no project and so no organization: tell a super administrator it is
  // not a project rather than letting the grant check report an organization mismatch. Everyone else stopped above.
  const registered = !!store.directory.project(id);
  if (!registered && user.role === 'super_admin') fail(404, 'repository_not_found');
  if (user.context) authorize(user.context, 'tasks.read', { project_id: id });
  if (!registered) fail(404, 'repository_not_found');
}
export function scope(user: Actor, column: string): { sql: string; args: string[] } {
  if (user.role === 'super_admin' && !user.context?.tenant_id) return { sql: '1=1', args: [] };
  if (!user.repositories.length) return { sql: '0=1', args: [] };
  return { sql: `${column} IN (${user.repositories.map(() => '?').join(',')})`, args: user.repositories };
}
/** scope() as a PostgreSQL condition on `column` (a dotted name allowed), for tables kept in PostgreSQL. */
export function pgScope(sql: Queryable, user: Actor, column: string) {
  if (user.role === 'super_admin' && !user.context?.tenant_id) return sql`true`;
  return sql`${sql(column)} = ANY(${user.repositories}::text[])`;
}
export function publicActor(user: Actor): Json {
  return { id: user.id, username: user.username, role: user.role, repository_ids: user.repositories, csrf_token: user.csrf,
    ...(user.context ? { actor: user.context } : {}), ...(user.github ? { github: user.github } : {}) };
}
