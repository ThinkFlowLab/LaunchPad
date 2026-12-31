import { oldRows } from '../tasks/repo/shape.js';
import { onboardingSharedModel } from '../onboarding/settings.js';
import type { Store, Row } from '../storage/database.js';
import { modelServes } from '../models/sharing.js';
import { fail, fields, object, randomId, text, type Json } from '../core/security.js';
import { stop } from '../agent/common.js';
import { openModel } from '../agent/model.js';
import { permissionItems, fullPermissions, normalizePermissions, type RolePermissions } from '../roles/permissions.js';
import { releaseConsolidationModels } from '../memory/consolidation-storage.js';
import { defaultServiceRoleSkillSlugs } from '../roles/builtin-bundles.js';
import { effectiveServiceRoleSkillSlugs, parseStoredServiceSkillIds, serviceSkillCatalog, validateServiceSkillBundleIds, validateServiceSkillIds } from './skills.js';
import { holdModel, readModel } from '../models/repo.js';
import { modelCatalog } from '../models/catalog.js';
import { channelRun } from '../channels/repo.js';
import { channelGet } from '../channels/repo.js';
import { serviceRoleDirectory, serviceRolesChanged } from './view.js';

// Platform assistant outside project work: the console/personal management assistant (#1249).
// Group chat assistants now store their model, prompt and harness directly on each group binding (channel_service_bindings);
// legacy rows in service_roles are preserved read-only so upgraded bindings keep their authorization fence and historical usage.
// Project work roles (Manager, Dev, QA ...) stay in each project's role configuration.
export const managementAssistant = 'management-assistant';
export const repositoryAssistant = 'repository-assistant';
export const groupAssistant = 'group-assistant';
export const defaultGroupAssistantPrompt = '查询 GitHub Issue 和 PR、解释代码仓；能否写入和派活由本群的权限配置决定。';

const now = () => new Date().toISOString();
/** The backends a service assistant may run on: only Pi (#1337), for the management assistant and every group binding. A
 * request naming another backend is refused; the field is still accepted with `pi` so older clients can save. */
export const serviceHarnesses: readonly string[] = ['pi'];
export const serviceItems = permissionItems;
/** What the repository assistant granted before #849; bindings migrated from it read as the read level. */
export const repositoryAssistantPermissions: RolePermissions = normalizePermissions({ github: 'read' });
const managementBuiltin = {
  id: managementAssistant,
  name: '管理助手',
  permissions: fullPermissions(),
  responsibility: '控制台管理对话和个人私聊使用的助手。使用统一权限机制，固定允许全部已接入能力，实际操作仍受当前用户有效授权和项目范围约束。',
};
// Only the original seeded wording changes. Maintainers' own prompts and responsibilities keep their bytes.
const retiredResponsibility = '群聊默认推荐的助手：查询 GitHub Issue 和 PR、解释代码仓，不给工作角色派活。';
const migratedResponsibility = '群聊默认推荐的助手：查询 GitHub Issue 和 PR、解释代码仓；能否写入和派活由本群的权限档位决定。';

export async function prepareServiceRoles(store: Store): Promise<void> {
  const time = now(), permissions = JSON.stringify(managementBuiltin.permissions);
  await store.pg.transaction(async sql => {
    await sql`INSERT INTO service_roles(id,builtin,name,responsibility,model_id,permissions,created_at,updated_at)
      VALUES(${managementBuiltin.id},1,${managementBuiltin.name},${managementBuiltin.responsibility},${defaultSharedModel(store)},
        ${permissions},${time},${time}) ON CONFLICT DO NOTHING`;
    const responsibility = await sql`UPDATE service_roles SET responsibility=${migratedResponsibility},revision=revision+1,updated_at=${time}
      WHERE id=${repositoryAssistant} AND responsibility=${retiredResponsibility} RETURNING id`;
    const canonical = await sql`UPDATE service_roles SET permissions=${permissions},revision=revision+1,updated_at=${time}
      WHERE id=${managementAssistant} AND (permissions IS NULL OR permissions='') RETURNING id`;
    const native = await sql`UPDATE service_roles SET harness='pi',revision=revision+1,updated_at=${time}
      WHERE harness='native' RETURNING id`;
    if (responsibility.count || canonical.count || native.count) await store.pg.afterCommit(() => {
      if (responsibility.count) store.audit('system','service_role.responsibility_migrated',repositoryAssistant);
      if (canonical.count) store.audit('system','service_role.permissions_migrated',managementAssistant);
      for (const row of native) store.audit('migration:1257','service_role.native_retired',row.id);
    });
  });
}

