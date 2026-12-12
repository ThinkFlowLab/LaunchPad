import { superAdmin, type Actor } from './auth.js';
import { fail, fields, text, type Json } from '../core/security.js';
import type { Store } from '../storage/database.js';
import { dropUninstalledIntegrations, type IntegrationChecker } from '../projects/integrations.js';

/** Connection status of installed repositories; the check is read-only and cached. */
export async function integrationsApi(store: Store, checker: IntegrationChecker, user: Actor, method: string, url: URL, input: Json): Promise<Json | undefined> {
  if (!url.pathname.startsWith('/api/integrations')) return undefined;
  superAdmin(user);
  if (method === 'GET' && url.pathname === '/api/integrations') return { integrations: await checker.cached() };
  if (method === 'POST' && url.pathname === '/api/integrations/check') {
    fields(input, ['repository_id']);
    const ids = input.repository_id ? [text(input.repository_id)]
      : (await store.pg.sql`SELECT repository_id FROM installed_repositories WHERE installed ORDER BY full_name COLLATE "C" LIMIT 30`).map(row => String(row.repository_id));
    for (let index = 0; index < ids.length; index += 4) await Promise.all(ids.slice(index, index + 4).map(id => checker.check(id)));
    await dropUninstalledIntegrations(store.pg.sql);
    return { integrations: await checker.cached() };
  }
  return fail(404, 'not_found');
}
