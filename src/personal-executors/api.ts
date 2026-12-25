import type { Actor } from '../app/auth.js';
import { fail, type Json } from '../core/security.js';
import type { PersonalExecutorService } from './service.js';

// The console's own page (#/identity/assistant) reads and changes the owner's routing preference and devices. The
// device-facing routes (/personal-executors/*) live in src/server.ts before session handling: they authenticate with
// the device bearer token instead of a session, so cookies, Origin and CSRF never apply to them.
export async function personalExecutorsApi(service: PersonalExecutorService, user: Actor, method: string, url: URL, body: Json): Promise<Json | undefined> {
  const path = url.pathname;
  if (path !== '/api/personal-assistant' && !path.startsWith('/api/personal-assistant/')) return undefined;
  const context = user.context!;
  if (path === '/api/personal-assistant' && method === 'GET') return await service.overview(context);
  if (path === '/api/personal-assistant/preference' && method === 'PUT') return await service.savePreference(context, body);
  if (path === '/api/personal-assistant/devices' && method === 'POST') return await service.createDevice(context, body);
  const device = /^\/api\/personal-assistant\/devices\/([a-f0-9]+)$/.exec(path);
  if (device && method === 'DELETE') return await service.revokeDevice(context, device[1]!, body);
  return fail(404, 'not_found');
}