export function defaultSharedModel(store: Store): string | null {
  return onboardingSharedModel(store);
}
/**
 * The management assistant takes the wizard's default shared model when it has none, in the caller's transaction
 * (the one saving `onboarding.model`).
 */
export async function adoptDefaultModel(store: Store, modelId: string, userId: string): Promise<void> {
  await store.pg.transaction(async sql => {
    const saved = await sql`UPDATE service_roles SET model_id=${modelId},revision=revision+1,updated_at=${now()}
      WHERE id=${managementAssistant} AND model_id IS NULL`;
    if (!saved.count) return;
    await serviceRolesChanged(store, [managementAssistant]);
    store.audit(userId, 'service_role.model_adopted', managementAssistant);
  });
}
/** The nightly consolidation settings lose a deleted model, in its deletion's transaction; group bindings follow with `clearBindingModels`. */
export async function releaseModel(store: Store, modelId: string, userId: string): Promise<void> {
  await releaseConsolidationModels(store, [modelId], userId);
}

/**
 * Group bindings of removed models lose their model, with a new revision, like a binding saved without one: in the
 * transaction deleting the models, after their rows are gone (a binding save holds its model, src/models/repo.ts).
 */
export async function clearBindingModels(store: Store, modelIds: string[], userId: string): Promise<void> {
  if (!modelIds.length) return;
  const cleared = (await channelRun(store, 'UPDATE channel_service_bindings SET model_id=NULL,revision=revision+1,updated_at=? WHERE model_id=ANY(?::text[]) RETURNING id', Date.now(), modelIds)).rows;
  for (const row of cleared) store.audit(userId, 'channel.service_binding.model_cleared', row.id);
}

/** A service role as its in-memory view holds it (src/service-roles/view.ts), for synchronous permission checks. */
export function serviceRole(store: Store, id: string): Row | undefined {
  const row=serviceRoleDirectory(store).role(id);
  return row ? {...row,permissions:JSON.stringify(id===managementAssistant?fullPermissions():normalizePermissions(JSON.parse(String(row.permissions??'{}')),true))} : undefined;
}
export async function readServiceRole(store: Store, id: string): Promise<Row | undefined> {
  const [row] = oldRows(await store.pg.sql`SELECT * FROM service_roles WHERE id=${id}`);
  return row ? {...row,permissions:JSON.stringify(id===managementAssistant?fullPermissions():normalizePermissions(JSON.parse(String(row.permissions??'{}')),true))} : undefined;
}
/** Whether a model serves a project (see models/sharing.ts): the group model rule reads it for every project in scope. */
export { modelServes };
/** The projects (id and full name) among `projects` a model may not serve, in their order. */
export function modelGaps(store: Store, modelId: string, projects: string[]): { id: string; full_name: string }[] {
  const model = modelCatalog(store).model(modelId);
  return projects.filter(project => !model || !modelServes(store, model, project))
    .map(id => ({ id, full_name: store.directory.project(id)?.full_name ?? id }));
}
/** A group binding's model for one turn (#1249): the model stored on the binding, available to every project in the group's scope.
 * When it is not configured or not authorized, the turn stops naming the projects; it never switches to another model. */
