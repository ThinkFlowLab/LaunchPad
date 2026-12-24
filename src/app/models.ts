import { onboardingModel } from '../onboarding/settings.js';
import { clearPolicyModels, lockProjectConfiguration } from '../projects/repo/configuration.js';
import { clearServiceRoleModels } from '../service-roles/repo.js';
import { clearConsolidationModels } from '../memory/consolidation-storage.js';
import { changedModels, lockModelScope } from '../models/repo.js';
import { oldRows } from '../tasks/repo/shape.js';
import { modelAuthHeaders, modelCatalog, modelCapabilities, modelInterfaceTypes, modelProtocol, saveModelMetadata, type ModelAuthHeader, type ModelInterfaceType } from '../models/catalog.js';
import { defaultProviderName, providerInterface, providerMembers, providerName, providerNameTaken, saveProviderInterface } from '../models/providers.js';
import { Store, type Row } from '../storage/database.js';
import { type Actor, pgScope, repository, superAdmin } from './auth.js';
import { oldShape } from '../db/old-sql.js';
import type { Queryable } from '../db/database.js';
import { fail, fields, loopbackHostname, randomId, text, type Json } from '../core/security.js';
import { pricingFor, savePricing, validatePricing } from '../metrics/accounting.js';
import { interfaceEndpoints } from '../models/endpoints.js';
import { listUpstreamModels, testUpstreamModel, type UpstreamProbeOptions } from './model-probe.js';
import { recordModelProbeResult } from '../roles/backends.js';
import { clearBindingModels, releaseModel } from '../service-roles/roles.js';
import { channelAll } from '../channels/repo.js';

// A probe calls the upstream the way the model would once saved: a form's interface ("auto" included) replaces the saved
// one, and everything else follows the same inference as tasks.
function probeProtocol(store: Store, body: Json, model: { id?: string; api_url: string; model_name: string }): UpstreamProbeOptions {
  const protocol = modelProtocol(store, model, body.interface_type === undefined ? undefined : { interface_type: providerInterface(body.interface_type) });
  let auth_header = protocol.auth_header;
  if (body.auth_header !== undefined && body.auth_header !== null && body.auth_header !== 'auto') {
    if (typeof body.auth_header !== 'string' || !modelAuthHeaders.includes(body.auth_header as ModelAuthHeader)) fail(400, 'invalid_model_auth_header');
    auth_header = body.auth_header as ModelAuthHeader;
  }
  return { interface_type: protocol.interface_type, auth_header };
}

// A model's columns, in its old SQLite shape.
const modelColumns = (sql: Queryable) => sql`m.id, m.repository_id, m.provider_name, m.api_url, m.model_name, m.api_key, m.version, m.updated_at, m.restricted`;
/** The console's view of each model; their catalog overrides and manual prices in two reads for the whole list. */
async function publicModels(store: Store, rows: readonly Row[]): Promise<Json[]> {
  if (!rows.length) return [];
  const ids = rows.map(row => String(row.id)), sql = store.pg.sql;
  const [overrides, prices] = await Promise.all([
    sql`SELECT model_id, capabilities, pricing FROM model_catalog_overrides WHERE model_id = ANY(${ids}::text[])`.then(oldShape),
    sql`SELECT model_id, currency, input_per_million, output_per_million, cache_per_million FROM model_pricing WHERE model_id = ANY(${ids}::text[])`.then(oldShape),
  ]);
  return rows.map(row => {
    const override = overrides.find(item => item.model_id === row.id), { model_id: _, ...manual } = prices.find(item => item.model_id === row.id) ?? { model_id: null };
    const priced = prices.some(item => item.model_id === row.id);
    // protocol is what the model uses; inferred is what "auto" would give, which the provider form shows beside its choice.
    const protocol = modelProtocol(store, row as any), inferred = modelProtocol(store, row as any, { interface_type: null });
    return { id: row.id, repository_id: row.repository_id, provider_name: row.provider_name ?? null, api_url: row.api_url, model_name: row.model_name,
      // A shared model serves every project unless a super administrator restricted it (#850).
      all_projects: row.repository_id === null ? !row.restricted : null,
      key_configured: row.api_key !== null, trusted: true, version: row.version, updated_at: row.updated_at, pricing: pricingFor(store,String(row.id)),
      capabilities:modelCapabilities(store,row as any),capabilities_override:JSON.parse(String(override?.capabilities??'{}')),
      protocol: { ...protocol, inferred: { interface_type: inferred.interface_type, source: inferred.source } },
      pricing_override:priced?manual:JSON.parse(String(override?.pricing??'null')),
      pricing_source:priced?'manual':override?.pricing?'mixed':pricingFor(store,String(row.id))?'catalog':null,
      endpoints: interfaceEndpoints(String(row.api_url), protocol.interface_type) };
  });
}
const publicModel = async (store: Store, row: Row): Promise<Json> => (await publicModels(store, [row]))[0]!;
/**
 * Which projects use these models, as one query for a whole list instead of one per model. It is the same projection
 * the single-model read has always returned — the project default plus per-task overrides — deliberately without
 * roles: #230 keeps the list to the projects that reference a model, and role references are a separate contract.
 */
