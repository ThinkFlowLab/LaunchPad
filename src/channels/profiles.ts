import type { Row, Store } from '../storage/database.js';
import type { Json } from '../core/security.js';
import { applicationOrganizationsView } from './applications.js';
import { channelAll } from './repo.js';

/** Local presentation metadata only; names never participate in identity or authorization. */
export async function chatProfile(store: Store, id: string): Promise<Json> {
  return (await chatProfiles(store, [id])).get(id) ?? {};
}
/** `chatProfile` of several chats in one query; a chat that does not exist is missing from the map. */
export async function chatProfiles(store: Store, ids: readonly string[]): Promise<Map<string, Json>> {
  const profiles = new Map<string, Json>();
  if (!ids.length) return profiles;
  // The chat with its own connector (same app and installation) and, of a private chat, its owner.
  const rows = await channelAll(store, `SELECT h.id,h.chat_type,h.connector_id,h.app_id,h.state,h.display_name,c.id AS c_id,c.enabled AS c_enabled,
      c.installation_tenant AS c_installation_tenant,c.app_name,c.tenant_name,c.owner_tenant,c.owner_tenants,o.principal_id AS o_principal,o.actor_id AS o_actor,o.actor_tenant AS o_tenant
    FROM channel_chats h LEFT JOIN channel_connectors c ON c.id=h.connector_id AND c.app_id=h.app_id AND c.installation_tenant=h.installation_tenant
    LEFT JOIN channel_personal_owners o ON o.chat_id=h.id AND h.chat_type='p2p' WHERE h.id=ANY(?::text[])`, [...new Set(ids)]);
  for (const chat of rows) profiles.set(String(chat.id), profile(store, chat));
  return profiles;
}
function profile(store: Store, chat: Row): Json {
  const connector = chat.c_id === null ? undefined : { enabled: chat.c_enabled, installation_tenant: chat.c_installation_tenant, app_name: chat.app_name,
    tenant_name: chat.tenant_name, owner_tenant: chat.owner_tenant, owner_tenants: chat.owner_tenants };
  const owner = chat.o_principal === null ? undefined : { principal_id: chat.o_principal, actor_id: chat.o_actor, actor_tenant: chat.o_tenant };
  const found = owner && store.directory.identityOf({ provider: 'feishu', host: 'open.feishu.cn', connector: chat.connector_id + ':' + chat.app_id,
    external_tenant: String(owner.actor_tenant), external_actor: String(owner.actor_id) });
  const identity = found && found.principal_id === owner.principal_id && found.status === 'active' && (found.expires_at === null || found.expires_at > Date.now()) ? found : undefined;
  const displayName = chat.chat_type === 'group' ? chat.display_name : identity?.display_name !== identity?.external_actor ? identity?.display_name : '';
  const orgNames = connector ? applicationOrganizationsView(store, connector).map(o => o.name) : [];
  return { display_name: displayName || '', app_name: connector?.app_name || '', tenant_name: connector?.tenant_name || '',
    organization_name: orgNames.join('、'), organizations: orgNames,
    // Installation enterprise labels describe the robot, not the private-chat user's enterprise.
    ...(chat.chat_type === 'p2p' ? { binding_id: identity?.id || null } : {}),
    can_refresh_name: !!(connector?.enabled && chat.state === 'active' && (chat.chat_type === 'group' || identity?.external_tenant === connector.installation_tenant)) };
}
