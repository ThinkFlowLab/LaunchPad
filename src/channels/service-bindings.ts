import type { Store, Row } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import { assertCurrent, authorize, changeAuthority, confineActor, confinedTenants, effectiveRepositories, holdsInTenant, listEffectiveProjectAccess, narrowActor, resolvePrincipalActor, restrictActor, revision, type ActorContext } from '../identity/authorization.js';
import { githubProof } from '../identity/github.js';
import type { DirectoryGrant } from '../identity/directory.js';
import { digest, fail, fields, HttpError, object, randomId, text, type Json } from '../core/security.js';
import { defaultGroupAssistantPrompt, defaultSharedModel, groupAssistant, managementAssistant, modelGaps, modelServes, readServiceRole, repositoryAssistant, serviceHarnesses, serviceRole } from '../service-roles/roles.js';
import { defaultServiceRoleSkillSlugs } from '../roles/builtin-bundles.js';
import { parseStoredServiceSkillIds, serviceSkillCatalog, validateServiceSkillBundleIds, validateServiceSkillIds } from '../service-roles/skills.js';
import { githubResources, githubWriteTier, groupPermissionItems, groupTaskModes, normalizePermissions, permissionItems, permitsManagement, retiredPermissionItems, serviceCapabilities, tierFromTasksOnly, updatePermissions, validPermissionInput, type RolePermissions } from '../roles/permissions.js';
import { githubWriteTierOptions } from '../roles/catalog.js';
import { isCeiling, lowestTier, projectCeilings, covers, writeLevel, ceilingTitles, ceilingScopes, type Ceiling, type WriteTier } from '../projects/ceiling.js';
import { commands } from '../management/catalog.js';
import { requestedWrites } from '../tasks/grants.js';
import { BOARD_MANAGEMENT_COMMAND_SET, BOARD_MANAGEMENT_QUERY_SET } from '../public-board/management.js';
import { AUDIENCE_FAILURE_BACKOFF_MS, type ChannelEmployees } from './employees.js';
import type { ChannelEvent } from './types.js';
import { applicationOrganizationsView, applicationTenants, applicationVisible, tenantName } from './applications.js';
import { chatProfile } from './profiles.js';
import { clearChatTopicSummaries } from './ledger.js';
import { deleteConsolidationScope } from '../memory/consolidation-storage.js';
import { isVerifiedKeyTarget, resolveAssistantSshTargets, sshAccess, toAssistantSshTarget, type ResolvedAssistantSshTarget } from '../projects/ssh-access.js';
import { searchServiceUrl } from '../service-roles/web-search.js';
import { webReadService } from '../service-roles/web-read.js';
import { changedModels, holdModel } from '../models/repo.js';
import { modelCatalog } from '../models/catalog.js';
import { oldRows } from '../tasks/repo/shape.js';
import { channelAll, channelGet, channelRun, channelTransaction, lockChannelKey } from './repo.js';
import { clusterSql } from '../cluster/repo.js';
import { sshTargetView } from '../projects/ssh-view.js';

// A group binding owns one project scope (a whole organization or chosen repositories), the group's own permission level,
// and its assistant configuration: model, prompt and Agent harness (#849, #1206, #1249). The scope is held as scoped_grants
// of a principal owned by the binding; each grant names the maintainer who granted it. At run time a group can use a project
// only while the binding's level and that grantor's own current authority both still allow it; GitHub writes are further
// limited by what the App installation grants. Speakers are not checked: the console configuration alone decides what the
// group may do, for every member alike.
// The first configurer owns the binding (owner_id); configured_by is whoever changed it last. Only the owner, organization
// admins of every tenant in its scope and platform administrators change or disable it (#424).

/** Bot replies of a binding are scoped to it in the local ledger, so another binding or project never reads them back. */
export const bindingScope = (id: string) => 'binding:' + id;
const participations = ['mentions', 'questions', 'all'];
const sshTargetIdPattern = /^[a-f0-9]{48}$/;
const candidateBatchSize = 4;
const terminal = (error: unknown) => error instanceof HttpError && error.status < 500;
/** Parses stored JSON array of SSH target IDs on a group binding, ignoring malformed or duplicate entries. */
export function parseStoredSshTargetIds(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((id): id is string => typeof id === 'string' && sshTargetIdPattern.test(id)))];
  } catch {
    return [];
  }
}
function optionalText(value: unknown, max: number, field: string): string {
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) return fail(400, 'invalid_field', field);
  return value.trim();
}

/**
 * The permission levels a binding offers (#849), as items of the shared permission catalog. Each level adds to the
 * previous one: read is GitHub reads plus the conversation tools every group has; diagnose adds creating tasks through the
 * Manager while the group itself still writes nothing on GitHub (#195), so the tasks it dispatches may only report; comment
 * adds github_write on Issues and pull requests (comments, labels, assignees, new Issues) and on Actions (starting a
 * workflow, #1072); dispatch adds creating tasks through the Manager and updating or cancelling this group's tasks.
 * Contents write, and so merging from the group, is only available as an individual item (custom).
 */
export const bindingLevels = ['read', 'diagnose', 'comment', 'dispatch'] as const;
export type BindingLevel = typeof bindingLevels[number] | 'custom';
export const bindingGithubLevels = ['read', 'comment'] as const;
export type BindingGithubLevel = typeof bindingGithubLevels[number] | 'custom';
export function githubLevelPermissions(level: typeof bindingGithubLevels[number]): RolePermissions {
  return {
    github_issues: level === 'comment' ? 'write' : 'read',
    github_pull_requests: level === 'comment' ? 'write' : 'read',
    github_actions: level === 'comment' ? 'write' : 'read',
    github_contents: 'read',
    github_checks: 'read',
    github_statuses: 'read',
  };
}
/** The GitHub permission preset a set of items equals on the 6 GitHub resources, or custom (#1206). */
export function bindingGithubLevel(value: RolePermissions): BindingGithubLevel {
  const p = normalizePermissions(value, true);
  // Saved on the ladder (#1540): the old presets were read and every Issue/PR/Actions write (issue now).
  if (isCeiling(p.github_write)) return p.github_write === 'read' ? 'read' : p.github_write === 'issue' ? 'comment' : 'custom';
  if (Object.keys(p).some(key => githubResources.some(resource => key.startsWith('legacy_' + resource + '_')))) return 'custom';
  return bindingGithubLevels.find(level => {
    const preset = githubLevelPermissions(level);
    return Object.entries(preset).every(([key, mode]) => p[key] === mode);
  }) ?? 'custom';
}
/** The levels a binding saved before the ladder could be (#849): the old combined presets, still read for those rows. */
const legacyLevels = ['read', 'comment', 'dispatch'] as const;
export function levelPermissions(level: typeof legacyLevels[number]): RolePermissions {
  const p = normalizePermissions({ github: 'read' }, true);
  p.project_memory = 'read';
  if (level !== 'read') { p.github_issues = 'write'; p.github_pull_requests = 'write'; p.github_actions = 'write'; }
  if (level === 'dispatch') { p.delegation = 'allow'; p.project_tasks = 'create'; }
  return p;
}
/**
 * A binding saved since the ladder (#1540): GitHub reads on every resource, the conversation tools every group has, its
 * GitHub write tier and its project task mode (creating tasks goes with create and write).
 */
export function tierPermissions(tier: WriteTier, tasks: typeof groupTaskModes[number] = 'none'): RolePermissions {
  const p = normalizePermissions({ github: 'read' }, true);
  p.project_memory = 'read'; p.github_write = tier; p.project_tasks = tasks;
  p.delegation = tasks === 'create' || tasks === 'write' ? 'allow' : 'deny';
  return p;
}
/**
 * What a group holds in one project (#1540, #195): its own tier, that project's capability ceiling, and the lower of the two.
 * The lower one is what the group's own writes use there and what the tasks it dispatches there may be given.
 */
export function groupRepositoryTiers(permissions: RolePermissions, ceiling: Ceiling): { own: WriteTier; ceiling: Ceiling; tier: WriteTier } {
  const own = githubWriteTier(permissions, 'assistant');
  return { own, ceiling, tier: lowestTier([own, ceiling]) };
}
/** The tier a group writes at in one project (#1540): its own, capped by the project's capability ceiling. Its tasks are capped the same way. */
export const groupRepositoryTier = (permissions: RolePermissions, ceiling: Ceiling): WriteTier => groupRepositoryTiers(permissions, ceiling).tier;
/** What an old combined level means on the ladder (#1540): comment wrote every Issue and PR, dispatch created tasks too. */
export const levelTiers: Record<typeof bindingLevels[number], [WriteTier, typeof groupTaskModes[number]]> = {
  read: ['read', 'none'], diagnose: ['read', 'create'], comment: ['issue', 'none'], dispatch: ['develop', 'create'],
};
/**
 * The audit text of a binding's save (#1540): the binding, then each of its GitHub write tier, task mode and scope kind as
 * `before -> after` when it changed (before is `-` for a new binding), so a change of what a group may do can be read back.
 */
export function bindingChange(binding: string, before: RolePermissions | null, after: RolePermissions, beforeScope: string | null, afterScope: string): string {
  const parts: [string, string, string][] = [
    ['github_write', before ? githubWriteTier(before, 'assistant') : '-', githubWriteTier(after, 'assistant')],
    ['project_tasks', before ? bindingTaskMode(normalizePermissions(before, true)) ?? 'none' : '-', bindingTaskMode(normalizePermissions(after, true)) ?? 'none'],
    ['scope', beforeScope ?? '-', afterScope],
  ];
  const changed = parts.filter(([, from, to]) => from !== to).map(([name, from, to]) => `${name} ${from} -> ${to}`);
  return changed.length ? `${binding}: ${changed.join(', ')}` : binding;
}
/** The level a set of items equals exactly, or custom: a binding never reads as a level wider or narrower than it is. */
export function bindingLevel(value: RolePermissions): BindingLevel {
  const p = normalizePermissions(value, true);
  if (isCeiling(p.github_write)) return bindingLevels.find(level => { const preset = tierPermissions(...levelTiers[level]); return [...permissionItems.map(item => item.id), 'github_write'].every(id => p[id] === preset[id]); }) ?? 'custom';
  if (Object.keys(p).some(key => key.startsWith('legacy_'))) return 'custom';
  return legacyLevels.find(level => { const preset = levelPermissions(level); return permissionItems.every(item => p[item.id] === preset[item.id]); }) ?? 'custom';
}
/** The stored form: normalized like a service role's items, so a migrated binding keeps the authorization fence it had. */
const stored = (p: RolePermissions) => JSON.stringify(normalizePermissions(p, true));
/** Preserve the pre-#1206 fence slot for untouched existing bindings whose stored JSON still carries retired
 * computer/browser (or legacy_repository/legacy_commands) keys, so upgrading never breaks active turns, visible group
 * history, attachments, or running assistant computers. Saving a binding after #1206 increments binding.revision and
 * writes only active items, rotating the fence normally. */