export function groupBindingModel(store: Store, binding: Row, projects: string[]) {
  const row = binding.model_id ? modelCatalog(store).model(String(binding.model_id)) : undefined;
  if (!row?.api_key) return stop('channel_service_model_not_configured', 'waiting_configuration', '本群聊助手尚未配置可用的模型，请维护人在控制台「个人设置 → 我的飞书」为本群选择模型；不会改用其他模型。');
  const gaps = modelGaps(store, row.id, projects);
  if (gaps.length) return stop('channel_service_model_unavailable', 'waiting_configuration', `模型「${row.model_name}」没有授权给 ${gaps.map(p => p.full_name).join('、')}；不会改用其他模型。`);
  return openModel(store, row);
}
/** The management assistant's own shared model, opened for one run. Without one the run stops; it never borrows a project's model. */
export async function serviceRoleModel(store: Store, id: string) {
  const role = await readServiceRole(store, id);
  if (!role?.enabled) return stop('service_role_unavailable', 'waiting_configuration', `管理助手 ${id} 不存在或已停用。`);
  const found = role.model_id ? await readModel(store.pg.sql, String(role.model_id)) : undefined;
  const row = found?.repository_id === null ? found : undefined;
  if (!row?.api_key) return stop('service_role_model_not_configured', 'waiting_configuration', `管理助手「${role.name}」尚未配置可用的共享模型，请超级管理员在「系统设置 → 平台助手与记忆」中选择；不会改用其他模型。`);
  return openModel(store, row);
}
/** A role's model usage: one pass over its requests (`model_request_service_role`), the costs grouped by currency. */
export async function serviceRoleUsage(store: Store, id: string): Promise<Json> {
  const sql = store.pg.sql;
  const [[total], costs] = await Promise.all([
    sql`SELECT count(*)::int AS requests, sum(input_tokens)::bigint AS input_tokens, sum(output_tokens)::bigint AS output_tokens,
      sum(cached_input_tokens)::bigint AS cached_input_tokens,
      count(*) FILTER (WHERE finished_at IS NULL OR input_tokens IS NULL OR output_tokens IS NULL)::int AS usage_missing_requests,
      count(*) FILTER (WHERE cost IS NULL)::int AS unpriced_requests, max(requested_at) AS last_requested_at
      FROM model_requests WHERE service_role_id=${id}`,
    sql`SELECT currency, sum(cost) AS amount FROM model_requests WHERE service_role_id=${id} AND cost IS NOT NULL GROUP BY currency ORDER BY currency COLLATE "C"`,
  ]);
  return { requests: total!.requests, input_tokens: total!.input_tokens, output_tokens: total!.output_tokens, cached_input_tokens: total!.cached_input_tokens,
    usage_missing_requests: total!.usage_missing_requests, unpriced_requests: total!.unpriced_requests,
    last_requested_at: total!.last_requested_at ? (total!.last_requested_at as Date).toISOString() : null,
    costs: costs.map(row => ({ currency: row.currency, amount: row.amount })) as Json[] };
}
export async function serviceRoleView(store: Store, row: Row): Promise<Json> {
  const [model] = row.model_id ? await store.pg.sql`SELECT id,provider_name,model_name,api_url,api_key IS NOT NULL AS key_configured,repository_id FROM models
    WHERE id=${String(row.model_id)}` : [];
  const skillIds = parseStoredServiceSkillIds(row.skill_ids, row.skill_bundle_ids);
  const defaultSkills = defaultServiceRoleSkillSlugs(String(row.id));
  return { id: row.id, builtin: !!row.builtin, enabled: !!row.enabled, name: row.name, responsibility: row.responsibility, prompt: row.prompt,
    harness: row.harness??'pi',
    skill_ids: skillIds,
    effective_skill_ids: effectiveServiceRoleSkillSlugs(skillIds, String(row.id)),
    default_skill_ids: defaultSkills,
    project: row.project_id ? { id: row.project_id, full_name: store.directory.project(String(row.project_id))?.full_name ?? row.project_id } : null,
    model_id: row.model_id, model: model ? { id: model.id, provider_name: model.provider_name ?? null, model_name: model.model_name, api_url: model.api_url, key_configured: !!model.key_configured, project_id: model.repository_id ?? null } : null,
    ...(row.id === managementAssistant ? { permissions: fullPermissions() } : {}), permissions_fixed: row.id===managementAssistant,
    revision: row.revision, created_at: row.created_at, updated_at: row.updated_at, usage: await serviceRoleUsage(store, String(row.id)) };
}

