import type { Store } from '../../storage/database.js';
import type { Actor } from '../../app/auth.js';
import { digest, fields, type Json } from '../../core/security.js';
import { clearProfile, getProfile, updateProfile } from './service.js';

/** /api/me/profile routes; the caller's authenticated principal is always the profile owner. */
export async function profileApi(
  store: Store, user: Actor, method: string, url: URL, body: Json, session?: string,
): Promise<Json | undefined> {
  if (url.pathname !== '/api/me/profile') return undefined;
  const tokenHash = session ? digest(session) : undefined;
  if (method === 'GET') return await getProfile(store, user) as unknown as Json;
  if (method === 'PUT') return await updateProfile(store, user, body, tokenHash) as unknown as Json;
  if (method === 'DELETE') {
    fields(body, []);
    return await clearProfile(store, user, url.searchParams.get('revision'), tokenHash) as unknown as Json;
  }
  return undefined;
}