function fencePermissions(binding: Row): string {
  const raw: RolePermissions | null = binding.permissions ? JSON.parse(String(binding.permissions)) : null;
  if (raw && Object.hasOwn(raw, 'computer')) {
    const { playbooks: _playbooks, ...active } = raw;
    const base = Object.fromEntries(permissionItems.map(item => [item.id, item.modes[0]!])) as RolePermissions;
    const slot: RolePermissions = { computer: 'deny', browser: 'deny', ...base, ...active };
    if (!Object.hasOwn(raw, 'browser') && (slot.computer === 'allow' || slot.computer === 'custom' && slot.legacy_commands === 'allow')) slot.browser = 'allow';
    if (slot.github_actions === 'write') slot.github_actions = 'read';
    return JSON.stringify(slot);
  }
  const items = bindingPermissions(binding);
  return stored(items.github_actions === 'write' ? { ...items, github_actions: 'read' } : items);
}
/** Older advanced bindings could grant task creation (delegation) independently of task visibility and control.
 * Keep those exact grants until the owner explicitly selects one of the four task modes. */
function bindingTaskMode(p: RolePermissions) {
  const mode = p.project_tasks;
  if (mode === 'custom' || (p.delegation === 'allow') !== (mode === 'create' || mode === 'write')) return 'custom';
  return mode;
}


/** Legacy promotion reads the same service role revision for permission and inline assistant fields. */
export async function migrateLegacyServiceBindings(store: Store): Promise<void> {
  // Bindings from before #424 are owned by their configurer.
  await channelRun(store, "UPDATE channel_service_bindings SET owner_id=configured_by WHERE owner_id=''");
  const ids=(await channelAll(store, 'SELECT DISTINCT service_role_id FROM channel_service_bindings WHERE permissions IS NULL OR prompt IS NULL'))
    .map(row=>String(row.service_role_id));
  if (!ids.length) { await migrateActionsWrite(store); return; }
  await store.pg.transaction(async sql=>{
    const rows=await sql`SELECT * FROM service_roles WHERE id=ANY(${ids}) ORDER BY id FOR SHARE`;
    const roles=new Map(rows.map(row=>[String(row.id),row]));
    await migrateLevels(store,roles);
    await migrateActionsWrite(store);
    await migrateInlineAssistant(store,roles);
  });
}
/** Once per binding (#1249): copy the referenced service role's model, harness and responsibility+prompt onto the binding
 * itself. Keeps service_role_id and revision untouched so upgraded bindings keep their authorization fence, chat summaries,
 * assistant computers, own tasks and private memory without disruption. */
async function migrateInlineAssistant(store: Store, roles:ReadonlyMap<string,Row>): Promise<void> {
  const pending = (await channelAll(store, 'SELECT id,service_role_id FROM channel_service_bindings WHERE prompt IS NULL ORDER BY created_at,id'));
  if (!pending.length) return;
  await channelTransaction(store, async () => {
    for (const binding of pending) {
      const role = roles.get(String(binding.service_role_id));
      const prompt = [String(role?.responsibility ?? '').trim(), String(role?.prompt ?? '').trim()].filter(Boolean).join('\n\n');
      const modelId = role?.model_id ?? null;
      const harness = role?.harness && serviceHarnesses.includes(String(role.harness)) ? String(role.harness) : 'pi';
      await channelRun(store, 'UPDATE channel_service_bindings SET model_id=?,prompt=?,harness=? WHERE id=? AND prompt IS NULL',
        modelId, prompt, harness, binding.id);
      store.audit('system', 'channel.service_binding.assistant_migrated', binding.id);
    }
  });
}
/** Once (#1072): comment and dispatch gained Actions write. A binding that writes Issues and reads Actions takes it too, so
 * it keeps reading as its level; like project roles, Actions write follows Issues write. Nothing narrows, so the revision
 * and the fence (see fence) stay: no turn is stopped and the group's history stays readable. */
async function migrateActionsWrite(store: Store): Promise<void> {
  if (store.settings.get('channel_service_binding_actions_write_migrated') !== undefined) return;
  await channelTransaction(store, async () => {
    for (const binding of await channelAll(store, 'SELECT id,permissions FROM channel_service_bindings WHERE permissions IS NOT NULL ORDER BY created_at,id')) {
      let raw: RolePermissions; try { raw = JSON.parse(String(binding.permissions)); } catch { continue; }
      const p = normalizePermissions(raw, true);
      if (p.github_issues !== 'write' || p.github_actions !== 'read') continue;
      const next = Object.hasOwn(raw, 'computer') ? JSON.stringify({ ...raw, ...p, github_actions: 'write' }) : stored({ ...p, github_actions: 'write' });
      await channelRun(store, 'UPDATE channel_service_bindings SET permissions=? WHERE id=?', next, binding.id);
      store.audit('system', 'channel.service_binding.actions_write_migrated', binding.id);
    }
    // The marker commits with the migration.
    await store.settings.setIfAbsent('channel_service_binding_actions_write_migrated', new Date().toISOString());
  });
}
/** The started projects a binding's scope covers: each chosen repository, or every project of the organization. A group reads
 * all of them, so its model must serve all of them (#849). */
export function scopeProjects(store: Store, principal: string): string[] {
  const grants = store.directory.grants(principal).filter(g => g.policy === 'channel_service_binding' && g.revoked_at === null);
  return store.directory.projects().filter(p => p.tenant_id && grants.some(g => g.tenant_id === p.tenant_id && (g.scope === 'tenant' || g.project_id === p.id))).map(p => p.id);
}
// SQLite's ascending order, NULL first.
const ascending = (a: string | null, b: string | null) => a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1;
/** Once (#849): before the model rule, a group's shared model read every project in its scope without being authorized to
 * them. Each enabled binding's model is authorized to the projects it already served, so no group stops on upgrade; the
 * trust this records was already given when the group was bound. Runs once the identity directory is loaded (Store.ready). */
export async function migrateModelGrants(store: Store): Promise<void> {
  if (store.settings.get('channel_service_binding_models_migrated') !== undefined) return;
  const grants: [string, string][] = [];
  for (const binding of (await channelAll(store, `SELECT b.principal_id,m.id model FROM channel_service_bindings b
    JOIN models m ON m.id=b.model_id AND m.repository_id IS NULL WHERE b.enabled=1`)))
    for (const gap of modelGaps(store, binding.model, scopeProjects(store, binding.principal_id))) grants.push([String(binding.model), gap.id]);
  // The grants, their audit and the marker commit together.
  await store.pg.transaction(async sql => {
    for (const [model, project] of grants) {
      await sql`INSERT INTO model_projects(model_id,repository_id) VALUES(${model},${project}) ON CONFLICT DO NOTHING`;
      store.audit('system', 'model.sharing_migrated', model, project);
    }
    if (grants.length) await changedModels(store, 'model_projects');
    await store.settings.setIfAbsent('channel_service_binding_models_migrated', new Date().toISOString());
  });
}
/** Once per binding (#849): what a group may do moves from its service role onto the binding. Each binding gets exactly the
 * items its role grants now, so it reads as the matching level and is never wider; a binding whose role is gone (only
 * possible while disabled) starts at read. The revision stays: nothing the group may do changes, so no turn is stopped. */
async function migrateLevels(store: Store, roles:ReadonlyMap<string,Row>): Promise<void> {
  const pending = (await channelAll(store, 'SELECT id,service_role_id FROM channel_service_bindings WHERE permissions IS NULL ORDER BY created_at,id'));
  if (!pending.length) return;
  await channelTransaction(store, async () => {
    for (const binding of pending) {
      const role = roles.get(String(binding.service_role_id));
      await channelRun(store, 'UPDATE channel_service_bindings SET permissions=? WHERE id=? AND permissions IS NULL',
        role && role.id !== managementAssistant ? stored(normalizePermissions(JSON.parse(role.permissions??'{}'),true)) : stored(levelPermissions('read')), binding.id);
      store.audit('system', 'channel.service_binding.level_migrated', binding.id);
    }
  });
}
/** A binding's scope grants, one per scope row, carrying only the capabilities the binding's level uses. */
type ScopeRow = { tenant_id: string; project_id: string | null };
async function grantScope(sql: Queryable, principal: string, chat: string, rows: ScopeRow[], grantor: string, permissions: RolePermissions): Promise<void> {
  if (!rows.length) return;
  await sql`INSERT INTO scoped_grants (id, principal_id, tenant_id, project_id, scope, role, capabilities, source, grantor_id, policy, evidence, verified_at)
    SELECT r.id, ${principal}, r.tenant_id, r.project_id, CASE WHEN r.project_id IS NULL THEN 'tenant' ELSE 'project' END, 'service',
      ${sql.json(serviceCapabilities(permissions))}, 'explicit_delegation', ${grantor}, 'channel_service_binding', ${'channel:' + chat}, now()
    FROM unnest(${rows.map(() => randomId())}::text[], ${rows.map(row => row.tenant_id)}::text[], ${rows.map(row => row.project_id)}::text[]) AS r(id, tenant_id, project_id)`;
}
/** A binding's own permission items (#849). Read by the group's tools, its commands and the tasks it created. */
export function bindingPermissions(binding: Row): RolePermissions {
  return normalizePermissions(JSON.parse(binding.permissions ?? '{}'), true);
}
/**
 * Whether the group allows web search (#1533) and web page reading, one switch for both; each tool also needs its
 * deployment service (searchServiceUrl, webReadService).
 */
export const bindingWebSearch = (binding: Row): boolean => Number(binding.web_search ?? 1) !== 0;
/** A persisted command's arguments as an object, whether its row still holds the JSON text or an already parsed value. */
const commandArguments = (value: unknown): Json => {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Json : {};
};
interface Reachable { id: string; full_name: string; private: boolean; enabled: boolean }