function optionalText(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) return fail(400, 'invalid_field');
  return value.trim();
}
/** A global template uses a shared model; a project's role may also use that project's own model or a shared one it is
 * authorized to. */
function roleModel(store: Store, value: unknown, project: string | null): string | null {
  if (value === null) return null;
  const id = text(value, 128), model = modelCatalog(store).model(id);
  if (!project) { if (model?.repository_id !== null) fail(400, 'shared_model_required', 'model_id'); }
  else if (!model || !modelServes(store, model, project)) fail(400, 'project_model_required', 'model_id');
  return id;
}
// Accept legacy budget and skill_bundle_ids payloads for older clients; definition normalizes skills into direct skill_ids.
const editable = ['name', 'responsibility', 'prompt', 'model_id', 'permissions', 'budget', 'enabled', 'harness', 'skill_ids', 'skill_bundle_ids'];
/** Field values for an insert or update; `current` is the stored row when editing. */
function definition(store: Store, input: Json, current?: Row, project?: string | null) {
  if(input.harness!==undefined&&!serviceHarnesses.includes(String(input.harness)))fail(400,'unknown_role_harness','harness');
  const builtin = !!current?.builtin, fixed = current?.id === managementAssistant;
  if (input.permissions !== undefined && fixed) {
    const given=object(input.permissions),full=fullPermissions();
    if(Object.keys(given).length!==Object.keys(full).length||Object.entries(full).some(([key,mode])=>given[key]!==mode))fail(400,'service_role_permissions_fixed','permissions');
  }
  // A group's permissions are set on its binding; a role edit can no longer change what any group may do.
  if (input.permissions !== undefined && !fixed) fail(400, 'service_role_permissions_moved', 'permissions');
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') fail(400, 'invalid_field', 'enabled');
  if (builtin && input.enabled === false) fail(409, 'builtin_service_role_required', 'enabled');
  if (input.skill_ids !== undefined && input.skill_bundle_ids !== undefined) fail(400, 'invalid_skills', 'skill_ids');
  const skillIds = input.skill_ids !== undefined
    ? validateServiceSkillIds(input.skill_ids, 'skill_ids')
    : input.skill_bundle_ids !== undefined
      ? validateServiceSkillBundleIds(input.skill_bundle_ids, 'skill_bundle_ids')
      : parseStoredServiceSkillIds(current?.skill_ids, current?.skill_bundle_ids);
  return {
    name: input.name !== undefined ? text(input.name, 80) : current?.name ?? fail(400, 'invalid_field', 'name'),
    responsibility: input.responsibility !== undefined ? optionalText(input.responsibility, 2000) : current?.responsibility ?? '',
    prompt: input.prompt !== undefined ? optionalText(input.prompt, 32000) : current?.prompt ?? '',
    model_id: input.model_id !== undefined ? roleModel(store, input.model_id, current ? current.project_id ?? null : project ?? null) : current?.model_id ?? null,
    // Kept as they were: only bindings migrated before #849 read them, once. New roles carry none.
    permissions: fixed ? JSON.stringify(fullPermissions()) : current?.permissions ?? null,
    harness: input.harness??current?.harness??'pi',
    skill_ids: skillIds === null ? null : JSON.stringify(skillIds),
    skill_bundle_ids: null,
    budget: null,
    enabled: input.enabled !== undefined ? (input.enabled ? 1 : 0) : current?.enabled ?? 1,
  };
}
function revisionOf(input: Json): number {
  if (!Number.isSafeInteger(input.expected_revision)) fail(400, 'expected_revision_required', 'expected_revision');
  return input.expected_revision as number;
}

