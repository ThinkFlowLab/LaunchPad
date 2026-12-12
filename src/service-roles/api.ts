import { oldRows } from '../tasks/repo/shape.js';
import type { Store } from '../storage/database.js';
import { type Actor, superAdmin } from '../app/auth.js';
import { fail, type Json } from '../core/security.js';
import { deleteServiceRole, listServiceRoles, managementAssistant, serviceItems, updateServiceRole } from './roles.js';

/** /api/service-roles: maintains the singleton platform management assistant (#1249). Group chat assistants are configured directly on each group binding. */
export async function serviceRolesApi(store: Store, user: Actor, method: string, path: string, input: Json): Promise<Json | undefined> {
  if (path === '/api/service-roles') {
    if (method === 'GET') {
      if (user.role === 'super_admin') { superAdmin(user); return listServiceRoles(store); }
      return { service_roles: [], permission_items: serviceItems };
    }
    if (method === 'POST') {
      superAdmin(user);
      return fail(400, 'service_role_group_moved');
    }
    return undefined;
  }
  const events=/^\/api\/service-roles\/([a-z0-9-]{1,64})\/sessions\/([a-f0-9]{64})\/events$/.exec(path);
  if(events&&method==='GET'){
    superAdmin(user);
    const rows=oldRows(await store.pg.sql`SELECT e.id,e.type,e.payload,e.created_at FROM service_harness_events e
      JOIN service_harness_sessions s ON s.id=e.session_id WHERE s.id=${events[2]!} AND s.service_role_id=${events[1]!}
      ORDER BY e.id DESC LIMIT 100`);
    return {events:rows.reverse().map(event=>({id:event.id,type:event.type,created_at:event.created_at,...store.secrets.open(String(event.payload),'service-harness:'+events[2]!)}))};
  }
  const sessions=/^\/api\/service-roles\/([a-z0-9-]{1,64})\/sessions$/.exec(path);
  if(sessions&&method==='GET'){
    superAdmin(user);
    return {sessions:oldRows(await store.pg.sql`SELECT id,service_role_id,turn_id,updated_at FROM service_harness_sessions
      WHERE service_role_id=${sessions[1]!} ORDER BY updated_at DESC LIMIT 100`)};
  }
  const id = /^\/api\/service-roles\/([a-z0-9-]{1,64})$/.exec(path)?.[1];
  if (!id) return undefined;
  if (method === 'PATCH') {
    superAdmin(user);
    if (id !== managementAssistant) return fail(400, 'service_role_group_moved');
    return { service_role: await updateServiceRole(store, user.id, id, input) };
  }
  if (method === 'DELETE') {
    superAdmin(user);
    if (id === managementAssistant) return deleteServiceRole(store, user.id, id, input);
    return fail(400, 'service_role_group_moved');
  }
  return undefined;
}