export class ChannelServiceBindings {
  private checkingCandidates = false;
  onDisabled?: (chatId: string) => void;
  /**
   * The binding row this control plane read or wrote last, per chat. Authorization guards run synchronously (restrictActor),
   * so the group actor's recheck compares against it; every read below refreshes it.
   */
  private readonly seen = new Map<string, Row | null>();
  /** The chat connector's latest allowlisted organizations and connector id, refreshed on get/assertUsable/view/fence and connector updates. */
  private readonly appTenants = new Map<string, string[]>();
  private readonly chatConnectors = new Map<string, string>();
  constructor(readonly store: Store, readonly employees: ChannelEmployees) {}
  /** Updates cached allowlists for chats belonging to a connector after `channel_sources` refreshes. */
  syncConnector(connector: Row): void {
    const id = String(connector.id ?? '');
    if (!id) return;
    const tenants = applicationTenants(connector);
    let changed = false;
    for (const [chatId, connectorId] of this.chatConnectors) {
      if (connectorId !== id) continue;
      const prev = this.appTenants.get(chatId);
      if (!prev || JSON.stringify(prev) !== JSON.stringify(tenants)) changed = true;
      this.appTenants.set(chatId, tenants);
    }
    if (changed) sshAccess.reconcile();
  }
  private allowedApplicationTenants(chatId: string): string[] {
    return this.appTenants.get(chatId) ?? [];
  }
  async get(chat: string): Promise<Row | undefined> {
    const raw = await channelGet(this.store, `SELECT b.*, h.connector_id AS _app_connector_id, c.owner_tenant AS _app_owner_tenant, c.owner_tenants AS _app_owner_tenants
      FROM channel_service_bindings b
      LEFT JOIN channel_chats h ON h.id=b.chat_id
      LEFT JOIN channel_connectors c ON c.id=h.connector_id
      WHERE b.chat_id=?`, chat);
    if (!raw) {
      this.seen.set(chat, null);
      this.appTenants.delete(chat);
      this.chatConnectors.delete(chat);
      return undefined;
    }
    const { _app_connector_id, _app_owner_tenant, _app_owner_tenants, ...row } = raw;
    if (_app_connector_id) this.chatConnectors.set(chat, String(_app_connector_id));
    this.appTenants.set(chat, applicationTenants({ owner_tenant: _app_owner_tenant, owner_tenants: _app_owner_tenants }));
    this.seen.set(chat, row);
    return row;
  }
  async active(chat: string): Promise<Row | undefined> { const row = await this.get(chat); return row?.enabled ? row : undefined; }
  /** The binding's scope: one grant per repository, or one for the organization. */
  grants(binding: Row): DirectoryGrant[] {
    return this.store.directory.grants(String(binding.principal_id)).filter(g => g.policy === 'channel_service_binding' && g.revoked_at === null)
      .sort((a, b) => ascending(a.scope, b.scope) || ascending(a.tenant_id, b.tenant_id) || ascending(a.project_id, b.project_id));
  }
  /** What the group may do: its binding's level. Every change of it is a new binding revision. */
  permissions(binding: Row): RolePermissions { return bindingPermissions(binding); }
  /** The binding is still the chat's current, enabled binding, and at least one grant stays inside its Feishu app's allowed organizations. */
  async assertUsable(binding: Row): Promise<Row> {
    const current = this.usable(binding, await this.get(binding.chat_id));
    const chat = await this.employees.chat(current.chat_id);
    const allowed = applicationTenants(chat.connector);
    this.appTenants.set(String(current.chat_id), allowed);
    const grants = this.grants(current);
    if (allowed.length > 0 && grants.length > 0 && grants.every(g => !g.tenant_id || !allowed.includes(g.tenant_id))) {
      fail(403, 'channel_service_scope_outside_organization');
    }
    return current;
  }
  /**
   * The checks of assertUsable a synchronous guard can make: against the row read last (`seen`), without the chat's own
   * state, which the next asynchronous check (each turn step, command and task recheck) reads again.
   */
  private usable(binding: Row, current: Row | null | undefined): Row {
    if (!current || current.id !== binding.id || current.revision !== binding.revision) return fail(409, 'conversation_source_changed');
    if (!current.enabled || !revision(this.store, current.principal_id)) return fail(403, 'channel_service_binding_disabled');
    if (current.service_role_id !== groupAssistant) {
      const role = serviceRole(this.store, current.service_role_id);
      if (!role?.enabled) return fail(403, 'service_role_unavailable');
      if (role.id === managementAssistant) return fail(403, 'service_role_not_bindable');
    }
    const allowed = this.allowedApplicationTenants(String(current.chat_id));
    const grants = this.grants(current);
    if (allowed.length > 0 && grants.length > 0 && grants.every(g => !g.tenant_id || !allowed.includes(g.tenant_id))) {
      return fail(403, 'channel_service_scope_outside_organization');
    }
    return current;
  }
  /** Execution checks the legacy role against its authoritative row before using the binding. */
  async verifyRole(binding: Row): Promise<void> {
    const roleId=String(binding.service_role_id);
    if(roleId===groupAssistant)return;
    const role=await readServiceRole(this.store,roleId);
    if(!role?.enabled)fail(403,'service_role_unavailable');
    if(roleId===managementAssistant)fail(403,'service_role_not_bindable');
  }
  /** Changes whenever what the group may see changes: chat sources, binding (its level, model, prompt or harness included),
   * any grantor's authority, or grants excluded after the Feishu app's organization allowlist was narrowed (#293).
   * Expanding the app allowlist never alters existing fences. */
  async fence(chat: string): Promise<string> {
    const binding = await this.get(chat);
    const role = binding ? (binding.service_role_id === groupAssistant ? { id: groupAssistant, enabled: 1 } : serviceRole(this.store, binding.service_role_id)) : undefined;
    const meta = await channelGet(this.store, `SELECT h.context_revision, c.owner_tenant, c.owner_tenants
      FROM channel_chats h LEFT JOIN channel_connectors c ON c.id=h.connector_id WHERE h.id=?`, chat);
    const allowed = meta ? applicationTenants(meta) : [];
    if (binding) this.appTenants.set(chat, allowed);
    const grants = binding ? this.grants(binding) : [];
    const blockedGrants = allowed.length > 0
      ? grants.filter(g => !g.tenant_id || !allowed.includes(g.tenant_id)).map(g => g.id)
      : [];
    return digest(JSON.stringify({ context: meta?.context_revision,
      binding: binding ? [binding.id, binding.revision, binding.enabled, revision(this.store, binding.principal_id)] : null,
      role: role ? [role.id, role.enabled, fencePermissions(binding!)] : null,
      grants: grants.map(g => [g.id, revision(this.store, String(g.grantor_id))]),
      ...(blockedGrants.length ? { blocked_grants: blockedGrants } : {}) }));
  }
  /** Projects inside the binding's grants, split by whether they stay inside the Feishu app's allowed organizations and
   * whether each grantor still holds config.write and the capability there. */
  reach(binding: Row, capabilities = ['tasks.read']): { projects: Reachable[]; paused: (Reachable & { grantor_id: string; reason?: 'grantor' | 'application_scope' })[]; outside_application: Reachable[] } {
    const grantors = new Map<string, ActorContext | null>(), projects: Reachable[] = [], paused: (Reachable & { grantor_id: string; reason?: 'grantor' | 'application_scope' })[] = [], outside_application: Reachable[] = [], seen = new Set<string>();
    const allowedTenants = this.allowedApplicationTenants(String(binding.chat_id));
    const grantor = (id: string) => {
      if (!grantors.has(id)) { try { grantors.set(id, resolvePrincipalActor(this.store, id, null, undefined, 'service')); } catch (error) { if (!terminal(error)) throw error; grantors.set(id, null); } }
      return grantors.get(id)!;
    };
    for (const g of this.grants(binding)) {
      // Private as the project's account lists it (private when unlisted), enabled as its policy says (the identity directory).
      const candidates = this.store.directory.projects().filter(p => p.tenant_id === g.tenant_id && (g.scope === 'tenant' || p.id === g.project_id));
      for (const p of candidates) {
        if (seen.has(p.id)) continue; seen.add(p.id);
        const project = { id: p.id, full_name: p.full_name, private: p.private, enabled: p.enabled };
        // Fail-closed: if the Feishu app's organization allowlist was shrunk to exclude this project's tenant, block it immediately.
        if (allowedTenants.length > 0 && (!p.tenant_id || !allowedTenants.includes(p.tenant_id))) {
          outside_application.push(project);
          paused.push({ ...project, grantor_id: String(g.grantor_id), reason: 'application_scope' });
          continue;
        }
        const actor = grantor(String(g.grantor_id));
        // A paused project names the grantor whose authority no longer covers it, for the group's explanation (#846).
        if (actor && allows(actor, p.id, capabilities)) projects.push(project); else paused.push({ ...project, grantor_id: String(g.grantor_id) });
      }
    }
    return { projects, paused, outside_application };
  }
  /** Verified key-only SSH hosts currently authorized for this group binding: requires enabled + ssh_enabled + explicit allowlist + live grantor config.write reach. */
  sshTargets(binding: Row, reachableProjects?: Reachable[]): ResolvedAssistantSshTarget[] {
    if (!binding.enabled || !binding.ssh_enabled) return [];
    const allowIds = parseStoredSshTargetIds(binding.ssh_target_ids);
    if (!allowIds.length) return [];
    const projects = reachableProjects ?? this.reach(binding, ['config.write']).projects;
    if (!projects.length) return [];
    return resolveAssistantSshTargets(this.store, {
      projectIds: projects.map(p => p.id),
      includeAllGlobal: false,
      allowIds,
    });
  }
  /** Resolves a model-supplied repository (full name or project ID) inside the reachable scope; anything else is refused. */
  project(binding: Row, repository: unknown, capabilities = ['tasks.read']): Reachable | null {
    if (typeof repository !== 'string' || !repository.trim()) return null;
    const wanted = repository.trim().toLowerCase();
    return this.reach(binding, capabilities).projects.find(p => p.full_name.toLowerCase() === wanted || p.id === repository.trim()) ?? null;
  }
  /** One project's check without listing the whole scope: connector allowlist, covering grant, and grantor's current authority. */
  reachable(binding: Row, project: string, capabilities: string[]): boolean {
    const tenant = this.store.directory.project(project)?.tenant_id;
    const allowedTenants = this.allowedApplicationTenants(String(binding.chat_id));
    if (allowedTenants.length > 0 && (!tenant || !allowedTenants.includes(tenant))) return false;
    const grants = tenant ? this.grants(binding).filter(g => g.tenant_id === tenant) : [];
    const covering = grants.find(g => g.scope === 'project' && g.project_id === project) ?? grants.find(g => g.scope === 'tenant');
    if (!covering) return false;
    let actor: ActorContext;
    try { actor = resolvePrincipalActor(this.store, String(covering.grantor_id), null, undefined, 'service'); } catch (error) { if (!terminal(error)) throw error; return false; }
    return allows(actor, project, capabilities);
  }
  /**
   * Brings a binding's grants to the capabilities its level stands for as this version reads it; a startup migration or
   * a new version may read a stored level differently. Writes only when they differ; runs before each group turn.
   */
  async syncGrants(binding: Row): Promise<void> {
    const capabilities = serviceCapabilities(this.permissions(binding)), expected = JSON.stringify(capabilities);
    if (this.store.directory.grants(String(binding.principal_id)).filter(g => g.policy === 'channel_service_binding')
      .every(g => JSON.stringify(g.capabilities) === expected)) return;
    await this.store.pg.sql`UPDATE scoped_grants SET capabilities = ${this.store.pg.sql.json(capabilities)}
      WHERE principal_id = ${binding.principal_id} AND policy = 'channel_service_binding'`;
    await this.store.changes.changed('scoped_grants');
  }
  /** The binding principal narrowed to one project and the capabilities a tool needs, rechecked on every authorization. */
  async actor(binding: Row, project: string, capabilities: string[]): Promise<ActorContext> {
    const check = (current: Row) => {
      if (!capabilities.every(cap=>serviceCapabilities(this.permissions(current)).includes(cap))) fail(403,'channel_service_permission_revoked');
      if (!this.reachable(current, project, capabilities)) fail(403, 'channel_service_scope_paused');
    };
    check(await this.assertUsable(binding));
    const scoped = narrowActor(resolvePrincipalActor(this.store, binding.principal_id, null, project, 'im'), capabilities);
    // Each authorization rechecks synchronously, against the binding as this control plane read it last.
    restrictActor(scoped, () => check(this.usable(binding, this.seen.get(String(binding.chat_id)))));
    for (const capability of capabilities) authorize(scoped, capability, { project_id: project });
    return scoped;
  }
  /**
   * Shared by both tool interfaces and by the execution fence of persisted commands. `task` is the create call a tool or a
   * persisted `task.create` command carries: its repository and arguments are gated against the group's own tier there (#195).
   */
  async checkOperation(binding: Row, operation: string, write: boolean, taskId?: unknown, denied = 'operation_not_allowed', task?: { project: unknown; arguments?: Json }): Promise<void> {
    // Project environments & secrets and public-board management queries/commands are restricted to project administrators' personal management assistant, never Feishu group assistants (#1464, #1541).
    if (
      operation === 'list_project_secrets'
      || operation === 'project_secrets.add'
      || BOARD_MANAGEMENT_QUERY_SET.has(operation)
      || BOARD_MANAGEMENT_COMMAND_SET.has(operation)
    ) fail(403, denied);
    const permissions = this.permissions(binding);
    // A task this group dispatches may only be given writes its own tier in that repository already covers (#195). It runs
    // before the create-mode return below, so it holds for every mode that may create tasks at all; a group that may not
    // create is refused by the checks below, and a repository outside its scope is refused by its caller.
    if (task && operation === 'task.create' && permitsManagement(permissions, operation, write)) {
      const project = this.project(binding, task.project);
      if (project) await this.assertTaskWrites(permissions, project, task.arguments ?? {});
    }
    if (permissions.project_tasks === 'create') {
      if (['list_tasks', 'get_task', 'task.create'].includes(operation)) return;
      if (['task.instructions', 'task.cancel'].includes(operation)) {
        if (typeof taskId === 'string' && (await channelGet(this.store, 'SELECT 1 FROM channel_service_tasks WHERE task_id=? AND binding_id=?', taskId, binding.id))) return;
        return fail(403, 'channel_service_task_not_owned');
      }
    }
    if (!permitsManagement(permissions, operation, write)) fail(403, denied);
  }
  /**
   * The writes a task this group dispatches may hold in one project (#195): each write needs the tier the group itself has
   * there, its own tier capped by that project's capability ceiling, read live. The task engine caps a running task the same
   * way; this refuses the create call itself, so nothing is created and no receipt is written for a write the group lacks.
   */
  private async assertTaskWrites(permissions: RolePermissions, project: Reachable, args: Json): Promise<void> {
    const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const contract = input.contract && typeof input.contract === 'object' && !Array.isArray(input.contract) ? input.contract as Json : undefined;
    // The same reading the task engine gives a create call: its explicit list plus what intent or endpoint adds.
    const writes = requestedWrites({ writes: input.writes, intent: input.intent, endpoint: contract?.endpoint });
    if (!writes.length) return;
    const { own, ceiling, tier } = groupRepositoryTiers(permissions, (await projectCeilings(this.store, [String(project.id)])).get(String(project.id))!);
    for (const write of writes) {
      const needed = writeLevel(write);
      if (covers(tier, needed)) continue;
      const what = write === 'review' ? '在 PR/Issue 上发检视' : write === 'actions_rerun' ? '重跑 Actions' : write === 'workflow_dispatch' ? '受控触发指定 Workflow'
        : write === 'board_data' ? '写入公开看板数据' : write === 'pull_request' ? '改代码并开 PR' : '写 GitHub';
      const raise = own === tier
        ? `本群自己的档位就是「${ceilingTitles[own]}」(${own})，项目权限上限是「${ceilingTitles[ceiling]}」(${ceiling})；请群配置人在群配置页把本群的 GitHub 写入档位调到「${ceilingTitles[needed]}」或更高。`
        : `本群自己的档位「${ceilingTitles[own]}」(${own}) 够，是项目权限上限「${ceilingTitles[ceiling]}」(${ceiling}，${ceilingScopes[ceiling]}) 不够；请项目管理员在「项目设置 → 监听与触发」把上限调到「${ceilingTitles[needed]}」或更高。`;
      fail(403, 'channel_service_task_write_tier_insufficient', 'writes', { write, needed, tier, own, ceiling, repository: project.full_name,
        message: `本群在 ${project.full_name} 的 GitHub 写入档位是「${ceilingTitles[tier]}」(${tier}，${ceilingScopes[tier]})，派出任务要${what}需要「${ceilingTitles[needed]}」(${needed}，${ceilingScopes[needed]})，不能把这项写入交给任务。${raise}` });
    }
  }
  /** A management command submitted from a group: binding, source chat, the binding's level and grantor authority must still hold. */
  async guardCommand(binding: Row, command: Row, event?: ChannelEvent): Promise<void> {
    const current = await this.assertUsable(binding);
    // Without a message (a timer run of the group, checked by its caller) the command's own conversation is the group.
    const chat = event ? (await channelGet(this.store, 'SELECT * FROM channel_chats WHERE provider=? AND app_id=? AND installation_tenant=? AND chat_id=?', event.provider, event.app_id, event.installation_tenant, event.chat_id))
      : (await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?', command.source_conversation));
    if (!chat || chat.id !== current.chat_id || command.source_conversation !== chat.id) fail(403, 'channel_service_source_mismatch');
    if (event) await this.employees.currentMessage(chat!, event);
    // A persisted command is gated again when it runs: what the group may hand to a task is read now, not when it was submitted.
    await this.checkOperation(current, command.operation, true, JSON.parse(command.target).task_id, 'channel_service_permission_revoked',
      { project: command.project_id, arguments: commandArguments(command.arguments) });
    const capability = commands[command.operation]?.capability ?? 'tasks.write';
    if (!this.reachable(current, command.project_id, ['tasks.read', capability])) fail(403, 'channel_service_scope_paused');
  }
  /** Links a task a group's delegation created to that group, inside the transaction that creates it. */
  async linkTask(command: Row, task: string): Promise<void> {
    const binding = (await channelGet(this.store, 'SELECT * FROM channel_service_bindings WHERE principal_id=?', command.principal_id));
    if (!binding || command.operation !== 'task.create') return;
    await channelRun(this.store, 'INSERT OR IGNORE INTO channel_service_tasks VALUES(?,?,?,?,?,?)', task, binding.id, binding.chat_id,
      String(command.source_message).replace(/^feishu:/, ''), command.id, Date.now());
  }
  /**
   * A delegated task keeps running only while its group may still delegate there: the binding is current and enabled, its level
   * still allows delegation, and the grantor still holds the repository. Checked whenever the task engine rechecks a task's source.
   */
  async guardTask(origin: Row): Promise<void> {
    if (!origin.principal_id) return;
    const binding = (await channelGet(this.store, 'SELECT * FROM channel_service_bindings WHERE principal_id=?', origin.principal_id));
    if (!binding) return;
    const current = await this.assertUsable(binding);
    if (this.permissions(current).delegation !== 'allow') fail(403, 'channel_service_delegation_revoked');
    if (!this.reachable(current, origin.project_id, ['tasks.read', 'tasks.write'])) fail(403, 'channel_service_scope_paused');
  }
  /** Platform administrators, or organization admins of every tenant the binding's scope touches: they change a binding from
   * outside its group and transfer its ownership. */
  private governs(actor: ActorContext, binding: Row): boolean {
    if (permitted(() => authorize(actor, 'platform.manage'))) return true;
    const tenants = [...new Set(this.grants(binding).map(g => g.tenant_id as string))];
    return tenants.length > 0 && tenants.every(tenant => permitted(() => authorize(actor, 'config.write', { tenant_id: tenant })));
  }
  /** A confined actor (from an org/multi-org Feishu private chat) may only act on bindings whose scope stays inside its allowlist. */
  private withinConfinement(actor: ActorContext, binding: Row): boolean {
    const confined = confinedTenants(actor);
    if (!confined) return true;
    const grants = this.grants(binding);
    return grants.length > 0 && grants.every(g => g.tenant_id !== null && confined.includes(g.tenant_id));
  }
  /** Who may change or disable a binding: its owner or someone who governs it. Admins of other repositories may not (#424). */
  private manageable(actor: ActorContext, binding: Row): boolean {
    if (!this.withinConfinement(actor, binding)) return false;
    return binding.owner_id === actor.principal_id || this.governs(actor, binding);
  }
  /** Whether the actor may manage a group's current binding (owner or governor, #424), for example to stop its running answer. */
  async canManage(actor: ActorContext, chat: string): Promise<boolean> {
    const binding = await this.get(chat);
    return !!binding && this.manageable(actor, binding);
  }
  /** config.write over every repository or organization in the binding's current scope. */
  private covers(actor: ActorContext, binding: Row): boolean {
    const grants = this.grants(binding);
    return grants.length > 0 && grants.every(g => permitted(() => authorize(actor, 'config.write', g.scope === 'tenant' ? { tenant_id: g.tenant_id } : { project_id: String(g.project_id) })));
  }
  /** Who may read a bound group's local history and assistant turns in the console, and post a project's notifications there:
   * its managers and anyone holding config.write over its whole scope. */
  async canView(actor: ActorContext, chat: string): Promise<Row | undefined> {
    return this.viewable(actor, await this.get(chat));
  }
  private viewable(actor: ActorContext, binding: Row | undefined): Row | undefined {
    return binding && (this.manageable(actor, binding) || this.covers(actor, binding)) ? binding : undefined;
  }
  /** A new owner is an active account holding config.write over the binding's whole current scope. */
  private eligible(binding: Row, principal: string): boolean {
    if (!this.store.directory.activePerson(principal)) return false;
    let candidate: ActorContext;
    try { candidate = resolvePrincipalActor(this.store, principal, null, undefined, 'service'); } catch (error) { if (!terminal(error)) throw error; return false; }
    return this.covers(candidate, binding);
  }
  private owners(binding: Row): Json[] {
    const directory = this.store.directory;
    return directory.principals().filter(p => p.id !== binding.owner_id && directory.activePerson(p.id)).map(p => ({ id: p.id, username: directory.user(p.user_id!)!.username }))
      .sort((a, b) => a.username.toLowerCase() < b.username.toLowerCase() ? -1 : a.username.toLowerCase() > b.username.toLowerCase() ? 1 : 0)
      .filter(p => this.eligible(binding, p.id));
  }
  /** Organization and platform administrators hand a binding to someone who could configure its whole scope. What the group may
   * do is unchanged, so its revision (and any running turn) stays as it is. */
  async transfer(actor: ActorContext, id: string, input: Json): Promise<Json> {
    fields(input, ['owner_id', 'expected_revision']);
    assertCurrent(actor);
    if (!Number.isSafeInteger(input.expected_revision)) fail(400, 'expected_revision_required', 'expected_revision');
    const owner = text(input.owner_id, 64);
    const check = (binding: Row | undefined) => {
      if (!binding) return fail(404, 'channel_service_binding_not_found');
      if (binding.revision !== input.expected_revision) fail(409, 'channel_revision_conflict', 'expected_revision');
      if (!this.governs(actor, binding)) fail(403, 'channel_service_binding_forbidden');
      if (!this.eligible(binding, owner)) fail(403, 'channel_service_owner_ineligible', 'owner_id');
      return binding;
    };
    check(await this.get(id));
    await channelTransaction(this.store, async () => {
      assertCurrent(actor);
      const binding = check(await channelGet(this.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=? FOR UPDATE', id));
      await channelRun(this.store, 'UPDATE channel_service_bindings SET owner_id=?,updated_at=? WHERE id=?', owner, Date.now(), binding.id);
      this.store.audit(actor.principal_id, 'channel.service_binding.transferred', binding.id);
    });
    return this.view((await this.get(id))!);
  }
  /** Projects covered by a parsed scope input. */
  private scopeProjectIds(scope: { kind: string; rows: { tenant_id: string; project_id: string | null }[] }): string[] {
    return scope.rows.flatMap(row => row.project_id ? [row.project_id] : this.store.directory.projects().filter(p => p.tenant_id === row.tenant_id).map(p => p.id));
  }
  /**
   * The binding's model must serve every project the scope covers (#849, #1249): a project's own model serves only a
   * single-repository scope of that project; a shared model serves every project it is authorized to.
   */
  private modelScope(modelId: string | null, scope: { kind: string; rows: { tenant_id: string; project_id: string | null }[] }): void {
    if (!modelId) return;
    const model = modelCatalog(this.store).model(modelId);
    if (!model) return fail(404, 'model_not_found', 'model_id');
    if (scope.kind === 'organization' && model.repository_id !== null) fail(400, 'shared_model_required', 'model_id');
    const projects = this.scopeProjectIds(scope);
    if (scope.kind === 'organization' && model.restricted && !projects.length) fail(409, 'channel_service_model_unavailable', 'model_id', { projects: [] });
    const gaps = modelGaps(this.store, modelId, projects);
    if (gaps.length) fail(409, 'channel_service_model_unavailable', 'model_id', { projects: gaps.map(p => p.full_name) });
  }
  private async scopeInput(actor: ActorContext, value: unknown, chat: Row): Promise<{ kind: string; rows: { tenant_id: string; project_id: string | null }[] }> {
    const scope = object(value);
    // A group reached through an organization/multi-organization app stays inside those organizations (#424, #293).
    const connectorRow = await channelGet(this.store, 'SELECT owner_tenant,owner_tenants FROM channel_connectors WHERE id=?', chat.connector_id);
    const allowedTenants = applicationTenants(connectorRow);
    const inside = (tenant: string) => { if (allowedTenants.length > 0 && !allowedTenants.includes(tenant)) fail(403, 'channel_service_scope_outside_organization', 'scope'); };
    if (scope.kind === 'organization') {
      fields(scope, ['kind', 'organization']);
      const tenant = this.store.directory.tenant(text(scope.organization, 200));
      if (!tenant) return fail(404, 'organization_not_found', 'scope.organization');
      inside(tenant.id);
      authorize(actor, 'config.write', { tenant_id: tenant.id });
      return { kind: 'organization', rows: [{ tenant_id: tenant.id, project_id: null }] };
    }
    if (scope.kind !== 'repositories') return fail(400, 'channel_service_scope_invalid', 'scope.kind');
    fields(scope, ['kind', 'repositories']);
    const ids = scope.repositories;
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some(id => typeof id !== 'string') || new Set(ids).size !== ids.length) return fail(400, 'channel_service_scope_invalid', 'scope.repositories');
    return { kind: 'repositories', rows: (ids as string[]).map(id => {
      const project = this.store.directory.project(id);
      if (!project?.tenant_id) return fail(404, 'repository_not_found', 'scope.repositories');
      inside(project.tenant_id);
      authorize(actor, 'config.write', { project_id: id });
      return { tenant_id: project.tenant_id as string, project_id: id };
    }) };
  }
  /**
   * The binding's next items: an old combined level (mapped onto the ladder, #1540), individual items over the current ones,
   * or, when neither is given, what it has now (a new binding starts at comment). Retired transitional values are kept only
   * while they are unchanged.
   */
  private levelInput(input: Json, previous?: Row): RolePermissions {
    if (input.level !== undefined && input.permissions !== undefined) return fail(400, 'channel_service_level_conflict', 'permissions');
    if (input.level !== undefined) {
      if (!(bindingLevels as readonly unknown[]).includes(input.level)) return fail(400, 'channel_service_level_invalid', 'level');
      return tierPermissions(...levelTiers[input.level as typeof bindingLevels[number]]);
    }
    const base = previous ? this.permissions(previous) : tierPermissions('comment');
    if (input.permissions === undefined) return base;
    const given = object(input.permissions);
    for (const [key, mode] of Object.entries(given)) {
      if (key === 'project_tasks' && groupTaskModes.some(value => value === mode)) continue;
      if (key === 'github_write') { if (!isCeiling(mode)) fail(400, 'channel_service_permission_invalid', 'permissions.github_write'); continue; }
      if (!key.startsWith('legacy_') && !permissionItems.some(item => item.id === key) && !(retiredPermissionItems as readonly string[]).includes(key) || !validPermissionInput(key, mode, base))
        // A new per-resource GitHub write is a tier now; only one the binding already holds may be echoed back.
        fail(400, key.startsWith('github_') && (mode === 'write' || mode === 'custom') ? 'channel_service_github_write_required' : 'channel_service_permission_invalid', 'permissions.' + key);
    }
    const next = updatePermissions(base, given as RolePermissions, true);
    // Selecting a tier sets its creation grant too. Old clients that only change delegation retain their exact subset.
    const echo = previous && given.project_tasks === base.project_tasks && given.delegation === base.delegation;
    if (!echo && groupTaskModes.some(value => value === given.project_tasks))
      next.delegation = given.project_tasks === 'create' || given.project_tasks === 'write' ? 'allow' : 'deny';
    if (next.project_tasks === 'create' && next.delegation !== 'allow') next.project_tasks = 'read';
    return next;
  }
  /**
   * Validates explicit `ssh_target_ids` against the selected scope, actor's `config.write` authority and host verification.
   * When omitted on an edit, preserves previously saved IDs that remain verified inside the new scope.
   */
  private sshTargetIdsInput(
    actor: ActorContext,
    scope: { kind: string; rows: { tenant_id: string; project_id: string | null }[] },
    value: unknown,
    previous?: Row,
  ): string[] {
    const scopeProjects = this.scopeProjectIds(scope);
    if (value === undefined) {
      const prev = parseStoredSshTargetIds(previous?.ssh_target_ids);
      if (!prev.length || !scopeProjects.length) return [];
      const allowed = new Set(resolveAssistantSshTargets(this.store, {
        projectIds: scopeProjects,
        includeAllGlobal: false,
        allowIds: prev,
      }).map(entry => String(entry.row.id)));
      return prev.filter(id => allowed.has(id));
    }
    if (!Array.isArray(value) || value.length > 256 || value.some(id => typeof id !== 'string' || !sshTargetIdPattern.test(id)) || new Set(value).size !== value.length) {
      return fail(400, 'channel_service_ssh_target_invalid', 'ssh_target_ids');
    }
    const ids = value as string[];
    if (!ids.length) return [];
    const scopeSet = new Set(scopeProjects);
    const targets = sshTargetView(this.store);
    for (const targetId of ids) {
      const row = targets.target(targetId);
      if (!row) return fail(403, 'channel_service_ssh_target_forbidden', 'ssh_target_ids');
      const covering = row.owner_project
        ? (scopeSet.has(String(row.owner_project)) ? [String(row.owner_project)] : [])
        : targets.projectsOf(targetId).filter(pid => scopeSet.has(pid));
      if (!covering.length || !covering.some(pid => permitted(() => authorize(actor, 'config.write', { project_id: pid })))) {
        return fail(403, 'channel_service_ssh_target_forbidden', 'ssh_target_ids');
      }
      if (!isVerifiedKeyTarget(row)) {
        return fail(400, 'channel_service_ssh_target_unverified', 'ssh_target_ids');
      }
    }
    return ids;
  }
  /**
   * Bind (or rebind) a group. The editor holds config.write over the whole new scope. The first configurer becomes the owner
   * and must be bound to Feishu through the group's app and currently in the group; the owner's later edits need the same.
   * Changing an existing binding needs its owner or someone who governs it, who may do so from outside the group.
   */
  async configure(actor: ActorContext, id: string, input: Json): Promise<Json> {
    fields(input, ['scope', 'participation', 'level', 'permissions', 'model_id', 'prompt', 'harness', 'skill_ids', 'skill_bundle_ids', 'ssh_enabled', 'ssh_target_ids', 'web_search', 'enabled', 'expected_revision']);
    assertCurrent(actor);
    if (!Number.isSafeInteger(input.expected_revision)) fail(400, 'expected_revision_required', 'expected_revision');
    if (typeof input.enabled !== 'boolean') fail(400, 'invalid_field', 'enabled');
    if (input.ssh_enabled !== undefined && typeof input.ssh_enabled !== 'boolean') fail(400, 'invalid_field', 'ssh_enabled');
    if (input.web_search !== undefined && typeof input.web_search !== 'boolean') fail(400, 'invalid_field', 'web_search');
    const previous = await this.get(id);
    if ((previous?.revision ?? 0) !== input.expected_revision) fail(409, 'channel_revision_conflict', 'expected_revision');
    if (previous && !this.manageable(actor, previous)) fail(403, 'channel_service_binding_forbidden');
    if (!input.enabled) return this.disable(actor, previous, input.expected_revision as number);
    const chat = await this.employees.chat(id);
    if (chat.chat_type !== 'group') fail(400, 'channel_service_binding_group_required');
    const participation = input.participation ?? previous?.participation ?? 'mentions';
    if (!participations.includes(String(participation))) fail(400, 'channel_participation_invalid', 'participation');
    // Accommodate migrated legacy responsibility (<=2000) + "\n\n" + prompt (<=32000) = 34002 chars without making bindings unsavable.
    const prompt = input.prompt !== undefined ? optionalText(input.prompt, 35000, 'prompt') : String(previous?.prompt ?? '');
    // As for a service role, a backend the request names must be Pi (#1337); an omitted one keeps the saved one.
    const harness = input.harness !== undefined ? String(input.harness) : String(previous?.harness ?? 'pi');
    if (input.harness !== undefined && !serviceHarnesses.includes(harness)) fail(400, 'unknown_role_harness', 'harness');
    if (input.skill_ids !== undefined && input.skill_bundle_ids !== undefined) fail(400, 'invalid_skills', 'skill_ids');
    const skillIds = input.skill_ids !== undefined
      ? validateServiceSkillIds(input.skill_ids, 'skill_ids')
      : input.skill_bundle_ids !== undefined
        ? validateServiceSkillBundleIds(input.skill_bundle_ids, 'skill_bundle_ids')
        : parseStoredServiceSkillIds(previous?.skill_ids, previous?.skill_bundle_ids);
    const storedSkillIds = skillIds === null ? null : JSON.stringify(skillIds);
    const sshEnabled = input.ssh_enabled !== undefined ? input.ssh_enabled : Boolean(previous?.ssh_enabled);
    // An omitted value keeps the saved one; a new binding starts with web search on.
    const webSearch = input.web_search !== undefined ? input.web_search : !previous || bindingWebSearch(previous);
    const permissions = this.levelInput(input, previous);
    const previewScope = await this.scopeInput(actor, input.scope, chat);
    const resolveModel = (scope: { kind: string; rows: { tenant_id: string; project_id: string | null }[] }): string | null => {
      if (input.model_id !== undefined) return input.model_id === null ? null : text(input.model_id, 128);
      if (previous) return previous.model_id ?? null;
      const fallback = defaultSharedModel(this.store);
      if (!fallback) return null;
      const projects = this.scopeProjectIds(scope);
      if (scope.kind === 'organization' && !projects.length && modelCatalog(this.store).model(fallback)?.restricted) return null;
      return !modelGaps(this.store, fallback, projects).length ? fallback : null;
    };
    const modelId = resolveModel(previewScope);
    this.modelScope(modelId, previewScope);
    this.sshTargetIdsInput(actor, previewScope, input.ssh_target_ids, previous);
    const needsMembership = !previous || !this.governs(actor, previous);
    // The audience lookup is a network call; the decision below reads the snapshot it stored, inside the transaction.
    if (needsMembership) {
      await this.employees.assertGroupBindingIdentity(chat, actor.principal_id);
      await this.employees.verify(id, true);
    }
    // The principal and its grants first, then the binding row in the same PostgreSQL transaction: its checks decide, and
    // a conflict rolls the grants back. A binding's principal never changes, so it is known before the row is locked.
    const principal = previous?.principal_id ?? randomId();
    this.store.checkAuthorization();
    await changeAuthority(this.store, previous ? [principal] : [], async sql => {
      if(previous&&previous.service_role_id!==groupAssistant)
        await sql`SELECT id FROM service_roles WHERE id=${String(previous.service_role_id)} FOR UPDATE`;
      await sql`INSERT INTO principals (id, kind, maintenance) VALUES (${principal}, 'service', ${'channel-binding:' + id})
        ON CONFLICT (id) DO UPDATE SET active = true, maintenance = excluded.maintenance`;
      await sql`DELETE FROM scoped_grants WHERE principal_id = ${principal}`;
      await grantScope(sql, principal, id, previewScope.rows, actor.principal_id, permissions);
      await this.store.changes.changed('principals', 'scoped_grants');
      await channelTransaction(this.store, async () => {
        assertCurrent(actor);
        // The connection is held first: its deletion waits for this save, or this save reads it gone.
        await channelGet(this.store, 'SELECT id FROM channel_connectors WHERE id=? FOR SHARE', chat.connector_id);
        const current = await this.employees.chat(id);
        if (current.chat_type !== 'group' || current.connector_id !== chat.connector_id || current.connector.revision !== chat.connector.revision)
          fail(409, 'channel_configuration_changed');
        const scope = await this.scopeInput(actor, input.scope, current);
        // The grants above were written for the scope read before the lock.
        if (JSON.stringify(scope) !== JSON.stringify(previewScope)) fail(409, 'channel_configuration_changed');
        const nextModel = resolveModel(scope);
        this.modelScope(nextModel, scope);
        // The model is held until this commits (holdModel): a deletion that came first leaves none to choose, and one that
        // comes later clears this binding's choice in its own transaction.
        if (nextModel && !await holdModel(this.store.pg.sql, nextModel)) fail(404, 'model_not_found', 'model_id');
        if (needsMembership) await this.employees.assertGroupBindingMember(current, actor.principal_id);
        // Two first saves of one chat take turns, so the second finds the first's binding instead of adding a second row.
        await lockChannelKey(this.store, 'binding:' + id);
        const locked = await channelGet(this.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=? FOR UPDATE', id);
        if ((locked?.revision ?? 0) !== input.expected_revision || (locked?.principal_id ?? principal) !== principal) fail(409, 'channel_revision_conflict', 'expected_revision');
        if (locked && !this.manageable(actor, locked)) fail(403, 'channel_service_binding_forbidden');
        const nextSshTargetIds = this.sshTargetIdsInput(actor, scope, input.ssh_target_ids, locked);
        const storedSshTargetIds = JSON.stringify(nextSshTargetIds);
        const time = Date.now(), binding = locked?.id ?? randomId(), next = (locked?.revision ?? 0) + 1;
        // The revision check above makes `previous` the binding as it is now, so an advanced edit never builds on a stale copy.
        const items = permissions;
        if (locked) {
          await channelRun(this.store, `UPDATE channel_service_bindings SET service_role_id=?,scope=?,configured_by=?,participation=?,permissions=?,model_id=?,prompt=?,harness=?,skill_ids=?,skill_bundle_ids=NULL,ssh_enabled=?,ssh_target_ids=?,web_search=?,enabled=1,revision=?,updated_at=? WHERE id=?`,
            groupAssistant, scope.kind, actor.principal_id, participation, stored(items), nextModel, prompt, harness, storedSkillIds, sshEnabled ? 1 : 0, storedSshTargetIds, webSearch ? 1 : 0, next, time, binding);
          // Preserve a pre-#1249 binding's persistent assistant HOME when migrating its role slot to group-assistant;
          // AssistantHomes.prepare() still seals the HOME if repositories were narrowed.
          if (locked.service_role_id !== groupAssistant) await clusterSql.run(this.store,
            'UPDATE assistant_homes SET service_role_id=? WHERE binding_id=? AND service_role_id=?', groupAssistant, binding, locked.service_role_id);
        } else await channelRun(this.store, `INSERT INTO channel_service_bindings(id,chat_id,service_role_id,scope,principal_id,configured_by,owner_id,participation,permissions,model_id,prompt,harness,skill_ids,skill_bundle_ids,ssh_enabled,ssh_target_ids,web_search,enabled,revision,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,1,?,?,?)`, binding, id, groupAssistant, scope.kind, principal, actor.principal_id, actor.principal_id, participation, stored(items), nextModel, prompt, harness, storedSkillIds, sshEnabled ? 1 : 0, storedSshTargetIds, webSearch ? 1 : 0, next, time, time);
        // Summaries and replies derived under the previous scope must not return into the new one.
        await clearChatTopicSummaries(this.store, id);
        // What the group may do, before and after (#1540): its GitHub write tier, its task mode and its scope.
        this.store.audit(actor.principal_id, 'channel.service_binding.configured', bindingChange(binding, locked ? this.permissions(locked) : null, items, locked?.scope ?? null, scope.kind));
      });
    });
    // The view reads the grants' copies, current once the transaction above committed.
    const saved = await this.view((await this.get(id))!);
    sshAccess.reconcile();
    // #1360: a group is named when it is bound, or on a later edit while it still has no name, so its assistant and the
    // schedule destinations can call it by name. Only after the binding is saved: a failed lookup never undoes it.
    if (previous?.enabled && chat.display_name) return saved;
    return await this.readName(id) ? this.view((await this.get(id))!) : saved;
  }
  /** Best effort: the group's Feishu name, stored unless its chat or connection changed meanwhile. Never throws. */
  private async readName(id: string): Promise<boolean> {
    try {
      const chat = await this.employees.chat(id);
      const guard = async () => {
        const current = await this.employees.chat(id);
        if (current.connector_id !== chat.connector_id || current.connector.revision !== chat.connector.revision || current.revision !== chat.revision)
          fail(409, 'channel_configuration_changed');
      };
      const name = await (await this.employees.adapter(chat.connector, guard)).chatName(chat.chat_id);
      await channelTransaction(this.store, async () => { await guard(); await channelRun(this.store, 'UPDATE channel_chats SET display_name=? WHERE id=?', name, id); });
      return true;
    } catch { return false; }
  }
  private async disable(actor: ActorContext, binding: Row | undefined, expected: number): Promise<Json> {
    if (!binding) return fail(404, 'channel_service_binding_not_found');
    if (!this.manageable(actor, binding)) fail(403, 'channel_service_binding_forbidden');
    this.store.checkAuthorization();
    await this.store.pg.transaction(async sql => {
      if(binding.service_role_id!==groupAssistant)
        await sql`SELECT id FROM service_roles WHERE id=${String(binding.service_role_id)} FOR UPDATE`;
      // The principal first, then the binding row whose revision check decides; a conflict rolls the principal back.
      await sql`UPDATE principals SET active = false, authorization_revision = authorization_revision + 1 WHERE id = ${binding.principal_id}`;
      await this.store.changes.changed('principals');
      await channelTransaction(this.store, async () => {
        assertCurrent(actor);
        if (!(await channelRun(this.store, 'UPDATE channel_service_bindings SET enabled=0,revision=revision+1,updated_at=? WHERE id=? AND revision=?', Date.now(), binding.id, expected)).changes) fail(409, 'channel_revision_conflict', 'expected_revision');
        await clearChatTopicSummaries(this.store, String(binding.chat_id));
        this.store.audit(actor.principal_id, 'channel.service_binding.disabled', binding.id);
      });
      await deleteConsolidationScope(this.store, 'group_assistant', String(binding.chat_id));
    });
    const result = await this.view((await this.get(binding.chat_id))!);
    this.onDisabled?.(String(binding.chat_id));
    sshAccess.reconcile();
    return result;
  }
  private async usage(chatId: string): Promise<Json> {
    // Both read in one statement (one snapshot); `model_conversation_scope` leads with the conversation.
    const sql = this.store.pg.sql;
    const total = (oldRows(await sql`SELECT count(*)::int AS requests,sum(input_tokens)::bigint AS input_tokens,sum(output_tokens)::bigint AS output_tokens,
      sum(cached_input_tokens)::bigint AS cached_input_tokens,
      count(*) FILTER (WHERE finished_at IS NULL OR input_tokens IS NULL OR output_tokens IS NULL)::int AS usage_missing_requests,
      count(*) FILTER (WHERE cost IS NULL)::int AS unpriced_requests,max(requested_at) AS last_requested_at,
      (SELECT coalesce(json_agg(json_build_object('currency',c.currency,'amount',c.amount) ORDER BY c.currency COLLATE "C"),'[]')
         FROM (SELECT currency,sum(cost) AS amount FROM model_requests WHERE conversation_id=${chatId} AND service_role_id IS NOT NULL AND cost IS NOT NULL GROUP BY currency) c) AS costs
      FROM model_requests WHERE conversation_id=${chatId} AND service_role_id IS NOT NULL`) as Row[])[0]!;
    const costs = JSON.parse(String(total.costs));
    return { requests: total.requests, input_tokens: total.input_tokens, output_tokens: total.output_tokens, cached_input_tokens: total.cached_input_tokens,
      usage_missing_requests: total.usage_missing_requests ?? 0, unpriced_requests: total.unpriced_requests ?? 0, last_requested_at: total.last_requested_at, costs };
  }
  async view(binding: Row): Promise<Json> {
    const grants = this.grants(binding);
    const organization = grants.find(g => g.scope === 'tenant');
    const chat = await channelGet(this.store, 'SELECT h.chat_id,h.connector_id,c.app_name,c.owner_tenant,c.owner_tenants FROM channel_chats h LEFT JOIN channel_connectors c ON c.id=h.connector_id WHERE h.id=?', binding.chat_id);
    const appTenants = chat ? applicationTenants(chat) : [];
    if (chat?.connector_id) this.chatConnectors.set(String(binding.chat_id), String(chat.connector_id));
    this.appTenants.set(String(binding.chat_id), appTenants);
    let state = binding.enabled ? 'active' : 'disabled', error: string | null = null;
    if (binding.enabled) try { await this.assertUsable(binding); } catch (e) { if (!terminal(e)) throw e; state = 'paused'; error = (e as HttpError).code; }
    const permissions = this.permissions(binding), tier = githubWriteTier(permissions, 'assistant');
    const reach = binding.enabled ? this.reach(binding) : { projects: [], paused: [], outside_application: [] };
    const outsideNames = reach.outside_application.map(p => p.full_name);
    if (!outsideNames.length && binding.enabled && appTenants.length > 0) {
      for (const g of grants) {
        if (g.scope === 'tenant' && g.tenant_id && !appTenants.includes(g.tenant_id)) {
          outsideNames.push(`组织 ${tenantName(this.store, String(g.tenant_id))}`);
        }
      }
    }
    if (state === 'active' && !reach.projects.length) { state = 'paused'; error = outsideNames.length ? 'channel_service_scope_outside_organization' : 'channel_service_scope_paused'; }
    const ceilings = await projectCeilings(this.store, reach.projects.map(p => String(p.id)));
    const modelRow = binding.model_id ? modelCatalog(this.store).model(String(binding.model_id)) : undefined;
    // A model no longer authorized to a project in scope stops the group's answers until someone changes the model or scope.
    const gaps = binding.enabled && binding.model_id ? modelGaps(this.store, binding.model_id, scopeProjects(this.store, binding.principal_id)).map(p => p.full_name) : [];
    if (state === 'active' && gaps.length) { state = 'paused'; error = 'channel_service_model_unavailable'; }
    const username = (principal: string) => this.store.directory.user(principal)?.username ?? null;
    const storedSshIds = parseStoredSshTargetIds(binding.ssh_target_ids);
    const sshReach = binding.enabled ? this.reach(binding, ['config.write']) : { projects: [], paused: [], outside_application: [] };
    const activeSshTargets = binding.enabled && binding.ssh_enabled ? this.sshTargets(binding, sshReach.projects) : [];
    const checkScopeIds = binding.enabled ? sshReach.projects.map(p => p.id) : scopeProjects(this.store, binding.principal_id);
    const validStoredSshIds = storedSshIds.length && checkScopeIds.length
      ? new Set(resolveAssistantSshTargets(this.store, { projectIds: checkScopeIds, includeAllGlobal: false, allowIds: storedSshIds }).map(entry => String(entry.row.id)))
      : new Set<string>();
    const sshUnavailableCount = storedSshIds.filter(id => !validStoredSshIds.has(id)).length;
    const profile = await chatProfile(this.store, binding.chat_id);
    return { id: binding.id, chat_id: binding.chat_id, chat: { ...profile, id: binding.chat_id, chat_id: chat?.chat_id ?? null,
      organization: appTenants.length === 1 ? appTenants[0]! : null, organizations: appTenants },
      model_id: binding.model_id ?? null,
      model: modelRow ? { id: modelRow.id, provider_name: modelRow.provider_name ?? null, model_name: modelRow.model_name, api_url: modelRow.api_url, key_configured: !!modelRow.api_key, project_id: modelRow.repository_id ?? null } : null,
      prompt: String(binding.prompt ?? ''),
      harness: String(binding.harness ?? 'pi'),
      skill_ids: parseStoredServiceSkillIds(binding.skill_ids, binding.skill_bundle_ids),
      effective_skill_ids: parseStoredServiceSkillIds(binding.skill_ids, binding.skill_bundle_ids) ?? defaultServiceRoleSkillSlugs(groupAssistant),
      ssh_enabled: Boolean(binding.ssh_enabled),
      ssh_target_ids: storedSshIds,
      ssh_targets: activeSshTargets.map(toAssistantSshTarget) as unknown as Json,
      ssh_unavailable_count: sshUnavailableCount,
      web_search: bindingWebSearch(binding),
      usage: await this.usage(binding.chat_id),
      model_gaps: gaps,
      scope: { kind: binding.scope, organization: organization ? { id: organization.tenant_id, name: tenantName(this.store, String(organization.tenant_id)) } : null,
        repositories: grants.filter(g => g.scope === 'project').map(g => ({ id: g.project_id, full_name: this.store.directory.project(String(g.project_id))?.full_name ?? g.project_id })) },
      level: bindingLevel(permissions), github_level: bindingGithubLevel(permissions), task_mode: bindingTaskMode(permissions), permissions,
      // The group's GitHub write tier (#1540): saved, or read from the per-resource items it was saved with before the ladder.
      github_write: tier,
      // Saved before the ladder with read-only GitHub items and task creation: its tier comes from its tasks alone, and the group
      // has no github_write until someone saves it, when it writes at the tier saved (#1540).
      github_write_tasks_only: tierFromTasksOnly(permissions),
      participation: binding.participation, enabled: !!binding.enabled, revision: binding.revision, migrated: binding.migrated_from === 'channel_employee',
      owner: username(binding.owner_id), configured_by: username(binding.configured_by),
      state, error, reachable: reach.projects.map(p => p.full_name), reachable_projects: reach.projects.map(p => ({ id: p.id, full_name: p.full_name,
        github_write: groupRepositoryTier(permissions, ceilings.get(String(p.id))!) })), paused: reach.paused.map(p => p.full_name),
      outside_application: outsideNames, created_at: binding.created_at, updated_at: binding.updated_at };
  }
  /** Minimal read-only binding summary for non-manager in-group members: exposes only model name/provider, scope and enabled state. */
  summaryView(binding: Row): Json {
    const grants = this.grants(binding);
    const organization = grants.find(g => g.scope === 'tenant');
    const modelRow = binding.model_id ? modelCatalog(this.store).model(String(binding.model_id)) : undefined;
    return {
      id: binding.id,
      chat_id: binding.chat_id,
      enabled: !!binding.enabled,
      model: modelRow ? { provider_name: modelRow.provider_name ?? null, model_name: modelRow.model_name } : null,
      scope: {
        kind: binding.scope,
        organization: organization ? { id: organization.tenant_id, name: tenantName(this.store, String(organization.tenant_id)) } : null,
        repositories: grants.filter(g => g.scope === 'project').map(g => ({
          id: g.project_id,
          full_name: this.store.directory.project(String(g.project_id))?.full_name ?? g.project_id,
        })),
      },
    };
  }
  async list(actor: ActorContext): Promise<Json> {
    assertCurrent(actor);
    let platform = false; try { authorize(actor, 'platform.manage'); platform = true; } catch (error) { if (!terminal(error)) throw error; }
    const bindings = (await channelAll(this.store, 'SELECT * FROM channel_service_bindings ORDER BY created_at,id')).filter(b => platform ||
      b.configured_by === actor.principal_id || this.grants(b).some(g => g.grantor_id === actor.principal_id) || this.viewable(actor, b));
    const projects = listEffectiveProjectAccess(this.store, actor.principal_id).filter(p => p.can_configure), configurable = new Set(projects.map(p => String(p.id)));
    const projectNameById = new Map(projects.map(p => [String(p.id), String(p.full_name)]));
    const ceilings = await projectCeilings(this.store, projects.map(p => String(p.id)));
    const organizations = this.store.directory.tenants().filter(t => {
      try { authorize(actor, 'config.write', { tenant_id: t.id }); return true; } catch (error) { if (!terminal(error)) throw error; return false; }
    }).map(t => ({ id: t.id, name: tenantName(this.store, t.id) }));
    // Models visible to this caller for group binding configuration (#1249): project-owned models of their configurable
    // repositories, plus shared models serving at least one of those repositories (or any shared model for platform/org admins).
    // Shared ones first, then by update time and id (the order the console lists them in).
    const order = (m: Row) => [m.repository_id === null ? 0 : 1, String(m.updated_at), String(m.id)] as const;
    const models = modelCatalog(this.store).models().sort((a, b) => {
      const x = order(a), y = order(b);
      return x[0] - y[0] || (x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0) || (x[2] < y[2] ? -1 : x[2] > y[2] ? 1 : 0);
    })
      .filter(m => {
        if (m.repository_id !== null) return configurable.has(m.repository_id);
        if (platform || (organizations.length > 0 && !m.restricted)) return true;
        return projects.some(p => modelServes(this.store, m, String(p.id)));
      })
      .map(m => {
        const authorized = m.repository_id !== null ? [String(m.repository_id)]
          : m.restricted ? modelCatalog(this.store).grantedProjects(String(m.id)).filter(id => configurable.has(id)).sort()
            : null;
        return { id: m.id, provider_name: m.provider_name ?? null, model_name: m.model_name, api_url: m.api_url, key_configured: m.api_key !== null,
          project_id: m.repository_id ?? null, all_projects: m.repository_id === null && !m.restricted, authorized_projects: authorized };
      });
    // Verified key-only SSH hosts selectable for group bindings (#1436): scoped strictly to the caller's configurable projects,
    // without exposing real host addresses, ports, usernames, jump addresses or keys.
    const sshTargets = configurable.size
      ? resolveAssistantSshTargets(this.store, { projectIds: [...configurable], includeAllGlobal: false }).map(entry => {
        const coveringIds = entry.scope === 'project'
          ? [String(entry.row.owner_project)]
          : sshTargetView(this.store).projectsOf(String(entry.row.id))
            .filter(pid => configurable.has(pid))
            .sort((a, b) => (projectNameById.get(a) ?? a).localeCompare(projectNameById.get(b) ?? b));
        return {
          ...toAssistantSshTarget(entry),
          project_ids: coveringIds,
          project_names: coveringIds.map(pid => projectNameById.get(pid) ?? pid),
        };
      })
      : [];
    const fallbackModel = defaultSharedModel(this.store);
    const defaultModelId = fallbackModel && models.some(m => m.id === fallbackModel) ? fallbackModel : null;
    const chatIds = [...new Set(bindings.map(b => String(b.chat_id)))];
    const chatById = new Map((chatIds.length ? await channelAll(this.store,
      `SELECT h.*, c.enabled AS connection_enabled, c.owner_tenant, c.owner_tenants,
         c.provider AS c_provider, c.app_id AS c_app_id, c.installation_tenant AS c_installation_tenant
       FROM channel_chats h
       LEFT JOIN channel_connectors c ON c.id=h.connector_id
       WHERE h.id=ANY(?::text[])`,
      chatIds,
    ) : []).map(row => [String(row.id), row]));
    const conversationUrlByChat = new Map<string, string | null>();
    let cursor = 0;
    const resolveWorker = async () => {
      while (cursor < chatIds.length) {
        const chatId = chatIds[cursor++]!;
        const chat = chatById.get(chatId);
        const activeVisible = !!chat && chat.state === 'active'
          && Number(chat.connection_enabled) === 1
          && chat.c_provider === chat.provider
          && chat.c_app_id === chat.app_id
          && chat.c_installation_tenant === chat.installation_tenant
          && applicationVisible(this.store, actor.principal_id, chat);
        if (activeVisible && this.employees.hasGroupBindingIdentity(chat, actor.principal_id)) {
          const membership = await this.employees.resolveGroupMembership(chat, actor.principal_id, { backoffMs: AUDIENCE_FAILURE_BACKOFF_MS });
          if (membership === 'member') { conversationUrlByChat.set(chatId, '#/conversations/' + chatId); continue; }
        }
        conversationUrlByChat.set(chatId, platform ? '#/settings/feishu/conversations/' + chatId : null);
      }
    };
    await Promise.all(Array.from({ length: Math.min(candidateBatchSize, chatIds.length) }, resolveWorker));
    return { bindings: await Promise.all(bindings.map(async b => {
      const governs = this.governs(actor, b), canView = platform || !!this.viewable(actor, b), view = await this.view(b);
      const url = conversationUrlByChat.get(String(b.chat_id)) ?? (platform ? '#/settings/feishu/conversations/' + b.chat_id : null);
      return { ...view, chat: { ...(view.chat as Json), ...(!canView ? { can_refresh_name: false } : {}) },
        can_manage: governs || b.owner_id === actor.principal_id, can_view: canView,
        conversation_url: url,
        can_transfer: governs, ...(governs ? { owner_candidates: this.owners(b) } : {}) };
    })),
      models, default_model_id: defaultModelId, default_prompt: defaultGroupAssistantPrompt,
      skills: serviceSkillCatalog() as unknown as Json,
      default_skill_ids: defaultServiceRoleSkillSlugs(groupAssistant),
      ssh_targets: sshTargets as unknown as Json,
      // Whether this deployment has a search service at all (#1533); without it no group searches, whatever its switch says.
      web_search_available: !!searchServiceUrl(),
      // The same for the page reader: the switch offers web_read only where the deployment has one.
      web_read_available: !!webReadService(),
      // The old presets in the shape a save takes now (#1540): what the level input maps to, and a GitHub preset's tier.
      levels: bindingLevels.map(level => ({ id: level, permissions: tierPermissions(...levelTiers[level]) })),
      github_levels: bindingGithubLevels.map(level => ({ id: level, permissions: Object.fromEntries(Object.entries(tierPermissions(level === 'comment' ? 'issue' : 'read')).filter(([key]) => key.startsWith('github_'))) })),
      github_write_tiers: githubWriteTierOptions(),
      default_permissions: tierPermissions('comment'),
      organizations,
      projects: projects
        .map(p => ({ id: p.id, full_name: p.full_name, organization: this.store.directory.project(p.id)?.tenant_id ?? null,
          // A group's tier takes effect up to each project's capability ceiling.
          capability_ceiling: ceilings.get(String(p.id))! })),
      permission_items: groupPermissionItems.map(item => ({ id: item.id, name: item.name, modes: item.modes, group: item.group, detail: item.detail })), legacy_employees: await this.employees.legacy(actor) };
  }

  /** The creation editor is the only caller. Each page bounds provider work across concurrent console requests. */
  async candidates(actor: ActorContext, cursor: string, only?: string): Promise<Json> {
    if (only !== undefined && !/^[a-f0-9]{48}$/.test(only)) fail(400, 'invalid_chat');
    const cursorPurpose = 'channel-binding-candidates:' + actor.principal_id;
    let after = '';
    if (only === undefined && cursor) {
      try {
        if (cursor.length > 512) fail(400, 'invalid_pagination');
        after = String(this.store.secrets.open(cursor, cursorPurpose).after);
      } catch { fail(400, 'invalid_pagination'); }
      if (!/^[a-f0-9]{48}$/.test(after)) fail(400, 'invalid_pagination');
    }
    // The enabled Feishu apps the actor has an active binding through.
    const bound = new Set(this.store.directory.identities(actor.principal_id).filter(i => i.provider === 'feishu' && i.host === 'open.feishu.cn' &&
      i.status === 'active' && (i.expires_at === null || i.expires_at > Date.now())).map(i => i.connector));
    const tenants = this.store.directory.tenants().filter(t => holdsInTenant(actor, 'config.write', t.id)).map(t => t.id);
    let rows: Row[];
    if (only !== undefined) {
      const single = await this.checkSingleCandidate(actor, only, bound, tenants);
      if (single) return single;
      rows = await channelAll(this.store, 'SELECT id FROM channel_chats WHERE id=?', only);
    } else {
      const connectors = (await channelAll(this.store, "SELECT id,owner_tenant,owner_tenants,app_id FROM channel_connectors WHERE provider='feishu' AND enabled=1"))
        .filter(c => bound.has(c.id + ':' + c.app_id)).map(c => ({ id: c.id, tenants: applicationTenants(c) }));
      if (!connectors.length) return { chats: [], errors: [], status: 'binding_required', next_after: null };
      const eligible = connectors.filter(c => c.tenants.length > 0 ? c.tenants.some(t => tenants.includes(t)) : tenants.length > 0);
      if (!eligible.length) return { chats: [], errors: [], status: 'scope_required', next_after: null };
      rows = await channelAll(this.store, `SELECT h.id FROM channel_chats h JOIN channel_connectors c ON c.id=h.connector_id
      WHERE h.id>? AND h.connector_id =ANY(?::text[]) AND h.chat_type='group' AND h.state='active'
      AND h.provider=c.provider AND h.app_id=c.app_id AND h.installation_tenant=c.installation_tenant
      AND NOT EXISTS (SELECT 1 FROM channel_service_bindings b WHERE b.chat_id=h.id)
      ORDER BY h.id LIMIT ?`, after, eligible.map(c => c.id), candidateBatchSize + 1);
    }
    if (this.checkingCandidates) fail(429, 'channel_candidate_check_busy');
    this.checkingCandidates = true;
    try {
      const errors = new Set<string>();
      const page = rows.slice(0, candidateBatchSize);
      const results = await Promise.allSettled(page.map(async ({ id }) => {
        try {
          const chat = await this.employees.chat(id);
          const guard = async () => {
            assertCurrent(actor);
            const current = await this.employees.chat(id);
            if (await this.get(id) || current.chat_type !== 'group' || current.connector_id !== chat.connector_id ||
              current.connector.revision !== chat.connector.revision)
              fail(409, 'channel_configuration_changed');
            // The audience snapshot is invalidated by membership changes. Ordinary messages also bump the chat revision.
            await this.employees.assertGroupBindingMember(current, actor.principal_id);
          };
          await this.employees.assertGroupBindingIdentity(chat, actor.principal_id);
          await this.employees.verify(id, true);
          await guard();
          // A newly discovered group may only have an ID. Read its label without granting the name refresh action.
          const name = chat.display_name || await (await this.employees.adapter(chat.connector, guard)).chatName(chat.chat_id).catch(() => '');
          return { chat, name, guard };
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          // A linked group has exactly one answer: say why it cannot be configured instead of dropping it silently.
          if (only !== undefined) throw error;
          if (error.code !== 'channel_employee_member_required') errors.add(error.code);
          return null;
        }
      }));
      assertCurrent(actor);
      const chats: Json[] = [];
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
        if (!result.value) continue;
        const { chat, name, guard } = result.value;
        try { await guard(); } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          // A linked group answers with its own refusal; only the paged list folds a failed check into `errors`.
          if (only !== undefined) throw error;
          if (error.code !== 'channel_employee_member_required') errors.add(error.code);
          continue;
        }
        const appTenants = applicationTenants(chat.connector);
        const profile = await chatProfile(this.store, chat.id);
        chats.push({ ...profile, id: chat.id, chat_id: chat.chat_id,
          organization: appTenants.length === 1 ? appTenants[0]! : null, organizations: appTenants,
          display_name: name, can_refresh_name: false });
      }
      const next = only === undefined && rows.length > page.length ? this.store.secrets.seal({ after: page.at(-1)!.id }, cursorPurpose) : null;
      return { chats, errors: [...errors], status: 'checked', next_after: next };
    } finally { this.checkingCandidates = false; }
  }
  /**
   * Resolves one linked group from its join card (#21, #112). Every answer is final for that chat: the page never falls
   * back to listing other groups. When the actor has not yet completed personal Feishu binding for this single group's
   * visible app, returns `status: 'binding_required'` with that app's metadata so the page can complete binding in place;
   * for an organization app invisible to this actor, returns bare `403 external_binding_required` without disclosing app info.
   */
  private async checkSingleCandidate(actor: ActorContext, id: string, bound: Set<string>, tenants: string[]): Promise<Json | null> {
    const chat = await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?', id) ?? fail(404, 'channel_chat_not_found');
    if (chat.chat_type !== 'group') fail(400, 'channel_service_binding_group_required');
    if (chat.state !== 'active') fail(409, 'channel_employee_source_inactive');
    if (await this.get(id)) fail(409, 'channel_service_binding_exists');
    const connector = await channelGet(this.store, 'SELECT id,app_id,app_name,tenant_name,owner_tenant,owner_tenants,enabled FROM channel_connectors WHERE id=? AND enabled=1', chat.connector_id) ?? fail(409, 'channel_employee_source_inactive');
    const appTenants = applicationTenants(connector);
    const appOrgNames = applicationOrganizationsView(this.store, connector).map(o => o.name);
    const isBound = bound.has(`${connector.id}:${connector.app_id}`);
    if (!isBound) {
      if (!applicationVisible(this.store, actor.principal_id, connector)) fail(403, 'external_binding_required');
      const proof = await githubProof(this.store, actor.principal_id);
      let hasOrgProjects = true;
      if (appTenants.length > 0) {
        try {
          const confined = confineActor(resolvePrincipalActor(this.store, actor.principal_id, null, undefined, 'web'), appTenants);
          hasOrgProjects = effectiveRepositories(this.store, confined).length > 0;
        } catch { hasOrgProjects = false; }
      }
      return {
        chats: [], errors: [], status: 'binding_required', next_after: null,
        binding_application: {
          connector_id: String(connector.id),
          app_id: String(connector.app_id),
          app_name: String(connector.app_name || ''),
          tenant_name: String(connector.tenant_name || ''),
          organization: appOrgNames.length ? appOrgNames.join('、') : null,
          organizations: appOrgNames,
          has_org_projects: hasOrgProjects,
          github_proof_state: proof?.state ?? null,
          chat_url: 'https://applink.feishu.cn/client/bot/open?appId=' + encodeURIComponent(String(connector.app_id)),
        },
      };
    }
    const hasScope = appTenants.length > 0 ? appTenants.some(t => tenants.includes(t)) : tenants.length > 0;
    if (!hasScope) fail(403, 'capability_forbidden');
    return null;
  }
}
/** Only an authorization refusal means "no"; a changed authorization or a server fault still propagates. */
function permitted(check: () => void): boolean {
  try { check(); return true; } catch (error) { if (!terminal(error)) throw error; return false; }
}
function allows(actor: ActorContext, project: string, capabilities: string[]): boolean {
  try { for (const capability of ['config.write', ...capabilities]) authorize(actor, capability, { project_id: project }); return true; }
  catch (error) { if (!terminal(error)) throw error; return false; }
}