/** Super administrators maintain the global templates, project administrators the roles of their projects (the caller checks
 * who); every change checks the expected revision and leaves an audit record. A role's project never changes. */
export async function createServiceRole(store: Store, userId: string, input: Json, project: string | null = null): Promise<Json> {
  fields(input, [...editable, 'project_id']);
  const id = 'custom-' + randomId().slice(0, 12), value = definition(store, input, undefined, project), time = now();
  return store.pg.transaction(async sql => {
    // The chosen model is held until this commits (src/models/repo.ts): a deletion that came first leaves none to choose.
    if (value.model_id && !await holdModel(sql, value.model_id)) fail(400, project ? 'project_model_required' : 'shared_model_required', 'model_id');
    const [saved] = oldRows(await sql`INSERT INTO service_roles ${sql({...value,id,project_id:project,created_at:time,updated_at:time})} RETURNING *`);
    await serviceRolesChanged(store, [id]);
    store.audit(userId, 'service_role.created', id, project);
    return serviceRoleView(store, saved!);
  });
}

export async function updateServiceRole(store: Store, userId: string, id: string, input: Json, modelCheck?: (role: Row, model: string) => void): Promise<Json> {
  fields(input, [...editable, 'expected_revision']);
  const expected = revisionOf(input);
  return store.pg.transaction(async sql => {
    const [current] = oldRows(await sql`SELECT * FROM service_roles WHERE id=${id} FOR UPDATE`);
    if (!current) return fail(404, 'service_role_not_found');
    if (current.revision !== expected) return fail(409, 'service_role_revision_conflict', 'expected_revision');
    const value = definition(store, input, current);
    if (value.model_id && value.model_id !== current.model_id) {
      modelCheck?.(current, value.model_id);
      if (!await holdModel(sql, value.model_id)) fail(400, current.project_id ? 'project_model_required' : 'shared_model_required', 'model_id');
    }
    const [saved] = oldRows(await sql`UPDATE service_roles SET ${sql(value)},revision=revision+1,updated_at=${now()}
      WHERE id=${id} RETURNING *`);
    await serviceRolesChanged(store, [id]);
    store.audit(userId, 'service_role.updated', id, typeof current.project_id === 'string' ? current.project_id : null);
    return serviceRoleView(store, saved!);
  });
}

export async function deleteServiceRole(store: Store, userId: string, id: string, input: Json): Promise<Json> {
  fields(input, ['expected_revision']);
  const expected = revisionOf(input);
  return store.pg.transaction(async sql => {
    const [current] = oldRows(await sql`SELECT * FROM service_roles WHERE id=${id} FOR UPDATE`);
    if (!current) return fail(404, 'service_role_not_found');
    if (current.builtin) return fail(409, 'builtin_service_role_required');
    if (current.revision !== expected) return fail(409, 'service_role_revision_conflict', 'expected_revision');
    if ((await channelGet(store, 'SELECT 1 FROM channel_service_bindings WHERE service_role_id=? AND enabled=1', id))) return fail(409, 'service_role_in_use');
    await sql`DELETE FROM service_roles WHERE id=${id}`;
    await serviceRolesChanged(store, [id]);
    store.audit(userId, 'service_role.deleted', id, typeof current.project_id === 'string' ? current.project_id : null);
    return { ok: true, id };
  });
}

/** Only the singleton platform management assistant is exposed here (#1249); group assistants live on channel_service_bindings. */
export async function listServiceRoles(store: Store): Promise<Json> {
  const role = await readServiceRole(store, managementAssistant);
  return { service_roles: role ? [await serviceRoleView(store, role)] : [], permission_items: serviceItems, skills: serviceSkillCatalog() as unknown as Json };
}