async function usageByModel(store: Store, user: Actor, ids: string[]): Promise<Record<string, Json[]>> {
  const usage: Record<string, Json[]> = {}, sql = store.pg.sql;
  if (!ids.length) return usage;
  const rows = await sql`SELECT p.model_id,p.repository_id,r.full_name FROM policies p JOIN repositories r ON r.id=p.repository_id
    WHERE p.model_id = ANY(${ids}::text[]) AND ${pgScope(sql, user, 'p.repository_id')}
    ORDER BY p.repository_id COLLATE "C"`;
  for (const row of rows) {
    if (row.model_id !== null) (usage[String(row.model_id)] ??= []).push({ repository_id: row.repository_id, full_name: row.full_name });
  }
  return usage;
}
/** Explicit references in current saved configurations, never historical role revisions or run snapshots. */
async function rolesUsingModel(store: Store, user: Actor, id: string): Promise<Json[]> {
  const sql = store.pg.sql;
  // A configuration that is not a schema-2 object with a list of roles references no model.
  const rows = await sql`SELECT r.id repository_id,r.full_name,role->>'role_id' role_id,role->>'name' name,role->'enabled' enabled,1 configuration_enabled
    FROM repositories r JOIN role_config_heads config ON config.repository_id=r.id
    CROSS JOIN LATERAL (SELECT CASE WHEN config.config IS JSON OBJECT THEN config.config::jsonb END AS value) parsed
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN parsed.value->'schema' = '2'::jsonb AND jsonb_typeof(parsed.value->'roles') = 'array'
      THEN parsed.value->'roles' ELSE '[]'::jsonb END) role
    WHERE role->'model_profile_ref'->>'model_id' = ${id} AND ${pgScope(sql, user, 'r.id')}
    ORDER BY r.id COLLATE "C", (role->>'role_id') COLLATE "C"`;
  const result: Json[] = rows.map(row => ({ type: 'project_role', repository_id: row.repository_id, full_name: row.full_name,
    role_id: row.role_id, name: row.name, enabled: !!row.enabled, configuration_enabled: !!row.configuration_enabled }));
  // A detail read must not bootstrap or migrate platform roles just to describe their existing model references.
  if (user.role === 'super_admin')
    for (const role of await sql`SELECT id,name,enabled FROM service_roles WHERE id='management-assistant' AND model_id=${id} ORDER BY id`)
      result.push({ type: 'service_role', repository_id: null, role_id: role.id, name: role.name, enabled: !!role.enabled });
  const [modelRow] = await sql`SELECT repository_id FROM models WHERE id=${id}`;
  if (user.role === 'super_admin' || modelRow?.repository_id && user.repositories.includes(modelRow.repository_id)) {
    for (const binding of await channelAll(store, `SELECT b.id,b.chat_id,b.enabled,c.display_name,c.chat_id AS feishu_chat_id
      FROM channel_service_bindings b LEFT JOIN channel_chats c ON c.id=b.chat_id WHERE b.model_id=? ORDER BY b.created_at,b.id`, id))
      result.push({ type: 'group_binding', repository_id: modelRow?.repository_id ?? null, role_id: binding.chat_id,
        name: binding.display_name || binding.feishu_chat_id || binding.chat_id, enabled: !!binding.enabled });
  }
  return result;
}
// Routes are appended to the URL text, so a query or fragment, even an empty "?" or "#", would swallow the route and
// leave the requested path to whoever wrote the URL. Such a URL never reached a model route, so it is refused.
function apiUrl(value: unknown): string {
  const result = text(value, 2048);
  let url: URL;
  try { url = new URL(result); } catch { return fail(400, 'invalid_api_url'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(result)) return fail(400, 'invalid_api_url');
  // A key would travel in the clear to any host but this machine; the page shows this code as "plain HTTP only for localhost".
  if (url.protocol === 'http:' && !loopbackHostname(url.hostname)) return fail(400, 'insecure_api_url', 'api_url');
  return result;
}
function modelNames(value: unknown, required = false): string[] {
  if (!Array.isArray(value) || value.length > 200 || required && !value.length) return fail(400, 'invalid_model_names');
  const names = value.map(name => text(name, 200));
  if (new Set(names).size !== names.length) return fail(400, 'duplicate_model_names');
  return names;
}
// A model added to a provider takes the provider's interface; auth_header has no form and follows the model it copies.
// Models are written in PostgreSQL (src/models/repo.ts); a response reads them back in their old SQLite row shape, and the catalog view follows once the write commits.
async function createModel(store: Store, repo: string | null, endpoint: string, key: string, name: string, provider: string | null,
  protocol: { interface_type: ModelInterfaceType | null; auth_header?: string | null }): Promise<string> {
  const sql = store.pg.sql, id = randomId();
  await sql`INSERT INTO models(id,repository_id,provider_name,api_url,model_name,api_key,version,updated_at)
    VALUES(${id},${repo},${provider},${endpoint},${name},${store.secrets.seal({value:key}, `model:${id}`)},1,${new Date()})`;
  if (protocol.interface_type || protocol.auth_header) await sql`INSERT INTO model_catalog_overrides(model_id,interface_type,auth_header)
    VALUES(${id},${protocol.interface_type},${protocol.auth_header ?? null})`;
  await changedModels(store);
  return id;
}
const savedModel = async (store: Store, id: string): Promise<Row> => {
  const sql = store.pg.sql;
  return oldShape(await sql`SELECT ${modelColumns(sql)} FROM models m WHERE m.id=${id}`)[0] as Row;
};
const savedInterface = (value: unknown) => modelInterfaceTypes.includes(value as ModelInterfaceType) ? value as ModelInterfaceType : null;
export async function models(store: Store, user: Actor, method: string, url: URL, body: Json): Promise<Json | undefined> {
  const path = url.pathname;
  if (!path.startsWith('/api/models')) return undefined;
  if(path==='/api/models/catalog'&&method==='GET'){
    const catalog=modelCatalog(store),q=(url.searchParams.get('q')??'').toLowerCase(),offset=Number(url.searchParams.get('offset')??0),limit=Number(url.searchParams.get('limit')??100);
    if(q.length>200||!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>200)fail(400,'invalid_pagination');
    const entries=catalog.snapshot().filter(e=>(e.ref+' '+e.name).toLowerCase().includes(q));
    return {catalog:catalog.status(),entries:entries.slice(offset,offset+limit),total:entries.length,next_offset:offset+limit<entries.length?offset+limit:null};
  }
  if(path==='/api/models/catalog/refresh'&&method==='POST'){superAdmin(user);fields(body,[]);return {catalog:await modelCatalog(store).refresh()};}
  const sql = store.pg.sql;
  // The models the user sees: their projects' own, and the shared ones that are not restricted or are given to one of them.
  const visible = user.role === 'super_admin' ? sql`true`
    : sql`(${pgScope(sql, user, 'm.repository_id')} OR (m.repository_id IS NULL AND (NOT m.restricted
      OR EXISTS(SELECT 1 FROM model_projects mp WHERE mp.model_id=m.id AND ${pgScope(sql, user, 'mp.repository_id')}))))`;
  if (path === '/api/models' && method === 'GET') {
    const repo = url.searchParams.get('repository_id');
    if (repo) repository(store, user, repo);
    // Models a provider edit updated together share `updated_at`; SQLite listed those in insertion order, which PostgreSQL
    // does not keep, so they follow by name.
    const rows = oldShape(await sql`SELECT ${modelColumns(sql)} FROM models m WHERE ${visible}
      ${repo ? sql`AND (m.repository_id=${repo} OR (m.repository_id IS NULL AND (NOT m.restricted OR EXISTS(SELECT 1 FROM model_projects mp WHERE mp.model_id=m.id AND mp.repository_id=${repo}))))` : sql``}
      ORDER BY m.updated_at, m.model_name COLLATE "C", m.id COLLATE "C"`) as Row[];
    const [usage, views] = await Promise.all([usageByModel(store, user, rows.map(row => String(row.id))), publicModels(store, rows)]);
    return { models: rows.map((row, index) => ({ ...views[index]!, used_by: usage[String(row.id)] ?? [] })) };
  }
  if (path === '/api/models/provider' && method === 'POST') {
    fields(body, ['repository_id','name','api_url','api_key','model_names','interface_type']);
    const repo = body.repository_id == null ? null : text(body.repository_id);
    if (repo) repository(store,user,repo); else superAdmin(user);
    // Providers are told apart by name, so one address can serve several of them, each with its own interface (#1332).
    const name = providerName(body.name), endpoint = apiUrl(body.api_url), key = text(body.api_key,32768), names = modelNames(body.model_names,true);
    const interfaceType = body.interface_type === undefined ? null : providerInterface(body.interface_type);
    const added = await store.pg.transaction(async sql => {
      await lockModelScope(sql, repo);
      if (await providerNameTaken(store,repo,name)) fail(409,'provider_name_taken');
      const ids: string[] = [];
      for (const model of names) ids.push(await createModel(store,repo,endpoint,key,model,name,{interface_type:interfaceType}));
      store.audit(user.id,'model.provider_created',ids[0]!,repo);
      return ids;
    });
    return {models:await publicModels(store,await Promise.all(added.map(id => savedModel(store,id))))};
  }
  if (path === '/api/models' && method === 'POST') {
    fields(body, ['repository_id', 'provider_name', 'api_url', 'api_key', 'model_name', 'pricing', 'key_from','catalog','capabilities','interface_type','auth_header']);
    const repo = body.repository_id == null ? null : text(body.repository_id);
    if (repo) repository(store, user, repo); else superAdmin(user);
    // key_from adds another model of the same provider: the URL, key, provider and interface come from that saved model,
    // which must belong to the same project (or both are shared), so a key never reaches a scope it was not given to.
    // Without key_from the model is a provider of its own, named by the caller or after its address host.
    let endpoint: string, key: string, inheritedProtocol: Json = {}, provider: string | null = null;
    if (body.key_from !== undefined) {
      if ([body.api_url, body.api_key, body.provider_name, body.interface_type].some(value => value !== undefined)) fail(400, 'invalid_model_source');
      const [source] = oldShape(await sql`SELECT ${modelColumns(sql)} FROM models m WHERE m.id=${text(body.key_from)} AND m.repository_id IS NOT DISTINCT FROM ${repo}`) as Row[];
      if (!source) return fail(404, 'model_not_found');
      key = source.api_key === null ? '' : String(store.secrets.open(source.api_key, `model:${source.id}`).value || '');
      if (!key) return fail(409, 'model_key_missing');
      endpoint = apiUrl(source.api_url); provider = source.provider_name ?? null;
      const [sourceOverride] = await sql`SELECT interface_type,auth_header FROM model_catalog_overrides WHERE model_id=${String(source.id)}`;
      if (sourceOverride) inheritedProtocol = {
        ...(sourceOverride.interface_type ? { interface_type: sourceOverride.interface_type } : {}),
        ...(sourceOverride.auth_header ? { auth_header: sourceOverride.auth_header } : {}),
      };
    } else { endpoint = apiUrl(body.api_url); key = text(body.api_key, 32768); if (body.provider_name !== undefined) provider = providerName(body.provider_name); }
    const id = randomId(), model = text(body.model_name);
    const pricing=body.pricing===undefined?null:validatePricing(body.pricing);
    await store.pg.transaction(async sql => {
      await lockModelScope(sql, repo);
      if (body.key_from === undefined) {
        if (provider === null) provider = await defaultProviderName(store, repo, endpoint);
        else if (await providerNameTaken(store, repo, provider)) fail(409, 'provider_name_taken');
      }
      await sql`INSERT INTO models(id,repository_id,provider_name,api_url,model_name,api_key,version,updated_at)
        VALUES(${id},${repo},${provider},${endpoint},${model},${store.secrets.seal({ value: key }, `model:${id}`)},1,${new Date()})`;
      await changedModels(store);
      await savePricing(store,id,pricing);await saveModelMetadata(store,id,{...inheritedProtocol,...body});
      store.audit(user.id, 'model.created', id, repo);
    });
    return { model: await publicModel(store,await savedModel(store,id)) };
  }
  // Where a URL sends requests under the chosen interface, or under the one "auto" infers from the URL alone (the catalog
  // also needs a model name). It needs no key, so the forms can show it while the address is typed.
  if (path === '/api/models/endpoints' && method === 'GET') {
    const endpoint = apiUrl(url.searchParams.get('api_url')), chosen = url.searchParams.get('interface_type');
    const protocol = modelProtocol(store, { api_url: endpoint, model_name: '' }, { interface_type: chosen === null ? null : providerInterface(chosen) });
    return { ...interfaceEndpoints(endpoint, protocol.interface_type), interface_type: protocol.interface_type, source: protocol.source };
  }
  // Listing and testing an unsaved model need the right to create it there. Nothing is stored and nothing is audited.
  if (['/api/models/upstream', '/api/models/test'].includes(path) && method === 'POST') {
    const test = path.endsWith('/test');
    fields(body, ['repository_id', 'api_url', 'api_key', 'interface_type', 'auth_header', ...(test ? ['model_name'] : [])]);
    const repo = body.repository_id == null ? null : text(body.repository_id);
    if (repo) repository(store, user, repo); else superAdmin(user);
    const endpoint = apiUrl(body.api_url), key = text(body.api_key, 32768);
    const modelName = test ? text(body.model_name) : '';
    const options = probeProtocol(store, body, { api_url: endpoint, model_name: modelName });
    return test ? testUpstreamModel(endpoint, key, modelName, options) : listUpstreamModels(endpoint, key, options);
  }
  const id = path.split('/')[3] || '';
  const [row] = oldShape(await sql`SELECT ${modelColumns(sql)} FROM models m WHERE m.id=${id} AND ${visible}`) as Row[];
  if (!row) return fail(404, 'model_not_found');
  if (path === `/api/models/${id}` && method === 'GET') {
    const model = await publicModel(store,row);
    if (user.role === 'super_admin' || row.repository_id && user.repositories.includes(row.repository_id)) {
      model.used_by = (await usageByModel(store, user, [id]))[id] ?? [];
      model.role_used_by = await rolesUsingModel(store, user, id);
      model.onboarding_default = user.role === 'super_admin' && row.repository_id === null
        && onboardingModel(store) === id;
    }
    return { model };
  }
  if (row.repository_id) repository(store, user, row.repository_id); else superAdmin(user);
  if (path === `/api/models/${id}/provider` && method === 'PATCH') {
    fields(body, ['versions','name','interface_type','api_url','api_key','revoke_key','model_names']);
    if (body.revoke_key !== undefined && body.revoke_key !== true) fail(400,'invalid_revoke');
    if (body.revoke_key && [body.api_key, body.api_url, body.model_names, body.name, body.interface_type].some(value => value !== undefined)) fail(400,'conflicting_credentials');
    const name = body.name === undefined ? row.provider_name ?? null : providerName(body.name);
    const interfaceType = body.interface_type === undefined ? undefined : providerInterface(body.interface_type);
    const endpoint = body.api_url === undefined ? row.api_url : apiUrl(body.api_url);
    const key = body.api_key === undefined || typeof body.api_key === 'string' && !body.api_key.trim() ? null : text(body.api_key,32768);
    const names = body.model_names === undefined ? [] : modelNames(body.model_names);
    const saved = await store.pg.transaction(async sql => {
      await lockModelScope(sql, row.repository_id);
      const members = await providerMembers(store,row.repository_id,row.provider_name ?? null), versions = body.versions;
      // Check membership and model contracts before updating the provider as one transaction.
      if (!Array.isArray(versions) || versions.length !== members.length || members.some(model => !versions.some(v => v && typeof v === 'object' && (v as Json).id === model.id && (v as Json).version === model.version))) fail(409,'version_conflict');
      if (body.name !== undefined && await providerNameTaken(store,row.repository_id,name!,row.provider_name ?? null)) fail(409,'provider_name_taken');
      if (names.some(name => members.some(model => model.model_name === name))) fail(409,'model_already_exists');
      const source = members.find(model => model.api_key !== null);
      const addKey = key || (source ? String(store.secrets.open(source.api_key,`model:${source.id}`).value || '') : '');
      if (names.length && !addKey) fail(409,'model_key_missing');
      const [inherited] = oldRows(await sql`SELECT interface_type,auth_header FROM model_catalog_overrides WHERE model_id=${String(members[0]!.id)}`) as Row[];
      const now = new Date();
      // The name and interface are provider settings, not part of a model's contract, so they leave versions alone.
      for (const model of members) {
        const sealed = body.revoke_key ? null : key ? store.secrets.seal({value:key},`model:${model.id}`) : model.api_key;
        await sql`UPDATE models SET provider_name=${name},api_url=${endpoint},api_key=${sealed},version=version+${endpoint!==model.api_url?1:0},
          updated_at=${now} WHERE id=${String(model.id)}`;
        if (interfaceType !== undefined) await saveProviderInterface(store,String(model.id),interfaceType);
      }
      const added: string[] = [];
      for (const model of names) added.push(await createModel(store,row.repository_id,endpoint,addKey,model,name,
        {interface_type:interfaceType !== undefined ? interfaceType : savedInterface(inherited?.interface_type),auth_header:inherited?.auth_header}));
      await changedModels(store);
      store.audit(user.id,body.revoke_key?'model.provider_key_revoked':'model.provider_updated',id,row.repository_id);
      return [...members.map(model => String(model.id)),...added];
    });
    return {models:await publicModels(store,await Promise.all(saved.map(model => savedModel(store,model))))};
  }
  if (path === `/api/models/${id}` && method === 'DELETE') {
    fields(body, []);
    // One transaction deletes the model (its price, grants and catalog choice go with it) and clears the project and
    // service role references. A writer of such a reference holds the model (holdModel) under its project's lock, so the
    // projects already using it are locked before the model: a writer that held it first has committed when the clear
    // reads, one that comes later finds no model.
    const cleared = await store.pg.transaction(async sql => {
      for (const { repository_id } of await sql`SELECT repository_id FROM policies WHERE model_id=${id} ORDER BY repository_id`)
        await lockProjectConfiguration(sql, repository_id);
      if (!(await sql`DELETE FROM models WHERE id=${id} RETURNING id`).length) return fail(404, 'model_not_found');
      const cleared = await clearPolicyModels(store, [id]);
      await clearServiceRoleModels(store, [id], user.id);
      await clearConsolidationModels(store, [id], user.id);
      // The wizard's default shared model is a settings pointer, not a foreign key: it goes with the model. The wizard
      // holds the model while it saves the pointer, so one saved first is removed here and a later one finds no model.
      await store.settings.remove('onboarding.model', value => value === id);
      // Group bindings and the nightly consolidation settings that chose it lose it here too.
      await clearBindingModels(store, [id], user.id);
      await changedModels(store);
      await releaseModel(store, id, user.id);
      store.audit(user.id, 'model.deleted', id, row.repository_id);
      return cleared;
    });
    return { ok: true, cleared_repository_ids: cleared };
  }
  if (path === `/api/models/${id}` && method === 'PATCH') {
    // The address and interface are provider settings (#1332): they change through /provider for every member at once,
    // so a provider never holds two addresses or two interfaces.
    fields(body, ['api_key', 'model_name', 'version', 'pricing','catalog','capabilities','auth_header']);
    if (body.version !== row.version) fail(409, 'version_conflict');
    const model = body.model_name === undefined ? row.model_name : text(body.model_name);
    const pricing=body.pricing===undefined?undefined:validatePricing(body.pricing);
    const key = body.api_key === undefined || typeof body.api_key === 'string' && !body.api_key.trim() ? row.api_key : store.secrets.seal({ value: text(body.api_key, 32768) }, `model:${id}`);
    await store.pg.transaction(async sql => {
      const changed = await sql`UPDATE models SET model_name=${model},api_key=${key},version=version+${model!==row.model_name?1:0},updated_at=${new Date()}
        WHERE id=${id} AND version=${row.version}`;
      if (!changed.count) fail(409, 'version_conflict');
      await changedModels(store, 'models');
      if(pricing!==undefined)await savePricing(store,id,pricing);
      if(body.catalog!==undefined||body.capabilities!==undefined||body.auth_header!==undefined)await saveModelMetadata(store,id,body);
      store.audit(user.id, 'model.updated', id, row.repository_id);
    });
    return { model: await publicModel(store,await savedModel(store,id)) };
  }
  // Draft connection tests reuse the saved key under the same edit authorization, without writing configuration.
  if ([`/api/models/${id}/upstream`, `/api/models/${id}/test`].includes(path) && method === 'POST') {
    const test = path.endsWith('/test');
    fields(body, ['api_url','api_key','version','interface_type','auth_header', ...(test ? ['model_name'] : [])]);
    if (test && Object.keys(body).length && body.version === undefined) fail(400,'model_version_required');
    if (body.version !== undefined && body.version !== row.version) fail(409,'version_conflict');
    const key = typeof body.api_key === 'string' && body.api_key.trim() ? text(body.api_key,32768) : row.api_key === null ? '' : String(store.secrets.open(row.api_key, `model:${id}`).value || '');
    if (!key) return fail(409, 'model_key_missing');
    // A URL saved before the query/fragment rule is checked again rather than probed as written.
    const endpoint = apiUrl(body.api_url !== undefined ? body.api_url : row.api_url);
    const modelName = body.model_name === undefined ? String(row.model_name) : text(body.model_name);
    const options = probeProtocol(store, body, { id, api_url: endpoint, model_name: modelName });
    store.audit(user.id, test ? 'model.tested' : 'model.upstream_listed', id, row.repository_id);
    if (!test) return listUpstreamModels(endpoint, key, options);
    const probeResult = await testUpstreamModel(endpoint, key, modelName, options);
    if (body.api_url === undefined && body.api_key === undefined && body.model_name === undefined && body.interface_type === undefined && body.auth_header === undefined) {
      await recordModelProbeResult(store, row, probeResult);
    }
    return probeResult;
  }
  if (path === `/api/models/${id}/credentials/revoke` && method === 'POST') {
    fields(body, []);
    await store.pg.transaction(async sql => {
      await sql`UPDATE models SET api_key=NULL,updated_at=${new Date()} WHERE id=${id}`;
      await changedModels(store, 'models');
      store.audit(user.id, 'model.key_revoked', id, row.repository_id);
    });
    return { model: await publicModel(store,await savedModel(store,id)) };
  }
  // A shared model serves every project unless restricted (#850): a list restricts it to those projects, null lifts that.
  if (path === `/api/models/${id}/projects` && method === 'PUT') {
    superAdmin(user); fields(body, ['repository_ids']);
    if (row.repository_id || body.repository_ids !== null && !Array.isArray(body.repository_ids)) return fail(400, 'shared_model_required');
    const ids = Array.isArray(body.repository_ids) ? [...new Set(body.repository_ids.map(value => text(value)))] : [];
    ids.forEach(repo => repository(store, user, repo));
    await store.pg.transaction(async sql => {
      if (!(await sql`UPDATE models SET restricted=${body.repository_ids !== null} WHERE id=${id} RETURNING id`).length) fail(404, 'model_not_found');
      await sql`DELETE FROM model_projects WHERE model_id=${id}`;
      if (ids.length) await sql`INSERT INTO model_projects ${sql(ids.map(repo => ({ model_id: id, repository_id: repo })))}`;
      await changedModels(store, 'models', 'model_projects');
      store.audit(user.id, body.repository_ids === null ? 'model.sharing_all_projects' : 'model.sharing_updated', id);
    });
    return { ok: true, all_projects: body.repository_ids === null };
  }
  return undefined;
}
